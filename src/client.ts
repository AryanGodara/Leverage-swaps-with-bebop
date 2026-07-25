import { createPublicClient, http } from "viem";
import { CHAINS, env } from "./config";

/**
 * Never fall back off a local fork. Rotating to a public endpoint would silently read
 * Base mainnet instead of the fork, which looks like a working app right up until a
 * position you just opened isn't there.
 */
export const isLocalFork = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)/.test(env.rpcUrl);

/**
 * One endpoint. We used to rotate across free public RPCs because they return
 * `-32016 over rate limit` under modest load and viem doesn't retry that code; a keyed
 * endpoint removes the problem, and rotation only ever hid it.
 * multicall batching still folds same-tick reads into one eth_call.
 */
export const publicClient = createPublicClient({
  chain: CHAINS[env.chain],
  transport: http(env.rpcUrl, { retryCount: 2 }),
  batch: { multicall: true },
});
