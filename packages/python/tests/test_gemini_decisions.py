import asyncio
import json
from pathlib import Path

import httpx2
import pytest

from systemoneprompts import GeminiDecisionsClient, GeminiDecisionsError, parse_definition
from systemoneprompts.cache import cache_stats
from systemoneprompts.dev import (
    create_cached_gemini_decisions_client,
    gemini_cache_dir,
    openai_cache_dir,
)
from systemoneprompts.provider import create_client

FIXTURE = json.loads(
    (
        Path(__file__).resolve().parents[1] / "conformance/v1/providers/gemini-decisions.json"
    ).read_text()
)
REQUEST = {"state": FIXTURE["state"], "questions": FIXTURE["questions"]}
URL = "https://generativelanguage.googleapis.com/v1beta/decisions"


def test_gemini_contract_and_cache(tmp_path):
    calls = []

    def handle(request):
        calls.append(request)
        assert str(request.url) == URL
        assert request.headers["x-goog-api-key"] == "test-key"
        assert "authorization" not in request.headers
        assert json.loads(request.content) == FIXTURE["request"]
        return httpx2.Response(200, json=FIXTURE["response"])

    network = GeminiDecisionsClient(
        api_key="test-key", base_url=URL + "/", transport=httpx2.MockTransport(handle)
    )
    made = create_cached_gemini_decisions_client(client=network, dir=str(tmp_path))

    async def run():
        assert await made["client"].system_one(**REQUEST) == FIXTURE["result"]
        hit = await made["client"].system_one(**REQUEST)
        assert hit["answers"] == FIXTURE["result"]["answers"]
        assert hit["usage"] == {"input_tokens": 0, "output_tokens": 0}
        with pytest.raises(GeminiDecisionsError):
            await made["client"].system_one(
                **REQUEST,
                assets={"photo": {"type": "image", "format": "png", "data_base64": "AA=="}},
            )

    try:
        asyncio.run(run())
        assert len(calls) == 1
        directory = made["cache"].dir
        assert cache_stats(directory)["entries"] == 3
        assert directory == gemini_cache_dir(dir=str(tmp_path), base_url=URL)
        assert directory != openai_cache_dir(dir=str(tmp_path), base_url=URL)
        assert directory != gemini_cache_dir(dir=str(tmp_path), base_url="https://example.org")
    finally:
        made["client"].close()
        network.close()


RAW = FIXTURE["response"]
ANSWERS = RAW["answers"]


@pytest.mark.parametrize(
    "body",
    [
        {**RAW, "prompt_feedback": {"block_reason": "safety"}},
        {**RAW, "usage": {"total_input_tokens": -1, "total_output_tokens": 0}},
        {**RAW, "answers": {**ANSWERS, "unexpected": ANSWERS["q1"]}},
        {**RAW, "answers": {**ANSWERS, "q0": {"type": "noul", "noul": 2}}},
        {**RAW, "answers": {**ANSWERS, "q1": {**ANSWERS["q1"], "probabilities": {"billing": 1}}}},
        {
            **RAW,
            "answers": {**ANSWERS, "q2": {**ANSWERS["q2"], "legend": {"0": "Low", "1": "wrong"}}},
        },
    ],
)
def test_bad_response_not_cached(tmp_path, body):
    def handle(request):
        return httpx2.Response(200, json=body, headers={"x-goog-request-id": "req"})

    network = GeminiDecisionsClient(api_key="test", transport=httpx2.MockTransport(handle))
    made = create_cached_gemini_decisions_client(client=network, dir=str(tmp_path))
    try:
        with pytest.raises(GeminiDecisionsError) as caught:
            asyncio.run(made["client"].system_one(**REQUEST))
        assert caught.value.kind == "response"
        assert caught.value.body == body
        assert caught.value.request_id == "req"
        assert cache_stats(made["cache"].dir)["entries"] == 0
    finally:
        made["client"].close()
        network.close()


def test_input_validation_and_text():
    calls = []

    def handle(request):
        calls.append(request)
        assert json.loads(request.content) == {
            "model": "gemini-decision-1",
            "input": "Hi",
            "questions": {"q0": {"type": "noul", "instructions": "Greeting?"}},
        }
        return httpx2.Response(400, json={"error": {"code": "safety"}})

    client = GeminiDecisionsClient(api_key="test", transport=httpx2.MockTransport(handle))
    try:
        with pytest.raises(GeminiDecisionsError) as caught:
            asyncio.run(
                client.system_one(
                    state="Hi",
                    model="gemini-decision-1",
                    questions={"hi": {"type": "noul", "instructions": "Greeting?"}},
                )
            )
        assert caught.value.kind == "http" and caught.value.status == 400
        for questions in (
            {"a": {"type": "noul"}},
            {"a": {"type": "box", "instructions": "find"}},
            {"a": {"type": "choice", "criteria": {"x": "", " bad": ""}}},
            {"a": {"type": "score", "criteria": ["", "OK"]}},
            {"a": {"type": "score", "criteria": ["OK"] * 256}},
            {str(i): {"type": "noul", "instructions": "OK?"} for i in range(1001)},
        ):
            with pytest.raises(GeminiDecisionsError) as caught:
                asyncio.run(client.system_one(state="Hi", questions=questions))
            assert caught.value.kind == "compatibility"
        with pytest.raises(GeminiDecisionsError):
            asyncio.run(client.system_one(state="<asset:foo>", questions=REQUEST["questions"]))
        assert len(calls) == 1
    finally:
        client.close()


def test_selection():
    definition = parse_definition(
        'provider="gemini"\n[questions.n]\ntype="noul"\ninstructions="OK?"'
    )
    env = {
        "GEMINI_API_KEY": "test",
        "GEMINI_BASE_URL": "https://example.org/beta/decisions/",
        "TYPESAFE_DEFAULT_MODEL": "wrong",
        "CLOUDFLARE_ACCOUNT_ID": "wrong",
    }
    for model in (None, "gemini-decision-1"):
        made = create_client(definition, model=model, env=env)
        try:
            assert isinstance(made["client"], GeminiDecisionsClient)
            assert made["client"].base_url == "https://example.org/beta"
            assert made["model"] == (model or "gemini-decision-2")
        finally:
            made["client"].close()
    with pytest.raises(GeminiDecisionsError, match="GEMINI_API_KEY"):
        GeminiDecisionsClient(environ={"OPENAI_API_KEY": "wrong"})
