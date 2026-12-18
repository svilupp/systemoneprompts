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
  names a `provider` and an optional exact `model`. Generated modules export
  the plan as `provider_plan`.
- `CascadeClient` runs a generated plan inside
  `async with CascadeClient(provider_plan) as client:`. It also accepts a
  `CascadeModels` dict such as
  `{"timeout_ms": 1000, "models": [{"provider": "typesafe", "model": "jev-1.16.0"}]}`.
  The first valid response wins. Timeouts, network failures and HTTP 408, 429
  and 5xx move to the next entry. Other errors stop the call.
  Cancelling the task stops the call.
- TOML and client `timeout_ms` bound each attempt. The default is 10000 ms.
  Failed attempts log a redacted `cascade.attempt_failed` event on the
  `systemoneprompts.cascade` logger. Results and `CascadeError` expose
  `call_id` and ordered `attempts`.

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
- `CascadePlan` and generated `provider_plan` keep their shape.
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

## 0.3.0 - 2026-10-18

- Add experimental native PNG/JPEG image assets and typed Box questions and answers.
- Add static/runtime asset declarations, relocatable generated image bundles, CLI bindings, and whole-request image caching.
- Add image examples, offline localization scoring, and explicit live vision checks.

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

- First Python release for shared TOML decision definitions.
- Validation, factors, clients, CLI tools, caching, and conformance checks.
- Documented OpenRouter via `base_url` / `TYPESAFE_BASE_URL`. Put the OpenRouter
  key in `TYPESAFE_API_KEY`.
- Cloudflare Workers AI via `cloudflare_account_id` / `CLOUDFLARE_ACCOUNT_ID`
  and `CLOUDFLARE_API_TOKEN`. Exclusive with `TYPESAFE_BASE_URL`.
