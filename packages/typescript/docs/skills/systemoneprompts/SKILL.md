---
name: systemoneprompts
description: "Author and validate systemoneprompts TOML, generate TypeScript modules, and run or evaluate decisions with TypeSafe, OpenRouter, Cloudflare Clef, Gemini, or OpenAI. Includes provider selection, caching, Boolean factors, and application data."
---

# Using systemoneprompts

systemoneprompts turns System One TOML decision definitions into native TypeSafe questions,
minimum state assertions and Boolean factors. Application code calls the
provider and decides what happens. Keep that boundary visible.

## Establish the supported contract

Read the package documentation before choosing an API or CLI option:

- [Package README](../../../README.md) for APIs, CLI options and examples.
- [Shared specification](../../SPEC.html) for format and semantic details.
- [Application-data layout](references/application-data.md) when organizing
  copy, labels and examples beside domain questions.

Check the installed package version when it differs from this checkout.

Structured `[data]` is implemented in this package. It is an arbitrary,
JSON-compatible application-owned tree beneath a TOML table root. The package
preserves and exports it; it does not assign child-key semantics, render it,
send it to the provider, or validate an application's schema. For older
installed versions, verify support before using `definition.data` or a
generated `data` export.

## Author a definition

Use native question fields: `type`, `instructions`, `criteria`. Define at least
one question. Use `noul` for a yes/no judgment, `choice` for a categorical
selection, and `score` for an ordered magnitude. Instructions and criteria
entries may contain strings, objects or arrays; they are forwarded to the
provider, so application-only metadata does not belong there.

```toml
title = "Support topic"

[requires]
"message" = "string"

[questions.topic]
type = "choice"
instructions = "Which topic best describes `message`?"

[questions.topic.criteria]
delivery = "Shipment tracking, delivery timing, or a missing parcel."
billing = "Charges, invoices, or payment failures; excludes shipment tracking."
other = "The request fits neither topic, or its topic is unspecified."

[factors]
is_delivery = { ref = "topic", choice = "delivery" }
```

Define one clear judgment per question. Explain neighboring boundaries rather
than relying on labels or examples alone. Structured criteria such as
`{ what = "...", not_for = "...", examples = [...] }` are ordinary author-chosen
payloads, not extra question fields or a phrase-matching grammar.

Use `[requires]` for the minimum evidence the questions need. Supported types
are `string`, `number`, `boolean`, `array`, `object`, `null` and `exists`.
Quote dotted or indexed paths, such as `"customer.orders[0].id"`; `"messages[].text"` requires every element's `text`. Assertions
check the supplied state; they neither transform it nor remove extra fields.
Build an appropriate provider state explicitly in application code.

Question and factor IDs are literal keys. A dotted ID is not a nested path:
quote it when authoring one. Do not give a question and factor the same ID.
Quote date/time values intended as strings and avoid non-finite numbers.

## Check, generate and integrate

1. Validate the definition before provider calls. `checkDefinition` returns
   diagnostics for structural and cross-reference problems;
   parsing successfully does not mean a definition is valid. Fix errors and
   inspect warnings. `--strict` makes warnings errors when that is appropriate
   for the project.
2. Generate the module using the package CLI, or load and validate definitions
   at runtime using its API. Do not hand-edit generated files.
3. Assert state, call the selected client's `systemOne` method, and evaluate
   factors against its answers.
   Application code owns thresholds, routing and side effects.
4. After source changes, regenerate checked-in output and use `generate --check`
   to detect stale artifacts. Follow the target package's output-path options.

TypeScript consumer commands:

```sh
npm install systemoneprompts
# or: bun add systemoneprompts
npx systemoneprompts check support.toml --strict
npx systemoneprompts generate support.toml
npx systemoneprompts generate support.toml --check
# bunx systemoneprompts works the same way
```

Generated-module usage; executing the provider call requires live credentials:

```ts
import { TypeSafeClient } from "systemoneprompts";
import {
  assertState, questions, model, evaluateFactors,
} from "./support.generated.js";

const state = { message: "Where is my parcel?" };
assertState(state);
const response = await new TypeSafeClient().systemOne({ state, questions, model });
const factors = evaluateFactors(response.answers);
// Application code consumes factors.is_delivery and the underlying answers.
```

`assertState` returns nothing; do not assign its result to state. For an
offline answer check, call the generated `evaluateFactors` with supplied
answers. The TypeScript CLI has no `run --answers` option.

## Select a provider

For ordered fallback, list models under `[cascade]` in priority order.
Each entry's `provider` selects where the request goes and `model` is the
exact model ID sent there. Repeat a provider to try another model on the same
service. Without a `model` pin, that provider's default applies. Never infer
the provider from a model ID: native and OpenRouter Jev use different IDs.

```toml
[cascade]
timeout_ms = 1000
models = [
  { provider = "typesafe", model = "jev-1.16.0" },
  { provider = "openrouter", model = "typesafe/jev-1.16" },
  { provider = "openai", model = "gpt-6-luna" },
]
```

Do not add a root `provider`, `model` or `base_url` next to `[cascade]`.
Existing `[provider]` tables with `cascade = [{ name = "...", model = "..." }]`
still work; write new definitions with `[cascade]`.

Use only providers authorized to see the whole input and configure every key.
Each entry gets one attempt. Timeouts, network failures, HTTP 408, 429 or
5xx and invalid 2xx bodies can trigger the next entry. Explicit refusals
and provider blocks stop the call. Each entry answers the full set of
questions. Inspect stderr and `attempts` even on success.
Do not combine the table with root model or URL pins, CLI routing flags,
caching, assets or Box. Pass the generated `providerPlan` (or a `{ models, timeoutMs }` literal)
to `new CascadeClient(...)` and call `systemOne({state, questions})`. Check thresholds with one model
at a time before evaluating the cascade.

`check` and `generate` work offline. For single providers, live `run` and `eval` select CLI
`--provider`, then TOML `provider`, then `typesafe`. For programmatic calls,
choose a client matching `meta.provider` and pass the generated questions,
state and model. Generated modules do not construct a client.

| Provider | TypeScript client | Default model | Credentials |
| --- | --- | --- | --- |
| `typesafe` | `TypeSafeClient` | `jev-1.16.0` | `TYPESAFE_API_KEY` |
| `openrouter` | `TypeSafeClient({ provider: "openrouter" })` | `~typesafe/jev-latest` | `OPENROUTER_API_KEY` |
| `cloudflare` | `CloudflareDecisionsClient` | `clef` | `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` |
| `gemini` | `GeminiDecisionsClient` | `gemini-decision-2` | `GEMINI_API_KEY`, then `GOOGLE_API_KEY` |
| `openai` | `OpenAIDecisionsClient` | `gpt-6-luna` | `OPENAI_API_KEY` |

The CLI reads `.env` in the current directory. Export credentials for library
calls. Keep secrets out of definitions and generated files. Review any
`base_url` before a live call because the selected client sends its credentials
to that endpoint. Switching providers preserves TOML model and endpoint pins.
Override them with `--model` and `--base-url` as needed.

For the support definition above, put a message in `state.json`, for example
`{"message":"Where is my parcel?"}`. Run the command for the desired provider.

```sh
npx systemoneprompts run support.toml --state state.json --provider cloudflare --model clef-2 --cache
npx systemoneprompts run support.toml --state state.json --provider gemini --model gemini-decision-2 --cache
npx systemoneprompts run support.toml --state state.json --provider openai --model gpt-6-luna --cache
```

- Cloudflare accepts `clef`, `clef-2`, and `clef-flash` with or without the
  `@cf/cloudflare/` prefix. In `typesafe` mode, `CLOUDFLARE_ACCOUNT_ID`
  selects legacy `typesafe/jev`. Unset it for native TypeSafe.
- OpenRouter uses native questions for `openai/gpt-6-luna-decisions`.
  Use the direct OpenAI client only with an OpenAI Decisions endpoint.
- For one definition shared across the three direct clients, use text or JSON
  state, 1–64 questions, 2–255 Choice options and 2–10 nonempty Score levels.
  Give each Noul instructions or outcome criteria. Gemini requires Choice
  labels of 1–128 characters with only internal ASCII spaces as whitespace.
  See the [provider limits](../../../README.md#providers) for larger batches.
- Image assets and Box questions require native TypeSafe and
  `--experimental-images`. Pin `jev-1.14.0` for Box. See
  [Native images and Box](../../../README.md#native-images-and-box).
- Use `--cache` to reuse answers. Repeat the provider and custom base URL
  with `cache stats` or `cache clear`. Short and full Clef IDs share records.
  Use the provider's cache factory from `systemoneprompts/dev` for direct
  clients. Keep local caches and evaluation reports out of version control.

## Use factors for small Boolean derivations

Every factor is one predicate (`ref`) or one operator (`all`, `any`, `not`,
`at_least`). Use explicit `choice`, `noul`, `score` or supported `confidence`
predicates with finite `gt`, `gte`, `lt`, `lte` comparisons where needed.
Calibrate operational thresholds against the application's evaluation cases.

Keep these semantics in mind:

- A bare Noul in a Boolean operator means `noul >= 0.5`. It is not a calibrated
  authorization threshold. Choice and Score references require predicates.
- Missing answers normally throw. A `known`-only predicate is the exception
  for checking absent or unusable answers. `known` does not prove correctness.
- Boolean operators validate every operand, even when an earlier operand
  determines the result. Do not build a conditional decoder by assuming
  short-circuit behaviour or that `known` will guard a later missing operand.
- Weighted scores, required-versus-optional answers, calculations and workflow
  precedence belong in ordinary code. Factors do not authorize actions merely
  because their names contain words such as `safe` or `approved`.

## Organize domain files for humans

Prefer one file per coherent area and a separate `router.toml` when useful.
Keep local meanings and related authored material together. Split a file when
navigating it becomes harder than understanding the domain; one giant TOML is
not a goal.

The router owns distinctions between areas; domain files own their local
distinctions. These are organizational conventions, not built-in routing.
Application code imports and assembles files, handles ID collisions explicitly,
and decides scheduling. Separate files do not require separate model calls.
Independent questions can share a batch, but a question cannot consume another
answer from that same batch.

Use TOML when changing the definition is easier to review than changing code.
If an edit requires mentally executing conditions, loops or state transitions,
prefer a function. Do not invent include/merge rules or a workflow language to
make every part of an application fit in configuration.

## Author application data without imposing a universal schema

Apply these conventions to application-owned configuration and `[data]`. The
feature preserves and exports an arbitrary JSON-compatible tree beneath a
table root. Applications choose its structure, validation and interpretation.
Names such
as `topics`, `templates`, `utterances` or `examples` have no core semantics.

Choose content deliberately:

- Co-locate stable authored labels, descriptions, short copy, wording variants,
  domain metadata and representative cases that change together.
- Keep model instructions in questions. Application data is not automatically
  sent to the model; projecting selected values into a request requires code.
- Keep live facts, dynamic candidates and state in their authoritative runtime
  sources. Avoid duplicating prices, availability or capability lists across
  prompts and UI copy. A static authored policy may live in configuration when
  that configuration is its authoritative source.
- Keep rendering decisions, computations, consent, state changes and execution
  in code. A template can hold wording; it does not choose when to speak or
  supply facts. Literal braces do not imply a systemoneprompts template engine.
- Distinguish recognition examples, response utterances and evaluation cases.
  Held-out cases must not automatically become prompt examples. Example lists
  illustrate boundaries; they do not enumerate all supported wording.
- Keep secrets, private conversation histories and runtime logs out of authored
  definition files.

Format for easy scanning and review:

- Use shallow hierarchy and one header per meaningful collection, avoiding a
  repeated dotted header for each label or phrase.
- Prefer keyed tables for simple dictionaries. Prefer multiline arrays of
  compact inline records when entries have several fields, one record per row.
- Put each utterance on its own line in a variant list. Use multiline strings
  for paragraphs. Expand large records into tables or arrays of tables when a
  single row becomes unwieldy.
- Use stable IDs instead of list positions for references. Keep a predictable
  order, related entries together, and one authoritative definition per purpose.
- Use normal TOML values, not delimiter-separated strings or embedded expression
  languages. Comments should explain distinctions and ownership.
- Show a complete small domain when explaining a layout, focused diffs when
  reviewing an edit, and clearly label future or application-specific syntax.

The [delivery example](references/application-data.md)
illustrates compact records, multiline utterances and application-owned cases.
Its alternative keyed label table illustrates when records add needless noise.
These layouts are suggestions; follow an application's established schema.

Validate that schema in the application, preferably before runtime use. Check
duplicate record IDs, unknown fields, copy references, placeholders and code
registrations where relevant. Those are application guarantees, not core
systemoneprompts checks. A field such as `read_only = true` cannot enforce behaviour.
Inline examples also need an application adapter before they are CLI eval cases.

## Evaluate the decision, then report what was verified

The CLI eval format is JSONL: each case supplies `state`, optional `id`,
expected question `labels`, and/or expected Boolean `factors`. Choice labels
are option IDs, Noul labels are Booleans, and Score labels are integer indices.
Use full cases and defined factor names; inspect errors before provider calls.

Include contrastive, ambiguous and out-of-domain inputs. Keep held-out cases
separate from prompt examples. For a bad result, inspect the failed boundary
before adding more wording or changing a threshold. Application tests should
also verify any state or action invariants beyond classification.

Distinguish offline parsing, generation and supplied-answer checks from live
recognition evaluation. Report the checks actually run. Keep the change scoped
to package usage unless the user also requests library implementation work.
