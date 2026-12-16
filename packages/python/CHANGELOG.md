# Changelog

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
