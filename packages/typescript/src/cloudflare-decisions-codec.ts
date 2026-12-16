import {
  checkedURL,
  DecisionsError,
  prepareQuestions,
  validateNormalizedDecisionsResult,
} from "./decisions-codec.js";
import { isPlainObject } from "./json.js";
import type { Questions, SystemOneResult } from "./native.js";

export class CloudflareDecisionsError extends DecisionsError {}
export function incompatible(code: string, message: string): never {
  return CloudflareDecisionsError.incompatible(code, message);
}
export function modelName(value: unknown): string {
  if (typeof value !== "string")
    incompatible("cloudflare-model", "model must be clef, clef-2, or clef-flash");
  const model = value.trim().replace(/^@cf\/cloudflare\//, "");
  if (model !== "clef" && model !== "clef-2" && model !== "clef-flash")
    incompatible("cloudflare-model", "model must be clef, clef-2, or clef-flash");
  return model;
}
export function normalizeDecisionsBaseURL(value: string | undefined, accountId: string): string {
  const normalized = (
    value ?? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run`
  )
    .trim()
    .replace(/\/+$/, "");
  return checkedURL(normalized, "cloudflare", CloudflareDecisionsError);
}

export function encodeDecisionsRequest(state: unknown, questions: Questions, model: string) {
  const { questions: wire, ids } = prepareQuestions(
    state,
    questions,
    "cloudflare",
    CloudflareDecisionsError,
    64,
    10,
  );
  return { body: { model: modelName(model), state, questions: wire }, ids };
}

export function decodeDecisionsResponse<Q extends Questions>(
  raw: unknown,
  questions: Q,
  ids: string[],
): SystemOneResult<Q> {
  const result = isPlainObject(raw) && isPlainObject(raw.result) ? raw.result : raw;
  if (!isPlainObject(result) || !isPlainObject(result.answers))
    throw new CloudflareDecisionsError("Invalid Cloudflare Decisions envelope", {
      kind: "response",
      body: raw,
    });
  const answers = result.answers;
  const wireQuestions = Object.fromEntries(
    ids.map((id, i) => [`q${i}`, questions[id]!]),
  ) as Questions;
  validateNormalizedDecisionsResult(result, wireQuestions, CloudflareDecisionsError);
  return {
    ...result,
    answers: Object.fromEntries(ids.map((id, i) => [id, answers[`q${i}`]])),
  } as unknown as SystemOneResult<Q>;
}
