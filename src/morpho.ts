/**
 * Morpho Blue reads. No portfolio-level view exists — markets are isolated, so health
 * is computed per market from (collateral, borrowShares, oracle price, lltv).
 *
 * ponytail: minimal ABIs + our own share math instead of @morpho-org/blue-sdk. Swap in
 * the SDK if we ever need interest projection or bundler calldata.
 */
import { keccak256, encodeAbiParameters, formatUnits, type Address, type Hex } from "viem";
import { MORPHO, MORPHO_MARKETS, env, type MarketParams, type MarketName } from "./config";
export type { MarketName };
import { clientFor, type NetworkId } from "./chain";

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

const marketParamsTuple = {
  type: "tuple",
  components: [
    { name: "loanToken", type: "address" },
    { name: "collateralToken", type: "address" },
    { name: "oracle", type: "address" },
    { name: "irm", type: "address" },
    { name: "lltv", type: "uint256" },
  ],
} as const;

/** AdaptiveCurveIRM. Returns the borrow rate per second, WAD-scaled. */
export const irmAbi = [
  {
    type: "function",
    name: "borrowRateView",
    stateMutability: "view",
    inputs: [
      { ...marketParamsTuple, name: "marketParams" },
      {
        name: "market",
        type: "tuple",
        components: [
          { name: "totalSupplyAssets", type: "uint128" },
          { name: "totalSupplyShares", type: "uint128" },
          { name: "totalBorrowAssets", type: "uint128" },
          { name: "totalBorrowShares", type: "uint128" },
          { name: "lastUpdate", type: "uint128" },
          { name: "fee", type: "uint128" },
        ],
      },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const;

export const factoryAbi = [
  {
    type: "function",
    name: "positionOf",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }, { name: "index", type: "uint96" }],
    outputs: [{ type: "address" }],
  },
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
  /** WAD-scaled protocol fee on borrow interest. */
  fee: bigint;
};

export async function getMarketState(net: NetworkId, p: MarketParams): Promise<MarketState> {
  const [supply, , borrow, borrowShares, lastUpdate, fee] = await clientFor(net).readContract({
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
    fee,
  };
}

/** Collateral price in loan-token units, scaled by 1e36 (absorbs the decimals gap). */
export async function getOraclePrice(net: NetworkId, p: MarketParams): Promise<bigint> {
  return clientFor(net).readContract({ address: p.oracle, abi: morphoOracleAbi, functionName: "price" });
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

export async function getPosition(net: NetworkId, p: MarketParams, user: Address): Promise<Position> {
  const id = marketId(p);
  // One tick, so multicall batching folds all three into a single eth_call.
  const [[, borrowShares, collateral], state, price] = await Promise.all([
    clientFor(net).readContract({ address: morphoAddress(), abi: morphoAbi, functionName: "position", args: [id, user] }),
    getMarketState(net, p),
    getOraclePrice(net, p),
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

const SECONDS_PER_YEAR = 31_536_000;

/**
 * Borrow and supply rates as APY. The IRM returns a per-second rate, and Morpho compounds
 * continuously, so APY is exp(ratePerSecond * year) - 1 rather than a simple multiply.
 * Suppliers earn the borrow interest scaled by utilisation, minus the market fee.
 */
export async function getRates(net: NetworkId, p: MarketParams, state: MarketState) {
  const ratePerSecond = await clientFor(net).readContract({
    address: p.irm,
    abi: irmAbi,
    functionName: "borrowRateView",
    args: [
      p,
      {
        totalSupplyAssets: state.totalSupplyAssets,
        totalSupplyShares: 0n,
        totalBorrowAssets: state.totalBorrowAssets,
        totalBorrowShares: state.totalBorrowShares,
        lastUpdate: state.lastUpdate,
        fee: state.fee,
      },
    ],
  });

  const borrowApy = Math.expm1((Number(ratePerSecond) / 1e18) * SECONDS_PER_YEAR);
  const feeShare = Number(state.fee) / 1e18;
  return { borrowApy, supplyApy: borrowApy * state.utilization * (1 - feeShare) };
}

/** Collateral price at which this position becomes liquidatable (HF = 1). */
export function liquidationPrice(collateral: bigint, debt: bigint, lltv: bigint): bigint {
  if (collateral === 0n || debt === 0n) return 0n;
  return (debt * WAD * ORACLE_PRICE_SCALE) / (collateral * lltv);
}

/**
 * Every position clone the owner has, by scanning factory indices.
 * ponytail: linear scan of the first `limit` indices. Positions are created from index 0
 * upward by the UI, so this finds them all; swap to an indexer only if users ever create
 * sparse indices.
 */
export async function listPositions(net: NetworkId, factory: Address, owner: Address, limit = 8) {
  const addresses = await Promise.all(
    Array.from({ length: limit }, (_, i) =>
      clientFor(net).readContract({
        address: factory,
        abi: factoryAbi,
        functionName: "positionOf",
        args: [owner, BigInt(i)],
      }),
    ),
  );

  const found: ({ index: number; address: Address; market: string } & Position)[] = [];
  for (const [name, params] of Object.entries(MORPHO_MARKETS)) {
    const states = await Promise.all(addresses.map((a) => getPosition(net, params, a)));
    states.forEach((pos, i) => {
      if (pos.collateral > 0n || pos.borrowAssets > 0n) {
        found.push({ index: i, address: addresses[i]!, market: name, ...pos });
      }
    });
  }
  return found;
}
