# Changelog

## 0.5.0 - 2026-12-17

### Added

- Ordered model fallback with a root `[cascade]` table. Each `models` entry
  names a `provider` and an optional exact `model`; omit `model` for that
  provider's default. A model ID never selects a provider. Inline arrays,
  `[[cascade.models]]` and dotted keys are equivalent.
- `CascadeClient` in both packages runs a generated plan or a
  `{ models, timeoutMs }` literal (`timeout_ms` in Python). The first valid
  response wins. Timeouts, network failures and HTTP 408, 429 and 5xx move to
  the next entry; other errors stop the call.
- `timeout_ms` bounds each attempt (default 10000 ms) with no inner retries.
  Every failed attempt logs a redacted `cascade.attempt_failed` ERROR event.
  Results, `run --json`, `CascadeError` and eval reports carry a `call_id` and
  ordered attempt history.

### Changed

- Native TypeSafe calls without a model pin, including unpinned `typesafe`
  cascade entries, request `jev-1.16.0` instead of `jev-latest`. TOML `model`,
  `--model`, `TYPESAFE_MODEL` and `TYPESAFE_DEFAULT_MODEL` still override it.
  Pin `jev-latest` to keep following the alias.
- The root `cascade` key is reserved. Scalar `cascade` metadata is now a
  `cascade-entry` error. A root `[cascade]` cannot be combined with root
  `provider`, `model` or `base_url`, or CLI routing flags (`cascade-conflict`).
- Cascades accept text and JSON only: assets, Box and the development cache
  are rejected (`cascade-unsupported`).

### Compatibility

- `[provider]` tables with `cascade = [{ name = "...", model = "..." }]` keep
  working and normalize to the same generated plan. In either list, `name` is
  the provider when `provider` is absent and an alias for `model` when
  `provider` is present. `provider`, `name` and `model` together are rejected.
- Generated `providerPlan` / `provider_plan` keep their `cascade` of
  `{ name, model }` entries, so existing consumers compile unchanged.
- Upgrade every reader before adopting `[cascade]`. 0.4.0 warns about the
  unknown table and calls the default provider instead.

## 0.4.0 - 2026-12-16

### Added

- Run Gemini Decision 2 with `GeminiDecisionsClient` or `--provider gemini`.
  The adapter preserves question IDs and structured Score legends, and supports
  per-question caching. Set `GEMINI_API_KEY` or `GOOGLE_API_KEY`.
- Select Cloudflare Clef 2 with `--provider cloudflare --model clef-2`.
  The full ID `@cf/cloudflare/clef-2` shares the same cache entries.
  The Cloudflare default remains `clef`.

### Changed

- Direct OpenAI Decisions rejects requests above 400 questions or 10 Score
  levels before cache lookup or network I/O.
- The live test runner accepts repeated `--model` filters, limits provider
  credentials to the selected probe, and redacts account IDs and local paths
  from reports.

## 0.3.0 - 2026-10-18

### Added

- Native TypeSafe JSON/base64 image assets and Jev 1.14 Box questions, with
  explicit experimental opt-in and local provider compatibility checks.
- Static TOML assets, declared runtime slots, content-addressed generated bundles,
  and whole-request image caching shared by TypeScript and Python.
- Presence plus Box examples, an opt-in live vision lane, and separate offline
  presence/IoU scoring for held-out localization data.

## 0.2.0 - 2026-10-07

### Added

- OpenAI Decisions, OpenRouter Decisions, and Cloudflare Clef/Clef Flash in both
  packages, with provider selection, endpoint overrides, examples, and live checks.
- Scoped per-question caching across providers, cache management, and
  cross-language cache parity checks.

### Changed

- TOML `provider` is reserved for `typesafe`, `openai`, `openrouter`, or `cloudflare`.
- Python requires `pydantic` and `httpx2`; the optional `live` extra is removed.

### Fixed

- Retry payload snapshots and sample evaluation labels.

## 0.1.0

- First release of the TypeScript and Python packages.
- Shared TOML definitions, validation, factors, clients, CLI tools, and conformance checks.
