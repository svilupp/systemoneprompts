import {
  CloudflareDecisionsError,
  decodeDecisionsResponse,
  encodeDecisionsRequest,
  incompatible,
  modelName,
  normalizeDecisionsBaseURL,
} from "./cloudflare-decisions-codec.js";
import { DecisionsClient, type DecisionsClientOptions } from "./decisions-client.js";
import type { DecisionsAdapter } from "./decisions-codec.js";

export { CloudflareDecisionsError } from "./cloudflare-decisions-codec.js";
export interface CloudflareDecisionsClientOptions extends DecisionsClientOptions {
  accountId?: string;
}

export const adapter: DecisionsAdapter = {
  provider: "cloudflare",
  Error: CloudflareDecisionsError,
  modelName,
  encode: encodeDecisionsRequest,
  decode: decodeDecisionsResponse,
  path: (model) => `/@cf/cloudflare/${model}`,
  authenticate: (headers, key) => headers.set("Authorization", `Bearer ${key}`),
  requestIdHeader: "cf-ray",
};

export class CloudflareDecisionsClient extends DecisionsClient {
  readonly accountId: string;
  constructor(options: CloudflareDecisionsClientOptions = {}) {
    const apiKey = options.apiKey?.trim() || process.env.CLOUDFLARE_API_TOKEN?.trim() || "";
    if (!apiKey)
      incompatible(
        "missing-credentials",
        "CLOUDFLARE_API_TOKEN is not set. Pass apiKey or export CLOUDFLARE_API_TOKEN.",
      );
    const accountId = options.accountId?.trim() || process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || "";
    if (!accountId)
      incompatible(
        "missing-account",
        "CLOUDFLARE_ACCOUNT_ID is not set. Pass accountId or export CLOUDFLARE_ACCOUNT_ID.",
      );
    super(options, adapter, apiKey, normalizeDecisionsBaseURL(options.baseURL, accountId), "clef");
    this.accountId = accountId;
  }
}
