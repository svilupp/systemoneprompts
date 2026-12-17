# Examples

Each folder contains a definition, a generated module, and sample state.
Examples 01–10 use native TypeSafe. Examples 11 and 12 show how to switch
providers while keeping the same question and answer shapes. Example 13
uses native TypeSafe images. Example 14 tries up to three models in order.
The CLI reads `.env` in the current directory.
See [Providers](../README.md#providers) for credentials and cache settings.

| # | Example | Proves |
| --- | --- | --- |
| 01 | `nested-state` | Index paths in `[requires]`, backtick lint |
| 02 | `spam-decomposition` | Atomic Nouls, `at_least` voting, weighted risk in code |
| 03 | `tool-call-verification` | JSON state as evidence; `all` for verified |
| 04 | `contrastive-choice` | Structured Choice criteria; `choice =` predicates |
| 05 | `confidence-routing` | `confidence` gates and gray-band intervals |
| 06 | `frustration-score` | Ordered Score levels; `score = { gte }` |
| 07 | `ticket-triage` | Full canonical workflow (flagship) |
| 08 | `taxonomy-walk` | `walk_taxonomy` |
| 09 | `map-reduce` | `run_many` + `eval --sweep` |
| 10 | `field-extraction` | Structured `field` instructions |
| 11 | `openai-decisions` | Same native questions and results with OpenAI |
| 12 | [`cloudflare-decisions`](12-cloudflare-decisions/README.md) | Clef, Clef 2, Clef Flash, Gemini and OpenAI with one ticket definition |
| 13 | [`native-images`](13-native-images/README.md) | Static and runtime image assets, Noul presence, and Box coordinates |
| 14 | [`model-cascade`](14-model-cascade/ticket.toml) | One-second deadlines, ordered fallback, and a single set of factors |

```bash
uv run python examples/07-ticket-triage/run.py
uv run systemoneprompts run examples/07-ticket-triage/triage.toml --state examples/07-ticket-triage/states/ticket.json --cache
```

Example 11 uses `OpenAIDecisionsClient` and `OPENAI_API_KEY`; CLI `--cache` uses the same local cache through the Decisions adapter.

See [example 12](12-cloudflare-decisions/README.md) for provider and model overrides.
