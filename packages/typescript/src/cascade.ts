import { randomUUID } from "node:crypto";
import { assetReferences } from "./assets.js";
import {
  type CascadeEntry,
  type CascadeModels,
  type CascadePlan,
  type CascadeProvider,
  readCascadePlan,
} from "./cascade-plan.js";
import {
  attemptFetch,
  cascadeNative,
  type SystemOneCallOptions,
  TypeSafeClient,
  TypeSafeTimeoutError,
} from "./client.js";
import { isCachingFetch, isCloudflareFetch } from "./cloudflare.js";
import { CloudflareDecisionsClient, adapter as cloudflare } from "./cloudflare-decisions.js";
import { DecisionsError } from "./decisions-codec.js";
import {
  diagnostic,
  type SourceLocation,
  SystemOnePromptsError,
} from "./definition/diagnostics.js";
import { EMPTY_INDEX } from "./definition/locate.js";
import { GeminiDecisionsClient, adapter as gemini } from "./gemini-decisions.js";
import { isJsonValue } from "./json.js";
import type { Fetch, Questions, ResultFor, SystemOneRequest, SystemOneResult } from "./native.js";
import { OpenAIDecisionsClient, OpenAIDecisionsError } from "./openai-decisions.js";
import { encodeDecisionsRequest as encodeOpenAI } from "./openai-decisions-codec.js";
import { validateQuestions } from "./questions/schema.js";

type Failure =
  | { reason: "http"; status: number }
  | {
      reason: "timeout" | "network" | "refusal" | "response" | "unexpected";
    };
type AttemptInfo = {
  index: number;
  provider: CascadeProvider;
  requested_model: string;
  elapsed_ms: number;
};
type CascadeRequest<Q extends Questions> = Omit<SystemOneRequest<Q>, "model"> & {
  model?: string | null;
};
export type CascadeAttempt = AttemptInfo &
  (({ outcome: "failed" } & Failure) | { outcome: "success"; reported_model: string });
export type CascadeErrorReason = "terminal" | "exhausted" | "budget";
export interface CascadeResult<Q extends Questions = Questions> extends SystemOneResult<Q> {
  readonly call_id: string;
  readonly attempts: readonly CascadeAttempt[];
}

export class CascadeError extends Error {
  readonly #causes: readonly unknown[];

  constructor(
    readonly call_id: string,
    readonly attempts: readonly CascadeAttempt[],
    readonly reason: CascadeErrorReason,
    causes: readonly unknown[],
  ) {
    super(`cascade failed (${reason}), call ${call_id}`);
    this.name = "CascadeError";
    this.#causes = causes;
  }

  get causes(): readonly unknown[] {
    return this.#causes;
  }
}

class WireStatus extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}
class EntryTimeout extends Error {
  constructor() {
    super("cascade attempt timed out");
    this.name = "TimeoutError";
  }
}

const keyNames = {
  typesafe: "TYPESAFE_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  cloudflare: "CLOUDFLARE_API_TOKEN",
} as const;

export function safeModelID(model: string): string {
  return model.length >= 1 && model.length <= 128 && !/[^A-Za-z0-9_@~./+-]/.test(model)
    ? model
    : "[redacted]";
}

function preflightError(code: string, message: string, location?: SourceLocation): never {
  throw new SystemOnePromptsError(diagnostic("error", code, `${code}: ${message}`, location));
}

interface CascadeOptions {
  fetch?: Fetch;
  typeSafeDefaultModel?: string;
  location?: (index: number) => SourceLocation;
  questionLocation?: SourceLocation;
}

function makeClient(entry: CascadeEntry, options: CascadeOptions, position: number) {
  const provider = entry.name;
  const location = options.location?.(position);
  const keyName = keyNames[provider];
  const apiKey =
    process.env[keyName]?.trim() ||
    (provider === "gemini" ? process.env.GOOGLE_API_KEY?.trim() : undefined);
  const prefix = `cascade entry ${position} (${provider})`;
  if (!apiKey)
    preflightError(
      "missing-credentials",
      `${prefix} requires ${keyName}${provider === "gemini" ? " or GOOGLE_API_KEY" : ""}`,
      location,
    );
  if (/[^\x21-\x7e]/.test(apiKey))
    preflightError("provider-client", `${prefix} has an invalid credential`, location);
  try {
    new Headers(
      provider === "gemini" ? { "x-goog-api-key": apiKey } : { Authorization: `Bearer ${apiKey}` },
    );
  } catch {
    preflightError("provider-client", `${prefix} has an invalid credential`, location);
  }

  const settings = { apiKey, fetch: options.fetch, maxRetries: 0, defaultModel: entry.model };
  try {
    const client =
      provider === "cloudflare"
        ? new CloudflareDecisionsClient(settings)
        : provider === "gemini"
          ? new GeminiDecisionsClient(settings)
          : provider === "openai"
            ? new OpenAIDecisionsClient(settings)
            : new TypeSafeClient({
                ...settings,
                provider,
                defaultModel:
                  entry.model ??
                  (provider === "typesafe" ? options.typeSafeDefaultModel : undefined),
                [cascadeNative]: true,
              });
    const base = new URL(client.baseURL);
    if (
      !/^https?:\/\//i.test(client.baseURL) ||
      /[?#\\\s]/.test(client.baseURL) ||
      !base.hostname ||
      base.username ||
      base.password
    )
      preflightError(`${provider}-base-url`, `${prefix} has an invalid HTTP(S) endpoint`, location);
    return { provider, client };
  } catch (error) {
    if (error instanceof SystemOnePromptsError) throw error;
    const code =
      error instanceof DecisionsError || error instanceof OpenAIDecisionsError
        ? (error.code ?? "provider-client")
        : `${provider}-base-url`;
    const problem =
      code === "missing-account"
        ? "requires CLOUDFLARE_ACCOUNT_ID"
        : code.endsWith("-base-url")
          ? "has an invalid HTTP(S) endpoint"
          : "has invalid provider settings";
    return preflightError(code, `${prefix} ${problem}`, location);
  }
}

function classify(error: unknown, responseStarted = false): Failure {
  if (error instanceof WireStatus) return { reason: "http", status: error.status };
  if (error instanceof EntryTimeout || error instanceof TypeSafeTimeoutError)
    return { reason: "timeout" };
  if (error instanceof OpenAIDecisionsError || error instanceof DecisionsError) {
    if (error.kind === "timeout" || error.kind === "refusal") return { reason: error.kind };
    // The adapter can synthesize an HTTP error for a 2xx failure envelope.
    if (error.kind === "response" || error.kind === "http") return { reason: "response" };
    if (error.kind === "transport") return classifyTransport(error.body, responseStarted);
  }
  return classifyTransport(error, responseStarted);
}

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "UND_ERR_SOCKET",
  "ConnectionClosed",
  "FailedToOpenSocket",
  "ConnectionRefused",
  "DNSException",
]);

function classifyTransport(error: unknown, responseStarted: boolean): Failure {
  const seen = new Set<Error>();
  let networkFailure = false;
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const code = (error as Error & { code?: string }).code;
    // Node's parser error can omit its code. Bun supplies dedicated protocol codes.
    if (
      error.name === "HTTPParserError" ||
      (typeof code === "string" && code.startsWith("HPE_")) ||
      code === "Malformed_HTTP_Response" ||
      code === "InvalidHTTPResponse"
    )
      return { reason: "response" };
    if (
      (code && TIMEOUT_CODES.has(code)) ||
      (error instanceof DOMException && error.name === "TimeoutError")
    )
      return { reason: "timeout" };
    if (
      (code && NETWORK_CODES.has(code)) ||
      (error instanceof DOMException && error.name === "NetworkError")
    )
      networkFailure = true;
    error = error.cause;
  }
  if (networkFailure) return { reason: responseStarted ? "response" : "network" };
  return { reason: "unexpected" };
}

function retryable(failure: Failure): boolean {
  return (
    failure.reason === "timeout" ||
    failure.reason === "network" ||
    (failure.reason === "http" &&
      (failure.status === 408 ||
        failure.status === 429 ||
        (failure.status >= 500 && failure.status < 600)))
  );
}

/** Narrow the validated response to the portable fields before returning it to applications. */
function portableResult<Q extends Questions>(raw: SystemOneResult<Q>): SystemOneResult<Q> {
  if (!raw.model.trim()) throw new DecisionsError("Missing reported model", { kind: "response" });
  const answers = Object.fromEntries(
    Object.entries<ResultFor<Questions[string]>>(raw.answers).map(([id, answer]) => {
      if ("missing" in answer && answer.missing === true)
        throw new DecisionsError("Incomplete Decisions answer", { kind: "response" });
      if (answer.type === "noul") {
        return [
          id,
          {
            type: answer.type,
            noul: answer.noul,
            ...("confidence" in answer && { confidence: answer.confidence }),
          },
        ];
      }
      if (answer.type === "choice") {
        const { type, choice, confidence, probabilities } = answer;
        return [id, { type, choice, confidence, probabilities }];
      }
      if (answer.type === "score") {
        const { type, score, confidence, legend, probabilities } = answer;
        return [id, { type, score, confidence, legend, probabilities }];
      }
      throw new DecisionsError("Unsupported Decisions answer", { kind: "response" });
    }),
  ) as SystemOneResult<Q>["answers"];
  const { input_tokens, output_tokens } = raw.usage;
  return { model: raw.model, answers, usage: { input_tokens, output_tokens } };
}

/**
 * Runs an ordered model plan with an isolated deadline and history for each call.
 * Accepts `{ models: [{ provider, model }], timeoutMs }` or a generated `providerPlan`.
 */
export class CascadeClient {
  readonly #targets: readonly ReturnType<typeof makeClient>[];
  readonly #timeoutMs: number;
  readonly #pending = new Set<Promise<unknown>>();
  readonly #options: CascadeOptions;

  constructor(plan: CascadeModels | CascadePlan, options: CascadeOptions = {}) {
    const checked = readCascadePlan(
      plan,
      "timeoutMs",
      (_key, index) => options.location?.(index ?? 1) ?? {},
    );
    if (!("cascade" in checked)) throw new SystemOnePromptsError(checked);
    const suppliedFetch = options.fetch;
    const effectiveFetch = suppliedFetch ?? globalThis.fetch;
    if (isCachingFetch(effectiveFetch))
      preflightError("cascade-unsupported", "cascade does not support the development cache");
    if (isCloudflareFetch(effectiveFetch))
      preflightError("cascade-unsupported", "cascade does not support the legacy Cloudflare fetch");
    if ("headers" in options && options.headers != null)
      preflightError("cascade-unsupported", "cascade does not support custom headers");
    this.#timeoutMs = checked.timeoutMs;
    this.#options = options;
    const clientOptions = { ...options, fetch: suppliedFetch ?? effectiveFetch.bind(globalThis) };
    this.#targets = checked.cascade.map((entry, i) => makeClient(entry, clientOptions, i + 1));
  }

  /** Produce the snapshot and check every position without sending a request. */
  preflight<const Q extends Questions>(
    request: CascadeRequest<Q>,
    options: SystemOneCallOptions = {},
  ): SystemOneRequest<Q> {
    options.signal?.throwIfAborted();
    if (request.model != null || options.timeout != null)
      preflightError(
        "cascade-conflict",
        "cascade cannot be combined with a per-call model or timeout",
      );
    if (options.headers != null)
      preflightError("cascade-unsupported", "cascade does not support custom headers");

    const first = this.#targets[0]!.provider;
    const fail = (
      index: number,
      code: string,
      description: string,
      location = this.#options.location?.(index),
    ): never => {
      const provider = this.#targets[index - 1]!.provider;
      return preflightError(code, `cascade entry ${index} (${provider}) ${description}`, location);
    };
    if (request.assets != null) fail(1, "cascade-unsupported", "does not support assets");
    if (!isJsonValue(request.state))
      fail(
        1,
        first === "typesafe" || first === "openrouter" ? "cascade-state" : `${first}-state-json`,
        "requires JSON-compatible state",
      );
    const checked = validateQuestions(request.questions, EMPTY_INDEX);
    const invalidQuestion = checked.diagnostics.find((d) => d.severity === "error");
    if (invalidQuestion)
      fail(1, invalidQuestion.code, "requires valid questions", this.#options.questionLocation);
    const { state, questions } = structuredClone({
      state: request.state,
      questions: request.questions,
    });
    if (
      Object.values(questions).some((q) => q.type === "box") ||
      assetReferences(state).size ||
      assetReferences(questions).size
    )
      fail(1, "cascade-unsupported", "does not support assets or Box questions");
    for (const [offset, { provider, client }] of this.#targets.entries()) {
      try {
        if (provider === "openai") encodeOpenAI(state, questions, client.defaultModel);
        if (provider === "gemini") gemini.encode(state, questions, client.defaultModel);
        if (provider === "cloudflare") cloudflare.encode(state, questions, client.defaultModel);
      } catch (error) {
        if (
          !(error instanceof DecisionsError || error instanceof OpenAIDecisionsError) ||
          error.kind !== "compatibility"
        )
          throw error;
        fail(offset + 1, error.code ?? "cascade-entry", "cannot accept these questions or state");
      }
    }
    return { state, questions };
  }

  async systemOne<const Q extends Questions>(
    request: CascadeRequest<Q>,
    options: SystemOneCallOptions = {},
  ): Promise<CascadeResult<Q>> {
    const snapshot = this.preflight(request, options);
    const { signal } = options;
    const call_id = randomUUID();
    const end = performance.now() + this.#targets.length * this.#timeoutMs;
    const attempts: CascadeAttempt[] = [];
    const causes: unknown[] = [];
    for (const [offset, { provider, client }] of this.#targets.entries()) {
      signal?.throwIfAborted();
      const start = performance.now();
      if (start >= end) throw new CascadeError(call_id, attempts, "budget", causes);
      const deadline = Math.min(start + this.#timeoutMs, end);
      let result = await this.#attempt(client, snapshot, deadline, signal);
      signal?.throwIfAborted();
      const completed = performance.now();
      if ("winner" in result && completed >= deadline) result = { error: new EntryTimeout() };
      const attempt = {
        index: offset + 1,
        provider,
        requested_model: safeModelID(client.defaultModel),
        elapsed_ms: Math.max(0, Math.floor(completed - start)),
      };
      if ("winner" in result) {
        attempts.push({
          ...attempt,
          outcome: "success",
          reported_model: safeModelID(result.winner.model),
        });
        return { ...result.winner, call_id, attempts };
      }
      const failure = classify(result.error, result.responseStarted);
      const failed = { ...attempt, outcome: "failed" as const, ...failure };
      attempts.push(failed);
      causes.push(result.error);
      const canRetry = retryable(failure);
      const hasNext = offset + 1 < this.#targets.length;
      const will_advance = canRetry && hasNext && performance.now() < end;
      console.error(
        JSON.stringify({
          ...failed,
          level: "ERROR",
          event: "cascade.attempt_failed",
          call_id,
          timeout_ms: this.#timeoutMs,
          will_advance,
        }),
      );
      signal?.throwIfAborted();
      if (!will_advance)
        throw new CascadeError(
          call_id,
          attempts,
          !canRetry ? "terminal" : hasNext ? "budget" : "exhausted",
          causes,
        );
    }
    throw new CascadeError(call_id, attempts, "exhausted", causes);
  }

  async #attempt<Q extends Questions>(
    client: ReturnType<typeof makeClient>["client"],
    request: SystemOneRequest<Q>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ winner: SystemOneResult<Q> } | { error: unknown; responseStarted?: boolean }> {
    const controller = new AbortController();
    const timeout = new EntryTimeout();
    let status: WireStatus | undefined;
    let responseStarted = false;
    let interrupt!: (result: { error: unknown }) => void;
    const interrupted = new Promise<{ error: unknown }>((resolve) => {
      interrupt = resolve;
    });
    const abort = () => interrupt({ error: signal?.reason });
    const remaining = Math.min(this.#timeoutMs, Math.ceil(deadline - performance.now()));
    signal?.throwIfAborted();
    if (remaining <= 0) return { error: timeout };
    const timer = setTimeout(() => interrupt({ error: timeout }), remaining);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const work = client
        .systemOne(request, {
          signal: controller.signal,
          timeout: remaining,
          [attemptFetch]: (fetch) => async (url, init) => {
            signal?.throwIfAborted();
            if (performance.now() >= deadline) throw timeout;
            const response = await fetch(url, { ...init, redirect: "manual" });
            if (response.ok) {
              responseStarted = true;
              return response;
            }
            if (response.status < 100) throw new Error("fetch returned no HTTP status");
            status = new WireStatus(response.status);
            interrupt({ error: status });
            const cleanup = response.body?.cancel();
            if (cleanup) this.#track(cleanup);
            throw status;
          },
        })
        .then((raw) => ({ winner: portableResult(raw) }))
        .catch((error: unknown) => ({ error, responseStarted }));
      this.#track(work);
      const result = await Promise.race([work, interrupted]);
      signal?.throwIfAborted();
      if (status) return { error: status };
      return performance.now() >= deadline ? { error: timeout } : result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.abort(signal?.reason);
    }
  }

  #track(work: Promise<unknown>): void {
    this.#pending.add(work);
    const drained = () => this.#pending.delete(work);
    void work.then(drained, drained);
  }
}
