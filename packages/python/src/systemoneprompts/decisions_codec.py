"""Shared checks for provider decisions."""

from __future__ import annotations

import math
from collections.abc import Iterable
from typing import Any, Literal, Never
from urllib.parse import urlsplit

from .diagnostics import SystemOnePromptsError, diagnostic
from .json_values import canonical_json, is_json_value
from .locate import index_source
from .questions import validate_questions


class DecisionsError(SystemOnePromptsError):
    provider: str

    def __init__(
        self,
        message: str,
        *,
        kind: str,
        body: Any = None,
        status: int | None = None,
        request_id: str | None = None,
        retry_after: float | None = None,
        code: str | None = None,
    ):
        super().__init__(diagnostic("error", code or f"{self.provider}-{kind}", message))
        self.kind = kind
        self.body = body
        self.status = status
        self.request_id = request_id
        self.retry_after = retry_after
        self.code = code

    @classmethod
    def incompatible(cls, code: str, message: str) -> Never:
        raise cls(message, kind="compatibility", code=code)


def _cascade_response_issue(
    body: Any, provider: str,
) -> Literal["refusal", "error", "missing"] | None:
    """Inspect the parsed body while its envelope and answer markers are intact."""
    if not isinstance(body, dict):
        return None
    feedback = body.get("prompt_feedback")
    if provider == "gemini" and isinstance(feedback, dict) and feedback.get("block_reason"):
        return "refusal"

    result = body.get("result")
    responses = (body, result) if provider == "cloudflare" and isinstance(result, dict) else (body,)
    issue: Literal["error", "missing"] | None = None
    for response in responses:
        if response.get("error") is not None or response.get("success") is False:
            issue = "error"
        answers = response.get("answers")
        entries: Iterable[Any]
        if isinstance(answers, list):
            entries = answers
        elif isinstance(answers, dict):
            entries = answers.values()
        else:
            continue
        for answer in entries:
            if not isinstance(answer, dict):
                continue
            if answer.get("type") == "refusal":
                return "refusal"
            if answer.get("missing") is True and issue is None:
                issue = "missing"
    return issue


def checked_url(normalized: str, error: type[DecisionsError]) -> str:
    try:
        parsed = urlsplit(normalized)
        valid = parsed.scheme in ("http", "https") and bool(parsed.hostname)
        valid = valid and parsed.username is None and parsed.password is None
        valid = valid and not parsed.query and not parsed.fragment
        _ = parsed.port
    except ValueError:
        valid = False
    if not valid:
        error.incompatible(
            f"{error.provider}-base-url",
            "base_url must be an HTTP(S) URL without credentials, query, or fragment",
        )
    return normalized


def prepare_questions(
    state: Any, questions: Any, error: type[DecisionsError], max_questions: int, max_levels: int
) -> tuple[dict[str, Any], list[str]]:
    if not is_json_value(state):
        error.incompatible(f"{error.provider}-state-json", "state must be JSON-compatible")
    checked, diagnostics = validate_questions(questions, index_source(""))
    errors = [d for d in diagnostics if d.severity == "error"]
    if errors:
        error.incompatible(errors[0].code, "; ".join(d.message for d in errors))
    from .assets import asset_references

    if asset_references(state) or asset_references(questions):
        error.incompatible("images-compatibility", "image references require native TypeSafe")
    if any(q.get("type") == "box" for q in questions.values()):
        error.incompatible("images-compatibility", "Box and images require native TypeSafe")
    ids = list(questions)
    if len(ids) > max_questions:
        error.incompatible(
            f"{error.provider}-question-limit", f"at most {max_questions} questions are supported"
        )

    def empty(value: Any) -> bool:
        return (
            value is None
            or isinstance(value, str)
            and not value.strip()
            or type(value) in (list, dict)
            and not value
        )

    wire = {}
    for i, identifier in enumerate(ids):
        question = checked[identifier]
        if question["type"] == "choice" and len(question["criteria"]) < 2:
            error.incompatible(
                f"{error.provider}-choice-min-options",
                f"question {identifier} needs at least two options",
            )
        if question["type"] == "score" and len(question["criteria"]) > max_levels:
            error.incompatible(
                f"{error.provider}-score-max-levels",
                f"question {identifier} allows at most {max_levels} levels",
            )
        if (
            question["type"] == "noul"
            and empty(question.get("instructions"))
            and all(empty(v) for v in (question.get("criteria") or {}).values())
        ):
            error.incompatible(
                f"{error.provider}-question-empty",
                f"question {identifier} needs instructions or outcome criteria",
            )
        wire[f"q{i}"] = {
            **question,
            "instructions": "Evaluate the supplied evidence against the criteria."
            if empty(question.get("instructions"))
            else question["instructions"],
        }
    return wire, ids


def validate_result(raw: Any, questions: Any, error: type[DecisionsError]) -> dict[str, Any]:
    def invalid() -> Any:
        raise error(f"Invalid {error.provider} Decisions response", kind="response", body=raw)

    def probability(value: Any) -> bool:
        return type(value) in (int, float) and 0 <= value <= 1 and math.isfinite(value)

    if (
        type(raw) is not dict
        or not isinstance(raw.get("model"), str)
        or not raw["model"].strip()
        or type(raw.get("answers")) is not dict
        or type(raw.get("usage")) is not dict
    ):
        invalid()
    if set(raw["answers"]) != set(questions):
        invalid()
    for key in ("input_tokens", "output_tokens"):
        if (
            type(raw["usage"].get(key)) is not int
            or raw["usage"][key] < 0
            or not is_json_value(raw["usage"][key])
        ):
            invalid()
    for identifier, question in questions.items():
        answer = raw["answers"][identifier]
        if type(answer) is not dict or answer.get("type") != question["type"]:
            invalid()
        if question["type"] == "noul":
            if not probability(answer.get("noul")) or (
                "confidence" in answer and not probability(answer["confidence"])
            ):
                invalid()
            continue
        labels = (
            list(question["criteria"])
            if question["type"] == "choice"
            else [str(i) for i in range(len(question["criteria"]))]
        )
        if (
            not probability(answer.get("confidence"))
            or type(answer.get("probabilities")) is not dict
            or set(answer["probabilities"]) != set(labels)
            or not all(probability(v) for v in answer["probabilities"].values())
        ):
            invalid()
        if question["type"] == "choice":
            if not isinstance(answer.get("choice"), str) or answer["choice"] not in labels:
                invalid()
        else:
            score = answer.get("score")
            if (
                type(score) not in (int, float)
                or not 0 <= score <= len(labels) - 1
                or not math.isfinite(score)
            ):
                invalid()
            legend = {str(i): v for i, v in enumerate(question["criteria"])}
            if not is_json_value(answer.get("legend")) or canonical_json(
                answer.get("legend")
            ) != canonical_json(legend):
                invalid()
    return dict(raw)


def valid_answer(question: Any, answer: Any, error: type[DecisionsError]) -> bool:
    try:
        validate_result(
            {
                "model": "cached",
                "usage": {"input_tokens": 0, "output_tokens": 0},
                "answers": {"q": answer},
            },
            {"q": question},
            error,
        )
        return True
    except (DecisionsError, TypeError, ValueError, OverflowError):
        return False
