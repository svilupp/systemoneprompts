"""Plain-data routing plans shared by definitions, generated code and clients."""

from __future__ import annotations

from collections.abc import Callable
from typing import Literal, NotRequired, Required, TypedDict

from .diagnostics import Diagnostic, SourceLocation, diagnostic

CascadeProvider = Literal["typesafe", "openai", "cloudflare", "gemini", "openrouter"]
PROVIDERS = ("typesafe", "openai", "cloudflare", "gemini", "openrouter")


class CascadeEntry(TypedDict):
    name: CascadeProvider
    model: NotRequired[str]


class CascadePlan(TypedDict, total=False):
    cascade: Required[list[CascadeEntry]]
    timeout_ms: int | float


def read_cascade_plan(
    value: object,
    location: Callable[[str | None, int | None], SourceLocation] | None = None,
) -> tuple[int, list[CascadeEntry]] | Diagnostic:
    def error(
        code: str, message: str, key: str | None = None, index: int | None = None,
    ) -> Diagnostic:
        return diagnostic("error", code, message, location(key, index) if location else None)

    if type(value) is not dict or "cascade" not in value:
        return error(
            "provider-value",
            '`provider` must be "typesafe", "openai", "cloudflare", "gemini", or "openrouter", or a table with a cascade',
        )
    for key in value:
        if key not in ("cascade", "timeout_ms"):
            return error("cascade-entry", "provider table contains an unknown field", key)
    entries = value["cascade"]
    if type(entries) is not list or not entries:
        return error("cascade-entry", "provider cascade must be a nonempty array of tables", "cascade")
    timeout = value.get("timeout_ms", 10_000)
    if (
        type(timeout) not in (int, float)
        or not 1 <= timeout <= 2_147_483_647
        or int(timeout) != timeout
        or int(timeout) * len(entries) > 2**53 - 1
    ):
        return error(
            "cascade-timeout",
            "cascade timeout must be an integer from 1 to 2147483647 ms with a safe total budget",
            "timeout_ms",
        )
    cascade: list[CascadeEntry] = []
    for index, entry in enumerate(entries, 1):
        prefix = f"cascade entry {index}"
        if type(entry) is not dict or entry.get("name") not in PROVIDERS:
            return error("cascade-entry", f"{prefix} requires a supported provider name", "cascade", index)
        if entry.keys() - {"name", "model"}:
            return error("cascade-entry", f"{prefix} contains an unknown field", "cascade", index)
        model = entry.get("model")
        if "model" not in entry:
            cascade.append({"name": entry["name"]})
        elif isinstance(model, str) and model.strip():
            cascade.append({"name": entry["name"], "model": model.strip()})
        else:
            return error("cascade-entry", f"{prefix} requires a nonblank model", "cascade", index)
    return int(timeout), cascade
