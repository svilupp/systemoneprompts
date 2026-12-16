"""Gemini Developer API Decisions adapter."""

from __future__ import annotations

import os
import unicodedata
from collections.abc import Mapping
from typing import Any

from .decisions_client import DecisionsClient
from .decisions_codec import DecisionsError, checked_url, prepare_questions, validate_result
from .json_values import canonical_json

GEMINI_MODEL = "gemini-decision-2"
_DEFAULT_URL = "https://generativelanguage.googleapis.com/v1beta"


class GeminiDecisionsError(DecisionsError):
    provider = "gemini"


def gemini_base_url(
    value: str | None = None, environ: Mapping[str, str | None] | None = None
) -> str:
    source = os.environ if environ is None else environ
    if value is None:
        value = source.get("GEMINI_BASE_URL") or _DEFAULT_URL
    return checked_url(value.strip().rstrip("/").removesuffix("/decisions"), GeminiDecisionsError)


def _model(value: str) -> str:
    if not isinstance(value, str) or not value.strip():
        GeminiDecisionsError.incompatible("gemini-model", "model must be nonblank")
    return value.strip()


def _render(value: Any) -> str:
    return value if isinstance(value, str) else canonical_json(value)


def _question(identifier: str, q: dict[str, Any]) -> dict[str, Any]:
    item: dict[str, Any] = {"type": q["type"], "instructions": _render(q["instructions"])}
    if q["type"] == "noul":
        outcomes = {
            f"{k}_description": _render(v)
            for k, v in (q.get("criteria") or {}).items()
            if v is not None
        }
        if outcomes:
            item["criteria"] = outcomes
    elif q["type"] == "choice":
        for key in q["criteria"]:
            if (
                not key
                or key.strip() != key
                or len(key) > 128
                or any(unicodedata.category(c) == "Cc" or (c != " " and c.isspace()) for c in key)
            ):
                GeminiDecisionsError.incompatible(
                    "gemini-choice-label", f"question {identifier} has an invalid option key"
                )
        item["criteria"] = {k: "" if v is None else _render(v) for k, v in q["criteria"].items()}
    else:
        levels = ["" if v is None else _render(v) for v in q["criteria"]]
        if not all(v.strip() for v in levels):
            GeminiDecisionsError.incompatible(
                "gemini-score-empty", f"question {identifier} requires nonempty score levels"
            )
        item["criteria"] = levels
    return item


class GeminiDecisionsClient(DecisionsClient):
    error = GeminiDecisionsError
    request_id_header = "x-goog-request-id"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        model: str | None = None,
        timeout: Any = None,
        http_client: Any = None,
        transport: Any = None,
        headers: Mapping[str, str] | None = None,
        max_retries: int = 2,
        environ: Mapping[str, str | None] | None = None,
    ):
        source = os.environ if environ is None else environ
        key = (
            (api_key or "").strip()
            or (source.get("GEMINI_API_KEY") or "").strip()
            or (source.get("GOOGLE_API_KEY") or "").strip()
        )
        if not key and http_client is None and transport is None:
            self.error.incompatible(
                "missing-credentials", "Pass api_key or export GEMINI_API_KEY or GOOGLE_API_KEY."
            )
        super().__init__(
            api_key=key,
            base_url=gemini_base_url(base_url, source),
            model=_model(GEMINI_MODEL if model is None else model),
            timeout=timeout,
            http_client=http_client,
            transport=transport,
            headers=headers,
            max_retries=max_retries,
        )

    def _url(self, model: str) -> str:
        return self.base_url + "/decisions"

    def _auth(self) -> dict[str, str]:
        return {"x-goog-api-key": self.api_key}

    @staticmethod
    def _encode(state: Any, questions: Any, model: str) -> tuple[dict[str, Any], list[str]]:
        prepared, ids = prepare_questions(state, questions, GeminiDecisionsError, 1000, 255)
        wire = {
            f"q{i}": _question(identifier, prepared[f"q{i}"]) for i, identifier in enumerate(ids)
        }
        return {"model": _model(model), "input": _render(state), "questions": wire}, ids

    @staticmethod
    def _decode(
        raw: Any, questions: Any, ids: list[str], model: str, request_id: str | None
    ) -> dict[str, Any]:
        if (
            type(raw) is not dict
            or type(raw.get("usage")) is not dict
            or type(raw.get("answers")) is not dict
            or (
                isinstance(raw.get("prompt_feedback"), dict)
                and raw["prompt_feedback"].get("block_reason")
            )
        ):
            raise GeminiDecisionsError(
                "Invalid or blocked Gemini Decisions response",
                kind="response",
                body=raw,
                request_id=request_id,
            )
        # Check returned text legends before restoring structured criteria.
        wire = {}
        for i, identifier in enumerate(ids):
            q = questions[identifier]
            wire[f"q{i}"] = (
                {**q, "criteria": [_render(v) for v in q["criteria"]]}
                if q["type"] == "score"
                else q
            )
        usage = {
            "input_tokens": raw["usage"].get("total_input_tokens"),
            "output_tokens": raw["usage"].get("total_output_tokens"),
        }
        try:
            validate_result(
                {"model": model, "answers": raw["answers"], "usage": usage},
                wire,
                GeminiDecisionsError,
            )
        except GeminiDecisionsError as error:
            raise GeminiDecisionsError(
                str(error), kind="response", body=raw, request_id=request_id
            ) from error
        answers = {}
        for i, identifier in enumerate(ids):
            answer = raw["answers"][f"q{i}"]
            if answer["type"] == "score":
                answer = {
                    **answer,
                    "legend": {str(j): v for j, v in enumerate(questions[identifier]["criteria"])},
                }
            answers[identifier] = answer
        return {"model": model, "answers": answers, "usage": usage}
