# Live provider testing

Live checks make paid requests and stay outside deterministic checks. Export the
credentials listed in the [specification](SPEC.md#providers).

From the repository root:

```sh
sh packages/typescript/scripts/run-quiet.sh "Live providers" -- python3 tools/run-live-providers.py --live --require-credentials --report /tmp/provider-matrix.json
```

The runner reads provider credentials from the root `.env` and gives exported
values precedence. Each probe receives only the selected provider's credentials
from that list. Reports redact those values, the Cloudflare account ID, and
local home and repository paths. Keep reports outside the repository.

Use `--require-credentials` to fail on missing keys. Omit it for a partial run.
Add `--language typescript|python` or `--provider NAME` to narrow the run.
Repeat `--model ID` to select model names or aliases. Repeat `--variation` to
select checks such as `text`, `json-structured`, `cli`, or `stdin`.

Both TypeScript and Python run every row below, with five variations per model
(environment, explicit configuration, text state, CLI file state, CLI stdin):

| Provider | Models | Credentials |
| --- | --- | --- |
| TypeSafe | `jev-1.16.0`, `jev-latest` | `TYPESAFE_API_KEY` |
| OpenAI | `gpt-6-luna` | `OPENAI_API_KEY` |
| OpenRouter | `~typesafe/jev-latest`, `typesafe/jev-1.13`, `openai/gpt-6-luna-decisions` | `OPENROUTER_API_KEY` |
| Gemini | `gemini-decision-2` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| Cloudflare | `clef`, `clef-2`, `clef-flash` and their `@cf/cloudflare/` aliases | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
| Legacy Cloudflare | `typesafe/jev` (fixed catalog ID) | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |

To test the previous native pin separately, use `--provider typesafe --model jev-1.13.0`.

## Direct Decisions checks

From the repository root, run six variations for each of four model IDs in
both languages. This adds JSON state with structured Score criteria to the
five default variations and exercises both names for Clef 2. All 48 checks
require credentials. Keep reports outside the repository.

```sh
sh packages/typescript/scripts/run-quiet.sh "Decisions" -- python3 tools/run-live-providers.py \
  --live --require-credentials --report /tmp/decisions.json \
  --model clef-2 --model @cf/cloudflare/clef-2 --model gemini-decision-2 --model gpt-6-luna \
  --variation environment --variation explicit --variation text \
  --variation json-structured --variation cli --variation stdin
```

If a local Workers AI bearer token is named `CLOUDFLARE_API_KEY`, add `--cloudflare-token-alias`; global API keys are unsupported.

The direct checks use one small native sample with Noul, Choice, and Score questions.
Programmatic matrix checks verify native answers, one network request followed
by an identical cache hit, and zero all-hit usage. CLI checks cover file/stdin state,
eval, scoped cache stats, and clear.

## Package smoke checks

From the selected package directory, after exporting credentials:

```sh
# TypeScript
sh scripts/run-quiet.sh "Live smoke" -- bun run test:live
# Python
sh scripts/run-quiet.sh "Live smoke" -- uv run --locked pytest live
```

Package smoke checks cover native TypeSafe, direct OpenAI, Gemini Decision 2,
and all three Clef models. The Gemini smoke test starts with one cached answer
and verifies ID restoration and structured Score legends after a partial hit.
The full matrix adds OpenRouter, endpoint overrides, catalog aliases, legacy
routing, and CLI management. These checks verify integration behavior. Evaluate model accuracy separately.

## Legacy Cloudflare Jev limitation

Legacy `typesafe/jev` rejects structured Score levels with an upstream HTTP 500.
Use string-only Score criteria. Text and JSON state both work with those levels.
The default matrix uses `text-simple` for legacy Jev; other providers use text
with structured criteria. Use `--variation json-structured` explicitly to
exercise the upstream limitation; that diagnostic is expected to fail.

```sh
sh packages/typescript/scripts/run-quiet.sh "Legacy diagnostics" -- python3 tools/run-live-providers.py --live --provider cloudflare-jev --variation text-simple --variation json-structured --report /tmp/legacy-diagnostics.json
```
