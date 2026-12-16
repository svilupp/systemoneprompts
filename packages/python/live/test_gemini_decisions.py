"""Opt-in Gemini Decision 2 request with a partial cache hit."""

import asyncio
import json
import os
from pathlib import Path

import pytest

from systemoneprompts import GeminiDecisionsClient, partition_answers
from systemoneprompts.dev import create_cached_gemini_decisions_client
from systemoneprompts.provider import load_dotenv

load_dotenv()


@pytest.mark.skipif(
    not (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")),
    reason="Gemini credentials not set",
)
def test_gemini_partial_cache(tmp_path):
    path = Path(__file__).resolve().parents[1] / "conformance/v1/providers/gemini-decisions.json"
    fixture = json.loads(path.read_text())
    state, questions = fixture["state"], fixture["questions"]
    network = GeminiDecisionsClient(max_retries=0)
    made = create_cached_gemini_decisions_client(client=network, dir=str(tmp_path))
    client = made["client"]

    async def run():
        key = "ticket.urgent"
        first = await client.system_one(state=state, questions={key: questions[key]})
        mixed = await client.system_one(state=state, questions=questions)
        hit = await client.system_one(state=state, questions=questions)
        partition = partition_answers(questions, mixed["answers"])
        assert mixed["model"] == "gemini-decision-2"
        assert not partition["missing"] and not partition["malformed"]
        assert mixed["answers"][key] == first["answers"][key]
        assert mixed["answers"]["severity / 10"]["legend"]["1"] == {"impact": "High"}
        assert mixed["usage"]["input_tokens"] > 0
        assert hit["answers"] == mixed["answers"]
        assert hit["usage"] == {"input_tokens": 0, "output_tokens": 0}
        stats = made["cache"].stats()
        assert stats.hits == 4 and stats.misses == 3

    try:
        asyncio.run(run())
    finally:
        client.close()
        network.close()
