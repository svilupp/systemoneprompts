#!/usr/bin/env python3
"""Exercise both Gemini CLIs against a local fixture and compare cache bytes."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TS = ["bun", str(ROOT / "packages/typescript/src/cli/index.ts")]
PY = [str(ROOT / "packages/python/.venv/bin/systemoneprompts")]
FIXTURE = json.loads((ROOT / "conformance/v1/providers/gemini-decisions.json").read_text())
DEFINITION = """
provider = "gemini"
[questions."ticket.urgent"]
type = "noul"
instructions = "Is the request urgent?"
criteria = { true = { signal = "Immediately" }, false = "No deadline" }
[questions."__proto__"]
type = "choice"
instructions = { task = "Route the request" }
criteria = { billing = ["Refund", "Payment"], other = "" }
[questions."severity / 10"]
type = "score"
criteria = ["Low", {impact = "High"}]
[factors]
escalate = { ref = "ticket.urgent", noul = { gte = 0.95 } }
"""


class Endpoint(BaseHTTPRequestHandler):
    calls = 0

    def do_POST(self):
        Endpoint.calls += 1
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if (
            self.path != "/v1beta/decisions"
            or self.headers.get("x-goog-api-key") != "fixture"
            or data != FIXTURE["request"]
        ):
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(FIXTURE["response"]).encode())


def check(cwd, base_url, writer, reader):
    cwd.mkdir()
    (cwd / "decisions.toml").write_text(DEFINITION)
    (cwd / "cases.jsonl").write_text(json.dumps({"state": FIXTURE["state"]}) + "\n")
    env = dict(os.environ, GEMINI_API_KEY="fixture", GEMINI_BASE_URL=base_url)
    scope = ["--cache-root", "records"]

    def run(command, *args):
        result = subprocess.run(
            [*command, *args, *scope], cwd=cwd, env=env, text=True,
            input=json.dumps(FIXTURE["state"]), capture_output=True, timeout=20,
        )
        assert result.returncode == 0, result.stderr
        return result.stdout

    start = Endpoint.calls
    for command in (writer, reader):
        result = json.loads(run(command, "run", "decisions.toml", "--cache", "--json"))
        assert result["model"] == "gemini-decision-2"
        assert result["answers"] == FIXTURE["result"]["answers"]
        assert result["factors"] == {"escalate": True}
        assert result["usage"]["input_tokens"] == (123 if command == writer else 0)
    run(reader, "eval", "decisions.toml", "--cases", "cases.jsonl", "--cache")
    assert Endpoint.calls == start + 1
    assert "entries  3" in run(reader, "cache", "stats", "--provider", "gemini")
    root = cwd / "records"
    records = {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*.json")}
    assert len(records) == 3
    run(reader, "cache", "clear", "--provider", "gemini")
    assert not list(root.rglob("*.json"))
    return records


def main():
    with HTTPServer(("127.0.0.1", 0), Endpoint) as server:
        url = f"http://127.0.0.1:{server.server_port}/v1beta/decisions/"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="gemini-cache-") as tmp:
                ts = check(Path(tmp) / "ts", url, TS, PY)
                py = check(Path(tmp) / "py", url, PY, TS)
                assert ts == py, "Gemini scoped paths or record bytes differ"
        finally:
            server.shutdown()
            thread.join()
    print("Gemini cache parity passed in both directions")


if __name__ == "__main__":
    main()
