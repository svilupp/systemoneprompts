# Cloudflare Clef decisions

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, then run from the package directory:

```sh
systemoneprompts run examples/12-cloudflare-decisions/ticket.toml --state examples/12-cloudflare-decisions/state.json --cache --json
systemoneprompts run examples/12-cloudflare-decisions/ticket.toml --state examples/12-cloudflare-decisions/state.json --model clef-2 --cache --json
systemoneprompts run examples/12-cloudflare-decisions/ticket.toml --state examples/12-cloudflare-decisions/state.json --model clef-flash --cache --json
systemoneprompts eval examples/12-cloudflare-decisions/ticket.toml --cases examples/12-cloudflare-decisions/cases.jsonl --cache --report /tmp/clef-eval.json
systemoneprompts cache stats --provider cloudflare
```

All three models use the same Noul, Choice, and Score questions and factors. The seven
labeled cases are an evaluation sample; thresholds require validation on your data.
Full catalog IDs (`@cf/cloudflare/clef`, `@cf/cloudflare/clef-2`, `@cf/cloudflare/clef-flash`) are aliases.
The cache separates models and providers. Repeat a request to
observe zero token usage on a cache hit.

## Reuse the same ticket on Gemini or OpenAI

The definition pins `provider = "cloudflare"` and `model = "clef"`. Override
both to switch. Set `GEMINI_API_KEY` or `GOOGLE_API_KEY` for Gemini and
`OPENAI_API_KEY` for direct OpenAI. Each command uses its own provider cache.

```sh
ticket=examples/12-cloudflare-decisions
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider gemini --model gemini-decision-2 --cache --json
systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --provider openai --model gpt-6-luna --cache --json
```

## Run from this repository

The CLI reads `.env` only in its current working directory. To use a root
`.env`, run the source CLI from the repository root with the standard
Cloudflare variables above. Use a Workers AI bearer token for `CLOUDFLARE_API_TOKEN`.

```sh
ticket=packages/python/examples/12-cloudflare-decisions
uv run --locked --project packages/python systemoneprompts run "$ticket/ticket.toml" --state "$ticket/state.json" --model clef-2 --cache --json
```
