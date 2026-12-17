import { type Diagnostic, diagnostic, type SourceLocation } from "./definition/diagnostics.js";
import { isPlainObject } from "./json.js";

const PROVIDERS = ["typesafe", "openai", "cloudflare", "gemini", "openrouter"] as const;
export type CascadeProvider = (typeof PROVIDERS)[number];

/** Normalized plan entry: `name` is the provider and `model` the optional model ID. */
export interface CascadeEntry {
  readonly name: CascadeProvider;
  readonly model?: string;
}

/** Normalized plan exposed by parsers and generated modules as `providerPlan`. */
export interface CascadePlan {
  readonly timeoutMs?: number;
  readonly cascade: readonly CascadeEntry[];
}

/** One model in the preferred literal form; omit `model` for the provider default. */
export interface CascadeModel {
  readonly provider: CascadeProvider;
  readonly model?: string;
}

/** Preferred literal form, matching the TOML `[cascade]` table. */
export interface CascadeModels {
  readonly timeoutMs?: number;
  readonly models: readonly CascadeModel[];
}

/**
 * Where a route comes from: the legacy `[provider]` table (`cascade` list), the
 * root `[cascade]` table (`models` list), or a literal client plan (either list).
 */
export type CascadeForm = "provider" | "cascade" | "client";

export function isCascadeProvider(value: unknown): value is CascadeProvider {
  return PROVIDERS.some((provider) => provider === value);
}

const PROVIDER_VALUE =
  '`provider` must be "typesafe", "openai", "cloudflare", "gemini", or "openrouter", or a table with a cascade';

/** Validate either route form and normalize it to the legacy `CascadePlan` shape. */
export function readCascadePlan(
  value: unknown,
  timeoutKey: "timeoutMs" | "timeout_ms" = "timeoutMs",
  location: (key?: string, index?: number) => SourceLocation = () => ({}),
  form: CascadeForm = "client",
): Required<CascadePlan> | Diagnostic {
  const error = (code: string, message: string, key?: string, index?: number) =>
    diagnostic("error", code, message, location(key, index));
  const lists =
    form === "provider" ? ["cascade"] : form === "cascade" ? ["models"] : ["cascade", "models"];
  const listKey = isPlainObject(value) ? lists.find((key) => Object.hasOwn(value, key)) : undefined;
  const label = form === "cascade" || listKey === "models" ? "cascade" : "provider";
  if (isPlainObject(value) && (listKey !== undefined || form === "cascade")) {
    const unknown = Object.keys(value).find((key) => key !== listKey && key !== timeoutKey);
    if (unknown !== undefined)
      return error("cascade-entry", `${label} table contains an unknown field`, unknown);
  }
  if (!isPlainObject(value) || listKey === undefined) {
    return form === "cascade"
      ? error("cascade-entry", "cascade must be a table with a nonempty models array")
      : error("provider-value", PROVIDER_VALUE);
  }
  const entries = value[listKey];
  if (!Array.isArray(entries) || entries.length === 0)
    return error(
      "cascade-entry",
      `${label} ${listKey} must be a nonempty array of tables`,
      listKey,
    );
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
    const normalized = readEntry(entry);
    if (typeof normalized === "string")
      return error("cascade-entry", `cascade entry ${index} ${normalized}`, listKey, index);
    cascade.push(normalized);
  }
  return { timeoutMs, cascade };
}

/**
 * Accept `{provider, model}` and the legacy `{name, model}`. With `provider`
 * present, `name` is an alias for `model`; otherwise `name` is the provider.
 */
function readEntry(entry: unknown): CascadeEntry | string {
  if (!isPlainObject(entry)) return "requires a supported provider name";
  if (Object.keys(entry).some((key) => key !== "provider" && key !== "name" && key !== "model"))
    return "contains an unknown field";
  const hasProvider = Object.hasOwn(entry, "provider");
  const hasName = Object.hasOwn(entry, "name");
  if (hasProvider && hasName && Object.hasOwn(entry, "model"))
    return "cannot combine provider, name and model";
  if (!hasProvider && !hasName) return "requires a supported provider name";
  const provider = hasProvider ? entry.provider : entry.name;
  if (!isCascadeProvider(provider))
    return hasProvider ? "requires a supported provider" : "requires a supported provider name";
  const modelKey = hasProvider && hasName ? "name" : "model";
  if (!Object.hasOwn(entry, modelKey)) return { name: provider };
  const model = entry[modelKey];
  if (typeof model === "string" && model.trim()) return { name: provider, model: model.trim() };
  return "requires a nonblank model";
}
