import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../src/cli/io.js";
import {
  cacheStats,
  createCachedGeminiDecisionsClient,
  geminiCacheDir,
  openAICacheDir,
} from "../src/dev/index.js";
import {
  GeminiDecisionsClient,
  GeminiDecisionsError,
  parseDefinition,
  type Questions,
} from "../src/index.js";

const fixture = JSON.parse(
  await readFile(
    new URL("../conformance/v1/providers/gemini-decisions.json", import.meta.url),
    "utf8",
  ),
);
const request = { state: fixture.state, questions: fixture.questions as Questions };
const options = {
  apiKey: "test-key",
  baseURL: "https://generativelanguage.googleapis.com/v1beta/decisions/",
  maxRetries: 0,
};

test("Gemini Decision 2 wire contract, opaque IDs, and local cache", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-cache-"));
  let calls = 0;
  const network = new GeminiDecisionsClient({
    ...options,
    fetch: async (url, init) => {
      calls++;
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("test-key");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      expect(JSON.parse(String(init?.body))).toEqual(fixture.request);
      return Response.json(fixture.response);
    },
  });
  try {
    const { client, cache } = createCachedGeminiDecisionsClient({ client: network, dir });
    expect(await client.systemOne(request)).toEqual(fixture.result);
    const hit = await client.systemOne(request);
    expect(hit.answers).toEqual(fixture.result.answers);
    expect(hit.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    expect(calls).toBe(1);
    expect((await cacheStats(cache.dir)).entries).toBe(3);
    expect(cache.dir).toBe(geminiCacheDir({ dir, baseURL: options.baseURL }));
    expect(cache.dir).not.toBe(openAICacheDir({ dir, baseURL: options.baseURL }));
    expect(cache.dir).not.toBe(geminiCacheDir({ dir, baseURL: "https://example.org" }));
    await expect(
      client.systemOne({
        ...request,
        assets: { photo: { type: "image", format: "png", data_base64: "AA==" } },
      }),
    ).rejects.toBeInstanceOf(GeminiDecisionsError);
    expect(calls).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Gemini rejects malformed answers and blocked responses before caching", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-invalid-"));
  const raw = fixture.response;
  const answers = raw.answers;
  const bad = [
    { ...raw, prompt_feedback: { block_reason: "safety" } },
    { ...raw, usage: { total_input_tokens: -1, total_output_tokens: 0 } },
    { ...raw, answers: { ...answers, unexpected: answers.q1 } },
    { ...raw, answers: { ...answers, q0: { type: "noul", noul: 2 } } },
    { ...raw, answers: { ...answers, q1: { ...answers.q1, probabilities: { billing: 1 } } } },
    {
      ...raw,
      answers: { ...answers, q2: { ...answers.q2, legend: { "0": "Low", "1": "wrong" } } },
    },
  ];
  try {
    for (const body of bad) {
      const network = new GeminiDecisionsClient({
        ...options,
        fetch: async () => Response.json(body, { headers: { "x-goog-request-id": "req" } }),
      });
      const { client, cache } = createCachedGeminiDecisionsClient({ client: network, dir });
      await expect(client.systemOne(request)).rejects.toMatchObject({
        kind: "response",
        requestId: "req",
        body,
      });
      expect((await cacheStats(cache.dir)).entries).toBe(0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Gemini handles text, pins, and HTTP errors", async () => {
  let calls = 0;
  const client = new GeminiDecisionsClient({
    ...options,
    fetch: async (_, init) => {
      calls++;
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "gemini-decision-1",
        input: "Hi",
        questions: { q0: { type: "noul", instructions: "Greeting?" } },
      });
      return Response.json({ error: { code: "safety" } }, { status: 400 });
    },
  });
  await expect(
    client.systemOne({
      model: "gemini-decision-1",
      state: "Hi",
      questions: { hi: { type: "noul", instructions: "Greeting?" } },
    }),
  ).rejects.toMatchObject({ kind: "http", status: 400 });
  for (const questions of [
    { a: { type: "noul" } },
    { a: { type: "box", instructions: "find" } },
    { a: { type: "choice", criteria: { x: "", " bad": "" } } },
    { a: { type: "score", criteria: ["", "OK"] } },
    { a: { type: "score", criteria: Array(256).fill("OK") } },
    Object.fromEntries(
      Array.from({ length: 1001 }, (_, i) => [String(i), { type: "noul", instructions: "OK?" }]),
    ),
  ])
    await expect(
      client.systemOne({ state: "Hi", questions: questions as Questions }),
    ).rejects.toMatchObject({ kind: "compatibility" });
  await expect(client.systemOne({ ...request, state: "<asset:foo>" })).rejects.toMatchObject({
    kind: "compatibility",
  });
  expect(calls).toBe(1);
});

test("Gemini TOML and CLI provider selection ignores unrelated defaults", () => {
  const old = { ...process.env };
  try {
    process.env.GEMINI_API_KEY = "test";
    process.env.GEMINI_BASE_URL = "https://example.org/beta/decisions/";
    process.env.TYPESAFE_DEFAULT_MODEL = "wrong";
    process.env.CLOUDFLARE_ACCOUNT_ID = "wrong";
    const def = parseDefinition(
      'provider="gemini"\n[questions.n]\ntype="noul"\ninstructions="OK?"',
    );
    const made = createClient(def, {});
    expect(made.client).toBeInstanceOf(GeminiDecisionsClient);
    expect(made.model).toBe("gemini-decision-2");
    expect((made.client as GeminiDecisionsClient).baseURL).toBe("https://example.org/beta");
    expect(createClient(def, { model: "gemini-decision-1" }).model).toBe("gemini-decision-1");
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    expect(() => new GeminiDecisionsClient()).toThrow("GEMINI_API_KEY");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
  }
});
