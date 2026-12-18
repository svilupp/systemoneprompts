# systemoneprompts definition contract

Package version: `0.5.1` for TypeScript and Python. Contract version: `v1`.
Package versions and author-owned TOML `version` metadata are independent of
the contract version.

The TypeScript package is the reference
implementation; the Python package is required to match the language-neutral
rules below. Package-specific APIs may be idiomatic, but the parsed questions,
state guarantees, factor truth tables, diagnostics, and generated artifacts
must preserve the same behavior.

## Providers

A scalar TOML `provider` or CLI `--provider` selects one of five backends.
The optional table form orders multiple calls as a [model cascade](#model-cascades).

- `typesafe`: `TypeSafeClient`, native TypeSafe API, `TYPESAFE_API_KEY`.
  The base URL is `https://api.typesafe.ai` (`TYPESAFE_BASE_URL` overrides it).
  The default model is `jev-1.16.0`. Override it with `TYPESAFE_DEFAULT_MODEL`.
  The CLI also accepts `TYPESAFE_MODEL`, ahead of `TYPESAFE_DEFAULT_MODEL`.
- `openai`: `OpenAIDecisionsClient`, direct OpenAI Decisions API,
  `OPENAI_API_KEY`, default model `gpt-6-luna`.
  The base URL is `https://api.openai.com/v1` (`OPENAI_BASE_URL` overrides it).
- `gemini`: `GeminiDecisionsClient`, Gemini Developer API,
  `GEMINI_API_KEY` or `GOOGLE_API_KEY`, default model `gemini-decision-2`.
  The base URL is `https://generativelanguage.googleapis.com/v1beta` (`GEMINI_BASE_URL` overrides it).
- `openrouter`: `TypeSafeClient` with explicit OpenRouter mode,
  `OPENROUTER_API_KEY`, default model `~typesafe/jev-latest`.
  The base URL is `https://openrouter.ai/api/alpha` (`OPENROUTER_BASE_URL` overrides it).
  `openai/gpt-6-luna-decisions` uses the same native wire format on this route.
- `cloudflare`: `CloudflareDecisionsClient`, Cloudflare Workers AI,
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, default model `clef`.
  `clef-2`, `clef-flash`, and all three full catalog IDs are supported.
  The run base URL is `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run`.

Single-provider selection is CLI > TOML > `typesafe`. An explicit model pin survives provider
selection. TOML `base_url` and CLI `--base-url` override the selected endpoint;
credentials stay outside definitions. Provider limits and cache scopes are
specified below.

Legacy `TypeSafeClient` Cloudflare mode remains separate: in `typesafe` mode,
`CLOUDFLARE_ACCOUNT_ID` selects the fixed `typesafe/jev` catalog model. It requires
string-only Score levels and cannot be combined with a custom TypeSafe base URL.

## Model cascades

Use a root `[cascade]` table in place of a scalar provider to try one or more
models in order. Each entry's `provider` selects the endpoint and credentials,
and `model` is the model ID sent to that provider. A model ID alone never
identifies an endpoint or credentials. The same sequence applies to the entire
set of questions.

```toml
[cascade]
timeout_ms = 1000
models = [
  { provider = "typesafe", model = "jev-1.16.0" },
  { provider = "openrouter", model = "typesafe/jev-1.16" },
  { provider = "openai", model = "gpt-6-luna" },
]
```

Native TypeSafe and OpenRouter can serve the same upstream model under
different endpoints, credentials and model IDs, so pin each one explicitly.

### Configuration

- Require a nonempty `models` array of tables. Each entry must contain a
  `provider` from the five providers above and may contain a nonblank string
  `model`. Trim pins and resolve omitted models independently. Repeating a
  provider with a different model is valid. One entry sets a deadline for a
  single model. Inline arrays, `[[cascade.models]]` array-of-tables and
  dotted keys are equivalent TOML spellings.
- The legacy form remains valid: a `[provider]` table whose `cascade` array
  holds entries such as `{ name = "typesafe", model = "..." }`. In
  either list, an entry without `provider` uses `name` as the provider. With
  `provider` present, `name` is a legacy alias for `model`. An entry with
  `provider`, `name` and `model` together is invalid even when the values
  match. Root metadata `name` keeps no routing meaning.
- `timeout_ms` applies to each entry and defaults to 10000. Accept integer-valued
  numbers from 1 to 2147483647. Reject booleans and a total budget above
  9007199254740991 ms (`cascade-timeout`).
- Use `provider-value` for a `[provider]` table missing `cascade`. A root
  `cascade` that is not a table with `models`, invalid lists and entries
  (missing or unsupported provider, bare strings, blank or non-string models
  or aliases) and unexpected fields, including per-entry timeouts, yield
  `cascade-entry`. A root `cascade` with any root `provider` (scalar or table),
  root `model` and `base_url` in either form, CLI `--provider`, `--model`,
  `--base-url` and per-call model overrides conflict with a cascade
  (`cascade-conflict`).
- Use the provider's existing credentials and environment endpoint. The CLI
  loads dotenv. Applications supply the environment themselves. In a cascade,
  `typesafe` selects native TypeSafe even when `CLOUDFLARE_ACCOUNT_ID` is set.
  Each destination must be allowed to receive the whole request. Never forward
  one provider's credentials to another or follow redirects.
- Cascades accept text and JSON. Assets, Box, experimental image flags and
  the development cache (`--cache` or `--cache-root`) are unsupported
  (`cascade-unsupported`). Python's offline `run --answers` still makes no calls.

The parsers and generated modules normalize both forms to the same
`providerPlan` (TypeScript, with `timeoutMs`) or `provider_plan` (Python, with
`timeout_ms`): an ordered `cascade` of `{ name, model? }` entries in which
`name` is the provider. The normalized plan stays separate from scalar
metadata. Both package roots export `CascadeClient`, which accepts a generated
plan or a literal in either shape. Prefer `{ models: [{ provider, model }],
timeoutMs }` (`CascadeModels`; Python `timeout_ms`) for new literals; the
read type of generated plans stays `CascadePlan`. In Python use
`async with CascadeClient(provider_plan) as client` to own the async HTTP
pools. A client can serve concurrent calls. Every call starts at position one.

### Execution and failure

Check and generation stay offline. Validate the entire route, including all
credentials, endpoints and provider-specific request limits, before the first
send. Preflight errors produce a diagnostic without an attempt log. Validate
all eval inputs before dispatch. Each attempt uses the original input snapshot
and the selected provider's encoding. Neither the plan nor `[data]` is sent.

For N entries with timeout T, the overall deadline is dispatch time plus N × T.
Use a monotonic clock. An attempt expires at the earlier of its own start plus T
or the overall deadline. Disable inner retries and backoff. Advance immediately
after an eligible failure, without transferring spare time to later entries.
Three 1000 ms entries allow 3000 ms of scheduled waiting per call. Preflight,
scheduling stalls, cleanup and output may add wall time. For example, Python
may wait for an outstanding DNS lookup when shutting down the event loop.
Cancel local work on expiry and ignore late results. Remote processing and
charges may continue.

- Caller cancellation takes priority and ends the sequence. Use an abort
  signal in TypeScript or task cancellation in Python.
- Act on a non-2xx status when headers arrive, without waiting for the body.
  HTTP 408, 429 and 5xx, timeouts and identified network failures advance
  to the next entry if time remains. Other statuses stop the call.
- Once the client receives 2xx headers, an empty, interrupted, partial or
  malformed body advances to the next entry if time remains. This includes
  invalid JSON, recognized body decoding failures, missing answers, answers
  marked `missing: true` and failed response validation. Discard the entire
  failed result and ask every question again. If the last entry fails this
  way, the cascade is `exhausted`.
- An explicit refusal or provider block stops the call even when other
  answers are missing or malformed. Record `refusal` for a 2xx answer of
  type `refusal` or Gemini `prompt_feedback.block_reason`. Explicit provider
  error envelopes (a non-null `error` or `success: false`) stop the call
  even alongside complete answers. Malformed HTTP headers and unexpected
  errors also stop the call.
- Native TypeSafe and OpenRouter require exact answer IDs and types,
  complete bounded distributions, original Score legends, a nonblank model
  and nonnegative integer token counts before normalization.
- Return the first valid result, even with low confidence. Compute factors
  once on those answers. Never combine providers' answers, recalibrate scores
  or retry a factor or callback failure.

### Results and diagnostics

Cascade results and `run --json` include the winner's `model`, `answers` and
`usage`, plus a per-call UUID `call_id` and ordered `attempts`. Usage covers
only the winner. An attempt records one-based `index`, `provider`,
`requested_model` and whole `elapsed_ms` rounded down. A successful attempt
has `outcome = "success"` and `reported_model`. A failed attempt has
`outcome = "failed"` and `reason` of `http`, `network`, `timeout`, `refusal`,
`response` or `unexpected`. Only an HTTP error includes numeric `status`.
Omit inapplicable fields.

Emit one JSON error per failed attempt, including recovered failures. Use
`console.error` or the `systemoneprompts.cascade` Python logger at ERROR.
CLI logs go to stderr. Each event includes the failed attempt fields,
`level = "ERROR"`, `event = "cascade.attempt_failed"`, `call_id`, `timeout_ms`
and `will_advance` indicating the decision at that instant. Never log raw
errors, bodies, URLs, headers, credentials, questions or state. Replace model
IDs outside the full pattern `[A-Za-z0-9_@~./+-]{1,128}` with `[redacted]`
in attempt summaries.

`CascadeError` carries `call_id`, `attempts`, ordered original `causes` for
programmatic inspection and `reason` of `terminal`, `exhausted` or `budget`
(no time left to start another entry). Do not serialize the causes.
A recovered CLI call succeeds. An unrecovered failure exits 1.

Eval reports use `model = "cascade"` and ordered `cascade_cases` with one-based
`case_index`, `call_id`, `attempts`, nullable one-based `winner_index` and
`error` (null, the cascade error reason or `factor`). Factor errors retain the
winner. Each case gets a fresh budget. Metrics and threshold sweeps describe
the policy as a whole. Use one-entry runs for model-specific calibration.

## Definition shape

A definition is a TOML document with optional scalar metadata (`title`,
`version`, `description`, `model`, `provider`, `base_url`, plus other scalar keys) and recognized
tables `[requires]`, `[questions]`, `[factors]`, `[assets]`, `[data]` and the
optional `[cascade]` and legacy `[provider]` forms described above. The root
`cascade` key is reserved for the route and is never metadata. Unknown top-level tables
produce warnings and are not silently interpreted. `model` is an optional
non-empty string; a blank model is an error. A scalar `provider` must be
exactly `"typesafe"`, `"openai"`, `"cloudflare"`, `"gemini"`, or `"openrouter"`; invalid values produce a positioned
`provider-value` error. The parser exposes `Definition.provider` and preserves
valid selection in `meta.provider`. Omitting it preserves existing behavior.

The parser throws only for invalid TOML. Structural problems are returned as
diagnostics and the invalid entry is omitted. `checkDefinition`/`check_definition`
adds cross-cutting reference, conflict, cycle, and lint diagnostics.

## Application data

`[data]` is an optional application-owned namespace. Its root must be a TOML
table. Beneath it, arbitrary nested JSON-compatible objects, arrays, strings,
booleans, finite numbers, and arrays of tables are preserved verbatim. TOML
dates/times and other non-JSON values are rejected with diagnostics. An absent
or invalid data tree is represented as an empty object/dictionary when the
definition is returned; invalid definitions still fail normal checking and
generation.

systemoneprompts does not assign meaning to child keys, validate application IDs or
placeholders, resolve references, interpolate strings, load files, send data
to TypeSafe, or make factors and questions depend on it. It does not apply
question backtick linting inside data. Applications decide their own schema,
validation and runtime use. Generated TypeScript and Python modules export the
parsed tree as `data`; generated output remains deterministic. Application-only
data therefore has no provider or cache effect unless application code
explicitly projects it into a question or state.

## Questions

At least one question is required. Question IDs are literal TOML keys, including
quoted IDs containing dots. Every question is a table with only `type`,
`instructions`, and `criteria`:

- `noul`: optional `criteria` table with only `true` and `false` entries.
- `choice`: non-empty criteria table with at most 255 labels.
- `score`: criteria array with at least two entries.
- `box`: instructions identify one target in one image; criteria are forbidden.

`instructions` and criteria entries are forwarded verbatim when they are a
string, JSON-compatible table, or JSON-compatible array. TOML dates, times,
cycles, non-finite numbers, and other runtime-only values are rejected. The
resulting objects use the native TypeSafe field names and shapes; no aliases or
implicit question vocabulary are introduced.

Native System One answers under a response `answers` map:

- Noul: type `noul` and a finite `noul` number.
- Choice: type `choice`, a `choice` label, finite `confidence`, and `probabilities` with a finite probability for every criteria label.
- Score: type `score`, a finite `score` expected value (a float between levels, not a level label), finite `confidence`, plus `legend` and `probabilities` keyed by the decimal string of each criteria index (`"0"`, `"1"`, ...).
- Box: type `box`, a `box` object with exactly `top`, `bottom`, `left`, and
  `right`, and `confidence` as a finite number in `[0,1]` or `null`. All edges
  are finite fractions in `[0,1]`; `top < bottom` and `left < right`.

Packages may expose helpers that read those fields and that partition answers into valid, missing, and malformed ids. They must not invent a Score level as a native field. `wireQuestions` / `wire_questions` returns only `type`, `instructions`, and `criteria` for each question.

## State requirements

`[requires]` maps dotted and indexed paths to one of:
`string`, `number`, `boolean`, `array`, `object`, `null`, or `exists`.
Paths use own object keys, zero-based `[n]` indexes, negative `[-n]` indexes
from the end of an array, and empty `[]` indexes.
`[]` means every array element: `"messages[].text" = "string"` requires
`messages` to be an array and every element's `text` to be a string. An empty
array satisfies a `[]` requirement; a container that is not an array fails as
`messages: expected array, got <type>`. `[]` and `[n]` both imply an array
container and do not conflict with each other. A backticked `[n]` path is
guaranteed when `[requires]` names the same path with `[]`; a backticked `[]`
path is not guaranteed by a more specific `[n]` requirement. `exists` accepts
null; all other types require the value to match. `number`, `array`, and
`object` also require JSON-compatible values. Assertions never copy, coerce, or
reshape the application state.

Explicit requirements and containers implied by descendants must agree. For
example, `ticket = "object"` may accompany `ticket.message`, while
`ticket = "string"` may not. Dotted and indexed descendants cannot require the
same container to be both an object and an array. Equivalent index spellings
refer to the same index, and out-of-bounds indexes fail at runtime.

## Factors

Every factor evaluates to a Boolean. A factor is exactly one predicate (`ref`)
or one Boolean operator (`all`, `any`, `not`, `at_least`). Predicate fields are
`known`, `choice`, `noul`, `score`, and `confidence`; numeric fields use one or
more finite comparators from `gt`, `gte`, `lt`, and `lte` and all present
comparators are ANDed.

Bare Noul references in Boolean operators use `noul >= 0.5`. Choice and Score
answers must be wrapped in a predicate. Missing answers are runtime errors, not
false values, except a `known`-only predicate: it returns false for an absent
or unusable answer. `known` treats explicit `missing`, confidence `0`, and a
bare Noul exactly equal to `0.5` as unknown; usable Choice and Score answers
are known.

Box predicates support `known` and `confidence`. Null Box confidence is unknown.
A predicate combining `known = true` with a numeric confidence comparator returns
false for null. A numeric comparison on null without that guard is a runtime
error. Box answers cannot be bare Boolean operands or use Noul, Choice, or Score
comparators. Box never indicates target absence; ask a separate Noul presence
question and gate use of the coordinates.

## Image assets and Box

`[assets.<id>]` declares exactly one source: a nonblank `path` string for a
static image, or `runtime = true` for a runtime slot. Managed IDs are nonempty
and contain no `<` or `>` characters. Unknown fields and mixed
sources are errors. Static paths resolve relative to the TOML file, independent
of process working directory. Parsing is pure and records declarations; file
loading/preflight reads and validates static images with positioned diagnostics.

Reserved `<asset:id>` references work within string values in state, instructions,
and criteria, recursively. Keys remain literal. All reserved references in
definition questions must have declarations, so check/generation catch typos.
Runtime state references and unused supplied assets are checked on the final request,
when state is available; static declarations may be used only by state. Runtime bindings
must supply declared slots by logical ID without replacing static files. Managed loaders
convert declared IDs to complete `<asset:id>` native map keys, preserving source strings.
Declarations and bundle manifests retain logical IDs. Undeclared binding keys remain raw
native references; collisions with the emitted managed tokens are errors. `[data]` does not
declare or implicitly send assets. State requirements retain the existing JSON
types; there is no image requirement type.

Native requests accept an `assets` map whose values contain exactly
`type = "image"`, `format = "png"`, `"jpg"`, or `"jpeg"`, and standard padded
`data_base64`. Referenced assets must exist and supplied assets must be used.
Native map keys are nonblank reference strings, at most 1,024 UTF-8 bytes each
and 65,536 bytes together; angle brackets are allowed. Only string values in
state, instructions, and criteria count as uses. Whole values match first, then
substrings match left to right without overlap. Local validation rejects two
references starting at the same position in a longer string as ambiguous.
Reserved `<asset:id>` syntax still requires a corresponding binding.
PNG/JPEG bytes are validated against their declared format, dimensions, and file
size. Both dimensions must be 280 through 1568 pixels and decoded file size at
most 16 MiB. Animated or malformed images are rejected. The library neither
resizes nor downloads URLs; EXIF orientation is not applied. JSON request size
is at most 32 MiB. TypeSafe's separate 32 MiB limits for server-processed images
and expanded requests still apply; local checks cannot predict re-encoded size.

Images and Box require explicit `TypeSafe-Danger-Zone-Images: true`; the CLI flag
is `--experimental-images`. CLI `--assets <json>` and eval case `assets` carry
runtime binding maps (logical IDs for declared slots, raw native keys otherwise). Only native TypeSafe supports these features in this
integration. OpenAI, Gemini, OpenRouter, Cloudflare Decisions, and legacy Cloudflare/Jev
reject them before transport or cache lookup. Images work on Jev 1.13 and 1.14;
Box requires Jev 1.14. No image output is introduced.

Generation copies each static image into an output-module companion `.assets`
directory under a content-addressed filename and writes a versioned hash manifest.
Generated `loadAssets` / `load_assets` explicitly reads and verifies the bundle
and combines runtime bindings. Imports perform no image I/O. Default bundle paths
are anchored to `import.meta.url` / `__file__`, with an explicit relocation base
override. Deploy the module and bundle together; source TOML/images are unnecessary
at runtime. `generate --check` covers both source image contents and bundle bytes.

Scalar Box labels are rejected by ordinary eval. Presence and geometric accuracy
are evaluated separately using held-out labels and IoU, with predeclared gates;
see [image validation](vision.md).

Boolean operators validate every operand even if an earlier operand already
determines the result. Factor definitions are snapshotted when an evaluator is
created, factor IDs are prototype-safe, and independent cycles are reported
together. Unknown references, question/factor ID collisions, invalid operator
fields, invalid choice labels, primitive mismatches, and cycles are definition
errors.

## Generation and CLI

Generation is deterministic. It emits native question objects, model metadata,
the verbatim factor definitions, a state assertion, and a typed factor
evaluator. Empty requirements still produce a state type assignable to the
package `EntryType`. Generated output must typecheck/import in a clean
consumer.

The CLI supports `check`, `generate`, `run`, `eval`, and `cache`. `check` and
`generate --check` process every input and return nonzero if any input fails.
They never call the provider. `run` validates state before any request. `eval`
validates cases, labels, factor names, sweep fields, and report paths before
requests; partial reports survive execution errors. Live credentials are
required only by explicit live commands.

## Cache and patterns

The TypeScript development cache is a fetch interceptor, not a client wrapper.
It keys per-question requests by canonical JSON request data and model, writes
records atomically, treats malformed records as misses, validates cached
answers against the question criteria, and merges valid cached hits with valid
live answers. Read-only misses fail. Cache statistics are cumulative and
prototype-safe.

Calls with assets or Box use a whole-request image cache. The canonical key is
`{version:1, endpoint, provider:"typesafe", model, state, questions, assets}`,
where endpoint is the resolved request URL. Image bytes, all questions, state,
and model participate in identity. Records live under
`images/v1/<first-two-hash-characters>/<sha256-key>.json` in the cache root and
contain canonical `{version:1, key, model, answers, usage}` plus optional
`requestedModel` for drift reporting. Older records remain readable. Both languages write
identical records. Cached answers undergo native response validation; malformed
records are misses. Whole-request cache hits report zero usage. Existing text-only
per-question keys and records remain unchanged. Vision compatibility validation
runs before cache lookup.

`runMany` requires a positive concurrency limit, preserves input order, and
invokes a result callback at most once per result. It may ask the same
questions about many states, or a list of `{state, questions}` items. Callback
failures reject the batch without retries. `walkTaxonomy` requires a positive
beam width and is an explicit approximate beam search; it does not promise an
exhaustive traversal.

## Compatibility

The TOML author-owned `version` is distinct from this behavioral contract
version. Cases in `conformance/v1` are the executable compatibility boundary.
Any change to native question shape, state assertion semantics, factor truth
tables, diagnostic codes, cache records, or CLI exit behavior requires a new
fixture and a compatibility review.

## OpenAI Decisions

`OpenAIDecisionsClient` implements the same client contract as `TypeSafeClient`.
It sends text evidence to `POST /v1/decisions`, uses `OPENAI_API_KEY`, and defaults
to `gpt-6-luna`. CLI selection is `--provider` > TOML `provider` > TypeSafe.
OpenAI model precedence is provider default < TOML model < `--model`; an explicit
model pin is preserved when the provider changes. TypeSafe environment variables
and Cloudflare credentials have no effect on OpenAI clients.

State strings pass through; other JSON-compatible state uses canonical JSON.
Structured instructions and criteria also use canonical JSON text. That encoder
follows JavaScript number precision, including for large Python integers.
Backticks remain literal and `[data]` is never sent automatically. Noul outcome
criteria append `\nOutcome criteria (JSON): <canonical criteria>` to instructions.
Empty instructions use `Evaluate the supplied evidence against the criteria.`;
a Noul without instructions or nonempty outcome criteria fails locally.
Direct OpenAI allows 1–400 questions, 2–255 Choice alternatives and 2–10 Score
levels. Requests outside these ranges fail before transport or cache lookup.

Transport names are opaque and mapped back to literal application IDs. Normalized
answers preserve reported probabilities, confidence, fractional Score values,
and original Score legends. Missing, duplicate, unexpected, malformed, or refused
answers fail the whole call with `OpenAIDecisionsError`; its `kind` identifies
compatibility, HTTP, transport, timeout, response, or refusal errors. The error
retains the raw body, request ID, and relevant HTTP or refused-ID details.
Required usage counts are nonnegative integers; unavailable counts are errors.
No probability sum tolerance or probability recalibration is applied.

OpenAI requests default to a ten-second per-attempt timeout and two retries.
Only transient transport failures and HTTP 408, 429, and 5xx are retried;
response validation and refusal are terminal. Injected HTTP resources retain
caller ownership. OpenAI `--cache` uses the same per-question interceptor and
canonical `{state, questions, model}` envelope as TypeSafe. Its private adapter
translates only misses to Decisions and normalizes the whole live response
before any record is written. Refusal and malformed live responses write no
entries. Invalid cached entries become misses; final merged results pass the
same strict native validation, including original Score legends.

The supported programmatic caching entry point is the development factory:
`createCachedOpenAIDecisionsClient({client, dir?, mode?})` from `/dev`, or
`create_cached_openai_decisions_client(client=..., dir=..., mode=...)` from
`systemoneprompts.dev`. The supplied client retains its raw network injection
and ownership. Python's cached client has `close()` to release its own workers;
callers also close the separately supplied network client.

Default OpenAI records live in
`.systemoneprompts/providers/openai-decisions/v1/<sha256-base-url>/cache/`.
A factory `dir` or CLI `--cache-root` replaces `.systemoneprompts` as the root;
provider/version/base-URL scope is still appended. Normalization trims whitespace,
trailing slashes, and one `/decisions` suffix. Credentials never enter the hash.
TypeSafe defaults and record hashes remain unchanged; a CLI custom root selects
`<root>/cache` for TypeSafe. Cache records have the same format in both runtimes.
All-hit requests report zero token usage; partial requests report only live usage.

`cache stats` and `cache clear` default to TypeSafe only. Pass `--provider openai`
to select the OpenAI scope, plus `--cache-root` for a custom root and `--base-url`
for a custom constructor endpoint. The same resolver is used by run/eval and
management. Other providers, adapter versions, and endpoints are untouched.
Read-only misses are terminal `CacheMissError`s. Passing a bare caching transport
as the client's raw network injection fails locally with `openai-cache-transport`;
use the dev factory to preserve adapter ordering.

## Gemini Decisions

`GeminiDecisionsClient` calls `POST /v1beta/decisions` with `x-goog-api-key`.
The constructor key takes precedence over `GEMINI_API_KEY`, then `GOOGLE_API_KEY`.
The default model is `gemini-decision-2`. Explicit model pins survive provider
selection. A base URL may include the final `/decisions` segment.

Text state passes through as `input`. Other state, structured instructions and
structured criteria become canonical JSON text. Question IDs are replaced with
`q0`, `q1`, etc. and restored after validation. Noul criteria use
`true_description` and `false_description`. A Noul requires instructions or
outcome criteria. Empty instructions receive the same fallback as Cloudflare.
Choice labels are preserved. Null Choice descriptions become empty strings.
Calls accept 1–1,000 questions, 2–255 Choice options, and 2–255 nonempty Score
descriptions. Choice labels must contain 1–128 characters, without control
characters, surrounding spaces, or whitespace other than internal ASCII spaces.

Gemini reports `usage.total_input_tokens` and `usage.total_output_tokens`. The
adapter exposes those counts as `input_tokens` and `output_tokens` and returns the
requested model because the API omits a model ID. Score legends are checked
against the text sent and restored to their original types. Probabilities and
confidence are preserved. Blocked, incomplete, and malformed responses raise
`GeminiDecisionsError` before any cache writes. Transport timeouts and retries
follow the Cloudflare client defaults.

Use `createCachedGeminiDecisionsClient` or `create_cached_gemini_decisions_client`
from the development module. The same cache is available with `--cache`.
Records use `providers/gemini-decisions/v1/<sha256-base-url>/cache/` under the
selected root. Model IDs participate in record keys. Cache management uses
`--provider gemini` with the same endpoint. Close Python cached and network
clients separately.

## Cloudflare Decisions

`CloudflareDecisionsClient` implements the System One contract for Clef, Clef 2,
and Clef Flash. CLI selection is `--provider` > TOML `provider` > TypeSafe. The explicit
`cloudflare` provider defaults to `clef`; TOML model and `--model` override it.
`clef`, `clef-2`, and `clef-flash` accept the optional `@cf/cloudflare/` prefix.
Catalog aliases normalize to short model names. Other models fail
locally. Native TypeSafe, OpenRouter, and OpenAI environment settings have no effect.
Existing `TypeSafeClient` Cloudflare/Jev mode is unchanged.

Authentication uses `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, or explicit
constructor credentials and account ID. The run base URL defaults to
`https://api.cloudflare.com/client/v4/accounts/<account>/ai/run`; a custom
constructor base URL must be HTTP(S), without credentials, query, or fragment.
Requests append `/@cf/cloudflare/<model>` and send `{model, state, questions}`.
Cloudflare's `result` envelope is unwrapped; native success bodies are also accepted.
HTTP errors preserve their status; HTTP 200 envelopes with `success: false` fail
as HTTP errors. `cf-ray` is retained as the request ID, falling back to `x-request-id`.

State and questions must satisfy native JSON/question validation. Text/JSON state,
structured instructions and criteria, and all three native question types pass
through without OpenAI text conversion. Calls require 1–64 questions, with no
implicit splitting. Literal application IDs are mapped to opaque `q0`, `q1`, etc.
transport IDs and restored in answers. `[data]` is never sent automatically.
Clef-specific images, video, fine-tuning, and Workers bindings are outside this API.

Successful responses require a nonblank model, exact answer IDs and types, finite
probabilities/confidence in [0, 1], full criteria distributions, valid Choice labels,
fractional Score values within the rubric, original Score legends, and nonnegative
integer token usage. Probabilities and confidence pass through without sum checks
or recalibration. Missing, unexpected, or malformed answers fail the whole call
with `CloudflareDecisionsError`. Error `kind` distinguishes compatibility, HTTP,
transport, timeout, and response errors. Raw bodies and request IDs are preserved.
The validated wire payload is serialized once before the first request; every retry
uses identical state and criteria even if callers mutate their inputs.
Per-attempt timeouts default to ten seconds with two retries; only transient
transport failures and HTTP 408, 429, and 5xx are retried. Response errors are terminal.
Injected HTTP resources retain caller ownership.

The `/dev` factory `createCachedCloudflareDecisionsClient`, or Python
`create_cached_cloudflare_decisions_client`, wraps a supplied raw client. Cache
validation occurs before lookup and after merging; the complete live response is
validated before any entry is written. Bare caching network injections fail locally.
Default records use
`.systemoneprompts/providers/cloudflare-decisions/v1/<sha256-run-base-url>/cache/`.
A factory `dir` or CLI `--cache-root` replaces the root. Trailing base-URL slashes
normalize away; credentials never enter scope hashes. Account endpoints are isolated.
Aliases share cache keys within each Clef model. Native Jev,
legacy Cloudflare/Jev, and OpenAI scopes are unchanged. Both languages share record
bytes and read each other's records. All-hit usage is zero; partial usage is live-only.
`cache stats --provider cloudflare` and `cache clear --provider cloudflare` use the same scope resolver,
with optional `--base-url` for custom run-base URLs. Python cached clients own their
worker pools; close them separately from the supplied network client.

Clef requires at least two Choice alternatives and allows at most ten Score levels.
These provider-specific limits fail locally. Missing or empty instructions use
`Evaluate the supplied evidence against the criteria.`. A Noul question without
instructions must have nonempty outcome criteria; otherwise it fails locally.


## OpenRouter Decisions and endpoint selection

`provider = "openrouter"` selects the native Decisions wire contract for both
Jev (`~typesafe/jev-latest`, the default) and OpenAI
(`openai/gpt-6-luna-decisions`). Explicit model IDs pass through unchanged;
availability is validated by OpenRouter. Provider precedence remains CLI > TOML >
TypeSafe. OpenRouter ignores native TypeSafe, OpenAI, and Cloudflare credentials,
models, and endpoint environment variables.

`TypeSafeClient({provider: "openrouter"})`, or Python
`TypeSafeClient(provider="openrouter")`, uses `OPENROUTER_API_KEY` unless an
explicit constructor key is supplied. The base URL defaults to
`https://openrouter.ai/api/alpha`; requests append `/decisions`. State, question
IDs, structured instructions, and criteria retain the native System One shape.
OpenRouter returns native answers and usage; existing TypeSafe transport,
retry, timeout, and error behavior applies. Use this mode for OpenAI models
served by OpenRouter; `OpenAIDecisionsClient` encodes the direct OpenAI API.
Explicit Cloudflare account options cannot be combined with OpenRouter mode.

Provider interfaces are not 1:1; supported features and limits vary by provider
and model. Check compatibility before switching providers.
Legacy Cloudflare/Jev requires string-only Score levels; details are recorded in
`docs/provider-live-validation.md`.

All live providers accept TOML `base_url` and CLI `--base-url`. Selection is
CLI URL > TOML URL > provider environment URL > provider default. Credentials
stay outside TOML. `base_url` must be a nonblank HTTP(S) URL without credentials,
query, or fragment; invalid values produce positioned `base-url` diagnostics.
The parsed fields are `Definition.baseURL` / `Definition.base_url`.
OpenRouter uses `OPENROUTER_BASE_URL`, Gemini uses `GEMINI_BASE_URL`, and direct OpenAI uses `OPENAI_BASE_URL`.
Native TypeSafe keeps `TYPESAFE_BASE_URL`. Cloudflare uses constructor/TOML/CLI
URLs. Endpoint overrides do not select a provider or change its wire format.
OpenRouter accepts a base ending in `/decisions`, strips that suffix once, and
trims whitespace and trailing slashes. Supply `/api/alpha`, not `/api/v1`.

OpenRouter `--cache` uses native per-question caching, with records under
`.systemoneprompts/providers/openrouter-decisions/v1/<sha256-base-url>/cache/`.
`--cache-root` replaces the root. Credentials never enter hashes; models remain
part of record keys. `cache stats|clear --provider openrouter [--base-url URL]`
resolves the same scope. Programmatic native caching can use the exported dev
helper `openRouterCacheDir` / `openrouter_cache_dir` to choose this directory.
Direct OpenAI cache scope resolves `OPENAI_BASE_URL` when no explicit URL is given.
