import { DecisionsClient, type DecisionsClientOptions } from "./decisions-client.js";
import {
  checkedURL,
  type DecisionsAdapter,
  DecisionsError,
  prepareQuestions,
  validateNormalizedDecisionsResult,
} from "./decisions-codec.js";
import { canonicalJson, isPlainObject } from "./json.js";
import type { Questions, SystemOneResult } from "./native.js";

export class GeminiDecisionsError extends DecisionsError {}
export type GeminiDecisionsClientOptions = DecisionsClientOptions;
export const GEMINI_MODEL = "gemini-decision-2";

function incompatible(code: string, message: string): never {
  return GeminiDecisionsError.incompatible(code, message);
}

export function geminiBaseURL(
  value = process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta",
): string {
  return checkedURL(
    value
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/decisions$/, ""),
    "gemini",
    GeminiDecisionsError,
  );
}

function modelName(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    incompatible("gemini-model", "model must be nonblank");
  return value.trim();
}

function render(value: unknown): string {
  return typeof value === "string" ? value : canonicalJson(value);
}

function encode(state: unknown, questions: Questions, model: string) {
  const { questions: prepared, ids } = prepareQuestions(
    state,
    questions,
    "gemini",
    GeminiDecisionsError,
    1000,
    255,
  );
  const wire = ids.map((id, i) => {
    const name = `q${i}`;
    const q = prepared[name]!;
    const item = { type: q.type, instructions: render(q.instructions) };
    if (q.type === "noul") {
      const outcomes = Object.entries(q.criteria ?? {}).filter(([, v]) => v != null);
      const criteria = Object.fromEntries(
        outcomes.map(([key, v]) => [`${key}_description`, render(v)]),
      );
      return [name, outcomes.length ? { ...item, criteria } : item];
    }
    if (q.type === "choice") {
      const criteria = Object.fromEntries(
        Object.entries(q.criteria).map(([key, v]) => {
          if (
            !key ||
            key !== key.trim() ||
            [...key].length > 128 ||
            /[\p{Cc}\p{White_Space}]/u.test(key.replaceAll(" ", ""))
          )
            incompatible("gemini-choice-label", `question ${id} has an invalid option key`);
          return [key, v == null ? "" : render(v)];
        }),
      );
      return [name, { ...item, criteria }];
    }
    if (q.type !== "score") incompatible("gemini-box", "Box requires native TypeSafe");
    const criteria = q.criteria.map((v) => {
      const text = v == null ? "" : render(v);
      if (!text.trim())
        incompatible("gemini-score-empty", `question ${id} requires nonempty score levels`);
      return text;
    });
    return [name, { ...item, criteria }];
  });
  return {
    body: { model: modelName(model), input: render(state), questions: Object.fromEntries(wire) },
    ids,
  };
}

function decode<Q extends Questions>(
  raw: unknown,
  questions: Q,
  ids: string[],
  model: string,
): SystemOneResult<Q> {
  if (
    !isPlainObject(raw) ||
    !isPlainObject(raw.usage) ||
    !isPlainObject(raw.answers) ||
    (isPlainObject(raw.prompt_feedback) && raw.prompt_feedback.block_reason)
  )
    throw new GeminiDecisionsError("Invalid or blocked Gemini Decisions response", {
      kind: "response",
      body: raw,
    });
  // Validate the server's text legends before restoring the caller's structured rubric.
  const wireQuestions = Object.fromEntries(
    ids.map((id, i) => {
      const q = questions[id]!;
      return [`q${i}`, q.type === "score" ? { ...q, criteria: q.criteria.map(render) } : q];
    }),
  ) as Questions;
  const usage = {
    input_tokens: raw.usage.total_input_tokens,
    output_tokens: raw.usage.total_output_tokens,
  };
  const result = validateNormalizedDecisionsResult(
    { model, answers: raw.answers, usage },
    wireQuestions,
    GeminiDecisionsError,
  );
  const answers = Object.fromEntries(
    ids.map((id, i) => {
      const answer = result.answers[`q${i}`]!;
      const q = questions[id]!;
      if (q.type !== "score") return [id, answer];
      const legend = Object.fromEntries(q.criteria.map((value, index) => [String(index), value]));
      return [id, { ...answer, legend }];
    }),
  );
  return { model, answers, usage: result.usage } as SystemOneResult<Q>;
}

export const adapter: DecisionsAdapter = {
  provider: "gemini",
  Error: GeminiDecisionsError,
  modelName,
  encode,
  decode,
  path: () => "/decisions",
  authenticate: (headers, key) => headers.set("x-goog-api-key", key),
  requestIdHeader: "x-goog-request-id",
};

export class GeminiDecisionsClient extends DecisionsClient {
  constructor(options: GeminiDecisionsClientOptions = {}) {
    const apiKey =
      options.apiKey?.trim() ||
      process.env.GEMINI_API_KEY?.trim() ||
      process.env.GOOGLE_API_KEY?.trim();
    if (!apiKey)
      incompatible(
        "missing-credentials",
        "Pass apiKey or export GEMINI_API_KEY or GOOGLE_API_KEY.",
      );
    super(options, adapter, apiKey, geminiBaseURL(options.baseURL), GEMINI_MODEL);
  }
}
