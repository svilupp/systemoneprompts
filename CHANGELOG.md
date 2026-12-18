# Changelog

## 0.5.1 - 2026-12-18

### Fixed

- `CascadeClient` now tries the next configured model when a 2xx response
  is empty, incomplete, malformed or interrupted. Each attempt still sends
  the full request. Only the first complete, valid response supplies answers.
- Explicit refusals and provider blocks still stop the cascade, even if
  another answer is missing. A refused answer or Gemini prompt block in
  a 2xx response now records `reason = "refusal"`. Single-provider retries
  are unchanged.

## 0.5.0 - 2026-12-17

### Added

- Ordered model fallback with a root `[cascade]` table. Each `models` entry
  names a `provider` and an optional exact `model`. Without `model`, the
  provider's default applies. A model ID never selects a provider. Inline
  arrays, `[[cascade.models]]` and dotted keys are equivalent.
- `CascadeClient` in both packages runs a generated plan or a literal plan
  with `models` and a timeout (`timeoutMs` in TypeScript, `timeout_ms` in
  Python).
  The first valid response wins. Timeouts, network failures and HTTP 408, 429
  and 5xx move to the next entry. Other errors stop the call.
- TOML `timeout_ms` bounds each attempt. The default is 10000 ms, with no
  inner retries. Every failed attempt logs a redacted `cascade.attempt_failed`
  ERROR event. Results, `run --json`, `CascadeError` and eval reports include
  a `call_id` and the ordered attempt history.

### Changed

- Unpinned native TypeSafe calls request `jev-1.16.0` instead of `jev-latest`.
  `TYPESAFE_DEFAULT_MODEL` still changes this default, and the CLI also reads
  `TYPESAFE_MODEL`. Both apply to unpinned `typesafe` cascade entries. Pin
  `jev-latest` to keep following the alias.
- Root TOML `model` and `--model` apply to single-provider calls only. A
  cascade rejects them. Pin `model` on each cascade entry instead.
- The root `cascade` key is reserved. Scalar `cascade` metadata is now an
  error. A root `[cascade]` cannot be combined with root `provider`, `model` or
  `base_url`, or with CLI `--provider`, `--model` or `--base-url`.
- Cascades accept text and JSON state. Assets, Box questions and the
  development cache are not supported.

### Compatibility

- Existing `[provider]` tables with a `cascade` list keep working. Both lists
  accept the same entries. Without `provider`, `name` selects the provider.
  With `provider`, `name` supplies the model ID. Using all three keys is an
  error.
- Generated `providerPlan` and `provider_plan` keep their existing shape, so
  current consumers work unchanged.
- Upgrade every reader before adopting `[cascade]`. Version 0.4.0 ignores the
  table with a warning and calls the default provider.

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
