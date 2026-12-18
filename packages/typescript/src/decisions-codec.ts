import { assetReferences } from "./assets.js";
import { indexSource } from "./definition/locate.js";
import { canonicalJson, isJsonValue, isPlainObject } from "./json.js";
import type { Questions, SystemOneResult } from "./native.js";
import { validateQuestions } from "./questions/schema.js";

export class DecisionsError extends Error {
  readonly kind: "http" | "transport" | "timeout" | "response" | "compatibility";
  readonly body: unknown;
  readonly status?: number;
  readonly requestId?: string;
  readonly retryAfter?: number;
  readonly code?: string;
  constructor(
    message: string,
    details: {
      kind: DecisionsError["kind"];
      body?: unknown;
      status?: number;
      requestId?: string;
      retryAfter?: number;
      code?: string;
    },
  ) {
    super(message);
    this.name = new.target.name;
    this.kind = details.kind;
    this.body = details.body;
    this.status = details.status;
    this.requestId = details.requestId;
    this.retryAfter = details.retryAfter;
    this.code = details.code;
  }

  static incompatible(code: string, message: string): never {
    throw new this(`${code}: ${message}`, { kind: "compatibility", code });
  }
}

/** Inspect the provider's parsed body while its envelope and answer markers are intact. */
export function cascadeResponseIssue(
  body: unknown,
  provider: string,
): "refusal" | "error" | "missing" | undefined {
  if (!isPlainObject(body)) return;
  if (
    provider === "gemini" &&
    isPlainObject(body.prompt_feedback) &&
    body.prompt_feedback.block_reason
  )
    return "refusal";

  const responses =
    provider === "cloudflare" && isPlainObject(body.result) ? [body, body.result] : [body];
  let issue: "error" | "missing" | undefined;
  for (const { error, success, answers } of responses) {
    if (error != null || success === false) issue = "error";
    const entries = Array.isArray(answers)
      ? answers
      : isPlainObject(answers)
        ? Object.values(answers)
        : [];
    for (const answer of entries) {
      if (!isPlainObject(answer)) continue;
      if (answer.type === "refusal") return "refusal";
      if (answer.missing === true) issue ??= "missing";
    }
  }
  return issue;
}

export interface DecisionsAdapter {
  provider: string;
  Error: typeof DecisionsError;
  modelName: (value: unknown) => string;
  encode: (
    state: unknown,
    questions: Questions,
    model: string,
  ) => {
    body: { model: string; questions: Record<string, unknown> };
    ids: string[];
  };
  decode: <Q extends Questions>(
    raw: unknown,
    questions: Q,
    ids: string[],
    model: string,
  ) => SystemOneResult<Q>;
  path: (model: string) => string;
  authenticate: (headers: Headers, key: string) => void;
  requestIdHeader: string;
}

export function checkedURL(
  normalized: string,
  provider: string,
  Failure: typeof DecisionsError,
): string {
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return Failure.incompatible(
      `${provider}-base-url`,
      "baseURL must be an HTTP(S) URL without credentials, query, or fragment",
    );
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    Failure.incompatible(
      `${provider}-base-url`,
      "baseURL must be an HTTP(S) URL without credentials, query, or fragment",
    );
  return normalized;
}

/** Validate the native request and assign opaque IDs before provider-specific encoding. */
export function prepareQuestions(
  state: unknown,
  questions: Questions,
  provider: string,
  Failure: typeof DecisionsError,
  maxQuestions: number,
  maxLevels: number,
) {
  function incompatible(code: string, message: string): never {
    return Failure.incompatible(code, message);
  }
  if (!isJsonValue(state)) incompatible(`${provider}-state-json`, "state must be JSON-compatible");
  const checked = validateQuestions(questions, indexSource(""));
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length) incompatible(errors[0]!.code, errors.map((d) => d.message).join("; "));
  if (assetReferences(state).size || assetReferences(questions).size)
    incompatible("images-compatibility", "image references require native TypeSafe");
  const ids = Object.keys(questions);
  if (ids.length > maxQuestions)
    incompatible(`${provider}-question-limit`, `at most ${maxQuestions} questions are supported`);
  const empty = (value: unknown): boolean =>
    value == null ||
    (typeof value === "string" && !value.trim()) ||
    (typeof value === "object" && Object.keys(value).length === 0);
  const wire = ids.map((id, i) => {
    const question = checked.questions[id]!;
    if (question.type === "box")
      incompatible(`${provider}-box`, `Box is unsupported by ${provider}`);
    if (question.type === "choice" && Object.keys(question.criteria).length < 2)
      incompatible(`${provider}-choice-min-options`, `question ${id} needs at least two options`);
    if (question.type === "score" && question.criteria.length > maxLevels)
      incompatible(
        `${provider}-score-max-levels`,
        `question ${id} allows at most ${maxLevels} levels`,
      );
    if (
      question.type === "noul" &&
      empty(question.instructions) &&
      Object.values(question.criteria ?? {}).every(empty)
    )
      incompatible(
        `${provider}-question-empty`,
        `question ${id} needs instructions or outcome criteria`,
      );
    return [
      `q${i}`,
      {
        ...question,
        instructions: empty(question.instructions)
          ? "Evaluate the supplied evidence against the criteria."
          : question.instructions,
      },
    ];
  });
  return { questions: Object.fromEntries(wire) as Questions, ids };
}

export function validateNormalizedDecisionsResult<Q extends Questions>(
  raw: unknown,
  questions: Q,
  Failure: typeof DecisionsError,
): SystemOneResult<Q> {
  function invalid(): never {
    throw new Failure("Invalid Decisions response", {
      kind: "response",
      body: raw,
    });
  }
  if (
    !isPlainObject(raw) ||
    typeof raw.model !== "string" ||
    !raw.model.trim() ||
    !isPlainObject(raw.answers) ||
    !isPlainObject(raw.usage)
  )
    invalid();
  const answers = raw.answers;
  const usage = raw.usage;
  if (Object.keys(answers).length !== Object.keys(questions).length) invalid();
  for (const key of ["input_tokens", "output_tokens"]) {
    const n = usage[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) invalid();
  }
  const probability = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  for (const [id, question] of Object.entries(questions)) {
    if (!Object.hasOwn(answers, id)) invalid();
    const answer = answers[id];
    if (!isPlainObject(answer) || answer.type !== question.type) invalid();
    if (question.type === "box") invalid();
    if (question.type === "noul") {
      if (
        !probability(answer.noul) ||
        (answer.confidence !== undefined && !probability(answer.confidence))
      )
        invalid();
      continue;
    }
    const labels =
      question.type === "choice"
        ? Object.keys(question.criteria)
        : question.criteria.map((_, i) => String(i));
    if (!probability(answer.confidence) || !isPlainObject(answer.probabilities)) invalid();
    const probabilities = answer.probabilities;
    if (
      Object.keys(probabilities).length !== labels.length ||
      labels.some(
        (label) => !Object.hasOwn(probabilities, label) || !probability(probabilities[label]),
      )
    )
      invalid();
    if (question.type === "choice") {
      if (typeof answer.choice !== "string" || !labels.includes(answer.choice)) invalid();
    } else {
      if (
        typeof answer.score !== "number" ||
        !Number.isFinite(answer.score) ||
        answer.score < 0 ||
        answer.score > labels.length - 1
      )
        invalid();
      const legend = Object.fromEntries(question.criteria.map((v, i) => [String(i), v]));
      if (!isJsonValue(answer.legend) || canonicalJson(answer.legend) !== canonicalJson(legend))
        invalid();
    }
  }
  return raw as unknown as SystemOneResult<Q>;
}

export function isValidDecisionsAnswer(
  question: unknown,
  answer: unknown,
  Failure: typeof DecisionsError,
): boolean {
  try {
    validateNormalizedDecisionsResult(
      { model: "cached", usage: { input_tokens: 0, output_tokens: 0 }, answers: { q: answer } },
      { q: question } as Questions,
      Failure,
    );
    return true;
  } catch {
    return false;
  }
}
