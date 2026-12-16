import { createHash } from "node:crypto";
import { join } from "node:path";
import { adapter, type GeminiDecisionsClient, geminiBaseURL } from "../gemini-decisions.js";
import type { CacheMode } from "./cache.js";
import { createCachedDecisionsClient } from "./decisions-cache.js";

export function geminiCacheDir(
  options: { dir?: string; baseURL?: string; cwd?: string } = {},
): string {
  const root = options.dir ?? join(options.cwd ?? process.cwd(), ".systemoneprompts");
  const origin = createHash("sha256").update(geminiBaseURL(options.baseURL)).digest("hex");
  return join(root, "providers", "gemini-decisions", "v1", origin, "cache");
}

export function createCachedGeminiDecisionsClient(options: {
  client: GeminiDecisionsClient;
  dir?: string;
  mode?: CacheMode;
}) {
  return createCachedDecisionsClient({
    ...options,
    adapter,
    dir: geminiCacheDir({ dir: options.dir, baseURL: options.client.baseURL }),
  });
}
