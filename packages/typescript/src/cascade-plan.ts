import { type Diagnostic, diagnostic, type SourceLocation } from "./definition/diagnostics.js";
import { isPlainObject } from "./json.js";

const PROVIDERS = ["typesafe", "openai", "cloudflare", "gemini", "openrouter"] as const;
export type CascadeProvider = (typeof PROVIDERS)[number];

export interface CascadeEntry {
  readonly name: CascadeProvider;
  readonly model?: string;
}

export interface CascadePlan {
  readonly timeoutMs?: number;
  readonly cascade: readonly CascadeEntry[];
}

export function isCascadeProvider(value: unknown): value is CascadeProvider {
  return PROVIDERS.some((provider) => provider === value);
}

export function readCascadePlan(
  value: unknown,
  timeoutKey: "timeoutMs" | "timeout_ms" = "timeoutMs",
  location: (key?: string, index?: number) => SourceLocation = () => ({}),
): Required<CascadePlan> | Diagnostic {
  const error = (code: string, message: string, key?: string, index?: number) =>
    diagnostic("error", code, message, location(key, index));
  if (!isPlainObject(value) || !Object.hasOwn(value, "cascade")) {
    return error(
      "provider-value",
      '`provider` must be "typesafe", "openai", "cloudflare", "gemini", or "openrouter", or a table with a cascade',
    );
  }
  const unknown = Object.keys(value).find((key) => key !== "cascade" && key !== timeoutKey);
  if (unknown !== undefined)
    return error("cascade-entry", "provider table contains an unknown field", unknown);
  const entries = value.cascade;
  if (!Array.isArray(entries) || entries.length === 0)
    return error("cascade-entry", "provider cascade must be a nonempty array of tables", "cascade");
  const timeoutMs = Object.hasOwn(value, timeoutKey) ? value[timeoutKey] : 10_000;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(timeoutMs * entries.length)
  ) {
    return error(
      "cascade-timeout",
      "cascade timeout must be an integer from 1 to 2147483647 ms with a safe total budget",
      timeoutKey,
    );
  }
  const cascade: CascadeEntry[] = [];
  for (const [offset, entry] of entries.entries()) {
    const index = offset + 1;
    const prefix = `cascade entry ${index}`;
    if (!isPlainObject(entry) || !Object.hasOwn(entry, "name") || !isCascadeProvider(entry.name)) {
      return error(
        "cascade-entry",
        `${prefix} requires a supported provider name`,
        "cascade",
        index,
      );
    }
    if (Object.keys(entry).some((key) => key !== "name" && key !== "model"))
      return error("cascade-entry", `${prefix} contains an unknown field`, "cascade", index);
    if (!Object.hasOwn(entry, "model")) cascade.push({ name: entry.name });
    else if (typeof entry.model === "string" && entry.model.trim())
      cascade.push({ name: entry.name, model: entry.model.trim() });
    else return error("cascade-entry", `${prefix} requires a nonblank model`, "cascade", index);
  }
  return { timeoutMs, cascade };
}
