import { hasVisionFeatures } from "../assets.js";
import type { SystemOneCallOptions } from "../client.js";
import type { DecisionsClient } from "../decisions-client.js";
import {
  type DecisionsAdapter,
  isValidDecisionsAnswer,
  validateNormalizedDecisionsResult,
} from "../decisions-codec.js";
import type { Fetch, Questions, SystemOneRequest, SystemOneResult } from "../native.js";
import { type CacheMode, type CachingFetch, createCachingFetch } from "./cache.js";

const callOptions = Symbol("Decisions call options");
type CanonicalInit = RequestInit & { [callOptions]?: SystemOneCallOptions };

/** Cache the canonical System One envelope; only the inner adapter sees Decisions wire JSON. */
export function createCachedDecisionsClient(options: {
  client: DecisionsClient;
  adapter: DecisionsAdapter;
  dir: string;
  mode?: CacheMode;
}): {
  client: {
    systemOne<const Q extends Questions>(
      request: SystemOneRequest<Q>,
      call?: SystemOneCallOptions,
    ): Promise<SystemOneResult<Q>>;
  };
  cache: CachingFetch;
} {
  const { Error: Failure, encode, provider, modelName } = options.adapter;
  if (options.mode !== undefined && !["read-write", "read-only", "refresh"].includes(options.mode))
    Failure.incompatible(`${provider}-cache-mode`, "Unknown cache mode");
  const network = options.client;
  const adapter: Fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as SystemOneRequest;
    const result = await network.systemOne(request, (init as CanonicalInit)?.[callOptions]);
    // Decoding completes before the cache sees a successful response or writes any record.
    return Response.json(result);
  };
  const cache = createCachingFetch({
    dir: options.dir,
    mode: options.mode,
    fetch: adapter,
    validateEntry: (q, a) => isValidDecisionsAnswer(q, a, Failure),
  });
  const client = {
    async systemOne<const Q extends Questions>(
      request: SystemOneRequest<Q>,
      call: SystemOneCallOptions = {},
    ): Promise<SystemOneResult<Q>> {
      if (call.timeout !== undefined && (!Number.isFinite(call.timeout) || call.timeout <= 0))
        Failure.incompatible(`${provider}-options`, "timeout must be positive");
      if (hasVisionFeatures(request))
        Failure.incompatible(
          `${provider}-vision`,
          `image assets and Box questions are unsupported by ${provider}`,
        );
      const model = modelName(request.model === undefined ? network.defaultModel : request.model);
      encode(request.state, request.questions, model);
      const snapshot = structuredClone({
        state: request.state,
        questions: request.questions,
        model,
      });
      const init: CanonicalInit = {
        method: "POST",
        body: JSON.stringify(snapshot),
        [callOptions]: call,
      };
      if (call.signal?.aborted)
        throw new Failure("Decisions request aborted", { kind: "transport" });
      const response = await cache("https://systemoneprompts.invalid/v1/systemone", init);
      if (call.signal?.aborted)
        throw new Failure("Decisions request aborted", { kind: "transport" });
      return validateNormalizedDecisionsResult(await response.json(), snapshot.questions, Failure);
    },
  };
  return { client, cache };
}
