/**
 * Aave v3 reads. Everything "Base" here means Aave's base currency (USD, 8 decimals)
 * — not the Base chain. healthFactor is 18 decimals; ltv/threshold are bps.
 *
 * ponytail: minimal inline ABIs, no aave-v3-origin submodule. When we write the
 * leverage contracts (flashLoan + supply + borrow), run
 * `cd contracts && forge install aave-dao/aave-v3-origin` and import IPool there.
 */
import { formatUnits, type Address } from "viem";
import { AAVE, env } from "./config";
import { clientFor } from "./chain";

export const poolAbi = [
  {
    type: "function",
    name: "getUserAccountData",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [
      { name: "totalCollateralBase", type: "uint256" },
      { name: "totalDebtBase", type: "uint256" },
      { name: "availableBorrowsBase", type: "uint256" },
      { name: "currentLiquidationThreshold", type: "uint256" },
      { name: "ltv", type: "uint256" },
      { name: "healthFactor", type: "uint256" },
    ],
  },
  { type: "function", name: "getReservesList", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
] as const;

export const oracleAbi = [
  {
    type: "function",
    name: "getAssetPrice",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

export const addressesProviderAbi = [
  { type: "function", name: "getPool", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "getPriceOracle", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

function addrs() {
  const a = AAVE[env.chain as keyof typeof AAVE];
  if (!a) throw new Error(`no Aave v3 addresses configured for chain "${env.chain}"`);
  return a;
}

export type AccountData = {
  collateralUsd: number;
  debtUsd: number;
  availableBorrowsUsd: number;
  liquidationThreshold: number;
  ltv: number;
  /** Infinity when there is no debt — Aave returns uint256 max. */
  healthFactor: number;
};

export async function getAccountData(user: Address): Promise<AccountData> {
  const [collateral, debt, available, threshold, ltv, hf] = await clientFor("mainnet").readContract({
    address: addrs().pool,
    abi: poolAbi,
    functionName: "getUserAccountData",
    args: [user],
  });

  return {
    collateralUsd: Number(formatUnits(collateral, 8)),
    debtUsd: Number(formatUnits(debt, 8)),
    availableBorrowsUsd: Number(formatUnits(available, 8)),
    liquidationThreshold: Number(threshold) / 10_000,
    ltv: Number(ltv) / 10_000,
    healthFactor: debt === 0n ? Infinity : Number(formatUnits(hf, 18)),
  };
}

/** USD price, 8 decimals, from Aave's own oracle — the number liquidations use. */
export async function getAssetPriceUsd(asset: Address): Promise<number> {
  const p = await clientFor("mainnet").readContract({
    address: addrs().oracle,
    abi: oracleAbi,
    functionName: "getAssetPrice",
    args: [asset],
  });
  return Number(formatUnits(p, 8));
}
