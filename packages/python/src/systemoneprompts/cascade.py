"""Ordered System One fallback over the existing async provider clients."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import os
import re
from collections.abc import Callable, Mapping
from contextlib import AsyncExitStack
from contextvars import ContextVar
from dataclasses import dataclass
from functools import partial
from time import monotonic_ns
from typing import Any, Literal, NotRequired, TypedDict
from urllib.parse import urlsplit
from uuid import uuid4

import httpx2
from httpcore2 import AsyncNetworkStream
from httpcore2 import RemoteProtocolError as CoreRemoteProtocolError

from .assets import asset_references
from .cascade_plan import (
    CascadeEntry,
    CascadeModels,
    CascadePlan,
    CascadeProvider,
    read_cascade_plan,
)
from .client import DEFAULT_BASE_URL, TypeSafeClient, TypeSafeClientError
from .cloudflare_decisions import CloudflareDecisionsClient
from .cloudflare_decisions_codec import _model as clef_model
from .cloudflare_decisions_codec import _normalize_base_url as clef_base_url
from .decisions_codec import DecisionsError, _cascade_response_issue, validate_result
from .diagnostics import Diagnostic, SourceLocation, SystemOnePromptsError, diagnostic
from .gemini_decisions import GEMINI_MODEL, GeminiDecisionsClient, gemini_base_url
from .json_values import is_json_value, js_json_dumps
from .locate import EMPTY_INDEX
from .model import resolve_model
from .openai_decisions import OpenAIDecisionsClient, OpenAIDecisionsError
from .openai_decisions import _encode as encode_openai
from .openai_decisions import _normalize_base_url as openai_base_url
from .openrouter import openrouter_base_url
from .questions import validate_questions

CascadeErrorReason = Literal["terminal", "exhausted", "budget"]
FailureReason = Literal["http", "timeout", "network", "refusal", "response", "unexpected"]


class CascadeAttempt(TypedDict):
    index: int
    provider: CascadeProvider
    requested_model: str
    elapsed_ms: int
    outcome: Literal["failed", "success"]
    reported_model: NotRequired[str]
    reason: NotRequired[FailureReason]
    status: NotRequired[int]


class CascadeResult(TypedDict):
    model: str
    answers: dict[str, Any]
    usage: dict[str, int]
    call_id: str
    attempts: list[CascadeAttempt]


class CascadeError(Exception):
    """A failed logical call. The underlying exceptions are available for inspection."""

    __slots__ = ("__causes",)

    def __init__(
        self,
        call_id: str,
        attempts: list[CascadeAttempt],
        reason: CascadeErrorReason,
        causes: list[Exception],
    ) -> None:
        super().__init__(f"cascade failed ({reason}), call {call_id}")
        self.call_id = call_id
        self.attempts = attempts
        self.reason = reason
        self.__causes = tuple(causes)

    @property
    def causes(self) -> tuple[Exception, ...]:
        return self.__causes


class _WireStatus(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"HTTP {status}")
        self.status = status


class _NativeResponseError(DecisionsError):
    provider = "native"


class _NativeClient(TypeSafeClient):
    def _request_kwargs(
        self, payload: Mapping[str, Any], timeout: Any, headers: Mapping[str, str] | None,
    ) -> dict[str, Any]:
        # Use the shared portable JSON encoding for values such as escaped surrogates.
        kwargs = super()._request_kwargs(payload, timeout, headers)
        kwargs["content"] = js_json_dumps(kwargs.pop("json")).encode("utf-8")
        return kwargs

    def _finalize(self, raw: Any, payload: Mapping[str, Any] | None = None) -> dict[str, Any]:
        # Validate the wire values before the scalar client's coercive Pydantic parsing.
        assert payload is not None
        if _cascade_response_issue(raw, self.provider):
            raise _NativeResponseError(
                "Invalid Decisions response", kind="response", body=raw,
                request_id=_active_attempt.get().native_request_id,
            )
        return validate_result(raw, payload["questions"], _NativeResponseError)


@dataclass(frozen=True, slots=True)
class _Target:
    provider: CascadeProvider
    model: str
    build: Callable[..., Any]
    encode: Callable[..., Any] | None = None


@dataclass(slots=True)
class _Attempt:
    deadline: int
    header: asyncio.Future[_WireStatus]
    caller: asyncio.Task[Any]
    initial_cancellations: int
    received_2xx: bool = False
    reading_headers: bool = False
    header_bytes_seen: bool = False
    empty_eof: bool = False
    native_request_id: str | None = None

    def check_cancellation(self) -> None:
        if self.caller.cancelling() > self.initial_cancellations:
            # The caller's own await delivers its original cancellation.
            raise asyncio.CancelledError


_active_attempt: ContextVar[_Attempt] = ContextVar("cascade_attempt")
_logger = logging.getLogger(__name__)
_keys = {
    "typesafe": "TYPESAFE_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "openai": "OPENAI_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "cloudflare": "CLOUDFLARE_API_TOKEN",
}


def safe_model_id(model: str) -> str:
    return model if re.fullmatch(r"[A-Za-z0-9_@~./+-]{1,128}", model) else "[redacted]"


def _preflight_error(code: str, message: str, location: SourceLocation | None = None) -> SystemOnePromptsError:
    return SystemOnePromptsError(diagnostic("error", code, f"{code}: {message}", location))


def _target(
    entry: CascadeEntry,
    env: Mapping[str, str | None],
    index: int,
    type_safe_default_model: str | None,
    location: SourceLocation | None,
) -> _Target:
    provider = entry["name"]
    prefix = f"cascade entry {index} ({provider})"
    key_name = _keys[provider]
    key = (env.get(key_name) or "").strip()
    if not key and provider == "gemini":
        key = (env.get("GOOGLE_API_KEY") or "").strip()
    if not key:
        key_hint = " or GOOGLE_API_KEY" if provider == "gemini" else ""
        raise _preflight_error("missing-credentials", f"{prefix} requires {key_name}{key_hint}", location)
    if re.search(r"[^\x21-\x7e]", key):
        raise _preflight_error("provider-client", f"{prefix} has an invalid credential", location)

    model = entry.get("model")
    encode = None
    builder: Callable[..., Any]
    constructor_base = None
    options: dict[str, Any] = {"api_key": key, "max_retries": 0}
    try:
        if provider == "cloudflare":
            account = (env.get("CLOUDFLARE_ACCOUNT_ID") or "").strip()
            if not account:
                raise _preflight_error("missing-account", f"{prefix} requires CLOUDFLARE_ACCOUNT_ID", location)
            model = clef_model("clef" if model is None else model)
            base = clef_base_url(account_id=account)
            options["account_id"] = account
            builder = CloudflareDecisionsClient
            encode = CloudflareDecisionsClient._encode
        elif provider == "openai":
            model = model or "gpt-6-luna"
            constructor_base = env.get("OPENAI_BASE_URL") or "https://api.openai.com/v1"
            base = openai_base_url(constructor_base)
            builder = OpenAIDecisionsClient
            encode = encode_openai
        elif provider == "gemini":
            model = model or GEMINI_MODEL
            base = gemini_base_url(environ=env)
            constructor_base = env.get("GEMINI_BASE_URL")
            builder = GeminiDecisionsClient
            encode = GeminiDecisionsClient._encode
        else:
            options["provider"] = provider
            if provider == "openrouter":
                model = model or "~typesafe/jev-latest"
                constructor_base = (env.get("OPENROUTER_BASE_URL") or "").strip() or "https://openrouter.ai/api/alpha"
                base = openrouter_base_url(constructor_base)
            else:
                model = resolve_model(env.get("TYPESAFE_DEFAULT_MODEL"), type_safe_default_model, model)
                base = ((env.get("TYPESAFE_BASE_URL") or "").strip() or DEFAULT_BASE_URL).rstrip("/")
            builder = _NativeClient
        parsed = urlsplit(base)
        if (
            not re.match(r"https?://", base, re.IGNORECASE)
            or re.search(r"[?#\\\s]", base)
            or not parsed.hostname or parsed.username is not None or parsed.password is not None
        ):
            raise ValueError("invalid URL")
        _ = parsed.port
        httpx2.URL(base)
        # Keep constructors from consulting other routes or later environment changes.
        build = partial(builder, **options, model=model, base_url=constructor_base or base, environ={})
    except (DecisionsError, OpenAIDecisionsError) as error:
        code = error.diagnostic.code
        problem = "has an invalid HTTP(S) endpoint" if code.endswith("-base-url") else "has invalid provider settings"
        raise _preflight_error(code, f"{prefix} {problem}", location) from None
    except (ValueError, httpx2.InvalidURL):
        raise _preflight_error(f"{provider}-base-url", f"{prefix} has an invalid HTTP(S) endpoint", location) from None
    except SystemOnePromptsError as error:
        if error.diagnostic.code == "base-url":
            raise _preflight_error(f"{provider}-base-url", f"{prefix} has an invalid HTTP(S) endpoint", location) from None
        raise
    return _Target(provider, model, build, encode)


async def _before_send(request: httpx2.Request) -> None:
    attempt = _active_attempt.get()
    attempt.check_cancellation()
    remaining = attempt.deadline - monotonic_ns()
    if remaining <= 0:
        raise TimeoutError("cascade attempt timed out")
    # Encode and request setup consumed some of the original transport timeout.
    request.extensions["timeout"] = dict.fromkeys(("connect", "read", "write", "pool"), remaining / 1_000_000_000)
    request.extensions["trace"] = _observe_httpcore


async def _observe_httpcore(event: str, info: dict[str, Any]) -> None:
    if event == "http11.receive_response_headers.started":
        # Ignore proxy CONNECT headers and other connection setup traffic.
        _active_attempt.get().reading_headers = info["request"].method == b"POST"
    elif event in ("http11.receive_response_headers.complete", "http11.receive_response_headers.failed"):
        _active_attempt.get().reading_headers = False
    elif event.endswith((".connect_tcp.complete", ".connect_unix_socket.complete", ".start_tls.complete")):
        stream = info.get("return_value")
        if isinstance(stream, AsyncNetworkStream):
            _observe_stream(stream)


def _observe_stream(stream: AsyncNetworkStream) -> None:
    read = stream.read
    if getattr(read, "_cascade_observed", False):
        return

    async def observed_read(max_bytes: int, timeout: float | None = None) -> bytes:
        data = await read(max_bytes, timeout)
        # A pooled stream may be serving a different attempt from the one that opened it.
        attempt = _active_attempt.get(None)
        if attempt is not None and attempt.reading_headers:
            if data:
                attempt.header_bytes_seen = True
            else:
                attempt.empty_eof = True
        return data

    observed_read._cascade_observed = True  # type: ignore[attr-defined]
    try:
        stream.read = observed_read  # type: ignore[method-assign]
    except (AttributeError, TypeError):
        # Without a read observer, an ambiguous protocol error stays terminal.
        pass


async def _response_headers(response: httpx2.Response) -> None:
    attempt = _active_attempt.get()
    if response.is_success:
        attempt.received_2xx = True
        attempt.native_request_id = response.headers.get("x-typesafe-request-id")
        return
    status = _WireStatus(response.status_code)
    if not attempt.header.done():
        attempt.header.set_result(status)
    # HTTPX closes the response stream when a response hook raises.
    raise status


def _classify(
    error: Exception, provider: CascadeProvider, observed: _Attempt,
) -> tuple[FailureReason, int | None, bool]:
    if isinstance(error, _WireStatus):
        return "http", error.status, error.status in (408, 429) or 500 <= error.status < 600
    if isinstance(error, (OpenAIDecisionsError, DecisionsError)):
        if error.kind == "refusal":
            return "refusal", None, False
        if error.kind in ("response", "http"):
            # Validation can fail before the adapter encounters an explicit refusal or error.
            issue = _cascade_response_issue(error.body, provider) if observed.received_2xx else None
            if issue == "refusal":
                return "refusal", None, False
            # Adapter HTTP errors on 2xx are failure envelopes. _WireStatus handles actual HTTP status.
            return "response", None, observed.received_2xx and error.kind == "response" and issue != "error"
    if isinstance(error, TypeSafeClientError) and error.diagnostic.code == "provider-response":
        return "response", None, observed.received_2xx
    cause: BaseException | None = error
    seen: set[int] = set()
    while cause is not None and id(cause) not in seen:
        seen.add(id(cause))
        if isinstance(cause, (TimeoutError, httpx2.TimeoutException)):
            return "timeout", None, True
        if isinstance(cause, httpx2.DecodingError) and observed.received_2xx:
            return "response", None, True
        if isinstance(cause, httpx2.RemoteProtocolError):
            core = cause.__cause__
            # HTTPcore raises pre-header EOF directly. A parser failure can survive as suppressed context.
            if (
                observed.empty_eof
                and not observed.header_bytes_seen
                and not observed.received_2xx
                and isinstance(core, CoreRemoteProtocolError)
                and (cause.__context__ is None or cause.__context__ is core)
                and core.__cause__ is None
                and core.__context__ is None
            ):
                return "network", None, True
            return "response", None, observed.received_2xx
        if isinstance(cause, (ConnectionError, httpx2.NetworkError)):
            if observed.received_2xx or observed.header_bytes_seen:
                return "response", None, observed.received_2xx
            return "network", None, True
        cause = cause.__cause__
    return "unexpected", None, False


def _portable_answers(answers: dict[str, dict[str, Any]]) -> dict[str, Any]:
    fields = {
        "noul": ("type", "noul"),
        "choice": ("type", "choice", "confidence", "probabilities"),
        "score": ("type", "score", "confidence", "legend", "probabilities"),
    }
    portable = {}
    for identifier, answer in answers.items():
        allowed = fields[answer["type"]]
        if answer["type"] == "noul" and "confidence" in answer:
            allowed += ("confidence",)
        portable[identifier] = {field: answer[field] for field in allowed}
    return portable


class CascadeClient:
    """A reusable async context that owns one HTTP pool per plan entry.

    Accepts a literal such as
    `{"models": [{"provider": "typesafe", "model": "jev-1.16.0"}], "timeout_ms": 1000}`
    or a generated `provider_plan`.
    """

    def __init__(
        self,
        plan: CascadeModels | CascadePlan,
        *,
        environ: Mapping[str, str | None] | None = None,
        type_safe_default_model: str | None = None,
        location: Callable[[int], SourceLocation] | None = None,
        question_location: SourceLocation | None = None,
    ) -> None:
        checked = read_cascade_plan(plan)
        if isinstance(checked, Diagnostic):
            raise SystemOnePromptsError(checked)
        self._timeout_ms, entries = checked
        self._timeout_ns = self._timeout_ms * 1_000_000
        env = os.environ if environ is None else environ
        self._targets = [
            _target(entry, env, index, type_safe_default_model, location(index) if location else None)
            for index, entry in enumerate(entries, 1)
        ]
        self._location = location
        self._question_location = question_location
        self._stack: AsyncExitStack | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._clients: list[Any] = []
        self._pending: set[asyncio.Task[Any]] = set()

    async def __aenter__(self) -> CascadeClient:
        if self._stack is not None:
            raise _preflight_error("cascade-context", "cascade client context is already open")
        self._stack = stack = AsyncExitStack()
        try:
            clients = []
            for index, target in enumerate(self._targets, 1):
                try:
                    http = httpx2.AsyncClient(
                        follow_redirects=False,
                        event_hooks={"request": [_before_send], "response": [_response_headers]},
                    )
                    stack.push_async_callback(http.aclose)
                    await http.__aenter__()
                    client = target.build(http_client=http)
                    if target.provider not in ("typesafe", "openrouter"):
                        client._check_cascade_response = True
                    clients.append(client)
                except Exception:
                    raise _preflight_error(
                        "provider-client",
                        f"cascade entry {index} ({target.provider}) could not set up its async transport",
                        self._location(index) if self._location else None,
                    ) from None
        except BaseException:
            try:
                await stack.aclose()
            finally:
                self._stack = None
            raise
        self._loop = asyncio.get_running_loop()
        self._clients = clients
        return self

    async def __aexit__(self, *exc: Any) -> None:
        stack = self._stack
        assert stack is not None
        self._loop = None
        self._clients = []
        try:
            if self._pending:
                await asyncio.gather(*self._pending, return_exceptions=True)
        finally:
            try:
                await stack.aclose()
            finally:
                self._stack = None

    def preflight(
        self,
        *,
        state: Any,
        questions: Mapping[str, Any],
        assets: Mapping[str, Any] | None = None,
        model: str | None = None,
        timeout: float | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> tuple[Any, dict[str, Any]]:
        """Snapshot and check the input against every destination without sending it."""
        if model is not None or timeout is not None:
            raise _preflight_error("cascade-conflict", "cascade cannot be combined with a per-call model or timeout")
        if headers is not None:
            raise _preflight_error("cascade-unsupported", "cascade does not support custom headers")

        def error(index: int, code: str, description: str, location: SourceLocation | None = None) -> SystemOnePromptsError:
            provider = self._targets[index - 1].provider
            if location is None and self._location:
                location = self._location(index)
            return _preflight_error(code, f"cascade entry {index} ({provider}) {description}", location)

        if assets is not None:
            raise error(1, "cascade-unsupported", "does not support assets")
        if not is_json_value(state):
            first = self._targets[0].provider
            code = "cascade-state" if first in ("typesafe", "openrouter") else f"{first}-state-json"
            raise error(1, code, "requires JSON-compatible state")
        _, diagnostics = validate_questions(questions, EMPTY_INDEX)
        invalid_question = next((item for item in diagnostics if item.severity == "error"), None)
        if invalid_question:
            raise error(1, invalid_question.code, "requires valid questions", self._question_location)
        state, snapshot = copy.deepcopy((state, dict(questions)))
        if (
            any(q["type"] == "box" for q in snapshot.values())
            or asset_references(state) or asset_references(snapshot)
        ):
            raise error(1, "cascade-unsupported", "does not support assets or Box questions")
        for index, target in enumerate(self._targets, 1):
            if target.encode is not None:
                try:
                    target.encode(state, snapshot, target.model)
                except (DecisionsError, OpenAIDecisionsError) as exc:
                    if exc.kind != "compatibility":
                        raise
                    raise error(index, exc.diagnostic.code, "cannot accept these questions or state") from None
        return state, snapshot

    async def system_one(
        self,
        *,
        state: Any,
        questions: Mapping[str, Any],
        assets: Mapping[str, Any] | None = None,
        model: str | None = None,
        timeout: float | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> CascadeResult:
        if self._loop is not asyncio.get_running_loop():
            raise _preflight_error("cascade-context", "use async with CascadeClient in the calling event loop")
        state, snapshot = self.preflight(state=state, questions=questions, assets=assets, model=model, timeout=timeout, headers=headers)
        call_id = str(uuid4())
        end = monotonic_ns() + len(self._clients) * self._timeout_ns
        attempts: list[CascadeAttempt] = []
        causes: list[Exception] = []
        for index, (target, client) in enumerate(zip(self._targets, self._clients, strict=True), 1):
            start = monotonic_ns()
            if start >= end:
                raise CascadeError(call_id, attempts, "budget", causes)
            deadline = min(start + self._timeout_ns, end)
            outcome, observed = await self._attempt(client, state, snapshot, deadline)
            completed = monotonic_ns()
            if not isinstance(outcome, Exception) and completed >= deadline:
                outcome = TimeoutError("cascade attempt timed out")
            attempt: CascadeAttempt = {
                "index": index, "provider": target.provider, "requested_model": safe_model_id(target.model),
                "elapsed_ms": max(0, (completed - start) // 1_000_000), "outcome": "success",
            }
            if not isinstance(outcome, Exception):
                attempt["reported_model"] = safe_model_id(outcome["model"])
                attempts.append(attempt)
                return {
                    "model": outcome["model"], "answers": outcome["answers"], "usage": outcome["usage"],
                    "call_id": call_id, "attempts": attempts,
                }

            reason, status, retryable = _classify(outcome, target.provider, observed)
            attempt["outcome"] = "failed"
            attempt["reason"] = reason
            if status is not None:
                attempt["status"] = status
            attempts.append(attempt)
            causes.append(outcome)
            has_next = index < len(self._clients)
            will_advance = retryable and has_next and monotonic_ns() < end
            _logger.error(json.dumps({
                **attempt, "level": "ERROR", "event": "cascade.attempt_failed", "call_id": call_id,
                "timeout_ms": self._timeout_ms, "will_advance": will_advance,
            }, separators=(",", ":")))
            # Deliver cancellation queued while observing/logging this failure before another send.
            await asyncio.sleep(0)
            if not will_advance:
                raise CascadeError(call_id, attempts, "terminal" if not retryable else "budget" if has_next else "exhausted", causes)
        raise CascadeError(call_id, attempts, "exhausted", causes)

    async def _attempt(
        self, client: Any, state: Any, questions: dict[str, Any], deadline: int,
    ) -> tuple[dict[str, Any] | Exception, _Attempt]:
        loop = asyncio.get_running_loop()
        caller = asyncio.current_task()
        assert caller is not None
        # Deliver an already pending cancellation before scheduling any work.
        if caller.cancelling():
            await asyncio.sleep(0)
        header: asyncio.Future[_WireStatus] = loop.create_future()
        attempt = _Attempt(deadline, header, caller, caller.cancelling())
        timeout = TimeoutError("cascade attempt timed out")

        async def dispatch() -> dict[str, Any]:
            attempt.check_cancellation()
            token = _active_attempt.set(attempt)
            try:
                remaining = deadline - monotonic_ns()
                if remaining <= 0:
                    raise timeout
                result = await client.system_one(state=state, questions=questions, timeout=remaining / 1_000_000_000)
                usage = {key: result["usage"][key] for key in ("input_tokens", "output_tokens")}
                if not result["model"].strip() or not is_json_value(usage):
                    raise _NativeResponseError("Invalid Decisions model or usage", kind="response")
                return {
                    "model": result["model"], "answers": _portable_answers(result["answers"]),
                    "usage": usage,
                }
            finally:
                _active_attempt.reset(token)

        task = loop.create_task(dispatch())
        self._pending.add(task)
        task.add_done_callback(self._drained)
        try:
            await asyncio.wait((task, header), timeout=max(0, deadline - monotonic_ns()) / 1_000_000_000, return_when=asyncio.FIRST_COMPLETED)
            if header.done():
                return header.result(), attempt
            if monotonic_ns() >= deadline or not task.done():
                return timeout, attempt
            try:
                return task.result(), attempt
            except Exception as error:
                return error, attempt
        finally:
            if not header.done():
                header.cancel()
                if not task.done():
                    task.cancel()

    def _drained(self, task: asyncio.Task[Any]) -> None:
        self._pending.discard(task)
        if not task.cancelled():
            task.exception()
