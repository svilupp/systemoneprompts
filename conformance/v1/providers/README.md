# Provider fixtures

`openai-decisions.json` contains native requests, expected Decisions bodies,
provider responses, and normalized results or terminal error kinds. The mixed
success is based on the 2026-10-07 learning capture; reordered, fractional,
encoding-boundary, refusal, and malformed cases are synthetic. Extra usage
fields are intentionally ignored, while required counts remain validated.

`provider-selection.json` covers the reserved top-level TOML scalar. Focused
adapter tests load these files directly; wire cases stay outside the native
conformance manifest. Run `python3 tools/sync-shared.py` after edits.

`cloudflare-decisions.json` covers Clef wire requests, structured instructions and
criteria, opaque ID mapping, fractional Score legends, and whole-response validation.
`cloudflare-compatibility.json` covers local question/option/level limits and empty
Noul tasks. These synthetic fixtures are shared by both runtime adapters.

`gemini-decisions.json` pairs a synthetic request and response with the normalized
result. It covers canonical JSON input, literal question IDs, structured Score
legends, Choice descriptions, Noul outcomes, and token counts.

`make check-cache-parity` verifies that both runtimes can read each other's
OpenAI, Gemini, and Cloudflare cache records and write identical bytes for the
same request. The Gemini check also exercises CLI cache statistics and clearing.

`openrouter-decisions.json` preserves native questions and fractional answers for
Jev and Luna through the gateway. Provider-selection cases cover OpenRouter
and positioned endpoint diagnostics.

`cascade.json` defines shared cases for ordered provider plans: the preferred
root `[cascade]` `models` form, the legacy `[provider]` `cascade` form, entry
aliases, conflicts and positioned diagnostics. Synthetic 2xx cases cover
whole-request fallback after invalid answers, a complete low-confidence
winner, and stopping on provider refusals and error envelopes. Run
`make check-cascades` to exercise the Node, Bun and Python CLIs against local
HTTP servers. It checks timeouts before and after headers, corrupted gzip,
early HTTP errors, credential isolation, per-attempt logs and eval results.
