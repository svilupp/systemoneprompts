import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDotEnv } from "../src/cli/env.js";
import { createCachedGeminiDecisionsClient } from "../src/dev/index.js";
import { GeminiDecisionsClient, partitionAnswers } from "../src/index.js";

loadDotEnv();
const gated = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY ? test : test.skip;

gated("Gemini Decision 2 restores literal IDs and structured legends on partial hits", async () => {
  const { state, questions } = JSON.parse(
    await readFile(
      new URL("../conformance/v1/providers/gemini-decisions.json", import.meta.url),
      "utf8",
    ),
  );
  const dir = await mkdtemp(join(tmpdir(), "gemini-live-"));
  try {
    const { client, cache } = createCachedGeminiDecisionsClient({
      client: new GeminiDecisionsClient({ maxRetries: 0 }),
      dir,
    });
    const id = "ticket.urgent";
    const first = await client.systemOne({ state, questions: { [id]: questions[id] } });
    const mixed = await client.systemOne({ state, questions });
    const hit = await client.systemOne({ state, questions });
    const partition = partitionAnswers(questions, mixed.answers);
    expect(mixed.model).toBe("gemini-decision-2");
    expect(partition.missing).toEqual([]);
    expect(partition.malformed).toEqual([]);
    expect(mixed.answers[id]).toEqual(first.answers[id]);
    expect(mixed.answers["severity / 10"]).toMatchObject({ legend: { "1": { impact: "High" } } });
    expect(mixed.usage.input_tokens).toBeGreaterThan(0);
    expect(hit.answers).toEqual(mixed.answers);
    expect(hit.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    expect(cache.stats()).toMatchObject({ hits: 4, misses: 3 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
