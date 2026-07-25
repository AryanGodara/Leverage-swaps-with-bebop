/**
 * Morpho Blue reads. No portfolio-level view exists — markets are isolated, so health
 * is computed per market from (collateral, borrowShares, oracle price, lltv).
 *
 * ponytail: minimal ABIs + our own share math instead of @morpho-org/blue-sdk. Swap in
 * the SDK if we ever need interest projection or bundler calldata.
 */
import { keccak256, encodeAbiParameters, formatUnits, type Address, type Hex } from "viem";
import { MORPHO, MORPHO_MARKETS, env, type MarketParams, type MarketName } from "./config";
import { publicClient } from "./client";

export const ORACLE_PRICE_SCALE = 10n ** 36n;
export const WAD = 10n ** 18n;
/** Morpho's share-inflation guards. Omitting them gives wrong debt on thin markets. */
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;

export const morphoAbi = [
  {
    type: "function",
    name: "position",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }, { name: "user", type: "address" }],
    outputs: [
      { name: "supplyShares", type: "uint256" },
      { name: "borrowShares", type: "uint128" },
      { name: "collateral", type: "uint128" },
    ],
  },
  {
    type: "function",
    name: "market",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      { name: "totalSupplyAssets", type: "uint128" },
      { name: "totalSupplyShares", type: "uint128" },
      { name: "totalBorrowAssets", type: "uint128" },
      { name: "totalBorrowShares", type: "uint128" },
      { name: "lastUpdate", type: "uint128" },
      { name: "fee", type: "uint128" },
    ],
  },
  {
    type: "function",
    name: "idToMarketParams",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      { name: "loanToken", type: "address" },
      { name: "collateralToken", type: "address" },
      { name: "oracle", type: "address" },
      { name: "irm", type: "address" },
      { name: "lltv", type: "uint256" },
    ],
  },
] as const;

export const morphoOracleAbi = [
  { type: "function", name: "price", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

function morphoAddress(): Address {
  const m = MORPHO[env.chain as keyof typeof MORPHO];
  if (!m) throw new Error(`Morpho Blue not configured for chain "${env.chain}"`);
  return m.morpho;
}

/** id = keccak256(abi.encode(MarketParams)). Content-addressed: nothing is registered. */
export function marketId(p: MarketParams): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            { name: "loanToken", type: "address" },
            { name: "collateralToken", type: "address" },
            { name: "oracle", type: "address" },
            { name: "irm", type: "address" },
            { name: "lltv", type: "uint256" },
          ],
        },
      ],
      [p],
    ),
  );
}

export const market = (name: MarketName): MarketParams => MORPHO_MARKETS[name];

/** ceil(shares * (totalAssets + VIRTUAL_ASSETS) / (totalShares + VIRTUAL_SHARES)) */
export function sharesToAssetsUp(shares: bigint, totalAssets: bigint, totalShares: bigint): bigint {
  const num = shares * (totalAssets + VIRTUAL_ASSETS);
  const den = totalShares + VIRTUAL_SHARES;
  return (num + den - 1n) / den;
}

export type MarketState = {
  totalSupplyAssets: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  /** Assets available to borrow right now. */
  liquidity: bigint;
  utilization: number;
  /** Unix seconds of the last interest accrual — totals are stale after this. */
  lastUpdate: bigint;
};

export async function getMarketState(p: MarketParams): Promise<MarketState> {
  const [supply, , borrow, borrowShares, lastUpdate] = await publicClient.readContract({
    address: morphoAddress(),
    abi: morphoAbi,
    functionName: "market",
    args: [marketId(p)],
  });
  return {
    totalSupplyAssets: supply,
    totalBorrowAssets: borrow,
    totalBorrowShares: borrowShares,
    liquidity: supply - borrow,
    utilization: supply === 0n ? 0 : Number((borrow * WAD) / supply) / 1e18,
    lastUpdate,
  };
}

/** Collateral price in loan-token units, scaled by 1e36 (absorbs the decimals gap). */
export async function getOraclePrice(p: MarketParams): Promise<bigint> {
  return publicClient.readContract({ address: p.oracle, abi: morphoOracleAbi, functionName: "price" });
}

export type Position = {
  collateral: bigint;
  borrowShares: bigint;
  /** Debt in loan-token units. Excludes interest since `lastUpdate`, so it reads low. */
  borrowAssets: bigint;
  /** Collateral valued in loan-token units. */
  collateralValue: bigint;
  ltv: number;
  lltv: number;
  /** Infinity with no debt. */
  healthFactor: number;
  /** Additional loan-token assets borrowable before hitting lltv. */
  maxBorrow: bigint;
};

export async function getPosition(p: MarketParams, user: Address): Promise<Position> {
  const id = marketId(p);
  // One tick, so multicall batching folds all three into a single eth_call.
  const [[, borrowShares, collateral], state, price] = await Promise.all([
    publicClient.readContract({ address: morphoAddress(), abi: morphoAbi, functionName: "position", args: [id, user] }),
    getMarketState(p),
    getOraclePrice(p),
  ]);

  const borrowAssets = sharesToAssetsUp(borrowShares, state.totalBorrowAssets, state.totalBorrowShares);
  const collateralValue = (collateral * price) / ORACLE_PRICE_SCALE;
  const maxDebt = (collateralValue * p.lltv) / WAD;

  return {
    collateral,
    borrowShares,
    borrowAssets,
    collateralValue,
    ltv: collateralValue === 0n ? 0 : Number((borrowAssets * WAD) / collateralValue) / 1e18,
    lltv: Number(p.lltv) / 1e18,
    healthFactor: borrowAssets === 0n ? Infinity : Number((maxDebt * WAD) / borrowAssets) / 1e18,
    maxBorrow: maxDebt > borrowAssets ? maxDebt - borrowAssets : 0n,
  };
}

/** Human-readable collateral price, e.g. cbBTC/USDC -> 118000. */
export function formatPrice(price: bigint, collateralDecimals: number, loanDecimals: number): number {
  return Number(formatUnits(price, 36 + loanDecimals - collateralDecimals));
}
