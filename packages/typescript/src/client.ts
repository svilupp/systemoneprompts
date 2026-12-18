import { isVisionResponse } from "./answers.js";
import { hasVisionFeatures, validateVisionRequest } from "./assets.js";
import {
  cloudflareErrorMessage,
  createCloudflareFetch,
  isCachingFetch,
  isCloudflareFetch,
} from "./cloudflare.js";
import {
  cascadeResponseIssue,
  DecisionsError,
  validateNormalizedDecisionsResult,
} from "./decisions-codec.js";
import { isPlainObject } from "./json.js";
import { DEFAULT_MODEL } from "./model.js";
import type { Fetch, Questions, SystemOneRequest, SystemOneResult } from "./native.js";
import { openRouterBaseURL } from "./openrouter.js";

export const DEFAULT_BASE_URL = "https://api.typesafe.ai";
export const DEFAULT_TIMEOUT_MS = 10_000;
const SYSTEM_ONE_PATH = "/v1/systemone";
const CLIENT_VERSION = "0.5.1";
const DEFAULT_MAX_RETRIES = 2;
function isRetryStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

export class TypeSafeClientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TypeSafeClientError";
  }
}

export class TypeSafeHttpError extends TypeSafeClientError {
  readonly status: number;
  readonly body: unknown;
  readonly requestId: string | undefined;
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    body: unknown,
    requestId: string | undefined,
    message?: string,
    retryAfter?: number,
  ) {
    super(message ?? `TypeSafe API error ${status}`, { cause: body });
    this.name = "TypeSafeHttpError";
    this.status = status;
    this.body = body;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
  }
}

export class TypeSafeRateLimitError extends TypeSafeHttpError {
  constructor(
    status: number,
    body: unknown,
    requestId: string | undefined,
    message?: string,
    retryAfter?: number,
  ) {
    super(status, body, requestId, message, retryAfter);
    this.name = "TypeSafeRateLimitError";
  }
}

export class TypeSafeTimeoutError extends TypeSafeClientError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, options?: ErrorOptions) {
    super(`TypeSafe API timed out after ${timeoutMs}ms`, options);
    this.name = "TypeSafeTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** Native routing and strict response validation for text-only cascade entries. */
export const cascadeNative = Symbol("cascadeNative");

export interface TypeSafeClientOptions {
  /** OpenRouter uses native questions at /alpha/decisions, including OpenAI decision models. */
  provider?: "typesafe" | "openrouter";
  /** Falls back to `CLOUDFLARE_API_TOKEN` in Cloudflare mode, otherwise `TYPESAFE_API_KEY`. */
  apiKey?: string;
  /** Falls back to `TYPESAFE_BASE_URL`, then `https://api.typesafe.ai`. Incompatible with Cloudflare mode. */
  baseURL?: string;
  /**
   * Cloudflare account id. Falls back to `CLOUDFLARE_ACCOUNT_ID`.
   * When set, requests go to Workers AI `/client/v4/accounts/{id}/ai/run` and `apiKey` is a Cloudflare token.
   */
  cloudflareAccountId?: string;
  [cascadeNative]?: true;
  /** Falls back to `TYPESAFE_DEFAULT_MODEL`, then `jev-1.16.0`. */
  defaultModel?: string;
  /** Inject fetch for tests, cache, or a wrapper with its own timeouts. */
  fetch?: Fetch;
  /** Per-attempt timeout in milliseconds. Default 10000. */
  timeout?: number;
  /** Extra headers merged onto every request. */
  headers?: Record<string, string>;
  /** Retries after the first attempt. Default 2. Set 0 to disable. */
  maxRetries?: number;
}

/** Per-attempt transport policy, used by the cascade without modifying the shared client. */
export const attemptFetch = Symbol("attemptFetch");

export interface SystemOneCallOptions {
  signal?: AbortSignal;
  timeout?: number;
  headers?: Record<string, string>;
  [attemptFetch]?: (fetch: Fetch) => Fetch;
}

/**
 * Native HTTP client for TypeSafe System One / JEV.
 *
 * Pass `fetch` (or `timeout`) when you need different transport behaviour. Patterns
 * accept any object with a compatible `systemOne`.
 */
export class TypeSafeClient {
  readonly baseURL: string;
  readonly defaultModel: string;
  readonly timeout: number;
  readonly fetch: Fetch;
  readonly maxRetries: number;
  readonly defaultHeaders: Readonly<Record<string, string>>;
  readonly cloudflareAccountId: string | undefined;
  readonly provider: "typesafe" | "openrouter";
  readonly #apiKey: string;
  readonly #cascadeNative: boolean;

  constructor(options: TypeSafeClientOptions = {}) {
    this.#cascadeNative = options[cascadeNative] === true;
    this.provider = options.provider ?? "typesafe";
    const router = this.provider === "openrouter";
    if (router && options.cloudflareAccountId)
      throw new TypeSafeClientError("OpenRouter cannot be combined with cloudflareAccountId");
    const cloudflareAccountId =
      router || this.#cascadeNative
        ? undefined
        : (trimEnv(options.cloudflareAccountId) ?? trimEnv(process.env.CLOUDFLARE_ACCOUNT_ID));
    const envBaseURL = trimEnv(
      router ? process.env.OPENROUTER_BASE_URL : process.env.TYPESAFE_BASE_URL,
    );
    const optionBaseURL = trimEnv(options.baseURL);
    if (cloudflareAccountId && (optionBaseURL !== undefined || envBaseURL !== undefined)) {
      throw new TypeSafeClientError(
        "cloudflareAccountId cannot be combined with baseURL or TYPESAFE_BASE_URL.",
      );
    }
    this.cloudflareAccountId = cloudflareAccountId;
    this.#apiKey =
      trimEnv(options.apiKey) ??
      (cloudflareAccountId
        ? trimEnv(process.env.CLOUDFLARE_API_TOKEN)
        : trimEnv(router ? process.env.OPENROUTER_API_KEY : process.env.TYPESAFE_API_KEY)) ??
      "";
    if (!this.#apiKey) {
      throw new TypeSafeClientError(
        cloudflareAccountId
          ? "CLOUDFLARE_API_TOKEN is not set. Pass apiKey or export CLOUDFLARE_API_TOKEN."
          : router
            ? "OPENROUTER_API_KEY is not set. Pass apiKey or export OPENROUTER_API_KEY."
            : "TYPESAFE_API_KEY is not set. Pass apiKey or export TYPESAFE_API_KEY.",
      );
    }
    this.baseURL = router
      ? openRouterBaseURL(options.baseURL ?? envBaseURL)
      : stripSlash(optionBaseURL ?? envBaseURL ?? DEFAULT_BASE_URL);
    this.defaultModel =
      trimEnv(options.defaultModel) ??
      (router
        ? "~typesafe/jev-latest"
        : (trimEnv(process.env.TYPESAFE_DEFAULT_MODEL) ?? DEFAULT_MODEL));
    this.timeout = positiveMs("timeout", options.timeout ?? DEFAULT_TIMEOUT_MS);
    this.maxRetries = nonNegativeInt("maxRetries", options.maxRetries ?? DEFAULT_MAX_RETRIES);
    const inner = options.fetch ?? globalThis.fetch.bind(globalThis);
    if (cloudflareAccountId && isCachingFetch(inner) && !isCloudflareFetch(inner)) {
      throw new TypeSafeClientError(
        "cloudflareAccountId with a caching fetch requires wrapping Cloudflare inside the cache: createCachingFetch({ fetch: createCloudflareFetch({ accountId }) }).",
      );
    }
    this.fetch =
      cloudflareAccountId && !isCloudflareFetch(inner)
        ? createCloudflareFetch({ accountId: cloudflareAccountId, fetch: inner })
        : inner;
    if (typeof this.fetch !== "function") {
      throw new TypeSafeClientError("No fetch is available. Pass fetch to TypeSafeClient.");
    }
    this.defaultHeaders = { ...(options.headers ?? {}) };
  }

  async systemOne<const Q extends Questions>(
    request: SystemOneRequest<Q>,
    options: SystemOneCallOptions = {},
  ): Promise<SystemOneResult<Q>> {
    const questions = request.questions;
    if (questions == null || Object.keys(questions).length === 0) {
      throw new TypeSafeClientError("systemOne requires at least one question");
    }
    const body = {
      state: request.state,
      ...(request.assets !== undefined &&
      !(isPlainObject(request.assets) && Object.keys(request.assets).length === 0)
        ? { assets: request.assets }
        : {}),
      questions,
      model: request.model ?? this.defaultModel,
    };
    const path = this.provider === "openrouter" ? "/decisions" : SYSTEM_ONE_PATH;
    if (this.#cascadeNative) {
      // The cascade already preflighted the snapshot against its text-only destinations.
      const { parsed, requestId } = await this.#postJson(path, body, options);
      if (cascadeResponseIssue(parsed, this.provider)) {
        throw new DecisionsError("Invalid Decisions response", {
          kind: "response",
          body: parsed,
          requestId,
        });
      }
      return validateNormalizedDecisionsResult(parsed, questions, DecisionsError);
    }
    try {
      validateVisionRequest(
        body,
        mergeHeaders(this.defaultHeaders, options.headers),
        this.cloudflareAccountId || isCloudflareFetch(this.fetch) ? "cloudflare" : this.provider,
      );
    } catch (error) {
      throw new TypeSafeClientError(error instanceof Error ? error.message : String(error));
    }
    const visionQuestions = hasVisionFeatures(body)
      ? (JSON.parse(JSON.stringify(questions)) as Record<string, unknown>)
      : undefined;
    const { parsed } = await this.#postJson(path, body, options);
    if (visionQuestions !== undefined && !isVisionResponse(parsed, visionQuestions)) {
      throw new TypeSafeClientError("invalid System One response: image/Box contract");
    }
    return parsed as SystemOneResult<Q>;
  }

  async #postJson(path: string, body: unknown, options: SystemOneCallOptions) {
    const timeout =
      options.timeout === undefined ? this.timeout : positiveMs("timeout", options.timeout);
    const url = `${this.baseURL}${path}`;
    const owned: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": `systemoneprompts/${CLIENT_VERSION}`,
    };
    // Header names are case-insensitive; a caller `authorization` must not merge with ours.
    const ownedNames = new Set(Object.keys(owned).map((name) => name.toLowerCase()));
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(
      mergeHeaders(this.defaultHeaders, options.headers),
    )) {
      if (!ownedNames.has(name.toLowerCase())) headers[name] = value;
    }
    Object.assign(headers, owned);
    const payload = JSON.stringify(body);
    const fetch = options[attemptFetch]?.(this.fetch.bind(this)) ?? this.fetch;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const { response, parsed } = await this.#attempt(
          url,
          headers,
          payload,
          timeout,
          options.signal,
          fetch,
        );
        const requestId = response.headers.get("x-typesafe-request-id") ?? undefined;
        if (response.ok) return { parsed, requestId };
        const ErrorType = response.status === 429 ? TypeSafeRateLimitError : TypeSafeHttpError;
        const error = new ErrorType(
          response.status,
          parsed,
          requestId,
          describeHttpError(response.status, parsed, requestId),
          retryAfterSeconds(response.headers),
        );
        if (attempt >= this.maxRetries || !isRetryStatus(response.status)) throw error;
        lastError = error;
        await sleep(retryDelayMs(attempt, response.headers), options.signal);
      } catch (error) {
        if (error instanceof TypeSafeHttpError) throw error;
        if (error instanceof TypeSafeTimeoutError) {
          if (attempt >= this.maxRetries) throw error;
          lastError = error;
          await sleep(retryDelayMs(attempt), options.signal);
          continue;
        }
        if (options.signal?.aborted) {
          throw new TypeSafeClientError("TypeSafe API request was aborted", { cause: error });
        }
        // A fetch wrapper (e.g. the dev cache's `CacheMissError`) already produced a client
        // error; surface it unchanged instead of wrapping and retrying it as a network failure.
        if (error instanceof TypeSafeClientError) throw error;
        if (attempt >= this.maxRetries) {
          throw new TypeSafeClientError(
            error instanceof Error
              ? `TypeSafe API connection error: ${error.message}`
              : "TypeSafe API connection error",
            { cause: error },
          );
        }
        lastError = error;
        await sleep(retryDelayMs(attempt), options.signal);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new TypeSafeClientError("TypeSafe API request failed");
  }

  async #attempt(
    url: string,
    headers: Record<string, string>,
    body: string,
    timeout: number,
    signal: AbortSignal | undefined,
    fetch: Fetch,
  ): Promise<{ response: Response; parsed: unknown }> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    const abortFromCaller = () => {
      if (this.#cascadeNative) clearTimeout(timer);
      controller.abort(signal?.reason);
    };
    if (signal?.aborted) abortFromCaller();
    signal?.addEventListener("abort", abortFromCaller, { once: true });
    try {
      const response = await fetch.call(this, url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
      const parsed = await parseBody(response);
      if (timedOut) throw new TypeSafeTimeoutError(timeout);
      return { response, parsed };
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timedOut) throw new TypeSafeTimeoutError(timeout, { cause: error });
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

function trimEnv(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function stripSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function positiveMs(name: string, value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TypeSafeClientError(`${name} must be a positive number of milliseconds`);
  }
  return value;
}

function nonNegativeInt(name: string, value: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeSafeClientError(`${name} must be a non-negative integer`);
  }
  return value;
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const ms = Number(headers.get("retry-after-ms"));
  if (headers.has("retry-after-ms") && Number.isFinite(ms) && ms >= 0 && ms <= 60_000) {
    return ms / 1000;
  }
  const raw = headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 60);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) {
    const delay = date - Date.now();
    if (delay <= 0) return 0;
    return Math.min(delay, 60_000) / 1000;
  }
  return undefined;
}

function retryDelayMs(attempt: number, headers?: Headers): number {
  if (headers) {
    const seconds = retryAfterSeconds(headers);
    if (seconds !== undefined) return Math.min(seconds * 1000, 60_000);
  }
  const exponential = Math.min(500 * 2 ** attempt, 5000);
  return Math.round(exponential * (1 - Math.random() * 0.25));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function describeHttpError(status: number, body: unknown, requestId: string | undefined): string {
  const id = requestId ? ` (request ${requestId})` : "";
  if (typeof body === "string" && body.trim())
    return `TypeSafe API error ${status}${id}: ${body.trim()}`;
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const cloudflare = cloudflareErrorMessage(body);
    const message =
      cloudflare ||
      (typeof record.error === "string" && record.error) ||
      (typeof record.message === "string" && record.message) ||
      (record.error &&
        typeof record.error === "object" &&
        typeof (record.error as { message?: unknown }).message === "string" &&
        (record.error as { message: string }).message);
    if (message) return `TypeSafe API error ${status}${id}: ${message}`;
  }
  return `TypeSafe API error ${status}${id}`;
}

function mergeHeaders(...sources: (Record<string, string> | undefined)[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of sources) {
    for (const [name, value] of Object.entries(source ?? {})) merged[name.toLowerCase()] = value;
  }
  return merged;
}
