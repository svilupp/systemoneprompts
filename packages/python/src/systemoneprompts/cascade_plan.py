"""Plain-data routing plans shared by definitions, generated code and clients."""

from __future__ import annotations

from collections.abc import Callable
from typing import Literal, NotRequired, Required, TypedDict, cast

from .diagnostics import Diagnostic, SourceLocation, diagnostic

CascadeProvider = Literal["typesafe", "openai", "cloudflare", "gemini", "openrouter"]
PROVIDERS = ("typesafe", "openai", "cloudflare", "gemini", "openrouter")
# Where a route comes from: the legacy `[provider]` table (`cascade` list), the
# root `[cascade]` table (`models` list), or a literal client plan (either list).
CascadeForm = Literal["provider", "cascade", "client"]


class CascadeEntry(TypedDict):
    """Normalized plan entry: `name` is the provider and `model` the optional model ID."""

    name: CascadeProvider
    model: NotRequired[str]


class CascadePlan(TypedDict, total=False):
    """Normalized plan exposed by parsers and generated modules as `provider_plan`."""

    cascade: Required[list[CascadeEntry]]
    timeout_ms: int | float


class CascadeModel(TypedDict):
    """One model in the preferred literal form; omit `model` for the provider default."""

    provider: CascadeProvider
    model: NotRequired[str]


class CascadeModels(TypedDict, total=False):
    """Preferred literal form, matching the TOML `[cascade]` table."""

    models: Required[list[CascadeModel]]
    timeout_ms: int | float


_PROVIDER_VALUE = '`provider` must be "typesafe", "openai", "cloudflare", "gemini", or "openrouter", or a table with a cascade'


def read_cascade_plan(
    value: object,
    location: Callable[[str | None, int | None], SourceLocation] | None = None,
    form: CascadeForm = "client",
) -> tuple[int, list[CascadeEntry]] | Diagnostic:
    """Validate either route form and normalize it to the legacy plan entries."""

    def error(
        code: str, message: str, key: str | None = None, index: int | None = None,
    ) -> Diagnostic:
        return diagnostic("error", code, message, location(key, index) if location else None)

    lists = {"provider": ("cascade",), "cascade": ("models",)}.get(form, ("cascade", "models"))
    list_key = next((key for key in lists if key in value), None) if type(value) is dict else None
    label = "cascade" if form == "cascade" or list_key == "models" else "provider"
    if type(value) is dict and (list_key is not None or form == "cascade"):
        for key in value:
            if key not in (list_key, "timeout_ms"):
                return error("cascade-entry", f"{label} table contains an unknown field", key)
    if type(value) is not dict or list_key is None:
        if form == "cascade":
            return error("cascade-entry", "cascade must be a table with a nonempty models array")
        return error("provider-value", _PROVIDER_VALUE)
    entries = value[list_key]
    if type(entries) is not list or not entries:
        return error("cascade-entry", f"{label} {list_key} must be a nonempty array of tables", list_key)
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
        normalized = _read_entry(entry)
        if isinstance(normalized, str):
            return error("cascade-entry", f"cascade entry {index} {normalized}", list_key, index)
        cascade.append(normalized)
    return int(timeout), cascade


def _read_entry(entry: object) -> CascadeEntry | str:
    """Accept `{provider, model}` and the legacy `{name, model}`.

    With `provider` present, `name` is an alias for `model`; otherwise `name` is the provider.
    """
    if type(entry) is not dict:
        return "requires a supported provider name"
    if entry.keys() - {"provider", "name", "model"}:
        return "contains an unknown field"
    has_provider = "provider" in entry
    if {"provider", "name", "model"} <= entry.keys():
        return "cannot combine provider, name and model"
    provider = entry.get("provider" if has_provider else "name")
    if type(provider) is not str or provider not in PROVIDERS:
        return "requires a supported provider" if has_provider else "requires a supported provider name"
    name = cast(CascadeProvider, provider)
    model_key = "name" if has_provider and "name" in entry else "model"
    if model_key not in entry:
        return {"name": name}
    model = entry[model_key]
    if isinstance(model, str) and model.strip():
        return {"name": name, "model": model.strip()}
    return "requires a nonblank model"
