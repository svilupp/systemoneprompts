# Compatibility policy

The TOML definition format is versioned independently from package versions.
The `conformance/v1` corpus is the executable compatibility boundary.

- Additive fields and new examples may remain within `v1` when old fixtures
  keep their meaning.
- A changed diagnostic code, native question shape, factor truth table, or
  state assertion semantics requires a compatibility note and usually a new
  corpus version.
- Package-specific APIs may be idiomatic, but generated definitions must keep
  literal IDs, answer field names, and factor semantics identical.
- Deterministic checks must not contact TypeSafe. Live adapters are separate,
  opt-in commands and may be skipped when credentials are absent.

## Native TypeSafe default (2026-12-17)

Unpinned native calls and TypeSafe cascade entries now request `jev-1.16.0`.
Previously they requested the moving alias `jev-latest`. To keep following
that alias, set the model explicitly. Environment overrides still apply.
Cache keys include the requested model, so the new default starts with a
cold cache. OpenRouter and the legacy Cloudflare route keep their own IDs.

## TypeSafe / JEV HTTP client (2026-09-20)

Live commands use a native HTTP client. TypeScript uses global `fetch`.
Python depends on `pydantic` and `httpx2`.

| Item | Evidence |
| --- | --- |
| Auth | `TYPESAFE_API_KEY` as `Authorization: Bearer …`. Cloudflare mode uses `CLOUDFLARE_API_TOKEN` when `apiKey` / `api_key` is omitted. Explicit OpenRouter mode reads `OPENROUTER_API_KEY`. The legacy base-URL swap accepts that key as `apiKey` / `api_key` or `TYPESAFE_API_KEY`. |
| Base URL | `TYPESAFE_BASE_URL`, default `https://api.typesafe.ai`. OpenRouter Decisions: `https://openrouter.ai/api/alpha` with `OPENROUTER_BASE_URL`; legacy swap: `https://openrouter.ai/api`. |
| Routing options | TypeScript `apiKey`, `baseURL`, `cloudflareAccountId`; Python `api_key`, `base_url`, `cloudflare_account_id`. |
| OpenRouter models | `~typesafe/jev-latest`, `typesafe/jev-1.13`, or `openai/gpt-6-luna-decisions`; native model IDs do not translate automatically. |
| Cloudflare | `CLOUDFLARE_ACCOUNT_ID` routes to `https://api.cloudflare.com/client/v4/accounts/{id}/ai/run` with `{ model: "typesafe/jev", input: { state, questions } }`. Unwraps a Workers AI envelope to `{ model, answers, usage }` whether `answers` is nested once or twice. Mutually exclusive with `TYPESAFE_BASE_URL`. TOML `model` and CLI `--model` do not change the catalog id. Token permission: Account → Workers AI → Read. |
| Native call | TypeScript `TypeSafeClient.systemOne({ state, questions, model })`; Python `await TypeSafeClient.system_one(state=..., questions=..., model=...)` |
| Response | Contract shape is `{ model, answers, usage }` with noul/choice/score objects. TypeScript leaves unknown JSON fields on the object; Python validation strips them (including `usage.cost`). |
| Cache hook | TypeScript intercepts `fetch`; Python wraps `httpx2.BaseTransport`. Same per-question cache records. Cloudflare rewrite sits inside the cache so keys stay System One JSON `{ state, questions, model }`. Passing a cache as `fetch` / `transport` without that inner wrap skips the rewrite. |
| Injected transport | TypeScript `new TypeSafeClient({ fetch, timeout })`; Python `TypeSafeClient(http_client=..., transport=..., timeout=...)` |
| Python pin | `pydantic>=2.13,<3` and `httpx2>=2.13,<3` |

The TypeScript package intercepts `fetch`. Python intercepts the HTTP transport
and writes the same per-question cache records (`hash`, `requestedModel`,
`reportedModel`, `answer`, serialized like `JSON.stringify(entry, null, 2)`), so
a cache directory written by either package is byte-identical and can be shared
in both directions. A request body without a `state` key hashes differently
from `state: null` in both packages.

Documented Python-only surfaces:

- Generated filename `<stem>_generated.py` versus TypeScript `<stem>.generated.ts`.
- `run --answers` remains an explicit offline CLI path.
- `run_many` / `walk_taxonomy` take a System One client, matching the TypeScript
  signatures (`beamWidth` validation name is preserved in errors). `run_many`
  captures `Exception` per item; `BaseException` (`KeyboardInterrupt`,
  `CancelledError`) propagates, where the TypeScript version catches everything.
- In TypeSafe mode, `create_client(cache=True, transport=...)` routes misses through the caller's
  transport; `cache=True` with a caller `http_client` is rejected
  (`cache-transport`) rather than silently uncached.

Known behavioural divergences from the TypeScript CLI:

- The Python client validates System One responses with pydantic before
  systemoneprompts evaluates factors. A malformed answer (for example a Score answer
  without `score`) fails the `eval` case at the provider step, so that case
  records no question statistics. The TypeScript CLI records question
  statistics first and then fails factor evaluation. Error counts and exit
  codes match; per-question totals can differ for such cases.
- Runtime-specific text differs where each language's parser speaks: TOML syntax
  messages (`tomllib` vs `smol-toml`), JSON parse errors, OS error strings, and
  argument-parser usage lines. Diagnostic codes, positions, and exit codes match.

## OpenAI Decisions and reserved provider scalar (2026-10-07)

`provider` is reserved for `"typesafe"`, `"openai"`, `"cloudflare"`, `"gemini"`, and `"openrouter"`. Definitions that used
this scalar for other application metadata must move that value into `[data]`.
Definitions without `provider` retain identical generated output. Selected
providers appear only in generated `meta.provider`; questions, assertions, and
factors remain provider-independent. Concrete clients keep their explicit choice.

The optional OpenAI client uses the same native results and pattern interfaces.
Its strict whole-response validation is shared across languages. Single-option
Choice definitions remain valid for TypeSafe but fail OpenAI preflight with
`openai-choice-min-options`. Empty Noul tasks fail `openai-question-empty` and
explicit blank OpenAI models fail `openai-model-empty` before network I/O.
OpenAI caching now reuses the TypeSafe per-question interceptor and record format.
A private inner adapter translates only misses. Provider/version/endpoint
namespaces isolate observations; no existing TypeSafe hash or path changed.
An optional entry validator leaves the default cache behavior unchanged while
invalid OpenAI records become misses. Final validation rejects malformed merges.
`openai-cache-transport` replaces the initial unsupported-cache diagnostic for
incorrect raw transport composition; valid CLI `--cache` now works.

`make check-cache-parity` proves both runtimes read each other's records and
write byte-identical records under identical scoped paths. Deterministic tests
cover partial hits, zero-usage all hits, refresh/read-only modes, invalid records,
refusal, literal IDs, and scoped stats/clear. Packed consumer checks exercise the
dev factories as well as both concrete REST clients.

The [Decisions guide](https://developers.openai.com/api/docs/guides/decisions)
and [API reference](https://developers.openai.com/api/reference/resources/decisions/methods/create)
were rechecked on 2026-12-16. Direct OpenAI preflight now rejects more
than 400 questions (`openai-question-limit`) or more than ten Score levels
(`openai-score-max-levels`). The definition contract is unchanged.

## Gemini Decision 2 and Clef 2 (2026-12-16)

The [Gemini Decisions API](https://aistudio.google.com/docs/decisions-api)
uses a shared input and questions keyed by ID. The new `gemini` provider
translates native text and JSON, preserves score rubrics, and uses a separate
cache scope. [Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/)
adds `clef-2` and `@cf/cloudflare/clef-2` to the existing Cloudflare provider.
Both aliases select the same cache records. The prior `clef` default and existing
provider caches are unchanged. See the [provider contract](SPEC.md#providers)
for request limits and the [live test guide](provider-live-validation.md#direct-decisions-checks) for reproduction steps.

## Cloudflare Clef and Clef Flash (2026-10-07)

`provider = "cloudflare"` is an additive valid value, covered by the shared provider
selection corpus. Definitions without this provider retain their generated output.
The new clients use native System One state, questions, and answers through Cloudflare's
Clef REST routes. Existing `TypeSafeClient` Cloudflare mode continues to use Jev.

Provider-specific preflight rejects more than 64 questions, fewer than two Choice
options, more than ten Score levels, and Noul tasks without instructions or outcome
criteria. Missing instructions otherwise receive the same default used by OpenAI.
Arbitrary literal IDs map to valid transport IDs and return under their original keys.
Multimodal extensions are outside this integration.

The shared Cloudflare fixtures cover wire requests, structured rubrics, ID mapping,
answer validation, and compatibility errors. Cache records retain their format;
`cloudflare-decisions/v1` scopes isolate endpoints and canonical model keys isolate
Clef from Clef Flash. `make check-cache-parity` verifies both provider namespaces in
both languages. Both package release suites and both-model live cache tests passed.

Cloudflare's [Clef](https://developers.cloudflare.com/workers-ai/models/clef/) and
[Clef Flash](https://developers.cloudflare.com/workers-ai/models/clef-flash/) documentation
and authenticated Workers AI model schema were checked on 2026-10-07.

## OpenRouter endpoint configuration

`openrouter` is an additive provider value. The newly reserved `base_url` scalar
is validated as an HTTP(S) endpoint and retained in generated metadata. Definitions
that previously used invalid `base_url` metadata now receive a `base-url` error.
Omitted provider and endpoint fields preserve native defaults. Jev and Luna use
OpenRouter native questions; direct OpenAI retains its separate Decisions codec.
Gateway cache scopes isolate endpoints and models from direct providers.

## Ordered model fallback

In 0.5.1, an invalid body after 2xx headers can send the full input to the
next configured model. In 0.5.0 this ended the call. Review the destinations
and potential extra charges before upgrading. If the final entry also
returns an invalid body, `CascadeError.reason` is now `exhausted`. A 2xx
refusal or Gemini prompt block stops the cascade and records `refusal` in
the attempt history. A non-null provider `error` or `success: false` stops
the cascade even alongside complete answers. Only the winner's usage is reported.

A fallback model can disagree with an answer from a partial result. If one
answer must independently prevent an action, evaluate it separately from
optional questions and enforce that decision in the application.

The [cascade table](SPEC.md#model-cascades) extends v1. Scalar and omitted
providers keep their defaults, retries, cache behavior and generated output.
Existing 0.4.0 checked readers reject the legacy `[provider]` table with
`provider-value` and ignore a root `[cascade]` table with an `unknown-table`
warning, so they would call the default provider. Upgrade readers before
switching definitions. Restore scalar definitions and regenerate modules
before downgrading. A root `timeout_ms` remains ordinary metadata. Put the
limit inside `[cascade]`.

The root `cascade` key is now reserved. A scalar `cascade` metadata value
yields `cascade-entry`; rename it. Root `name` metadata keeps no routing
meaning.

The `[provider]` table with `cascade = [{ name = "typesafe", model = "..." }]`
remains supported, including name-only entries, and normalizes to the same
`providerPlan` / `provider_plan` as the equivalent `[cascade]` table. Both
lists accept `{ provider, model }` entries. When `provider` is present, `name`
is a legacy alias for `model`; `provider`, `name` and `model` together are
rejected. Generated plans keep their `cascade` of `{ name, model }` entries, so
compiled consumers and `CascadePlan` read types are unchanged. `CascadeClient`
also accepts the `{ models, timeoutMs }` literal (`timeout_ms` in Python).

Each configured provider must support the full request and have credentials.
Only native TypeSafe is selected by a cascade entry with provider `typesafe`. Legacy
Cloudflare Jev routing via the account environment remains a single-provider
feature. Calls across providers can incur multiple charges, and scores from
different models can have different calibration.

Run `make check-cascades` from the root for offline CLI timing, fallback,
diagnostic and eval checks under Node, Bun and Python.
