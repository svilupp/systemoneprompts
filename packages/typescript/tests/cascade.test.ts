import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEval } from "../src/cli/eval.js";
import { createClient } from "../src/cli/io.js";
import { createCachingFetch } from "../src/dev/index.js";
import * as factors from "../src/factors/evaluate.js";
import {
  type CascadeAttempt,
  CascadeClient,
  CascadeError,
  type CascadePlan,
  type CascadeProvider,
  checkDefinition,
  createCloudflareFetch,
  type Fetch,
  generate,
  parseDefinition,
  type Questions,
  SystemOnePromptsError,
  type SystemOneResult,
} from "../src/index.js";
import { runMany, walkTaxonomy } from "../src/patterns/index.js";
import { cli } from "./helpers.ts";

function shared<T>(file: string): T {
  return JSON.parse(
    readFileSync(new URL(`../conformance/v1/providers/${file}.json`, import.meta.url), "utf8"),
  );
}

const corpus = shared<{
  questions_toml: string;
  definitions: Array<{
    id: string;
    toml: string;
    plan?: { timeout_ms: number; cascade: CascadePlan["cascade"] };
    code?: string;
    line?: number;
    entry?: number;
  }>;
  cutover: {
    state: { message: string };
    questions: { urgent: { type: "noul"; instructions: string } };
    events: Array<{ status: number; elapsed_ms: number; body: unknown }>;
    logs: Array<Record<string, unknown>>;
    result: SystemOneResult<{ urgent: { type: "noul" } }> & { attempts: CascadeAttempt[] };
  };
  responses: {
    request: { state: unknown; questions: Questions };
    winner: SystemOneResult<Questions>;
    cases: Array<
      {
        id: string;
        provider: CascadeProvider;
        model?: string;
      } & (
        | { outcome: "success"; body: SystemOneResult<Questions> }
        | { outcome: "advance" | "terminal"; body: unknown; reason: string }
      )
    >;
  };
  statuses: Array<{ status: number; advance: boolean }>;
}>("cascade");

const env = {
  TYPESAFE_API_KEY: "native-test-key",
  TYPESAFE_BASE_URL: "https://native.invalid",
  TYPESAFE_MODEL: "cli-native",
  TYPESAFE_DEFAULT_MODEL: "library-native",
  OPENROUTER_API_KEY: "router-test-key",
  OPENROUTER_BASE_URL: "https://router.invalid/api/alpha",
  OPENAI_API_KEY: "openai-test-key",
  OPENAI_BASE_URL: "https://openai.invalid/v1",
  GEMINI_API_KEY: "gemini-test-key",
  GOOGLE_API_KEY: "ignored-test-key",
  GEMINI_BASE_URL: "https://gemini.invalid/v1beta",
  CLOUDFLARE_API_TOKEN: "clef-test-key",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
};
const saved = new Map<string, string | undefined>();
beforeEach(() => {
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
});
afterEach(() => {
  mock.restore();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const question = { urgent: { type: "noul", instructions: "Is this urgent?" } } as const;
const request = { state: { message: "hello" }, questions: question };
const nativePlan = { cascade: [{ name: "typesafe" }, { name: "openrouter" }] } as const;
const native = {
  model: "native-winner",
  answers: { urgent: { type: "noul", noul: 0.1 } },
  usage: { input_tokens: 5, output_tokens: 1 },
};
const ordered = corpus.definitions[0]!;
const orderedPlan = { timeoutMs: ordered.plan!.timeout_ms, cascade: ordered.plan!.cascade };
const failureLogs = () => spyOn(console, "error").mockImplementation(() => {});
const rows = (log: ReturnType<typeof failureLogs>): Array<Record<string, unknown>> =>
  log.mock.calls.map(([line]) => JSON.parse(line));

async function failure(call: Promise<unknown>): Promise<CascadeError> {
  const error = await call.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(CascadeError);
  return error as CascadeError;
}

for (const example of corpus.definitions) {
  test(`cascade definition: ${example.id}`, () => {
    const toml = example.toml + corpus.questions_toml;
    const definition = parseDefinition(toml, { filename: "route.toml" });
    expect(definition.provider).toBeUndefined();
    expect(definition.meta.provider).toBeUndefined();
    if (example.plan) {
      const expected = { timeoutMs: example.plan.timeout_ms, cascade: example.plan.cascade };
      expect(checkDefinition(definition)).toEqual([]);
      expect(definition.providerPlan).toEqual(expected);
      expect(generate(toml)).toContain("as const satisfies CascadePlan");
    } else {
      const diagnostics = checkDefinition(definition).filter((d) => d.severity === "error");
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({
        code: example.code,
        line: example.line,
        column: 1,
        filename: "route.toml",
      });
      if (example.entry) expect(diagnostics[0]!.message).toContain(`entry ${example.entry}`);
      expect(diagnostics[0]!.message).not.toContain("secret-canary");
      expect(() => generate(toml)).toThrow(SystemOnePromptsError);
    }
  });
}

test("cascade replay preserves the input snapshot and logs the shared cutover sequence", async () => {
  const log = failureLogs();
  const data = structuredClone(corpus.cutover);
  let now = 0;
  spyOn(performance, "now").mockImplementation(() => now);
  const calls: unknown[] = [];
  const client = new CascadeClient(orderedPlan, {
    fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      const wireQuestion = Array.isArray(body.questions) ? body.questions[0] : body.questions.q0;
      calls.push({
        state: body.state ?? JSON.parse(body.input),
        instructions: wireQuestion.instructions,
      });
      const event = data.events[calls.length - 1]!;
      now += event.elapsed_ms;
      data.state.message = "mutated";
      data.questions.urgent.instructions = "changed";
      return Response.json(event.body, { status: event.status, headers: { "Retry-After": "60" } });
    },
  });
  const { call_id, ...result } = await client.systemOne(data);
  expect(call_id).toMatch(/^[\da-f-]{36}$/);
  expect(result).toEqual(data.result);
  expect(calls).toEqual(
    Array.from({ length: 3 }, () => ({
      state: corpus.cutover.state,
      instructions: corpus.cutover.questions.urgent.instructions,
    })),
  );
  expect(rows(log)).toEqual(data.logs.map((row) => ({ ...row, call_id })));
});

interface AdapterCase {
  state: unknown;
  questions: Questions;
  request?: { model: string } & Record<string, unknown>;
  response: unknown;
  result?: SystemOneResult<Questions>;
}
const openaiCases = shared<Array<AdapterCase & { name: string }>>("openai-decisions");
const gemini = shared<AdapterCase>("gemini-decisions");
const cloudflare = shared<AdapterCase[]>("cloudflare-decisions")[0]!;
const [openai] = openaiCases;
const nativeAdapter = {
  ...gemini,
  state: { ...(gemini.state as object), escaped: "\ud800" },
  response: { ...gemini.result!, model: "native-winner" },
};
const adapters: Array<{
  name: CascadeProvider;
  path: string;
  auth: string;
  fixture: AdapterCase;
  requested: string;
}> = [
  {
    name: "typesafe",
    path: "/v1/systemone",
    auth: "Bearer native-test-key",
    fixture: { ...nativeAdapter, request: undefined, result: nativeAdapter.response },
    requested: "library-native",
  },
  {
    name: "openrouter",
    path: "/api/alpha/decisions",
    auth: "Bearer router-test-key",
    fixture: { ...nativeAdapter, request: undefined, result: nativeAdapter.response },
    requested: "~typesafe/jev-latest",
  },
  {
    name: "openai",
    path: "/v1/decisions",
    auth: "Bearer openai-test-key",
    fixture: openai!,
    requested: "gpt-6-luna",
  },
  {
    name: "gemini",
    path: "/v1beta/decisions",
    auth: "gemini-test-key",
    fixture: gemini,
    requested: "gemini-decision-2",
  },
  {
    name: "cloudflare",
    path: "/client/v4/accounts/test-account/ai/run/@cf/cloudflare/clef",
    auth: "Bearer clef-test-key",
    fixture: cloudflare,
    requested: "clef",
  },
];

for (const { name, path, auth, fixture, requested } of adapters) {
  test(`cascade adapter preserves ${name} requests, literal IDs and fractional scores`, async () => {
    const log = failureLogs();
    let requests = 0;
    const client = new CascadeClient(
      { cascade: [{ name }, { name: "openrouter", model: "backup" }] },
      {
        fetch: async (url, init) => {
          requests++;
          expect(new URL(url).pathname).toBe(path);
          const headers = new Headers(init?.headers);
          expect(headers.get(name === "gemini" ? "x-goog-api-key" : "authorization")).toBe(auth);
          expect(headers.has(name === "gemini" ? "authorization" : "x-goog-api-key")).toBe(false);
          const input = JSON.parse(String(init?.body));
          expect(input).toEqual(
            fixture.request ?? {
              model: requested,
              state: fixture.state,
              questions: fixture.questions,
            },
          );
          return Response.json(fixture.response);
        },
      },
    );
    const { attempts, call_id, ...result } = await client.systemOne({
      state: fixture.state,
      questions: fixture.questions,
    });
    expect(result).toEqual(fixture.result!);
    expect(attempts).toEqual([
      {
        index: 1,
        outcome: "success",
        provider: name,
        requested_model: requested,
        reported_model: fixture.result!.model,
        elapsed_ms: expect.any(Number),
      },
    ]);
    expect(call_id).toMatch(/^[\da-f-]{36}$/);
    expect(log).not.toHaveBeenCalled();
    expect(requests).toBe(1);
  });
}

for (const { status, advance } of corpus.statuses) {
  test(`HTTP ${status} acts at headers without waiting for body disposal`, async () => {
    const log = failureLogs();
    let calls = 0;
    const disposal = mock(() => new Promise<void>(() => {}));
    const client = new CascadeClient(nativePlan, {
      fetch: async (_, init) => {
        expect(init?.redirect).toBe("manual");
        if (++calls > 1) return Response.json(native);
        return new Response(new ReadableStream({ cancel: disposal }), {
          status,
          headers: { "Retry-After": "60", Location: "https://never.invalid" },
        });
      },
    });
    if (advance) expect((await client.systemOne(request)).attempts).toHaveLength(2);
    else expect((await failure(client.systemOne(request))).reason).toBe("terminal");
    expect(calls).toBe(advance ? 2 : 1);
    expect(disposal).toHaveBeenCalledTimes(1);
    expect(rows(log)).toEqual([
      expect.objectContaining({ reason: "http", status, will_advance: advance }),
    ]);
  });
}

test("preflight checks later credentials, endpoint and provider-specific limits without sending anything", async () => {
  const log = failureLogs();
  const fetch = mock(async () => Response.json(native));
  delete process.env.OPENROUTER_API_KEY;
  expect(() => new CascadeClient(nativePlan, { fetch })).toThrow("cascade entry 2 (openrouter)");
  process.env.OPENROUTER_API_KEY = env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_BASE_URL = "https://identity:secret-canary@router.invalid";
  expect(() => new CascadeClient(nativePlan, { fetch })).toThrow("openrouter-base-url");
  const client = new CascadeClient(
    { cascade: [{ name: "typesafe" }, { name: "cloudflare" }] },
    { fetch },
  );
  await expect(
    client.systemOne({
      ...request,
      questions: Object.fromEntries(
        Array.from({ length: 65 }, (_, i) => [String(i), question.urgent]),
      ),
    }),
  ).rejects.toThrow("cloudflare-question-limit: cascade entry 2");
  const cyclic = { self: {} };
  cyclic.self = cyclic;
  await expect(client.systemOne({ ...request, state: cyclic })).rejects.toThrow("cascade-state");
  await expect(client.systemOne({ ...request, state: "<asset:x>" })).rejects.toThrow(
    "cascade-unsupported",
  );
  await expect(client.systemOne({ ...request, model: "pin" })).rejects.toThrow("cascade-conflict");
  await expect(client.systemOne(request, { headers: {} })).rejects.toThrow("cascade-unsupported");
  expect(fetch).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

test("preferred models table and literal match the legacy plan and locate preflight errors", async () => {
  const definition = (id: string) =>
    parseDefinition(
      corpus.definitions.find((example) => example.id === id)!.toml + corpus.questions_toml,
      {
        filename: "route.toml",
      },
    );
  const preferred = definition("models-preferred");
  const legacy = parseDefinition(
    "[provider]\ntimeout_ms = 1000\ncascade = [{name='typesafe', model='jev-1.16.0'}, " +
      "{name='openrouter', model='typesafe/jev-1.16'}, {name='openai', model='gpt-6-luna'}]\n" +
      corpus.questions_toml,
  );
  expect(preferred.providerPlan).toEqual(legacy.providerPlan!);
  expect(preferred.meta).toEqual({});
  const metadata = definition("models-array-tables");
  expect(metadata.meta).toEqual({ name: "ticket-metadata" });

  const fetch = mock(async () => Response.json(native));
  const literal = new CascadeClient(
    {
      timeoutMs: 1000,
      models: [{ provider: "typesafe", model: "jev-1.16.0" }, { provider: "openrouter" }],
    },
    { fetch },
  );
  const result = await literal.systemOne(request);
  expect(result.attempts).toMatchObject([
    { index: 1, provider: "typesafe", requested_model: "jev-1.16.0", outcome: "success" },
  ]);
  for (const plan of [
    { models: [{ provider: "openai", name: "gpt-6-luna", model: "gpt-6-luna" }] },
    { models: [{ model: "gpt-6-luna" }] },
    { models: [{ provider: "openai" }], cascade: [{ name: "openai" }] },
    { models: [{ provider: "openai" }], timeout_ms: 1000 },
    { models: [] },
  ])
    expect(() => new CascadeClient(plan as never, { fetch })).toThrow(
      expect.objectContaining({
        diagnostics: [expect.objectContaining({ code: "cascade-entry" })],
      }),
    );

  process.env.OPENROUTER_API_KEY = "";
  const tables = definition("models-array-tables");
  const routed = parseDefinition(
    "[cascade]\ntimeout_ms = 500\n[[cascade.models]]\nprovider = 'typesafe'\n" +
      "[[cascade.models]]\nprovider = 'openrouter'\nname = 'typesafe/jev-1.16'\n" +
      corpus.questions_toml,
    { filename: "route.toml" },
  );
  expect(tables.providerPlan?.cascade).toHaveLength(3);
  const missing = (() => {
    try {
      createClient(routed, {});
    } catch (error) {
      return error;
    }
  })();
  expect(missing).toBeInstanceOf(SystemOnePromptsError);
  expect((missing as SystemOnePromptsError).diagnostics[0]).toMatchObject({
    code: "missing-credentials",
    filename: "route.toml",
    line: 5,
  });
  expect(() => createClient(routed, { model: "pinned" })).toThrow("cascade-conflict");
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("cascade rejects explicit and global transport wrappers before sending", () => {
  const inner = mock(async () => Response.json(native));
  const plan = { cascade: [{ name: "typesafe" }] } as const;
  const globals: { fetch: Fetch } = globalThis;
  const originalFetch = globals.fetch;
  try {
    for (const [fetch, message] of [
      [
        createCloudflareFetch({ accountId: "test-account", fetch: inner }),
        "legacy Cloudflare fetch",
      ],
      [createCachingFetch({ fetch: inner, mode: "read-only" }), "development cache"],
    ] as const) {
      expect(() => new CascadeClient(plan, { fetch })).toThrow(
        `cascade-unsupported: cascade does not support the ${message}`,
      );
      globals.fetch = fetch;
      expect(() => new CascadeClient(plan)).toThrow(
        `cascade-unsupported: cascade does not support the ${message}`,
      );
    }
  } finally {
    globals.fetch = originalFetch;
  }
  expect(inner).not.toHaveBeenCalled();
});

test("known transport errors can advance and unknown errors remain terminal", async () => {
  const log = failureLogs();
  const scenarios = [
    [
      new TypeError("opaque", {
        cause: Object.assign(new Error("network-secret"), { code: "ECONNRESET" }),
      }),
      "network",
    ],
    [
      new TypeError("opaque", {
        cause: Object.assign(new Error("socket-secret"), { code: "UND_ERR_SOCKET" }),
      }),
      "network",
    ],
    [new DOMException("timeout-secret", "TimeoutError"), "timeout"],
    [new TypeError("network-secret"), "unexpected"],
  ] as const;
  for (const [error, reason] of scenarios) {
    let calls = 0;
    const client = new CascadeClient(nativePlan, {
      fetch: async () => {
        if (++calls === 1) throw error;
        return Response.json(native);
      },
    });
    if (reason === "unexpected") {
      const error = await failure(client.systemOne(request));
      expect(error.reason).toBe("terminal");
      expect(JSON.stringify(error)).not.toContain("network-secret");
      expect(error.causes).toHaveLength(1);
    } else expect((await client.systemOne(request)).attempts).toHaveLength(2);
    expect(calls).toBe(reason === "unexpected" ? 1 : 2);
    expect(rows(log).at(-1)).toMatchObject({ reason });
  }
  expect(JSON.stringify(log.mock.calls)).not.toContain("-secret");
});

test("protocol and decoding errors require 2xx headers to advance", async () => {
  const log = failureLogs();
  const scenarios = [
    [Object.assign(new Error("parser-secret"), { name: "HTTPParserError" }), false],
    [Object.assign(new Error("parser-secret"), { code: "HPE_INVALID_HEADER_TOKEN" }), false],
    [Object.assign(new Error("parser-secret"), { code: "HPE_INVALID_CHUNK_SIZE" }), true],
    [Object.assign(new Error("parser-secret"), { code: "Malformed_HTTP_Response" }), false],
    [Object.assign(new Error("parser-secret"), { code: "InvalidHTTPResponse" }), true],
    [Object.assign(new Error("socket-secret"), { code: "UND_ERR_SOCKET" }), true],
    [Object.assign(new Error("gzip-secret"), { code: "Z_DATA_ERROR" }), true],
    [Object.assign(new Error("gzip-secret"), { code: "Z_DATA_ERROR" }), false, "unexpected"],
    ...[
      "ZSTD_error_prefix_unknown",
      "ZSTD_error_frameParameter_unsupported",
      "ZSTD_error_corruption_detected",
      "ZSTD_error_checksum_wrong",
      "ZstdDecompressionError",
    ].flatMap((code) => {
      const cause = Object.assign(new Error("zstd-secret"), { code });
      return [
        [cause, true],
        [cause, false, "unexpected"],
      ] as const;
    }),
    [
      Object.assign(new Error("zstd-secret"), { code: "ZSTD_error_memory_allocation" }),
      true,
      "unexpected",
    ],
    [new Error("unknown-secret"), true, "unexpected"],
  ] as const;
  for (const [cause, headers, reason = "response"] of scenarios) {
    const error = new TypeError("opaque", { cause });
    let calls = 0;
    const fetch = mock(async () => {
      if (++calls > 1) return Response.json(native);
      if (!headers) throw error;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(error);
          },
        }),
      );
    });
    const call = new CascadeClient(nativePlan, { fetch }).systemOne(request);
    const advance = headers && reason === "response";
    if (advance) expect((await call).attempts).toHaveLength(2);
    else expect((await failure(call)).reason).toBe("terminal");
    expect(rows(log).at(-1)).toMatchObject({ reason, will_advance: advance });
    expect(fetch).toHaveBeenCalledTimes(advance ? 2 : 1);
  }
  expect(JSON.stringify(log.mock.calls)).not.toContain("-secret");
});

test("Bun fetch stops on malformed status and headers and advances on empty EOF", async () => {
  const log = failureLogs();
  for (const wire of [
    "HTTP/1.1 XXX\r\n\r\n",
    "HTTP/1.1 403 Forbidden\r\nInvalid-Header\r\n\r\n",
    "",
  ]) {
    const server = createServer((socket) => socket.once("data", () => socket.end(wire)));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback address");
      let calls = 0;
      const fetch = mock<Fetch>(async (_url, init) =>
        ++calls === 1
          ? globalThis.fetch(`http://127.0.0.1:${address.port}/`, init)
          : Response.json(native),
      );
      const client = new CascadeClient({ ...nativePlan, timeoutMs: 1000 }, { fetch });
      if (wire) {
        expect((await failure(client.systemOne(request))).reason).toBe("terminal");
        expect(rows(log).at(-1)).toMatchObject({ reason: "response", will_advance: false });
        expect(fetch).toHaveBeenCalledTimes(1);
      } else {
        expect((await client.systemOne(request)).attempts).toHaveLength(2);
        expect(rows(log).at(-1)).toMatchObject({ reason: "network", will_advance: true });
        expect(fetch).toHaveBeenCalledTimes(2);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

for (const scenario of corpus.responses.cases) {
  test(`cascade 2xx response: ${scenario.id}`, async () => {
    const { request, winner } = corpus.responses;
    const { provider, model, body, outcome } = scenario;
    const log = failureLogs();
    const calls: unknown[] = [];
    const client = new CascadeClient(
      {
        models: [
          model ? { provider, model } : { provider },
          { provider: "openrouter", model: winner.model },
          { provider: "typesafe", model: "third" },
        ],
      },
      {
        fetch: async (_url, init) => {
          calls.push(JSON.parse(String(init?.body)));
          return Response.json(calls.length === 1 ? body : winner, {
            headers: {
              "x-request-id": "request-secret",
              "x-typesafe-request-id": "request-secret",
            },
          });
        },
      },
    );
    const call = client.systemOne(request);
    if (outcome === "success") {
      const { model, answers, usage, attempts } = await call;
      expect(model).toBe(scenario.body.model);
      expect(answers).toEqual(scenario.body.answers);
      expect(usage).toEqual(scenario.body.usage);
      expect(attempts).toEqual([expect.objectContaining({ outcome: "success" })]);
      expect(calls).toHaveLength(1);
      expect(log).not.toHaveBeenCalled();
      return;
    }
    const { reason } = scenario;
    if (outcome === "advance") {
      const { model, answers, usage, attempts } = await call;
      expect({ model, answers, usage }).toEqual(winner);
      expect(attempts).toEqual([
        expect.objectContaining({ outcome: "failed", reason, provider }),
        expect.objectContaining({ outcome: "success", requested_model: winner.model }),
      ]);
      if (scenario.model) expect(calls[0]).toEqual({ ...request, model: scenario.model });
      expect(calls[1]).toEqual({ ...request, model: winner.model });
    } else {
      const error = await failure(call);
      expect(error.reason).toBe("terminal");
      expect(error.attempts).toEqual([expect.objectContaining({ outcome: "failed", reason })]);
      expect(error.causes).toEqual([
        expect.objectContaining({ body, requestId: "request-secret" }),
      ]);
    }
    const advance = outcome === "advance";
    expect(calls).toHaveLength(advance ? 2 : 1);
    expect(rows(log)).toEqual([expect.objectContaining({ reason, will_advance: advance })]);
    expect(rows(log)[0]).not.toHaveProperty("status");
    expect(JSON.stringify(log.mock.calls)).not.toContain("-secret");
  });
}

test("response failures retain prior failures and redact report IDs", async () => {
  const log = failureLogs();
  const scenarios: Array<{
    name: CascadeProvider;
    body: unknown;
    input?: AdapterCase;
    reason: string;
  }> = [
    { name: "cloudflare", body: { success: false, errors: ["secret-canary"] }, reason: "response" },
    {
      name: "gemini",
      body: { prompt_feedback: { block_reason: "secret-canary" } },
      reason: "refusal",
    },
    {
      name: "openai",
      body: openaiCases.find((example) => example.name === "refusal")!.response,
      input: openai!,
      reason: "refusal",
    },
    { name: "openrouter", body: { ...native, answers: {} }, reason: "response" },
    {
      name: "openrouter",
      body: {
        ...nativeAdapter.response,
        answers: {
          ...(gemini.result!.answers as object),
          "severity / 10": {
            type: "score",
            score: "0.7",
            confidence: 0.56,
            probabilities: { 0: 0.3, 1: 0.7 },
            legend: { 0: "Low", 1: { impact: "High" } },
          },
        },
      },
      input: gemini,
      reason: "response",
    },
    {
      name: "openrouter",
      body: {
        ...nativeAdapter.response,
        answers: {
          ...(gemini.result!.answers as object),
          "severity / 10": {
            type: "score",
            score: 0.7,
            confidence: 0.56,
            probabilities: { 0: 0.3, 1: 0.7 },
            legend: { 0: "changed", 1: { impact: "High" } },
          },
        },
      },
      input: gemini,
      reason: "response",
    },
  ];
  for (const { name, body, input, reason } of scenarios) {
    let calls = 0;
    const client = new CascadeClient(
      {
        cascade: [
          { name: "typesafe", model: "unsafe model secret-canary" },
          { name },
          { name: "openrouter" },
        ],
      },
      {
        fetch: async () =>
          ++calls === 1 ? new Response("secret-canary", { status: 503 }) : Response.json(body),
      },
    );
    const error = await failure(client.systemOne<Questions>(input ?? request));
    const terminal = name === "cloudflare" || reason === "refusal";
    expect(error.reason).toBe(terminal ? "terminal" : "exhausted");
    expect(error.attempts).toHaveLength(terminal ? 2 : 3);
    expect(error.causes).toHaveLength(error.attempts.length);
    expect(error.attempts[0]).toMatchObject({ requested_model: "[redacted]", status: 503 });
    expect(error.attempts[1]).toMatchObject({ reason });
    expect(error.attempts[1]).not.toHaveProperty("status");
    expect(calls).toBe(error.attempts.length);
    expect(rows(log).at(-1)).toMatchObject({ will_advance: false, reason });
  }
  expect(JSON.stringify(log.mock.calls)).not.toContain("secret-canary");
});

test("monotonic cutoff ties favor headers, and late successes cannot borrow budget", async () => {
  const log = failureLogs();
  let now = 0;
  spyOn(performance, "now").mockImplementation(() => now);
  const cascade = [
    { name: "typesafe", model: "first" },
    { name: "openrouter", model: "second" },
    { name: "typesafe", model: "third" },
  ] as const;
  for (const [elapsed, status, expected, sends] of [
    [1000, 200, "exhausted", 3],
    [3000, 200, "budget", 1],
    [1000, 403, "terminal", 1],
  ] as const) {
    now = 0;
    let calls = 0;
    const client = new CascadeClient(
      { cascade, timeoutMs: 1000 },
      {
        fetch: async () => {
          calls++;
          now += elapsed;
          return Response.json(native, { status });
        },
      },
    );
    const error = await failure(client.systemOne(request));
    expect(error.reason).toBe(expected);
    expect(error.attempts).toHaveLength(sends);
    expect(error.causes).toHaveLength(sends);
    expect(now).toBe(expected === "terminal" ? 1000 : 3000);
    expect(calls).toBe(sends);
  }
  expect(rows(log).at(-1)).toMatchObject({ reason: "http", status: 403, will_advance: false });
});

test("an invalid 2xx cannot start the next entry after the budget expires", async () => {
  let now = 0;
  spyOn(performance, "now").mockImplementation(() => now);
  const log = failureLogs();
  log.mockImplementation(() => {
    now = 2000;
  });
  const fetch = mock(async () => Response.json({ ...native, answers: {} }));
  const client = new CascadeClient({ ...nativePlan, timeoutMs: 1000 }, { fetch });
  const error = await failure(client.systemOne(request));
  expect(error.reason).toBe("budget");
  expect(error.attempts).toEqual([expect.objectContaining({ reason: "response" })]);
  expect(error.causes).toHaveLength(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(rows(log)).toEqual([expect.objectContaining({ reason: "response", will_advance: true })]);
});

test("cancellation wins before, during and between entries and leaves other calls reusable", async () => {
  const log = failureLogs();
  let signal: AbortSignal | null | undefined;
  let complete!: (result: Response) => void;
  let reject!: (error: Error) => void;
  let started!: () => void;
  let sent = new Promise<void>((resolve) => {
    started = resolve;
  });
  let sends = 0;
  let during = new AbortController();
  const client = new CascadeClient(nativePlan, {
    fetch: async (_, init) => {
      sends++;
      if (JSON.parse(String(init?.body)).state === "hold") {
        signal = init?.signal;
        return new Promise<Response>((resolve, fail) => {
          complete = resolve;
          reject = fail;
          started();
        });
      }
      return Response.json(native);
    },
  });
  const reason = new Error("caller reason");
  await expect(client.systemOne(request, { signal: AbortSignal.abort(reason) })).rejects.toBe(
    reason,
  );
  expect(sends).toBe(0);
  for (const settle of [
    () => complete(Response.json(native)),
    () => reject(new Error("late-secret")),
  ]) {
    const cancelled = client.systemOne({ ...request, state: "hold" }, { signal: during.signal });
    await sent;
    const concurrent = client.systemOne(request);
    during.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    expect(signal?.aborted).toBe(true);
    expect((await concurrent).answers.urgent.noul).toBe(0.1);
    settle();
    during = new AbortController();
    sent = new Promise<void>((resolve) => {
      started = resolve;
    });
  }
  expect((await client.systemOne(request)).attempts).toHaveLength(1);
  expect(sends).toBe(5);
  expect(log).not.toHaveBeenCalled();

  for (const [response, failureReason] of [
    [new Response(null, { status: 503 }), "http"],
    [Response.json({ ...native, answers: {} }), "response"],
  ] as const) {
    const between = new AbortController();
    log.mockImplementation(() => between.abort(reason));
    const fetch = mock(async () => response);
    const failedClient = new CascadeClient(nativePlan, { fetch });
    await expect(failedClient.systemOne(request, { signal: between.signal })).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(rows(log).at(-1)).toMatchObject({ reason: failureReason, will_advance: true });
  }
});

test("batch keeps independent histories, callbacks and taxonomy stay outside fallback", async () => {
  let sends = 0;
  const client = new CascadeClient(nativePlan, {
    fetch: async (_, init) => {
      sends++;
      const { state, model, questions } = JSON.parse(String(init?.body));
      if (state === "retry" && model === "library-native")
        return new Response(null, { status: 408 });
      if (questions.step) {
        return Response.json({
          ...native,
          answers: {
            step: {
              type: "choice",
              choice: "a",
              confidence: 0.75,
              probabilities: { a: 0.75, b: 0.25 },
            },
          },
        });
      }
      return Response.json(native);
    },
  });
  const log = failureLogs();
  const callback = mock();
  const [first, second] = await runMany(client, {
    questions: question,
    states: ["retry", "win"],
    onResult: callback,
  });
  expect(first).toHaveProperty("attempts", [
    expect.objectContaining({ reason: "http", status: 408 }),
    expect.objectContaining({ outcome: "success" }),
  ]);
  expect(second).toHaveProperty("attempts", [expect.objectContaining({ outcome: "success" })]);
  if (!first || first instanceof Error || !second || second instanceof Error)
    throw new Error("batch should have two winners");
  expect(first.call_id).not.toBe(second.call_id);
  expect(callback).toHaveBeenCalledTimes(2);
  expect(rows(log)).toHaveLength(1);
  const callbackFailure = new Error("callback");
  await expect(
    runMany(client, {
      questions: question,
      states: ["win"],
      onResult: () => {
        throw callbackFailure;
      },
    }),
  ).rejects.toBe(callbackFailure);
  expect(await walkTaxonomy(client, { state: null, tree: { a: "A", b: "B" } })).toEqual([
    { path: ["a"], probability: 0.75 },
  ]);
  expect(sends).toBe(5);
});

test("cascade CLI check, generation, run and partial eval use the checked plan", async () => {
  const dir = await mkdtemp(
    join(process.env.SYSTEMONEPROMPTS_CHECK_LOG_DIR ?? tmpdir(), "cascade-cli-"),
  );
  const calls: Array<{ pathname: string; model: string; auth: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { state, model } = (await req.json()) as { state: { message: string }; model: string };
      const pathname = new URL(req.url).pathname;
      calls.push({ pathname, model, auth: req.headers.get("Authorization") });
      if (state.message === "exhaust" || (state.message === "recover" && model === "cli-native")) {
        return new Response("upstream-secret", { status: 429, headers: { "Retry-After": "60" } });
      }
      return Response.json({ ...native, call_id: "vendor-value", attempts: [] });
    },
  });
  const options = {
    cwd: dir,
    input: '{"message":"recover"}',
    env: { TYPESAFE_BASE_URL: String(server.url), OPENROUTER_BASE_URL: `${server.url}alpha` },
  };
  const jsonEvents = (stderr: string) =>
    stderr
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
  try {
    const route =
      "[provider]\ncascade = [{name='typesafe'}, {name='openrouter', model='backup'}]\n" +
      "[requires]\nmessage = 'string'\n" +
      corpus.questions_toml +
      "[factors]\nescalate = {ref='urgent', noul={gte=0.8}}\n";
    await writeFile(join(dir, "route.toml"), route);
    expect(await cli(["check", "route.toml"], options)).toMatchObject({ exitCode: 0, stderr: "" });
    expect((await cli(["generate", "route.toml"], options)).exitCode).toBe(0);
    expect((await cli(["generate", "--check", "route.toml"], options)).exitCode).toBe(0);
    await writeFile(join(dir, "scalar.toml"), "provider = 'openrouter'\n" + corpus.questions_toml);
    const scalar = await cli(["run", "scalar.toml", "--json"], options);
    expect(scalar.exitCode).toBe(0);
    expect(JSON.parse(scalar.stdout)).toEqual({ ...native, factors: {} });
    calls.length = 0;

    for (const [args, code] of [
      [["--provider", "typesafe"], "cascade-conflict"],
      [["--model", "pinned"], "cascade-conflict"],
      [["--base-url", "http://unused.invalid"], "cascade-conflict"],
      [["--cache"], "cascade-unsupported"],
      [["--cache-root", "unused"], "cascade-unsupported"],
      [["--experimental-images"], "cascade-unsupported"],
      [["--assets", "nonexistent.json"], "cascade-unsupported"],
    ] as const) {
      const rejected = await cli(["run", "route.toml", ...args], options);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stderr).toContain(code);
      expect(jsonEvents(rejected.stderr)).toEqual([]);
    }

    const evalArgs = ["eval", "route.toml", "--cases", "cases.jsonl"];
    const malformedState = await cli(["run", "route.toml", "--json"], {
      ...options,
      input: "private-canary",
    });
    expect(malformedState.exitCode).toBe(1);
    expect(malformedState.stderr).toBe("<stdin>:1: invalid JSON\n");
    await writeFile(join(dir, "cases.jsonl"), '# cases\n{"state":private-canary}\n');
    const malformedCases = await cli(evalArgs, options);
    expect(malformedCases.exitCode).toBe(1);
    expect(malformedCases.stderr).toContain("cases.jsonl:2: invalid JSON");
    expect(malformedCases.stderr).not.toContain("private-canary");

    const cases = (messages: string[]) =>
      messages
        .map((message) =>
          JSON.stringify({
            state: { message },
            labels: { urgent: false },
            factors: { escalate: false },
          }),
        )
        .join("\n");
    await writeFile(join(dir, "cases.jsonl"), `${cases(["first"])}\n{"state":{}}`);
    const invalidState = await cli(evalArgs, options);
    expect(invalidState.exitCode).toBe(1);
    expect(jsonEvents(invalidState.stderr)).toEqual([]);
    expect(calls).toEqual([]);

    const execution = await cli(["run", "route.toml", "--json"], options);
    expect(execution.exitCode).toBe(0);
    const output = JSON.parse(execution.stdout);
    expect(output).toMatchObject({ ...native, factors: { escalate: false } });
    expect(output.attempts).toHaveLength(2);
    expect(jsonEvents(execution.stderr)).toEqual([
      expect.objectContaining({
        call_id: output.call_id,
        reason: "http",
        status: 429,
        will_advance: true,
      }),
    ]);
    expect(calls.splice(0)).toEqual([
      { pathname: "/v1/systemone", model: "cli-native", auth: "Bearer native-test-key" },
      { pathname: "/alpha/decisions", model: "backup", auth: "Bearer router-test-key" },
    ]);

    await writeFile(join(dir, "cases.jsonl"), cases(["first", "recover", "exhaust"]));
    const evaluation = await cli(evalArgs, options);
    expect(evaluation.exitCode).toBe(1);
    const report = JSON.parse(evaluation.stdout);
    expect(report).toMatchObject({
      model: "cascade",
      errors: 1,
      cases: 3,
      questions: { urgent: { correct: 2, total: 2 } },
    });
    expect(
      report.cascade_cases.map(({ case_index, winner_index, error }: Record<string, unknown>) => [
        case_index,
        winner_index,
        error,
      ]),
    ).toEqual([
      [1, 1, null],
      [2, 2, null],
      [3, null, "exhausted"],
    ]);
    expect(
      new Set(report.cascade_cases.map(({ call_id }: { call_id: string }) => call_id)).size,
    ).toBe(3);
    expect(jsonEvents(evaluation.stderr)).toHaveLength(3);
    expect(execution.stderr + evaluation.stderr).not.toContain("upstream-secret");
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

test("factor failure retains the eval winner without another provider attempt", async () => {
  const directory = await mkdtemp(
    join(process.env.SYSTEMONEPROMPTS_CHECK_LOG_DIR ?? tmpdir(), "cascade-factor-"),
  );
  const exitCode = process.exitCode;
  try {
    const definition = join(directory, "route.toml");
    const cases = join(directory, "cases.jsonl");
    await writeFile(
      definition,
      "[provider]\ncascade = [{name='typesafe'}, {name='openrouter'}]\n" + corpus.questions_toml,
    );
    await writeFile(cases, '{"state":"test","labels":{"urgent":false}}\n');
    const network = spyOn(globalThis as { fetch: Fetch }, "fetch").mockImplementation(async () =>
      Response.json(native),
    );
    const output = spyOn(console, "log").mockImplementation(() => {});
    const log = failureLogs();
    spyOn(factors, "createFactorEvaluator").mockImplementation(() => () => {
      throw new Error("factor-secret");
    });

    await runEval(definition, { cases });
    const report = JSON.parse(output.mock.calls[0]![0]);
    expect(process.exitCode).toBe(1);
    expect(report.errors).toBe(1);
    expect(report.cascade_cases).toEqual([
      expect.objectContaining({
        case_index: 1,
        winner_index: 1,
        error: "factor",
      }),
    ]);
    expect(network).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([["case 1: factor evaluation failed"]]);
  } finally {
    process.exitCode = exitCode ?? 0;
    await rm(directory, { recursive: true, force: true });
  }
});
