# Changelog

## 0.5.0 - 2026-12-17

### Added

- Ordered model fallback with a root `[cascade]` table whose `models` entries
  name a `provider` and an optional exact `model`. Generated modules export it
  as `provider_plan`.
- `async with CascadeClient(provider_plan) as client`, or pass a
  `CascadeModels` dict such as
  `{"timeout_ms": 1000, "models": [{"provider": "typesafe", "model": "jev-1.16.0"}]}`.
  The first valid response wins. Timeouts, network failures and HTTP 408, 429
  and 5xx advance; other errors stop the call. Task cancellation stops it.
- `timeout_ms` bounds each attempt (default 10000 ms). Failed attempts log a
  redacted `cascade.attempt_failed` event on the `systemoneprompts.cascade`
  logger. Results and `CascadeError` expose `call_id` and ordered `attempts`.

### Changed

- Unpinned native TypeSafe calls request `jev-1.16.0` instead of `jev-latest`.
  TOML `model`, `--model`, `TYPESAFE_MODEL` and `TYPESAFE_DEFAULT_MODEL` still
  override it.
- The root `cascade` key is reserved; scalar `cascade` metadata is an error.
  `[cascade]` conflicts with root `provider`, `model`, `base_url` and CLI
  routing flags, and does not support assets, Box or the development cache.

### Compatibility

- `[provider]` `cascade` lists and `{"name", "model"}` entries keep working.
  With `provider` present, `name` is an alias for `model`; all three together
  are rejected. `CascadePlan` and generated `provider_plan` keep their shape.
- Upgrade readers before adopting `[cascade]`; 0.4.0 ignores it with a warning.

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
