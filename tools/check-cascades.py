"""Exercise the three CLI runtimes against local providers with stalled responses."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import monotonic, sleep

ROOT = Path(__file__).resolve().parents[1]
CLI = {
    "Node": ["node", str(ROOT / "packages/typescript/dist/cli/index.js")],
    "Bun": ["bun", str(ROOT / "packages/typescript/src/cli/index.ts")],
    "Python": [str(ROOT / "packages/python/.venv/bin/systemoneprompts")],
}
DEFINITION = """
[cascade]
timeout_ms = 1000
models = [
  { provider = "typesafe" },
  { provider = "openrouter", model = "second" },
  { provider = "typesafe", model = "third" },
]

[requires]
message = "string"

[questions.urgent]
type = "noul"
instructions = "Is `message` urgent?"

[factors]
escalate = { ref = "urgent", noul = { gte = 0.8 } }
"""
# The legacy `[provider]` form must keep producing the same route.
LEGACY = """
[provider]
timeout_ms = 1000
cascade = [
  { name = "typesafe" },
  { name = "openrouter", model = "second" },
  { name = "typesafe", model = "third" },
]
"""
ROUTES = [
    ("/v1/systemone", "Bearer native-secret", "jev-1.16.0"),
    ("/alpha/decisions", "Bearer router-secret", "second"),
    ("/v1/systemone", "Bearer native-secret", "third"),
]


class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls = self.server.calls
        calls.append(
            (monotonic(), self.path, self.headers.get("Authorization"), body["model"])
        )
        reply = (
            self.server.replies[len(calls) - 1]
            if len(calls) <= len(self.server.replies)
            else 400
        )
        if reply == "disconnect":
            self.close_connection = True
            return
        if reply in ("malformed-headers", "partial-headers"):
            self.wfile.write(b"HTTP/1.1 403 Forbidden\r\nInvalid-Header\r\n")
            if reply == "malformed-headers":
                self.wfile.write(b"\r\n")
            self.close_connection = True
            return
        if reply == "malformed":
            self.wfile.write(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
                b"invalid-size\r\nbody-secret\r\n0\r\n\r\n"
            )
            self.close_connection = True
            return
        if reply in ("empty", "invalid-json", "refusal", "bad-gzip"):
            data = {
                "empty": b"",
                "invalid-json": b'{"model":"body-secret","answers":',
                "refusal": b'{"answers":{"urgent":{"type":"refusal"}}}',
                "bad-gzip": b"invalid gzip payload",
            }[reply]
            self.send_response(204 if reply == "empty" else 200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            if reply == "bad-gzip":
                self.send_header("Content-Encoding", "gzip")
            self.end_headers()
            if reply == "bad-gzip":
                # Let all three runtimes observe the 200 before reading the bad body.
                self.wfile.flush()
                sleep(0.05)
                # Give the decoder invalid data while the HTTP body is still open.
                self.wfile.write(data[:-1])
                sleep(0.05)
                try:
                    self.wfile.write(data[-1:])
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The client can close the stream as soon as decoding fails.
                return
            self.wfile.write(data)
            return
        if reply == "ok":
            data = json.dumps(
                {
                    "model": "resolved-" + body["model"],
                    "call_id": "vendor-value",
                    "attempts": ["vendor-value"],
                    "answers": {"urgent": {"type": "noul", "noul": 0.9}},
                    "usage": {"input_tokens": 7, "output_tokens": 1},
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if reply != "silent":
            self.send_response(reply)
            self.send_header("Content-Length", "100")
            self.send_header("Retry-After", "60")
            if reply == 307:
                self.send_header("Location", "/unexpected")
            self.end_headers()
        # Hold the body (or the entire response) open until disconnect or 5 s.
        self.connection.settimeout(5)
        try:
            self.connection.recv(1)
        except OSError:
            pass


def exercise(server, cwd, label, command):
    url = f"http://127.0.0.1:{server.server_port}"
    env = {
        "PATH": os.environ["PATH"],
        "NO_PROXY": "127.0.0.1",
        "TYPESAFE_BASE_URL": url,
        "TYPESAFE_API_KEY": "native-secret",
        "OPENROUTER_BASE_URL": url + "/alpha",
        "OPENROUTER_API_KEY": "router-secret",
    }

    def invoke(replies, *args, code=0, state='{"message":"state-secret"}'):
        calls = server.calls = []
        server.replies = replies
        proc = subprocess.run(
            [*command, *args],
            env=env,
            cwd=cwd,
            text=True,
            input=state,
            capture_output=True,
            check=False,
            timeout=8,
        )
        end = monotonic()
        assert proc.returncode == code, (label, replies, proc)
        assert len(calls) == len(replies), (label, replies, calls, proc.stderr)
        assert "secret" not in proc.stderr + proc.stdout, (label, proc)
        assert "vendor-value" not in proc.stdout, (label, proc.stdout)
        errors = [
            json.loads(line)
            for line in proc.stderr.splitlines()
            if line.startswith("{")
        ]
        for event in errors:
            assert (
                event["level"] == "ERROR" and event["event"] == "cascade.attempt_failed"
            ), event
        elapsed = round((end - calls[0][0]) * 1000) if calls else 0
        print(
            f"{label} {replies}: exit {code}, {len(calls)} sends, {len(errors)} errors, {elapsed} ms"
        )
        return (
            calls,
            errors,
            elapsed,
            json.loads(proc.stdout) if proc.stdout.strip() else None,
        )

    def run(*replies, code=0, definition="ticket.toml"):
        calls, errors, elapsed, data = invoke(
            replies, "run", definition, "--json", code=code
        )
        assert [call[1:] for call in calls] == ROUTES[: len(replies)], calls
        assert len(errors) == len(calls) - int(code == 0), errors
        for i, event in enumerate(errors):
            assert event["index"] == i + 1 and event["will_advance"] == (
                i + 1 < len(calls)
            ), event
            assert event["call_id"] == errors[0]["call_id"]
            assert event["timeout_ms"] == 1000, event
            if replies[i] in ("silent", 200):
                assert event["reason"] == "timeout", event
                # The overall deadline clips the last attempt if earlier
                # timers fired late. Bound cumulative waiting from dispatch.
                elapsed_ms = sum(row["elapsed_ms"] for row in errors[: i + 1])
                stalls = sum(reply in ("silent", 200) for reply in replies[: i + 1])
                assert elapsed_ms >= 900 * stalls and event["elapsed_ms"] <= 1500, event
            elif replies[i] in ("malformed-headers", "partial-headers"):
                assert event["reason"] in ("response", "unexpected"), event
            elif replies[i] in ("empty", "invalid-json", "malformed", "bad-gzip"):
                assert event["reason"] == "response", event
            elif replies[i] == "refusal":
                assert event["reason"] == "refusal", event
            elif replies[i] == "disconnect":
                assert event["reason"] == "network", event
            else:
                assert event["reason"] == "http" and event["status"] == replies[i], (
                    event
                )
        if not code:
            assert data["model"] == "resolved-" + calls[-1][-1]
            assert data["usage"] == {"input_tokens": 7, "output_tokens": 1}
            assert data["factors"] == {"escalate": True}
            assert len(data["attempts"]) == len(calls)
            assert data["attempts"][-1]["outcome"] == "success"
            for i, event in enumerate(errors):
                row = data["attempts"][i]
                assert data["call_id"] == event["call_id"]
                assert all(event[k] == v for k, v in row.items()), (event, row)
        return [round((call[0] - calls[0][0]) * 1000) for call in calls], elapsed

    calls, errors, _, native = invoke(["ok"], "run", "native.toml", "--json")
    assert calls[0][1:] == ROUTES[0] and not errors
    assert native["model"] == "resolved-jev-1.16.0"

    env["CLOUDFLARE_ACCOUNT_ID"] = "must-not-reroute-native"
    # Extra wire fields must never impersonate client-generated history.
    calls, errors, _, scalar = invoke(["ok"], "run", "scalar.toml", "--json")
    assert calls[0][1:] == ROUTES[1] and not errors
    assert set(scalar) == {"model", "answers", "factors", "usage"}, scalar

    run("ok")
    run("disconnect", "ok")
    run("ok", definition="legacy.toml")
    run(503, "ok", definition="legacy.toml")
    # A root cascade cannot also select a scalar provider; nothing is sent.
    _, errors, _, _ = invoke([], "run", "conflict.toml", "--json", code=1)
    assert not errors
    run("empty", "invalid-json", "ok")
    run("invalid-json", "refusal", code=1)
    run("malformed", "ok")
    run("bad-gzip", "ok")
    run("malformed-headers", code=1)
    run("partial-headers", code=1)
    _, errors, _, _ = invoke(
        [], "run", "ticket.toml", "--json", code=1, state="secretStdin"
    )
    assert not errors
    run(307, code=1)
    _, elapsed = run(403, code=1)
    assert elapsed < 1000, elapsed
    arrivals, _ = run(503, 200, "ok")
    assert arrivals[1] < 1000 and arrivals[2] - arrivals[1] <= 1500, arrivals
    for stall in (200, "silent"):
        arrivals, elapsed = run(stall, "ok")
        assert arrivals[1] <= 1500 and elapsed <= 1800, (arrivals, elapsed)
        arrivals, elapsed = run(stall, stall, stall, code=1)
        assert elapsed <= 3800, (arrivals, elapsed)

    args = ("eval", "ticket.toml", "--cases", "cases.jsonl")
    valid = '{"state":{"message":"state-secret"},"labels":{"urgent":true}}\n'
    cases = cwd / "cases.jsonl"
    cases.write_text(valid + '{"state":{}}\n')
    _, errors, _, _ = invoke([], *args, code=1)
    assert not errors
    cases.write_text(valid + "secretCase\n")
    _, errors, _, _ = invoke([], *args, code=1)
    assert not errors
    cases.write_text(valid * 3)
    _, errors, _, report = invoke(["ok", 429, "ok", 503, 503, 503], *args, code=1)
    assert report["model"] == "cascade" and report["errors"] == 1
    assert report["questions"]["urgent"]["correct"] == 2
    rows = report["cascade_cases"]
    assert [row["winner_index"] for row in rows] == [1, 2, None]
    assert [row["error"] for row in rows] == [None, None, "exhausted"]
    assert len({row["call_id"] for row in rows}) == 3
    assert [e["call_id"] for e in errors] == [rows[1]["call_id"]] + [
        rows[2]["call_id"]
    ] * 3


def main():
    with ThreadingHTTPServer(("127.0.0.1", 0), Endpoint) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="cascade-") as tmp:
                cwd = Path(tmp)
                (cwd / "ticket.toml").write_text(DEFINITION)
                questions = DEFINITION[DEFINITION.index("[requires]") :]
                (cwd / "legacy.toml").write_text(LEGACY + questions)
                (cwd / "conflict.toml").write_text('provider = "typesafe"\n' + DEFINITION)
                (cwd / "native.toml").write_text(questions)
                (cwd / "scalar.toml").write_text(
                    'provider = "openrouter"\nmodel = "second"\n' + questions
                )
                for label, command in CLI.items():
                    exercise(server, cwd, label, command)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
