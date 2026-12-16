import { createHash } from "node:crypto";
import { join } from "node:path";
import { adapter, type CloudflareDecisionsClient } from "../cloudflare-decisions.js";
import { incompatible, normalizeDecisionsBaseURL } from "../cloudflare-decisions-codec.js";
import type { CacheMode } from "./cache.js";
import { createCachedDecisionsClient } from "./decisions-cache.js";

/** `dir` is a cache root; the provider, adapter version, and origin scope are appended. */
export function cloudflareCacheDir(
  options: { dir?: string; baseURL?: string; accountId?: string; cwd?: string } = {},
): string {
  if (!options.baseURL && !(options.accountId?.trim() || process.env.CLOUDFLARE_ACCOUNT_ID?.trim()))
    incompatible("missing-account", "CLOUDFLARE_ACCOUNT_ID is required to resolve the cache scope");
  const root = options.dir ?? join(options.cwd ?? process.cwd(), ".systemoneprompts");
  const origin = createHash("sha256")
    .update(
      normalizeDecisionsBaseURL(
        options.baseURL,
        options.accountId?.trim() || process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || "",
      ),
    )
    .digest("hex");
  return join(root, "providers", "cloudflare-decisions", "v1", origin, "cache");
}

export function createCachedCloudflareDecisionsClient(options: {
  client: CloudflareDecisionsClient;
  dir?: string;
  mode?: CacheMode;
}) {
  return createCachedDecisionsClient({
    ...options,
    adapter,
    dir: cloudflareCacheDir({ dir: options.dir, baseURL: options.client.baseURL }),
  });
}
