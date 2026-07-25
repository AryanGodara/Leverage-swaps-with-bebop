/**
 * The two chains this app can talk to, resolved per request.
 *
 * Deliberately NOT a mutable "current network" global: with two browser tabs open, a
 * global would let one flip the other's chain mid-flow, and a quote fetched against the
 * fork could be executed against mainnet. Every entry point takes a NetworkId and passes
 * it down, so a read is always attributable to a chain by looking at the call.
 */
import { createPublicClient, http, isAddress, type Address, type PublicClient } from "viem";
import { readFileSync } from "node:fs";
import { CHAINS, env } from "./config";

export const NETWORK_IDS = ["mainnet", "fork"] as const;
export type NetworkId = (typeof NETWORK_IDS)[number];

export const FORK_RPC = "http://127.0.0.1:8545";
/** Written by the fork deploy; read per request so re-forking needs no restart. */
const FORK_FACTORY_FILE = "../.factory.local";
const DEPLOYMENTS = (id: number) => `../deployments/base-${id}.json`;

export const isNetworkId = (s: unknown): s is NetworkId =>
  typeof s === "string" && (NETWORK_IDS as readonly string[]).includes(s);

/** Guard against a stale `.factory.local` being read while pointed at mainnet. */
const looksLocal = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)/.test(url);

if (looksLocal(env.rpcUrl)) {
  throw new Error(
    `RPC_URL points at ${env.rpcUrl}. It must be a real Base endpoint — the fork is now ` +
      `started from the UI and always uses ${FORK_RPC}.`,
  );
}

const clients = new Map<NetworkId, PublicClient>();

export function rpcUrlFor(id: NetworkId) {
  return id === "fork" ? FORK_RPC : env.rpcUrl;
}

/**
 * Cached per network. The fork client is created even when anvil is down; calls simply
 * fail with a connection error, which the caller surfaces as "fork not running".
 */
export function clientFor(id: NetworkId): PublicClient {
  let c = clients.get(id);
  if (!c) {
    c = createPublicClient({
      chain: CHAINS[env.chain],
      transport: http(rpcUrlFor(id), { retryCount: id === "fork" ? 0 : 2 }),
      batch: { multicall: true },
    }) as PublicClient;
    clients.set(id, c);
  }
  return c;
}

/**
 * Where each network's factory comes from:
 *   mainnet  deployments/base-<chainId>.json, committed to the repo
 *   fork     .factory.local, rewritten every time the fork is (re)deployed
 * FACTORY_ADDRESS overrides mainnet only — a fork address there would be meaningless.
 */
export function factoryFor(id: NetworkId): Address | null {
  if (id === "mainnet" && env.factoryAddress) return env.factoryAddress;
  const file = id === "fork" ? FORK_FACTORY_FILE : DEPLOYMENTS(CHAINS[env.chain].id);
  try {
    const raw = readFileSync(new URL(file, import.meta.url), "utf8").trim();
    const value = id === "fork" ? raw : (JSON.parse(raw).contracts?.PositionFactory ?? "");
    return isAddress(value) ? value : null;
  } catch {
    return null;
  }
}

/** The full deployment record, for the UI's contract links. Mainnet only. */
export function deploymentRecord() {
  try {
    return JSON.parse(readFileSync(new URL(DEPLOYMENTS(CHAINS[env.chain].id), import.meta.url), "utf8"));
  } catch {
    return null;
  }
}

export const isFork = (id: NetworkId) => id === "fork";
