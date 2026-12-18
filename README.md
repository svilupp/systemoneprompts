# systemoneprompts

Define decision questions, required state, and Boolean factors in TOML.
Validate definitions and generate typed modules for TypeScript or Python.

## Install

| Package | Command | Requires |
| --- | --- | --- |
| [TypeScript](packages/typescript/README.md) | `npm install systemoneprompts` or `bun add systemoneprompts` | Node 20+ or Bun |
| [Python](packages/python/README.md) | `pip install systemoneprompts` | Python 3.11+ |

Each package README starts with a working example. This repository includes
the same 14 examples for [TypeScript](packages/typescript/examples/) and
[Python](packages/python/examples/). The [authoring skill](packages/typescript/docs/skills/systemoneprompts/SKILL.md)
also ships in the npm package.

## Providers

Both packages use the same TOML questions and return the same Noul, Choice,
and Score answer shapes. For a single provider the CLI selects a client from
`--provider`, then TOML `provider`, then `typesafe`. Application code constructs
the client directly.

| Host | Auth | How to select | Model to send |
| --- | --- | --- | --- |
| Native TypeSafe (`https://api.typesafe.ai`) | `TYPESAFE_API_KEY` | default | `jev-1.16.0` by default |
| OpenRouter Decisions | `OPENROUTER_API_KEY` | TOML `provider = "openrouter"` or CLI `--provider openrouter` | `~typesafe/jev-latest` / `openai/gpt-6-luna-decisions` |
| OpenAI Decisions (`https://api.openai.com/v1/decisions`) | `OPENAI_API_KEY` | TOML `provider = "openai"` or CLI `--provider openai` | `gpt-6-luna` |
| [Gemini Decisions](https://aistudio.google.com/docs/decisions-api) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | TOML `provider = "gemini"` or CLI `--provider gemini` | `gemini-decision-2` |
| Cloudflare Clef / [Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/) / Clef Flash | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | TOML `provider = "cloudflare"` or CLI `--provider cloudflare` | `clef` / `clef-2` / `clef-flash` |
| Cloudflare Workers AI (Jev) | `CLOUDFLARE_API_TOKEN` | `CLOUDFLARE_ACCOUNT_ID` | catalog `typesafe/jev` (set by the client) |

OpenRouter Decisions uses `https://openrouter.ai/api/alpha/decisions`. Set
`OPENROUTER_API_KEY` and select `provider = "openrouter"`; use `OPENROUTER_BASE_URL`,
TOML `base_url`, or CLI `--base-url` to override its base. The older TypeSafe
base-URL swap remains available. For a single TypeSafe provider,
`CLOUDFLARE_ACCOUNT_ID` selects legacy Cloudflare Jev. Unset it for native
TypeSafe. A `typesafe` cascade entry always uses native TypeSafe. Legacy
`TypeSafeClient` Cloudflare/Jev mode rewrites
`{ state, questions, model }` to
`POST https://api.cloudflare.com/client/v4/accounts/{id}/ai/run` with
`{ model: "typesafe/jev", input: { state, questions } }` and unwraps the
envelope. TOML `model` and CLI `--model` do not change that catalog id.
`--cache` wraps Cloudflare inside the cache so keys stay System One JSON.
Code samples live in the [TypeScript](packages/typescript/README.md#providers)
and [Python](packages/python/README.md#providers) READMEs.

### Model cascades

List models in the order you want to try them. In each entry, `provider`
selects where the request goes (endpoint and credentials) and `model` is the
exact model ID sent there. Repeat a provider to try another model on the same
service. Configure credentials for every listed provider. Each can receive
the full input.

```toml
[cascade]
timeout_ms = 1000
models = [
  { provider = "typesafe", model = "jev-1.16.0" },
  { provider = "openrouter", model = "typesafe/jev-1.16" },
  { provider = "openai", model = "gpt-6-luna" },
]
```

This tries Jev 1.16 on native TypeSafe, then Jev 1.16 through OpenRouter, then
the specified OpenAI model. The first two can reach the same upstream model,
but they use different endpoints, credentials and model IDs. Omit `model` to
use that provider's default. The model ID never selects a provider, and a bare
model string is not an entry. Each model gets one attempt of up to **one second**.
A 503 after 80 ms starts the next call immediately. Three slow models use
at most three seconds of waiting, plus local overhead. A one-entry list
gives a single model the same timeout control. If you omit `timeout_ms`,
each attempt gets 10 seconds.

The first complete, valid response wins, even at low confidence. Timeouts,
network failures and HTTP 408, 429 or 5xx trigger fallback. Starting in
0.5.1, an empty, incomplete or malformed 2xx response also triggers fallback.
Each attempt asks every question again. The client discards partial answers.
Explicit refusals and provider blocks stop the call.

Every failed attempt emits an ERROR event to stderr, even on recovery.
`run --json` includes the ordered `attempts` and the winner's usage.
A provider may still charge for a failed attempt.

Try [example 14](packages/typescript/examples/14-model-cascade/ticket.toml)
in either package with `systemoneprompts run examples/14-model-cascade/ticket.toml --state examples/14-model-cascade/state.json --json`.
See the [cascade contract](docs/SPEC.md#model-cascades) for restrictions and
the package READMEs for reusable clients.

### Direct Decisions clients

| Client | Default model | Questions per request | Choice options | Score levels |
| --- | --- | --- | --- | --- |
| `CloudflareDecisionsClient` | `clef` | 1–64 | 2–255 | 2–10 |
| `GeminiDecisionsClient` | `gemini-decision-2` | 1–1,000 | 2–255 | 2–255 |
| `OpenAIDecisionsClient` | `gpt-6-luna` | 1–400 | 2–255 | 2–10 |

Select Clef 2 with `--model clef-2`. Its full catalog ID
`@cf/cloudflare/clef-2` uses the same cache entries. For Gemini, the first
nonblank key wins in the order `GEMINI_API_KEY`, then `GOOGLE_API_KEY`.
The CLI loads `.env` from the current directory. Keep credentials out of
definitions, examples, and generated modules.

### Native TypeSafe images

Native TypeSafe supports experimental PNG/JPEG assets and Jev 1.14 `box`
questions. Pin `jev-1.14.0` for Box and pass `--experimental-images`.
Declare static files and runtime slots in
`[assets]`, and reference them as `<asset:id>` in question strings or state.
Generated modules ship static images in a companion `.assets` directory.
See the [image and Box guide](docs/vision.md) and example 13 in either package.

### Using one definition across providers

Run [example 12](packages/typescript/examples/12-cloudflare-decisions/README.md)
from either package directory with the CLI installed. A provider change keeps
any TOML `model` and `base_url` pins. This example sets `model` and leaves
`base_url` unset.

```sh
ticket=examples/12-cloudflare-decisions
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider cloudflare --model clef-2 --cache
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider gemini --model gemini-decision-2 --cache
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider openai --model gpt-6-luna --cache
```

These clients accept text and JSON state. For portability, use nonempty Score
levels and short Choice labels without surrounding whitespace. See the
[provider contract](docs/SPEC.md#providers) for exact limits. The cache separates
providers, endpoints, and models. Validate factor thresholds on labeled cases
when switching models.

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

## 0.5.0 release record

Both packages add ordered model fallback with a root `[cascade]` table and
`CascadeClient`. Each entry pairs a `provider` with an optional exact `model`.
Existing `[provider]` cascade lists and generated plans keep working. Upgrade
readers before adopting `[cascade]`. Unpinned native TypeSafe calls now
request `jev-1.16.0` instead of `jev-latest`. See [Model cascades](#model-cascades)
and the [compatibility notes](docs/compatibility.md).

## 0.4.0 release record

Both packages add Gemini Decision 2 and Cloudflare Clef 2. Direct OpenAI
Decisions now checks batch and Score limits locally. Existing provider
defaults stay the same. See [Direct Decisions clients](#direct-decisions-clients)
for limits and [example 12](packages/typescript/examples/12-cloudflare-decisions/README.md)
for switching providers.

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
[provider benchmark](docs/provider-benchmark.md) for the models tested in that run.

## Development

Install dependencies from each package directory with
`bun install --frozen-lockfile` or `uv --no-config sync --locked --dev`. From the repository root:

```sh
make check
make release-check-typescript
make release-check-python
```

Regenerate the Python lockfile with `uv --no-config lock` from `packages/python`
to avoid recording user-level resolver settings that are absent in CI.

Checks use `scripts/run-quiet.sh`: short output on success, full logs on failure.
The [live test guide](docs/provider-live-validation.md) includes a focused check
for all three direct Decisions clients. To run the default matrix in both languages:

```sh
sh packages/typescript/scripts/run-quiet.sh "Live providers" -- python3 tools/run-live-providers.py --live --report /tmp/provider-matrix.json
```

The runner loads repository-root `.env` and exported variables, preserves exported
values, and reports missing credentials as skips. Add `--require-credentials`
to fail on skips. Keep reports outside the repository.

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
