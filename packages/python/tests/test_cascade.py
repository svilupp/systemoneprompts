from __future__ import annotations

import asyncio
import copy
import json
import logging
import signal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import UUID

import httpx2
import pytest
from h11 import RemoteProtocolError as ParserError
from httpcore2 import AsyncMockBackend, AsyncMockStream
from httpcore2 import RemoteProtocolError as CoreRemoteProtocolError

import systemoneprompts.cascade as cascade_module
from helpers import run_cli
from systemoneprompts import (
    CascadeClient,
    CascadeError,
    SystemOnePromptsError,
    check_definition,
    generate,
    parse_definition,
    render_definition,
    run_many,
    walk_taxonomy,
)
from systemoneprompts.cli import _live_client
from systemoneprompts.diagnostics import SourceLocation
from systemoneprompts.evaluation import execute_eval
from systemoneprompts.provider import create_client

LOGGER = "systemoneprompts.cascade"


def shared(file):
    return json.loads(
        (Path(__file__).resolve().parents[1] / f"conformance/v1/providers/{file}.json").read_text()
    )


CORPUS = shared("cascade")
ENV = {
    "TYPESAFE_API_KEY": "native-test-key",
    "TYPESAFE_BASE_URL": "https://native.invalid",
    "TYPESAFE_MODEL": "cli-native",
    "TYPESAFE_DEFAULT_MODEL": "library-native",
    "OPENROUTER_API_KEY": "router-test-key",
    "OPENROUTER_BASE_URL": "https://router.invalid/api/alpha",
    "OPENAI_API_KEY": "openai-test-key",
    "OPENAI_BASE_URL": "https://openai.invalid/v1",
    "GEMINI_API_KEY": "gemini-test-key",
    "GOOGLE_API_KEY": "ignored-test-key",
    "GEMINI_BASE_URL": "https://gemini.invalid/v1beta",
    "CLOUDFLARE_API_TOKEN": "clef-test-key",
    "CLOUDFLARE_ACCOUNT_ID": "test-account",
}
NATIVE_PLAN = {"cascade": [{"name": "typesafe"}, {"name": "openrouter"}]}
REQUEST = {
    "state": {"message": "hello"},
    "questions": {"urgent": {"type": "noul", "instructions": "Is this urgent?"}},
}
NATIVE = {
    "model": "native-winner",
    "answers": {"urgent": {"type": "noul", "noul": 0.1}},
    "usage": {"input_tokens": 5, "output_tokens": 1},
}
ROUTE = (
    "[provider]\ncascade = [{name='typesafe'}, {name='openrouter',model='backup'}]\n"
    "[requires]\nmessage = 'string'\n"
    + CORPUS["questions_toml"]
    + "[factors]\nescalate = {ref='urgent', noul={gte=0.8}}\n"
)


def inject(monkeypatch, handler, client_type=httpx2.AsyncClient):
    def make(**kwargs):
        return client_type(**kwargs, transport=httpx2.MockTransport(handler))

    monkeypatch.setattr("systemoneprompts.cascade.httpx2.AsyncClient", make)


def events(caplog):
    return [json.loads(record.getMessage()) for record in caplog.records if record.name == LOGGER]


@pytest.mark.parametrize("case", CORPUS["definitions"], ids=lambda case: case["id"])
def test_shared_cascade_definitions(case, tmp_path):
    source = case["toml"] + CORPUS["questions_toml"]
    definition = parse_definition(source, filename="route.toml")
    assert definition.provider is None and "provider" not in definition.meta
    diagnostics = [d for d in check_definition(definition) if d.severity == "error"]
    if "plan" in case:
        assert not diagnostics
        assert definition.provider_plan == case["plan"]
        module = {}
        exec(render_definition(definition), module)
        assert module["provider_plan"] == case["plan"]
    else:
        assert len(diagnostics) == 1
        diagnostic = diagnostics[0]
        assert (diagnostic.code, diagnostic.filename, diagnostic.line, diagnostic.column) == (
            case["code"], "route.toml", case["line"], 1,
        )
        if "entry" in case:
            assert f"entry {case['entry']}" in diagnostic.message
        assert "secret-canary" not in diagnostic.message
        with pytest.raises(SystemOnePromptsError):
            generate(definition, tmp_path / "invalid_generated.py")


def test_shared_cutover_replay_snapshots_state_and_questions(monkeypatch, caplog):
    data = copy.deepcopy(CORPUS["cutover"])
    now = 0
    calls = []
    monkeypatch.setattr("systemoneprompts.cascade.monotonic_ns", lambda: now)

    async def handle(request):
        nonlocal now
        body = json.loads(request.content)
        question = body["questions"][0] if isinstance(body["questions"], list) else body["questions"]["q0"]
        calls.append((body["state"] if "state" in body else json.loads(body["input"]), question["instructions"]))
        event = data["events"][len(calls) - 1]
        now += event["elapsed_ms"] * 1_000_000
        data["state"]["message"] = "mutated"
        data["questions"]["urgent"]["instructions"] = "changed"
        return httpx2.Response(event["status"], json=event["body"], headers={"Retry-After": "60"})

    inject(monkeypatch, handle)

    async def run():
        async with CascadeClient(CORPUS["definitions"][0]["plan"], environ=ENV) as client:
            return await client.system_one(state=data["state"], questions=data["questions"])

    output = asyncio.run(run())
    call_id = output.pop("call_id")
    UUID(call_id)
    assert output == data["result"]
    assert calls == [(CORPUS["cutover"]["state"], CORPUS["cutover"]["questions"]["urgent"]["instructions"])] * 3
    assert events(caplog) == [{**row, "call_id": call_id} for row in data["logs"]]


OPENAI = shared("openai-decisions")
GEMINI = shared("gemini-decisions")
CLOUDFLARE = shared("cloudflare-decisions")[0]
NATIVE_FIXTURE = {
    "state": {**GEMINI["state"], "escaped": "\ud800"},
    "questions": GEMINI["questions"],
    "response": {**GEMINI["result"], "model": "native-winner"},
    "result": {**GEMINI["result"], "model": "native-winner"},
}


@pytest.mark.parametrize(("name", "path", "auth", "requested", "fixture"), [
    ("typesafe", "/v1/systemone", "Bearer native-test-key", "library-native", NATIVE_FIXTURE),
    ("openrouter", "/api/alpha/decisions", "Bearer router-test-key", "~typesafe/jev-latest", NATIVE_FIXTURE),
    ("openai", "/v1/decisions", "Bearer openai-test-key", "gpt-6-luna", OPENAI[0]),
    ("gemini", "/v1beta/decisions", "gemini-test-key", "gemini-decision-2", GEMINI),
    ("cloudflare", "/client/v4/accounts/test-account/ai/run/@cf/cloudflare/clef", "Bearer clef-test-key", "clef", CLOUDFLARE),
], ids=["native", "router", "openai", "gemini", "clef"])
def test_cascade_provider_codecs(monkeypatch, caplog, name, path, auth, requested, fixture):
    received = []

    async def handle(request):
        received.append(request)
        assert request.url.path == path
        assert request.headers["x-goog-api-key" if name == "gemini" else "Authorization"] == auth
        assert ("Authorization" if name == "gemini" else "x-goog-api-key") not in request.headers
        assert json.loads(request.content) == fixture.get("request", {
            "model": requested, "state": fixture["state"], "questions": fixture["questions"],
        })
        return httpx2.Response(200, json=fixture["response"])

    inject(monkeypatch, handle)

    async def run():
        plan = {"cascade": [{"name": name}, {"name": "openrouter", "model": "backup"}]}
        async with CascadeClient(plan, environ=ENV) as client:
            return await client.system_one(state=fixture["state"], questions=fixture["questions"])

    result = asyncio.run(run())
    UUID(result.pop("call_id"))
    [attempt] = result.pop("attempts")
    assert attempt.pop("elapsed_ms") >= 0
    assert attempt == {
        "index": 1, "outcome": "success", "provider": name, "requested_model": requested,
        "reported_model": fixture["result"]["model"],
    }
    assert result == fixture["result"]
    assert len(received) == 1
    assert not events(caplog)


@pytest.mark.parametrize("case", CORPUS["statuses"], ids=lambda case: str(case["status"]))
def test_cascade_prioritizes_wire_status_without_waiting_for_close(monkeypatch, caplog, case):
    requested = []

    async def run():
        release_close = asyncio.Event()
        closed = asyncio.Event()

        class Stalled(httpx2.AsyncByteStream):
            async def __aiter__(self):
                pytest.fail("non-2xx body was read")
                yield b""

            async def aclose(self):
                await release_close.wait()
                closed.set()

        async def handle(request):
            requested.append(request.url.path)
            if len(requested) > 1:
                return httpx2.Response(200, json=NATIVE)
            return httpx2.Response(case["status"], stream=Stalled(), headers={
                "Retry-After": "60", "Location": "https://never.invalid",
            })

        inject(monkeypatch, handle)
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            try:
                if case["advance"]:
                    assert len((await client.system_one(**REQUEST))["attempts"]) == 2
                else:
                    with pytest.raises(CascadeError, match="terminal"):
                        await client.system_one(**REQUEST)
                assert not closed.is_set()
            finally:
                release_close.set()
        assert closed.is_set()

    asyncio.run(asyncio.wait_for(run(), timeout=2))
    assert len(requested) == 1 + case["advance"]
    [event] = events(caplog)
    assert (event["reason"], event["status"], event["will_advance"]) == (
        "http", case["status"], case["advance"],
    )


def test_cascade_preflights_all_destinations_and_rejects_calls_outside_context(monkeypatch, caplog):
    async def unexpected(request):
        pytest.fail(f"unexpected transport call to {request.url.host}")

    inject(monkeypatch, unexpected)
    with pytest.raises(SystemOnePromptsError, match="missing-credentials: cascade entry 2"):
        CascadeClient(NATIVE_PLAN, environ={**ENV, "OPENROUTER_API_KEY": ""})
    with pytest.raises(SystemOnePromptsError, match="openrouter-base-url") as invalid:
        CascadeClient(NATIVE_PLAN, environ={**ENV, "OPENROUTER_BASE_URL": "https://id:secret@router.invalid"})
    assert "secret" not in str(invalid.value)
    with pytest.raises(SystemOnePromptsError, match="openai-base-url: cascade entry 2") as invalid:
        CascadeClient(
            {"cascade": [{"name": "typesafe"}, {"name": "openai"}]},
            environ={**ENV, "OPENAI_BASE_URL": "https://127.0.0.999/v1"},
            location=lambda index: SourceLocation("route.toml", index + 2, 1),
        )
    assert invalid.value.diagnostic.location == SourceLocation("route.toml", 4, 1)
    assert "127.0.0.999" not in str(invalid.value)
    client = CascadeClient({"cascade": [{"name": "typesafe"}, {"name": "cloudflare"}]}, environ=ENV)

    async def run():
        with pytest.raises(SystemOnePromptsError, match="cascade-context"):
            await client.system_one(**REQUEST)
        async with client:
            with pytest.raises(SystemOnePromptsError, match="cascade-context"):
                async with client:
                    pytest.fail("nested context")
            with pytest.raises(SystemOnePromptsError, match="cloudflare-question-limit: cascade entry 2"):
                await client.system_one(state={}, questions={
                    str(i): REQUEST["questions"]["urgent"] for i in range(65)
                })
            cyclic = []
            cyclic.append(cyclic)
            with pytest.raises(SystemOnePromptsError, match="cascade-state"):
                await client.system_one(state=cyclic, questions=REQUEST["questions"])
            with pytest.raises(SystemOnePromptsError, match="cascade-unsupported"):
                await client.system_one(state="<asset:x>", questions=REQUEST["questions"])
            with pytest.raises(SystemOnePromptsError, match="cascade-conflict"):
                await client.system_one(**REQUEST, model="pin")
            with pytest.raises(SystemOnePromptsError, match="cascade-unsupported"):
                await client.system_one(**REQUEST, headers={})
        with pytest.raises(SystemOnePromptsError, match="cascade-context"):
            await client.system_one(**REQUEST)

    asyncio.run(run())
    assert not events(caplog)


def _corpus_definition(identifier):
    case = next(case for case in CORPUS["definitions"] if case["id"] == identifier)
    return parse_definition(case["toml"] + CORPUS["questions_toml"], filename="route.toml")


def test_preferred_models_match_legacy_plan_literal_and_preflight_location(monkeypatch, caplog):
    preferred = _corpus_definition("models-preferred")
    legacy = parse_definition(
        "[provider]\ntimeout_ms = 1000\ncascade = [{name='typesafe', model='jev-1.16.0'}, "
        "{name='openrouter', model='typesafe/jev-1.16'}, {name='openai', model='gpt-6-luna'}]\n"
        + CORPUS["questions_toml"]
    )
    assert preferred.provider_plan == legacy.provider_plan
    assert preferred.meta == {}
    assert _corpus_definition("models-array-tables").meta == {"name": "ticket-metadata"}

    calls = []

    async def handle(request):
        calls.append(json.loads(request.content)["model"])
        return httpx2.Response(200, json=NATIVE)

    inject(monkeypatch, handle)

    async def run():
        plan = {"timeout_ms": 1000, "models": [{"provider": "typesafe", "model": "jev-1.16.0"}, {"provider": "openrouter"}]}
        async with CascadeClient(plan, environ=ENV) as client:
            return await client.system_one(**REQUEST)

    result = asyncio.run(run())
    assert calls == ["jev-1.16.0"]
    assert [(a["provider"], a["requested_model"], a["outcome"]) for a in result["attempts"]] == [
        ("typesafe", "jev-1.16.0", "success"),
    ]
    for plan in (
        {"models": [{"provider": "openai", "name": "gpt-6-luna", "model": "gpt-6-luna"}]},
        {"models": [{"model": "gpt-6-luna"}]},
        {"models": [{"provider": "openai"}], "cascade": [{"name": "openai"}]},
        {"models": [{"provider": "openai"}], "timeoutMs": 1000},
        {"models": []},
    ):
        with pytest.raises(SystemOnePromptsError) as invalid:
            CascadeClient(plan, environ=ENV)  # type: ignore[arg-type]
        assert invalid.value.diagnostic.code == "cascade-entry"

    routed = parse_definition(
        "[cascade]\ntimeout_ms = 500\n[[cascade.models]]\nprovider = 'typesafe'\n"
        "[[cascade.models]]\nprovider = 'openrouter'\nname = 'typesafe/jev-1.16'\n"
        + CORPUS["questions_toml"],
        filename="route.toml",
    )
    with pytest.raises(SystemOnePromptsError) as missing:
        create_client(routed, env={**ENV, "OPENROUTER_API_KEY": ""})
    diagnostic = missing.value.diagnostic
    assert (diagnostic.code, diagnostic.filename, diagnostic.line) == ("missing-credentials", "route.toml", 5)
    with pytest.raises(SystemOnePromptsError, match="cascade-conflict"):
        create_client(routed, model="pinned", env=ENV)


def test_cascade_closes_all_pools_once_if_context_setup_fails(monkeypatch, caplog):
    pools = []

    class Pool(httpx2.AsyncClient):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            pools.append(self)
            self.closes = 0

        async def __aenter__(self):
            await super().__aenter__()
            if len(pools) == 2:
                raise RuntimeError("transport-secret")
            return self

        async def aclose(self):
            self.closes += 1
            await super().aclose()

    inject(monkeypatch, lambda _: None, Pool)

    async def run():
        with pytest.raises(SystemOnePromptsError, match="provider-client: cascade entry 2") as error:
            async with CascadeClient(NATIVE_PLAN, environ=ENV):
                pytest.fail("partial setup succeeded")
        assert "transport-secret" not in str(error.value)

    asyncio.run(run())
    assert [pool.closes for pool in pools] == [1, 1]
    assert not events(caplog)


@pytest.mark.parametrize(("cause", "reason"), [
    (httpx2.ReadError("network-secret"), "network"),
    (httpx2.ReadTimeout("timeout-secret"), "timeout"),
    (RuntimeError("connection failed transport-secret"), "unexpected"),
])
def test_cascade_network_and_timeout_causes_are_typed(monkeypatch, caplog, cause, reason):
    calls = []

    async def handle(request):
        calls.append(request)
        if len(calls) == 1:
            raise cause
        return httpx2.Response(200, json=NATIVE)

    inject(monkeypatch, handle)

    async def run():
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            if reason == "unexpected":
                with pytest.raises(CascadeError, match="terminal") as error:
                    await client.system_one(**REQUEST)
                assert len(error.value.causes) == 1
                assert "causes" not in vars(error.value)
                assert "transport-secret" not in str(error.value)
            else:
                assert len((await client.system_one(**REQUEST))["attempts"]) == 2

    asyncio.run(run())
    assert len(calls) == (1 if reason == "unexpected" else 2)
    [event] = events(caplog)
    assert event["reason"] == reason
    assert "-secret" not in caplog.text


@pytest.mark.parametrize(("wire", "headers"), [
    ("direct", False),
    ("parser", False),
    ("parser-context", False),
    ("parser", True),
    ("direct", True),
    ("ambiguous", False),
    ("decoding", False),
    ("decoding", True),
    ("unknown", True),
])
def test_cascade_requires_transport_evidence_for_protocol_failures(monkeypatch, caplog, wire, headers):
    calls = []
    error_type = {
        "decoding": httpx2.DecodingError,
        "unknown": RuntimeError,
    }.get(wire, httpx2.RemoteProtocolError)
    error = error_type("wire-secret")
    if wire in ("direct", "parser", "parser-context"):
        core = CoreRemoteProtocolError("wire-secret")
        if wire == "parser":
            core.__cause__ = ParserError("wire-secret")
        elif wire == "parser-context":
            core.__context__ = ParserError("wire-secret")
            core.__suppress_context__ = True
        error.__cause__ = core

    class FailedBody(httpx2.AsyncByteStream):
        async def __aiter__(self):
            raise error
            yield b""

    async def handle(request):
        calls.append(request)
        if len(calls) > 1:
            return httpx2.Response(200, json=NATIVE)
        if headers:
            return httpx2.Response(200, stream=FailedBody())
        raise error

    inject(monkeypatch, handle)
    reason = "unexpected" if wire == "unknown" or (wire == "decoding" and not headers) else "response"
    advance = headers and reason == "response"

    async def run():
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            if advance:
                assert len((await client.system_one(**REQUEST))["attempts"]) == 2
                return
            with pytest.raises(CascadeError, match="terminal"):
                await client.system_one(**REQUEST)

    asyncio.run(run())
    [event] = events(caplog)
    assert event["reason"] == reason and "status" not in event
    assert event["will_advance"] == advance
    assert "wire-secret" not in caplog.text
    assert len(calls) == (2 if advance else 1)


@pytest.mark.parametrize(("wire", "reuse"), [
    pytest.param(b"HTTP/1.1 XXX\r\n\r\n", False, id="malformed-status"),
    pytest.param(b"HTTP/1.1 403 Forbidden\r\nInvalid-Header\r\n\r\n", False, id="malformed-headers"),
    pytest.param(b"HTTP/1.1 403 Forbidden\r\nInvalid-Header\r\n", False, id="truncated-headers"),
    pytest.param(b"HTTP/1.1 403 Forbidden\r\nInvalid-Header\r\n", True, id="truncated-headers-reused"),
    pytest.param(b"", False, id="empty-eof"),
    pytest.param(b"", True, id="empty-eof-reused"),
])
def test_cascade_classifies_httpcore_header_failures(monkeypatch, caplog, wire, reuse):
    original_client = httpx2.AsyncClient
    connections = []
    transports = []
    body = json.dumps(NATIVE).encode()
    success = b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(body) + body

    class BeforeTLS(AsyncMockStream):
        def __init__(self, secured):
            super().__init__([])
            self.secured = secured

        async def start_tls(self, *args, **kwargs):
            return self.secured

    class Backend(AsyncMockBackend):
        async def connect_tcp(self, host, *args, **kwargs):
            connections.append(host)
            return BeforeTLS(await super().connect_tcp(host, *args, **kwargs))

    def make_client(**kwargs):
        transport = httpx2.AsyncHTTPTransport(trust_env=False)
        primary = [success, wire] if reuse else [wire]
        transport._pool._network_backend = Backend([success] if transports else primary)
        transports.append(transport)
        return original_client(transport=transport, trust_env=False, **kwargs)

    monkeypatch.setattr(cascade_module.httpx2, "AsyncClient", make_client)

    async def run():
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            if reuse:
                assert len((await client.system_one(**REQUEST))["attempts"]) == 1
            if wire:
                with pytest.raises(CascadeError, match="terminal"):
                    await client.system_one(**REQUEST)
            else:
                assert len((await client.system_one(**REQUEST))["attempts"]) == 2

    asyncio.run(run())
    [event] = events(caplog)
    assert event["reason"] == ("response" if wire else "network")
    assert "status" not in event
    assert len(connections) == (1 if wire else 2)


@pytest.mark.skipif(not hasattr(signal, "setitimer"), reason="requires interval timers")
def test_cascade_cyclic_unknown_cause_is_terminal(monkeypatch):
    calls = []

    async def handle(request):
        calls.append(request)
        cause = RuntimeError("unknown transport failure")
        raise cause from cause

    def time_limit(*_args):
        pytest.fail("cascade stalled while classifying a cyclic cause")

    inject(monkeypatch, handle)

    async def run():
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            with pytest.raises(CascadeError) as failure:
                await client.system_one(**REQUEST)
            assert failure.value.reason == "terminal"
            [attempt] = failure.value.attempts
            assert attempt["reason"] == "unexpected"

    # An asyncio timeout cannot interrupt synchronous cause traversal.
    previous = signal.signal(signal.SIGALRM, time_limit)
    try:
        signal.setitimer(signal.ITIMER_REAL, 5)
        asyncio.run(run())
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
    assert len(calls) == 1


@pytest.mark.parametrize(("elapsed_ms", "status", "reason", "sends"), [
    (1000, 200, "exhausted", 3), (3000, 200, "budget", 1), (1000, 403, "terminal", 1),
])
def test_cascade_exact_budget_and_header_priority(monkeypatch, caplog, elapsed_ms, status, reason, sends):
    now = 0
    calls = 0
    monkeypatch.setattr("systemoneprompts.cascade.monotonic_ns", lambda: now)

    async def handle(_):
        nonlocal now, calls
        now += elapsed_ms * 1_000_000
        calls += 1
        return httpx2.Response(status, json=NATIVE)

    inject(monkeypatch, handle)

    async def run():
        async with CascadeClient({
            "cascade": [*NATIVE_PLAN["cascade"], {"name": "typesafe", "model": "third"}],
            "timeout_ms": 1000,
        }, environ=ENV) as client:
            with pytest.raises(CascadeError, match=reason) as failure:
                await client.system_one(**REQUEST)
            assert len(failure.value.attempts) == len(failure.value.causes) == sends

    asyncio.run(run())
    assert calls == sends
    assert now == (1000 if reason == "terminal" else 3000) * 1_000_000
    assert events(caplog)[-1]["reason"] == ("http" if status == 403 else "timeout")


def test_cascade_budget_expires_after_invalid_2xx(monkeypatch, caplog):
    now = 0
    calls = []
    monkeypatch.setattr(cascade_module, "monotonic_ns", lambda: now)

    async def handle(request):
        calls.append(request)
        return httpx2.Response(200, json={**NATIVE, "answers": {}})

    logger = logging.getLogger(LOGGER)
    log = logger.error

    def expire_after_logging(line):
        nonlocal now
        log(line)
        now = 2_000_000_000

    monkeypatch.setattr(logger, "error", expire_after_logging)
    inject(monkeypatch, handle)

    async def run():
        async with CascadeClient({**NATIVE_PLAN, "timeout_ms": 1000}, environ=ENV) as client:
            with pytest.raises(CascadeError, match="budget") as error:
                await client.system_one(**REQUEST)
            assert len(error.value.causes) == len(error.value.attempts) == 1
            assert error.value.attempts[0]["reason"] == "response"

    asyncio.run(run())
    assert len(calls) == 1
    [event] = events(caplog)
    assert event["reason"] == "response" and event["will_advance"] is True


@pytest.mark.parametrize("late_error", [False, True])
def test_cascade_cancellation_preserves_other_calls_and_observes_late_work(monkeypatch, caplog, late_error):
    calls = []

    async def run():
        sent = asyncio.Event()
        aborted = asyncio.Event()
        release = asyncio.Event()

        async def handle(request):
            state = json.loads(request.content)["state"]
            calls.append((state, request.url.path))
            if state == "hold":
                sent.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    aborted.set()
                    await release.wait()
                    if late_error:
                        raise RuntimeError("late-secret") from None
            return httpx2.Response(200, json=NATIVE)

        inject(monkeypatch, handle)
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            before = asyncio.create_task(client.system_one(**REQUEST))
            before.cancel("before")
            with pytest.raises(asyncio.CancelledError, match="before"):
                await before
            assert not calls
            pending = asyncio.create_task(client.system_one(state="hold", questions=REQUEST["questions"]))
            try:
                await sent.wait()
                concurrent = asyncio.create_task(client.system_one(**REQUEST))
                pending.cancel("during")
                with pytest.raises(asyncio.CancelledError, match="during"):
                    await pending
                await aborted.wait()
                assert (await concurrent)["model"] == NATIVE["model"]
            finally:
                release.set()
            assert (await client.system_one(**REQUEST))["model"] == NATIVE["model"]

    asyncio.run(asyncio.wait_for(run(), timeout=2))
    assert len(calls) == 3
    assert not events(caplog)


@pytest.mark.parametrize("stage", ["log", "queued", "before_send"])
@pytest.mark.parametrize("status", [503, 200])
def test_cascade_honors_cancellation_queued_between_entries(monkeypatch, stage, status):
    calls = []

    async def handle(request):
        calls.append(request)
        return httpx2.Response(status, json={})

    inject(monkeypatch, handle)

    async def run():
        parent = asyncio.current_task()
        loop = asyncio.get_running_loop()

        def log(*_args, **_kwargs):
            if stage == "log":
                parent.cancel("between")
            else:
                # Queue cancellation just before the backup task gets its first loop turn.
                loop.call_soon(loop.call_soon, parent.cancel, "between")

        if stage == "before_send":
            before_send = cascade_module._before_send

            async def cancel_before_send(request):
                if request.url.host == "router.invalid":
                    parent.cancel("between")
                await before_send(request)

            monkeypatch.setattr(cascade_module, "_before_send", cancel_before_send)
        else:
            monkeypatch.setattr(logging.getLogger(LOGGER), "error", log)
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            with pytest.raises(asyncio.CancelledError, match="between"):
                await client.system_one(**REQUEST)

    asyncio.run(run())
    assert len(calls) == 1


@pytest.mark.parametrize(("settings", "code"), [
    ({"model": "other-pin"}, "cascade-conflict"),
    ({"assets": {}}, "cascade-unsupported"),
])
def test_cascade_eval_preflights_explicit_options(monkeypatch, caplog, settings, code):
    async def unexpected(_request):
        pytest.fail("invalid eval options reached the transport")

    inject(monkeypatch, unexpected)

    async def run():
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            with pytest.raises(SystemOnePromptsError) as failure:
                await execute_eval(
                    parse_definition(ROUTE), [{"state": REQUEST["state"]}], client,
                    **{"model": None, **settings},
                )
            assert code in " ".join(getattr(failure.value, "messages", [str(failure.value)]))

    asyncio.run(run())
    assert not events(caplog)


def test_cascade_batch_taxonomy_and_factor_error_use_only_the_winner(monkeypatch, caplog):
    calls = []

    async def handle(request):
        body = json.loads(request.content)
        calls.append(body)
        if body["state"] == "retry" and body["model"] == "library-native":
            return httpx2.Response(408)
        if "step" in body["questions"]:
            return httpx2.Response(200, json={**NATIVE, "answers": {"step": {
                "type": "choice", "choice": "a", "confidence": 0.75,
                "probabilities": {"a": 0.75, "b": 0.25},
            }}})
        return httpx2.Response(200, json={**NATIVE, "model": "model/secret [unsafe]"})

    inject(monkeypatch, handle)

    async def run():
        async with CascadeClient(NATIVE_PLAN, environ=ENV) as client:
            results = await run_many(client, questions=REQUEST["questions"], states=["retry", "ok"])
            assert [len(result["attempts"]) for result in results] == [2, 1]
            assert len({result["call_id"] for result in results}) == 2
            assert results[0]["attempts"][-1]["reported_model"] == "[redacted]"

            def callback(*_args):
                raise RuntimeError("callback")

            with pytest.raises(RuntimeError, match="callback"):
                await run_many(client, questions=REQUEST["questions"], states=["ok"], on_result=callback)
            assert await walk_taxonomy(client, state=None, tree={"a": "A", "b": "B"}) == [
                {"path": ["a"], "probability": 0.75}
            ]
            definition = parse_definition(ROUTE)

            def factor_failure(*_args):
                raise RuntimeError("factor-secret")

            monkeypatch.setattr("systemoneprompts.evaluation.create_factor_evaluator", lambda *_: factor_failure)
            report = await execute_eval(definition, [{"state": REQUEST["state"]}], client, model=None)
            assert report["errors"] == 1
            [case] = report["cascade_cases"]
            assert (case["winner_index"], case["error"]) == (1, "factor")
            assert report["_stderr"] == ["case 1: factor evaluation failed"]

    asyncio.run(run())
    assert len(calls) == 6
    [event] = events(caplog)
    assert event["reason"] == "http" and event["status"] == 408


def test_python_cascade_cli_logging_restores_existing_handlers(monkeypatch, capsys):
    inject(monkeypatch, lambda _: httpx2.Response(401, content=b"raw-body-secret"))
    logger = logging.getLogger(LOGGER)
    previous = logger.handlers, logger.filters, logger.level, logger.propagate, logger.disabled

    async def run():
        async with _live_client(CascadeClient(NATIVE_PLAN, environ=ENV)) as client:
            with pytest.raises(CascadeError, match="terminal"):
                await client.system_one(**REQUEST)

    asyncio.run(run())
    assert (logger.handlers, logger.filters, logger.level, logger.propagate, logger.disabled) == previous
    [line] = capsys.readouterr().err.splitlines()
    assert json.loads(line)["status"] == 401
    assert "raw-body-secret" not in line


@pytest.mark.parametrize("case", CORPUS["responses"]["cases"], ids=lambda case: case["id"])
def test_cascade_2xx_responses(monkeypatch, caplog, case):
    request = CORPUS["responses"]["request"]
    winner = CORPUS["responses"]["winner"]
    calls = []

    async def handle(req):
        calls.append(json.loads(req.content))
        return httpx2.Response(
            200, json=case["body"] if len(calls) == 1 else winner,
            headers={"x-request-id": "request-secret", "x-typesafe-request-id": "request-secret"},
        )

    inject(monkeypatch, handle)
    outcome = case["outcome"]

    async def run():
        plan = {"models": [
            {key: case[key] for key in ("provider", "model") if key in case},
            {"provider": "openrouter", "model": winner["model"]},
            {"provider": "typesafe", "model": "third"},
        ]}
        async with CascadeClient(plan, environ=ENV) as client:
            if outcome == "success":
                result = await client.system_one(**request)
                assert {key: result[key] for key in winner} == {key: case["body"][key] for key in winner}
                [attempt] = result["attempts"]
                assert attempt["outcome"] == "success"
            elif outcome == "advance":
                result = await client.system_one(**request)
                assert {key: result[key] for key in winner} == winner
                first, second = result["attempts"]
                assert first["outcome"] == "failed" and first["reason"] == case["reason"]
                assert first["provider"] == case["provider"]
                assert second["outcome"] == "success" and second["requested_model"] == winner["model"]
                if "model" in case:
                    assert calls[0] == {**request, "model": case["model"]}
                assert calls[1] == {**request, "model": winner["model"]}
            else:
                with pytest.raises(CascadeError, match="terminal") as error:
                    await client.system_one(**request)
                [attempt], (cause,) = error.value.attempts, error.value.causes
                assert attempt["outcome"] == "failed" and attempt["reason"] == case["reason"]
                assert cause.body == case["body"] and cause.request_id == "request-secret"

    asyncio.run(run())
    advance = outcome == "advance"
    assert len(calls) == (2 if advance else 1)
    if outcome == "success":
        assert not events(caplog)
        return
    [event] = events(caplog)
    assert event["reason"] == case["reason"] and event["will_advance"] == advance
    assert "status" not in event
    assert "-secret" not in caplog.text


@pytest.mark.parametrize(("provider", "fixture", "invalid"), [
    pytest.param("typesafe", NATIVE_FIXTURE, "NaN", id="native-nan"),
    pytest.param("openrouter", NATIVE_FIXTURE, "Infinity", id="router-infinity"),
    pytest.param("openai", OPENAI[0], "-Infinity", id="openai-negative-infinity"),
    pytest.param("gemini", GEMINI, "NaN", id="gemini-nan"),
    pytest.param("cloudflare", CLOUDFLARE, "Infinity", id="cloudflare-infinity"),
    pytest.param("openai", OPENAI[0], "probability", id="openai-huge-probability"),
    pytest.param("openai", OPENAI[0], "score", id="openai-huge-score"),
])
def test_cascade_recovers_from_invalid_wire_values(monkeypatch, caplog, provider, fixture, invalid):
    body = copy.deepcopy(fixture["response"])
    if invalid in ("probability", "score"):
        answer = next(answer for answer in body["answers"] if invalid in answer)
        answer[invalid] = 10**400
    else:
        body["extra"] = float(invalid)
    # Build raw bytes because the HTTP client's JSON encoder rejects non-JSON constants.
    wire = json.dumps(body).encode()
    winner = {**fixture["result"], "model": "backup-winner"}
    calls = []

    async def handle(request):
        calls.append(request)
        if len(calls) == 1:
            return httpx2.Response(200, content=wire)
        return httpx2.Response(200, json=winner)

    inject(monkeypatch, handle)

    async def run():
        plan = {"models": [{"provider": provider}, {"provider": "openrouter", "model": "backup"}]}
        async with CascadeClient(plan, environ=ENV) as client:
            return await client.system_one(state=fixture["state"], questions=fixture["questions"])

    result = asyncio.run(run())
    first, second = result["attempts"]
    assert first["provider"] == provider and first["reason"] == "response"
    assert second["outcome"] == "success" and second["requested_model"] == "backup"
    assert {key: result[key] for key in winner} == winner
    assert len(calls) == 2
    [event] = events(caplog)
    assert event["reason"] == "response" and event["will_advance"] is True


@pytest.mark.parametrize(("provider", "body", "source", "reason"), [
    ("cloudflare", {"success": False, "errors": ["body-secret"]}, REQUEST, "response"),
    ("gemini", {"prompt_feedback": {"block_reason": "body-secret"}}, REQUEST, "refusal"),
    ("openai", next(case["response"] for case in OPENAI if case["name"] == "refusal"), OPENAI[0], "refusal"),
    ("openrouter", {**NATIVE, "answers": {}}, REQUEST, "response"),
    *[
        (
            "openrouter",
            {**NATIVE_FIXTURE["response"], "answers": {
                **GEMINI["result"]["answers"],
                "severity / 10": {**GEMINI["result"]["answers"]["severity / 10"], **patch},
            }},
            GEMINI,
            "response",
        )
        for patch in ({"score": "0.7"}, {"legend": {"0": "changed", "1": {"impact": "High"}}})
    ],
], ids=["clef-envelope", "gemini-block", "openai-refusal", "missing-answer", "string-score", "changed-legend"])
def test_cascade_response_errors_keep_earlier_attempts(monkeypatch, caplog, provider, body, source, reason):
    calls = []
    terminal = provider == "cloudflare" or reason == "refusal"

    async def handle(request):
        calls.append(request)
        if len(calls) == 1:
            return httpx2.Response(503, content=b"body-secret")
        return httpx2.Response(200, json=body)

    inject(monkeypatch, handle)

    async def run():
        plan = {"cascade": [
            {"name": "typesafe", "model": "unsupported ID body-secret"},
            {"name": provider},
            {"name": "openrouter"},
        ]}
        async with CascadeClient(plan, environ=ENV) as client:
            with pytest.raises(CascadeError, match="terminal" if terminal else "exhausted") as error:
                await client.system_one(state=source["state"], questions=source["questions"])
            assert len(error.value.causes) == len(error.value.attempts) == (2 if terminal else 3)
            first, *rest = error.value.attempts
            assert first["requested_model"] == "[redacted]" and first["status"] == 503
            assert all(row["reason"] == reason and "status" not in row for row in rest)

    asyncio.run(run())
    assert len(calls) == (2 if terminal else 3)
    assert events(caplog)[-1]["will_advance"] is False
    assert "body-secret" not in caplog.text


def test_cascade_cli_run_eval_validation_and_offline_answers(tmp_path):
    calls = []

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, body["model"], self.headers.get("Authorization")))
            message = body["state"]["message"]
            if message == "exhaust" or (message == "recover" and body["model"] == "cli-native"):
                status, payload = 429, b"upstream-secret"
            else:
                status, payload = 200, json.dumps(NATIVE).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Retry-After", "60")
            self.end_headers()
            self.wfile.write(payload)

    def lines(result):
        return [json.loads(line) for line in result.stderr.splitlines() if line.startswith("{")]

    (tmp_path / "route.toml").write_text(ROUTE)
    (tmp_path / "answers.json").write_text(json.dumps(NATIVE["answers"]))
    offline = run_cli(["run", "route.toml", "--answers", "answers.json"],
                      cwd=tmp_path, stdin='{"message":"offline"}')
    assert offline.returncode == 0, offline.stderr
    assert json.loads(offline.stdout) == {"answers": NATIVE["answers"], "factors": {"escalate": False}}

    with ThreadingHTTPServer(("127.0.0.1", 0), Endpoint) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}"
            env = {**ENV, "TYPESAFE_BASE_URL": base, "OPENROUTER_BASE_URL": base + "/alpha"}

            def cli(*args):
                return run_cli(args, cwd=tmp_path, env=env, stdin='{"message":"recover"}')

            for args, code in [
                (["--provider", "typesafe"], "cascade-conflict"),
                (["--model", "pinned"], "cascade-conflict"),
                (["--base-url", "http://unused.invalid"], "cascade-conflict"),
                (["--cache"], "cascade-unsupported"),
                (["--cache-root", "unused"], "cascade-unsupported"),
                (["--experimental-images"], "cascade-unsupported"),
                (["--assets", "nonexistent.json"], "cascade-unsupported"),
            ]:
                rejected = cli("run", "route.toml", *args)
                assert rejected.returncode == 1 and code in rejected.stderr, rejected
                assert not lines(rejected)

            args = ("eval", "route.toml", "--cases", "cases.jsonl")
            cases = tmp_path / "cases.jsonl"

            def case_for(message):
                return json.dumps({
                    "state": {"message": message}, "labels": {"urgent": False},
                    "factors": {"escalate": False},
                })

            cases.write_text(case_for("first") + "\n" + case_for("<asset:late>"))
            bad = cli(*args)
            assert bad.returncode == 1 and "cascade-unsupported" in bad.stderr, bad
            assert not calls and not lines(bad)

            execution = cli("run", "route.toml", "--json")
            assert execution.returncode == 0, execution.stderr
            output = json.loads(execution.stdout)
            assert output["answers"] == NATIVE["answers"]
            assert output["usage"] == NATIVE["usage"]
            assert output["factors"] == {"escalate": False}
            assert len(output["attempts"]) == 2
            [attempt] = lines(execution)
            assert (attempt["call_id"], attempt["status"], attempt["will_advance"]) == (
                output["call_id"], 429, True,
            )
            assert calls == [
                ("/v1/systemone", "cli-native", "Bearer native-test-key"),
                ("/alpha/decisions", "backup", "Bearer router-test-key"),
            ]

            cases.write_text("\n".join(map(case_for, ["first", "recover", "exhaust"])))
            evaluation = cli(*args)
            assert evaluation.returncode == 1, evaluation
            report = json.loads(evaluation.stdout)
            assert report["model"] == "cascade" and report["errors"] == 1
            assert report["questions"]["urgent"]["correct"] == 2
            assert [(row["case_index"], row["winner_index"], row["error"]) for row in report["cascade_cases"]] == [
                (1, 1, None), (2, 2, None), (3, None, "exhausted"),
            ]
            assert len({row["call_id"] for row in report["cascade_cases"]}) == 3
            assert len(lines(evaluation)) == 3
            assert "upstream-secret" not in execution.stderr + evaluation.stderr
        finally:
            server.shutdown()
            thread.join()
