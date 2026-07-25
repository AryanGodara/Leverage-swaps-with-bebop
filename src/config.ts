import { base, mainnet, arbitrum, optimism, polygon, bsc, avalanche } from "viem/chains";
import { isAddress, type Address, type Chain } from "viem";
import { readFileSync } from "node:fs";

/** Bebop URL slug -> viem chain. Verified live against https://api.bebop.xyz/pmm/chains */
export const CHAINS = {
  ethereum: mainnet,
  base,
  arbitrum,
  optimism,
  polygon,
  bsc,
  avalanche,
} satisfies Record<string, Chain>;

export type ChainSlug = keyof typeof CHAINS;

export const isChainSlug = (s: string): s is ChainSlug => s in CHAINS;

export const env = {
  /** Issued as `source=<name>` + `source-auth=<key>`. See src/bebop.ts for where they go. */
  bebopSource: process.env.BEBOP_SOURCE ?? "",
  bebopSourceAuth: process.env.BEBOP_SOURCE_AUTH ?? "",
  chain: (process.env.CHAIN ?? "base") as ChainSlug,
  rpcUrl: process.env.RPC_URL ?? "https://mainnet.base.org",
  /** Set by `make deploy-local`, or explicitly for a real deployment. See factoryAddress(). */
  factoryAddress: process.env.FACTORY_ADDRESS as Address | undefined,
  privateKey: process.env.PRIVATE_KEY as `0x${string}` | undefined,
  port: Number(process.env.PORT ?? 3000),
};

if (!isChainSlug(env.chain)) {
  throw new Error(`CHAIN=${env.chain} not in ${Object.keys(CHAINS).join("|")}`);
}

/**
 * Aave v3 addresses, read off PoolAddressesProvider onchain (see test/aave.test.ts,
 * which re-derives these and fails if a deployment ever moves).
 * ponytail: Base only. Add a chain when we actually deploy there — the values come
 * from `cast call <provider> "getPool()(address)"`, not from a hardcoded table.
 */
export const AAVE = {
  base: {
    addressesProvider: "0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D",
    pool: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
    oracle: "0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156",
    dataProvider: "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A",
  },
} satisfies Partial<Record<ChainSlug, Record<string, Address>>>;

/**
 * Morpho Blue. Credit layer for this project — Aave stays wired up for comparison.
 * Markets are isolated (loanToken, collateralToken, oracle, irm, lltv) tuples; the id is
 * keccak256 of that tuple, so nothing needs registering. Params below came from
 * api.morpho.org and test/morpho.test.ts re-derives each id to prove they're right.
 */
export const MORPHO = {
  base: {
    morpho: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
    adaptiveCurveIrm: "0x46415998764C29aB2a25CbeA6254146D50D22687",
  },
} satisfies Partial<Record<ChainSlug, Record<string, Address>>>;

export type MarketParams = {
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  /** WAD-scaled max LTV, e.g. 860000000000000000n = 86%. Immutable per market. */
  lltv: bigint;
};

/**
 * The two deepest Base markets. To add one, query api.morpho.org for its params and put
 * the returned `marketId` in test/morpho.test.ts — the test re-derives it from these
 * fields, so a typo fails instead of silently reading an empty market.
 */
export const MORPHO_MARKETS = {
  "cbBTC/USDC": {
    loanToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    collateralToken: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",
    oracle: "0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9",
    irm: MORPHO.base.adaptiveCurveIrm,
    lltv: 860000000000000000n,
  },
  "WETH/USDC": {
    loanToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    collateralToken: "0x4200000000000000000000000000000000000006",
    oracle: "0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4",
    irm: MORPHO.base.adaptiveCurveIrm,
    lltv: 860000000000000000n,
  },
} satisfies Record<string, MarketParams>;

export type MarketName = keyof typeof MORPHO_MARKETS;

/** Tokens we trade in tests / the demo form. */
export const TOKENS = {
  base: {
    WETH: { address: "0x4200000000000000000000000000000000000006", decimals: 18 },
    USDC: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    cbBTC: { address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8 },
  },
} satisfies Partial<Record<ChainSlug, Record<string, { address: Address; decimals: number }>>>;

const byAddress = new Map(
  Object.entries(TOKENS[env.chain as keyof typeof TOKENS] ?? {}).map(([symbol, t]) => [
    t.address.toLowerCase(),
    { symbol, ...t },
  ]),
);

/**
 * The PositionFactory address. `make deploy-local` writes .factory.local (gitignored) so a
 * fresh anvil fork doesn't need an env edit and a server restart; FACTORY_ADDRESS wins if
 * set. Read per call rather than cached, so redeploying is picked up live.
 *
 * .factory.local is ONLY honoured against a local fork. A fork-deployed factory has no
 * code on mainnet, so falling back to it after switching RPC_URL would point the UI at an
 * address that silently isn't there — and every quote would build calldata for nothing.
 */
export function factoryAddress(): Address | null {
  if (env.factoryAddress) return env.factoryAddress;

  const local = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)/.test(env.rpcUrl);
  const file = local ? "../.factory.local" : `../deployments/base-${CHAINS[env.chain].id}.json`;
  try {
    const raw = readFileSync(new URL(file, import.meta.url), "utf8").trim();
    const value = local ? raw : (JSON.parse(raw).contracts?.PositionFactory ?? "");
    return isAddress(value) ? value : null;
  } catch {
    return null;
  }
}

/** Decimals are non-negotiable for amount math, so fail loudly on an unknown token. */
export function tokenAt(address: Address) {
  const t = byAddress.get(address.toLowerCase());
  if (!t) throw new Error(`token ${address} not in TOKENS.${env.chain} — add it with its decimals`);
  return t;
}
