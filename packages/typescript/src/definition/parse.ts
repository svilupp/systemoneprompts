import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { isCascadeProvider, readCascadePlan } from "../cascade-plan.js";
import { parseFactors } from "../factors/schema.js";
import type { AssetDeclarations } from "../file-assets.js";
import { isJsonValue, isPlainObject } from "../json.js";
import { openRouterBaseURL } from "../openrouter.js";
import { validateQuestions } from "../questions/schema.js";
import { parseRequirements } from "../state/requirements.js";
import { type Diagnostic, diagnostic, nearestMatch, SystemOnePromptsError } from "./diagnostics.js";
import { indexSource, locate, locateRoute } from "./locate.js";
import {
  type Definition,
  type DefinitionData,
  type DefinitionMeta,
  KNOWN_TOP_LEVEL,
} from "./schema.js";

export interface ParseOptions {
  filename?: string;
  baseDir?: string;
}

const META_KEYS = ["title", "version", "description"] as const;
const KNOWN_TABLES = ["requires", "questions", "factors", "data", "assets"] as const;

/**
 * Parse a TOML definition into native TypeSafe objects.
 *
 * Throws `SystemOnePromptsError` only when the TOML itself is invalid. Structural problems
 * (bad field types, malformed questions, unknown factor fields) are collected in
 * `definition.diagnostics`; the offending entries are omitted from the result.
 * Run `checkDefinition` for cross-cutting checks (references, cycles, lint).
 */
export function parseDefinition(source: string, opts: ParseOptions = {}): Definition {
  const filename = opts.filename;
  let raw: unknown;
  try {
    raw = parseToml(source);
  } catch (error) {
    raw = parseWithLargeRouteInteger(source);
    if (raw === undefined) throw wrapTomlError(error, filename);
  }
  if (!isPlainObject(raw)) {
    throw new SystemOnePromptsError(
      diagnostic("error", "toml-root", "definition must be a TOML table", { filename, line: 1 }),
    );
  }

  const index = indexSource(source, filename);
  const diagnostics: Diagnostic[] = [];
  const meta: DefinitionMeta = Object.create(null);

  const parsedData = parseData(raw.data, index);
  diagnostics.push(...parsedData.diagnostics);

  for (const key of META_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value === "string") meta[key] = value;
    else {
      diagnostics.push(
        diagnostic("error", "meta-string", `\`${key}\` must be a string`, locate(index, { key })),
      );
    }
  }

  const routeRoot = routeRootOf(raw);
  const isCascade = routeRoot !== undefined;
  index.routeRoot = routeRoot;
  let baseURL: string | undefined;
  if (raw.base_url !== undefined) {
    if (isCascade) {
      diagnostics.push(
        diagnostic(
          "error",
          "cascade-conflict",
          "cascade cannot be combined with `base_url`",
          locate(index, { key: "base_url" }),
        ),
      );
    } else
      try {
        if (typeof raw.base_url !== "string") throw new Error("base_url must be a string");
        openRouterBaseURL(raw.base_url);
        baseURL = raw.base_url.trim();
        meta.base_url = baseURL;
      } catch {
        diagnostics.push({
          severity: "error",
          code: "base-url",
          message: "base_url must be an HTTP(S) URL without credentials, query, or fragment",
          ...locate(index, { key: "base_url" }),
        });
      }
  }
  let provider: Definition["provider"];
  let providerPlan: Definition["providerPlan"];
  if (routeRoot === "cascade" && raw.provider !== undefined)
    diagnostics.push(
      diagnostic(
        "error",
        "cascade-conflict",
        "cascade cannot be combined with `provider`",
        locate(index, { table: "provider", key: "provider" }),
      ),
    );
  else if (raw.provider !== undefined && isCascadeProvider(raw.provider)) {
    provider = raw.provider;
    meta.provider = provider;
  } else if (raw.provider !== undefined && !isCascade)
    diagnostics.push(
      diagnostic(
        "error",
        "provider-value",
        '`provider` must be "typesafe", "openai", "cloudflare", "gemini", or "openrouter"',
        locateRoute(index),
      ),
    );
  if (routeRoot !== undefined) {
    const plan = readCascadePlan(
      raw[routeRoot],
      "timeout_ms",
      (key, position) => locateRoute(index, key, position),
      routeRoot,
    );
    if ("cascade" in plan) providerPlan = plan;
    else diagnostics.push(plan);
  }
  let model: string | undefined;
  if (raw.model !== undefined) {
    if (isCascade)
      diagnostics.push(
        diagnostic(
          "error",
          "cascade-conflict",
          "cascade cannot be combined with `model`",
          locate(index, { key: "model" }),
        ),
      );
    else if (typeof raw.model === "string" && raw.model.trim() !== "") model = raw.model.trim();
    else {
      diagnostics.push(
        diagnostic(
          "error",
          "model-string",
          "`model` must be a non-empty string",
          locate(index, { key: "model" }),
        ),
      );
    }
  }

  for (const [key, value] of Object.entries(raw)) {
    if ((KNOWN_TOP_LEVEL as readonly string[]).includes(key)) continue;
    if (isPlainObject(value) || Array.isArray(value)) {
      const suggestion = nearestMatch(key, KNOWN_TABLES);
      diagnostics.push(
        diagnostic(
          "warning",
          "unknown-table",
          `unknown top-level table [${key}]`,
          locate(index, { table: key, key }),
          suggestion ? `did you mean [${suggestion}]?` : undefined,
        ),
      );
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      meta[key] = value;
    }
  }

  const assets: AssetDeclarations = Object.create(null);
  if (raw.assets !== undefined) {
    if (!isPlainObject(raw.assets))
      diagnostics.push(
        diagnostic(
          "error",
          "assets-type",
          "assets must be a table",
          locate(index, { table: "assets" }),
        ),
      );
    else
      for (const [id, entry] of Object.entries(raw.assets)) {
        const loc = locate(index, { table: `assets.${id}`, section: "assets", key: id });
        if (
          !id ||
          /[<>]/.test(id) ||
          !isPlainObject(entry) ||
          Object.keys(entry).length !== 1 ||
          !(
            (typeof entry.path === "string" && entry.path.trim().length > 0) ||
            entry.runtime === true
          )
        ) {
          diagnostics.push(
            diagnostic(
              "error",
              "asset-declaration",
              `asset \`${id}\` requires exactly a nonempty path or runtime = true`,
              loc,
            ),
          );
        } else
          assets[id] = entry.runtime === true ? { runtime: true } : { path: entry.path as string };
      }
  }

  const requires = parseRequirements(raw.requires, index);
  diagnostics.push(...requires.diagnostics);

  const questions = validateQuestions(raw.questions, index);
  diagnostics.push(...questions.diagnostics);
  if (isCascade) {
    if (raw.assets !== undefined)
      diagnostics.push(
        diagnostic(
          "error",
          "cascade-unsupported",
          "cascade does not support assets",
          locate(index, { table: "assets", key: "assets" }),
        ),
      );
    for (const [id, question] of Object.entries(questions.questions)) {
      if (question.type === "box")
        diagnostics.push(
          diagnostic(
            "error",
            "cascade-unsupported",
            "cascade does not support Box questions",
            locate(index, { table: ["questions", id] }),
          ),
        );
    }
  }

  const factors = parseFactors(raw.factors, new Set(Object.keys(questions.questions)), index);
  diagnostics.push(...factors.diagnostics);

  return {
    meta,
    model,
    provider,
    ...(providerPlan && { providerPlan }),
    baseURL,
    requires: requires.requires,
    questions: questions.questions,
    factors: factors.factors,
    factorDefinitions: factors.factorDefinitions,
    data: parsedData.data,
    assets,
    diagnostics,
    source: {
      filename,
      text: source,
      index,
      baseDir:
        opts.baseDir !== undefined
          ? resolve(opts.baseDir)
          : filename !== undefined
            ? dirname(resolve(filename))
            : undefined,
    },
  };
}

/** Keys a route validates itself, including out-of-range integers. */
const ROUTE_KEYS = new Set(["cascade", "provider", "model", "base_url"]);

/** The root `cascade` key wins; a `[provider]` table with a `cascade` list is the legacy form. */
function routeRootOf(raw: Record<string, unknown>): "provider" | "cascade" | undefined {
  if (Object.hasOwn(raw, "cascade")) return "cascade";
  if (isPlainObject(raw.provider) && Object.hasOwn(raw.provider, "cascade")) return "provider";
  return undefined;
}

/** Let route validation diagnose out-of-range integers without changing scalar parsing. */
function parseWithLargeRouteInteger(source: string): unknown {
  function restoreNumbers(value: unknown): unknown {
    if (typeof value === "bigint") {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new RangeError();
      return number;
    }
    if (Array.isArray(value)) return value.map(restoreNumbers);
    if (isPlainObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, restoreNumbers(child)]),
      );
    }
    return value;
  }
  try {
    const raw = parseToml(source, { integersAsBigInt: "asNeeded" });
    if (!isPlainObject(raw) || routeRootOf(raw) === undefined) return undefined;
    return Object.fromEntries(
      Object.entries(raw).map(([key, value]) => [
        key,
        ROUTE_KEYS.has(key) ? value : restoreNumbers(value),
      ]),
    );
  } catch {
    return undefined;
  }
}

export async function loadDefinition(path: string): Promise<Definition> {
  const filename = resolve(path);
  const text = await readFile(filename, "utf8");
  return parseDefinition(text, { filename });
}

function wrapTomlError(error: unknown, filename?: string): SystemOnePromptsError {
  if (error instanceof TomlError) {
    const line = "line" in error && typeof error.line === "number" ? error.line : undefined;
    const column = "column" in error && typeof error.column === "number" ? error.column : undefined;
    return new SystemOnePromptsError(
      diagnostic("error", "toml-syntax", error.message, { filename, line, column }),
    );
  }
  const message = error instanceof Error ? error.message : "failed to parse TOML";
  return new SystemOnePromptsError(diagnostic("error", "toml-syntax", message, { filename }));
}

interface ParsedData {
  data: DefinitionData;
  diagnostics: Diagnostic[];
}

/**
 * Parse the application-owned data namespace. The root is deliberately a
 * table, while all descendants are only constrained by the JSON value rules.
 * Invalid trees are discarded as a unit so callers cannot accidentally use a
 * partially valid application configuration.
 */
function parseData(raw: unknown, index: ReturnType<typeof indexSource>): ParsedData {
  const empty = (): DefinitionData => Object.create(null) as DefinitionData;
  if (raw === undefined) return { data: empty(), diagnostics: [] };

  if (!isPlainObject(raw)) {
    return {
      data: empty(),
      diagnostics: [
        diagnostic(
          "error",
          "data-type",
          "`data` must be a TOML table",
          locate(index, { table: "data", key: "data" }),
        ),
      ],
    };
  }

  if (isJsonValue(raw)) return { data: raw as DefinitionData, diagnostics: [] };

  const invalid = findInvalidJson(raw, ["data"]);
  const path = invalid?.path ?? ["data"];
  return {
    data: empty(),
    diagnostics: [
      diagnostic(
        "error",
        "data-json",
        `\`data\` contains a non-JSON-compatible value at ${formatDataPath(path)}`,
        locateDataPath(index, path),
      ),
    ],
  };
}

interface InvalidJsonPath {
  path: string[];
}

function findInvalidJson(value: unknown, path: string[]): InvalidJsonPath | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : { path };
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) return { path: [...path, `[${index}]`] };
      const invalid = findInvalidJson(value[index], [...path, `[${index}]`]);
      if (invalid) return invalid;
    }
    return undefined;
  }
  if (!isPlainObject(value)) return { path };
  for (const [key, child] of Object.entries(value)) {
    const invalid = findInvalidJson(child, [...path, key]);
    if (invalid) return invalid;
  }
  return undefined;
}

function locateDataPath(index: ReturnType<typeof indexSource>, path: readonly string[]) {
  const serialized = JSON.stringify(path);
  const location = index.keyPaths?.get(serialized) ?? index.tablePaths?.get(serialized);
  return location ?? locate(index, { table: "data", key: "data" });
}

function formatDataPath(path: readonly string[]): string {
  let result = "";
  for (const segment of path) {
    if (segment.startsWith("[")) result += segment;
    else if (result === "") result = segment;
    else if (/^[A-Za-z0-9_-]+$/.test(segment)) result += `.${segment}`;
    else result += `[${JSON.stringify(segment)}]`;
  }
  return `\`${result}\``;
}
