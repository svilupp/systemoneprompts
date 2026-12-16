"""Exercise the live runner offline with synthetic credentials and probe output."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "live_providers", Path(__file__).parents[1] / "run-live-providers.py"
)
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)


class LiveProviderPrivacyTests(unittest.TestCase):
    def test_only_selected_credentials_reach_probes_and_output_is_redacted(self):
        credentials = {
            "GOOGLE_API_KEY": "fixture-google",
            "OPENAI_API_KEY": "fixture-openai",
            "CLOUDFLARE_API_KEY": "fixture-bearer",
            "CLOUDFLARE_ACCOUNT_ID": "fixture-account",
        }
        seen = {}

        def probe(command, *, env, input, **kwargs):
            provider = json.loads(input)["provider"]
            seen[provider] = {key: env[key] for key in env if key in runner.LIVE_SETTINGS}
            self.assertNotIn("UNRELATED_SETTING", env)
            message = " ".join([*credentials.values(), str(runner.ROOT), str(Path.home())])
            output = json.dumps({"status": "fail", "message": message})
            return subprocess.CompletedProcess(command, 1, output, "")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = Path("conformance/v1/providers/openrouter-decisions.json")
            (root / fixture).parent.mkdir(parents=True)
            (root / fixture).write_bytes((runner.ROOT / fixture).read_bytes())
            (root / ".env").write_text("UNRELATED_SETTING=fixture-other\n")
            report = root / "report.json"
            args = [
                "runner", "--live", "--language", "typescript", "--variation", "explicit",
                "--model", "gemini-decision-2", "--model", "clef-2", "--model", "gpt-6-luna",
                "--cloudflare-token-alias", "--report", str(report),
            ]
            with (
                patch.object(runner, "ROOT", root),
                patch.dict(os.environ, credentials, clear=True),
                patch.object(sys, "argv", args),
                patch.object(subprocess, "run", side_effect=probe),
                patch("builtins.print") as progress,
            ):
                self.assertEqual(runner.main(), 1)
            self.assertEqual(seen, {
                "gemini": {"GOOGLE_API_KEY": "fixture-google"},
                "openai": {"OPENAI_API_KEY": "fixture-openai"},
                "cloudflare": {
                    "CLOUDFLARE_API_TOKEN": "fixture-bearer",
                    "CLOUDFLARE_ACCOUNT_ID": "fixture-account",
                },
            })
            body = report.read_text()
            self.assertEqual(json.loads(body)["summary"]["fail"], 3)
            for value in [*credentials.values(), str(root), str(Path.home())]:
                self.assertNotIn(value, body)
                self.assertNotIn(value, str(progress.call_args_list))
