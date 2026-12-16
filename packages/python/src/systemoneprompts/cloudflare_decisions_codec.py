"""Jev-compatible Clef request and response validation."""

from typing import Any
from urllib.parse import quote

from .decisions_codec import DecisionsError, checked_url, prepare_questions, validate_result


class CloudflareDecisionsError(DecisionsError):
    provider = "cloudflare"


_incompatible = CloudflareDecisionsError.incompatible


def _model(value: Any) -> str:
    if not isinstance(value, str):
        _incompatible("cloudflare-model", "model must be clef, clef-2, or clef-flash")
    model = str(value).strip().removeprefix("@cf/cloudflare/")
    if model not in ("clef", "clef-2", "clef-flash"):
        _incompatible("cloudflare-model", "model must be clef, clef-2, or clef-flash")
    return model


def _normalize_base_url(value: str | None = None, account_id: str = "") -> str:
    normalized = (
        (
            value
            if value is not None
            else "https://api.cloudflare.com/client/v4/accounts/"
            + quote(account_id, safe="")
            + "/ai/run"
        )
        .strip()
        .rstrip("/")
    )
    return checked_url(normalized, CloudflareDecisionsError)


def _encode(state: Any, questions: Any, model: str) -> tuple[dict[str, Any], list[str]]:
    wire, ids = prepare_questions(state, questions, CloudflareDecisionsError, 64, 10)
    return {"model": _model(model), "state": state, "questions": wire}, ids


def _decode(
    raw: Any, questions: Any, ids: list[str], model: str, request_id: str | None
) -> dict[str, Any]:
    result = raw["result"] if type(raw) is dict and type(raw.get("result")) is dict else raw
    wire_questions = {f"q{i}": questions[identifier] for i, identifier in enumerate(ids)}
    try:
        result = validate_result(result, wire_questions, CloudflareDecisionsError)
    except CloudflareDecisionsError as error:
        raise CloudflareDecisionsError(
            str(error), kind="response", body=raw, request_id=request_id
        ) from error
    return {
        **result,
        "answers": {identifier: result["answers"][f"q{i}"] for i, identifier in enumerate(ids)},
    }
