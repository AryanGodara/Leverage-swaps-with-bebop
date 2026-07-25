import { createPublicClient, fallback, http } from "viem";
import { CHAINS, env } from "./config";

/**
 * Two things keep us under public-RPC limits:
 *  - multicall batching folds same-tick readContract calls into one eth_call
 *  - fallback rotates to the next endpoint on `-32016 over rate limit`
 * Point RPC_URL at a paid endpoint and it becomes the primary; the rest stay as backup.
 * ponytail: rank:false keeps the order fixed — no latency probing we don't need.
 */
const BACKUPS = ["https://base-rpc.publicnode.com", "https://1rpc.io/base", "https://mainnet.base.org"].filter(
  (u) => u !== env.rpcUrl,
);

export const publicClient = createPublicClient({
  chain: CHAINS[env.chain],
  transport: fallback(
    [env.rpcUrl, ...BACKUPS].map((url) => http(url)),
    { rank: false, retryCount: 2 },
  ),
  batch: { multicall: true },
});
