# systemoneprompts

Define decision questions, required state, and Boolean factors in TOML.
Validate definitions and generate typed modules for TypeScript or Python.

## Install

| Package | Command | Requires |
| --- | --- | --- |
| [TypeScript](packages/typescript/README.md) | `npm install systemoneprompts` or `bun add systemoneprompts` | Node 20+ or Bun |
| [Python](packages/python/README.md) | `pip install systemoneprompts` | Python 3.11+ |

Each package README includes a working example. Both packages ship the same
thirteen examples.

## Providers

Provider interfaces are not 1:1; supported features and limits vary by provider
and model. Check compatibility before switching providers.

The same `TypeSafeClient` talks to native TypeSafe, OpenRouter, and Cloudflare
Workers AI. `OpenAIDecisionsClient` calls OpenAI Decisions with the same native
questions and normalized answers. `GeminiDecisionsClient` calls Gemini Decision 2.
`CloudflareDecisionsClient` selects Clef, Clef 2, or Clef Flash.
Legacy Cloudflare mode requires the default TypeSafe base URL.

| Host | Auth | How to select | Model to send |
| --- | --- | --- | --- |
| Native TypeSafe (`https://api.typesafe.ai`) | `TYPESAFE_API_KEY` | default | `jev-1.13.0` / `jev-latest` |
| OpenRouter Decisions | `OPENROUTER_API_KEY` | TOML `provider = "openrouter"` or CLI `--provider openrouter` | `~typesafe/jev-latest` / `openai/gpt-6-luna-decisions` |
| OpenAI Decisions (`https://api.openai.com/v1/decisions`) | `OPENAI_API_KEY` | TOML `provider = "openai"` or CLI `--provider openai` | `gpt-6-luna` |
| [Gemini Decisions](https://aistudio.google.com/docs/decisions-api) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | TOML `provider = "gemini"` or CLI `--provider gemini` | `gemini-decision-2` |
| Cloudflare Clef / [Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/) / Clef Flash | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | TOML `provider = "cloudflare"` or CLI `--provider cloudflare` | `clef` / `clef-2` / `clef-flash` |
| Cloudflare Workers AI (Jev) | `CLOUDFLARE_API_TOKEN` | `CLOUDFLARE_ACCOUNT_ID` | catalog `typesafe/jev` (set by the client) |

OpenRouter Decisions uses `https://openrouter.ai/api/alpha/decisions`. Set
`OPENROUTER_API_KEY` and select `provider = "openrouter"`; use `OPENROUTER_BASE_URL`,
TOML `base_url`, or CLI `--base-url` to override its base. The older TypeSafe
base-URL swap remains available. In TypeSafe mode, `CLOUDFLARE_ACCOUNT_ID`
selects legacy Cloudflare Jev; unset it for native TypeSafe. Legacy
`TypeSafeClient` Cloudflare/Jev mode rewrites
`{ state, questions, model }` to
`POST https://api.cloudflare.com/client/v4/accounts/{id}/ai/run` with
`{ model: "typesafe/jev", input: { state, questions } }` and unwraps the
envelope. TOML `model` and CLI `--model` do not change that catalog id.
`--cache` wraps Cloudflare inside the cache so keys stay System One JSON.
Code samples live in the [TypeScript](packages/typescript/README.md#providers)
and [Python](packages/python/README.md#providers) READMEs.

`OpenAIDecisionsClient` adds OpenAI's Decisions backend with the same questions
and normalized answers. Set `OPENAI_API_KEY`, then select `provider = "openai"`
in TOML or `--provider openai` on `run` / `eval`. It defaults to `gpt-6-luna`;
explicit model pins are preserved. `--cache` reuses the local per-question cache,
with a provider/version/endpoint scope for OpenAI.

Native TypeSafe also supports experimental PNG/JPEG assets and Jev 1.14 `box`
questions. Pin `jev-1.14.0` for Box and pass `--experimental-images`; `jev-latest`
still selects 1.13 as of 2026-10-16. Declare static files and runtime slots in
`[assets]`, and reference them as `<asset:id>` in question strings or state.
Generated modules ship static images in a companion `.assets` directory.
See the [image and Box guide](docs/vision.md) and example 13 in either package.

`CloudflareDecisionsClient` defaults to `clef`. Select `clef-2` or `clef-flash` explicitly.
It supports the same JEV questions and JSON/text state, including structured instructions and criteria.
Full catalog model IDs are aliases. Calls are limited to 64 questions; arbitrary
application IDs are mapped and restored. Image/video extensions are outside this
integration. `--cache` isolates Cloudflare Decisions from other providers and keeps
each Clef model separate. See [example 12](packages/typescript/examples/12-cloudflare-decisions/README.md).

### Using one definition across providers

Run these commands from a package directory with the corresponding credentials.
The example pins its model, so each command overrides both provider and model.

```sh
ticket=examples/12-cloudflare-decisions
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider cloudflare --model clef-2 --cache
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider gemini --model gemini-decision-2 --cache
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider openai --model gpt-6-luna --cache
```

For a portable batch use 1–64 questions, 2–255 Choice alternatives, and 2–10
nonempty Score levels. These adapters support text and JSON state. Images and
Box questions remain exclusive to the native TypeSafe integration. Validate
factor thresholds on labeled cases when switching models.

## OpenRouter Decisions

Set `OPENROUTER_API_KEY`, then choose either model in your definition:

```toml
provider = "openrouter"
model = "~typesafe/jev-latest" # or "openai/gpt-6-luna-decisions"
base_url = "https://openrouter.ai/api/alpha" # optional

[questions.is_urgent]
type = "noul"
instructions = "Does this message convey urgency?"
```

```sh
systemoneprompts run decisions.toml --state state.json --cache
systemoneprompts run decisions.toml --state state.json --model openai/gpt-6-luna-decisions
systemoneprompts cache stats --provider openrouter
```

Constructor equivalents: TypeScript `new TypeSafeClient({provider: "openrouter"})`;
Python `TypeSafeClient(provider="openrouter")` from `systemoneprompts.client`.
Pass `apiKey` / `api_key` and `baseURL` / `base_url` to override environment settings.
`OPENROUTER_BASE_URL` sets the default base; `--base-url` overrides TOML and environment.
OpenRouter models use the native question format, including Luna. The direct
`OpenAIDecisionsClient` retains its OpenAI format and accepts `OPENAI_BASE_URL`.
See the [OpenRouter Decisions reference](https://openrouter.ai/docs/api/api-reference/alphadecisions/submit-a-decisions-request).

## 0.3.0 release record

Adds experimental native PNG/JPEG assets and Jev 1.14 Box questions in both
languages, with generated image bundles and shared whole-request image caching.
See the [image and Box guide](docs/vision.md) for opt-in and provider limits.

## 0.2.0 release record

Adds OpenAI Decisions in both languages, provider selection, and local caching.
The 0.2.0 `provider` values were `typesafe`, `openai`, `openrouter`, and `cloudflare`.
Existing definitions that omit it keep their behavior. OpenAI supports text/JSON
state and Noul, Choice, and Score questions; multimodal input is outside this API.
Other explicit model IDs pass through to the selected provider, which validates
availability. The OpenAI integration is verified with `gpt-6-luna`.

See the [changelog](CHANGELOG.md) for release notes and the dated
[provider benchmark](docs/provider-benchmark.md) for the comparison across all providers.

## Development

Install dependencies from each package directory with
`bun install --frozen-lockfile` or `uv sync --locked --dev`. From the repository root:

```sh
make check
make release-check-typescript
make release-check-python
```

Regenerate the Python lockfile with `uv --no-config lock` from `packages/python`
to avoid recording user-level resolver settings that are absent in CI.

Checks use `scripts/run-quiet.sh`: short output on success, full logs on failure.
The [live validation record](docs/provider-live-validation.md) covers both languages.
Live provider tests are separate. Run all documented provider/model variations
in both languages with:

```sh
python3 tools/run-live-providers.py --live --report /tmp/provider-matrix.json
```

The runner loads repository-root `.env` and exported variables, preserves exported
values, and reports missing credentials as skips. See the package live guides for
coverage and the local Cloudflare token alias.

Both packages follow the [v1 specification](docs/SPEC.md) and
[shared test cases](conformance/v1/). After editing shared files, run
`make sync-shared`.

## Publish

```sh
make publish-typescript
make publish-python
```

Each command runs release checks, builds, and uploads its package.
See [releasing](docs/releasing.md) for setup.
