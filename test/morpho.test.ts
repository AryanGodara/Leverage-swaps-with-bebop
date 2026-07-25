import { expect, test, describe } from "bun:test";
import {
  marketId,
  getMarketState,
  getOraclePrice,
  getPosition,
  sharesToAssetsUp,
  formatPrice,
  morphoAbi,
} from "../src/morpho";
import { MORPHO, MORPHO_MARKETS, type MarketName } from "../src/config";
import { clientFor } from "../src/chain";
import type { Hex } from "viem";

// From api.morpho.org at scaffold time. If our MarketParams are wrong, the derived
// keccak256 won't match these and every read would silently hit an empty market.
const KNOWN_IDS: Record<MarketName, Hex> = {
  "cbBTC/USDC": "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
  "WETH/USDC": "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda",
};

const names = Object.keys(MORPHO_MARKETS) as MarketName[];

describe("morpho market identity", () => {
  test.each(names)("%s id matches keccak256 of its params", (name) => {
    expect(marketId(MORPHO_MARKETS[name])).toBe(KNOWN_IDS[name]);
  });

  test.each(names)("%s params round-trip through idToMarketParams onchain", async (name) => {
    const p = MORPHO_MARKETS[name];
    const [loanToken, collateralToken, oracle, irm, lltv] = await clientFor("mainnet").readContract({
      address: MORPHO.base.morpho,
      abi: morphoAbi,
      functionName: "idToMarketParams",
      args: [marketId(p)],
    });
    // A nonexistent market returns all zeros, so this also proves the market is real.
    expect(loanToken.toLowerCase()).toBe(p.loanToken.toLowerCase());
    expect(collateralToken.toLowerCase()).toBe(p.collateralToken.toLowerCase());
    expect(oracle.toLowerCase()).toBe(p.oracle.toLowerCase());
    expect(irm.toLowerCase()).toBe(p.irm.toLowerCase());
    expect(lltv).toBe(p.lltv);
  }, 20_000);
});

describe("morpho market reads (live Base)", () => {
  test.each(names)("%s has real liquidity and sane utilization", async (name) => {
    const s = await getMarketState("mainnet", MORPHO_MARKETS[name]);
    expect(s.totalSupplyAssets).toBeGreaterThan(0n);
    expect(s.totalBorrowAssets).toBeLessThanOrEqual(s.totalSupplyAssets);
    expect(s.utilization).toBeGreaterThan(0);
    expect(s.utilization).toBeLessThanOrEqual(1);
    expect(s.liquidity).toBeGreaterThanOrEqual(0n);
  }, 20_000);

  test("WETH/USDC oracle price agrees with Aave's oracle", async () => {
    const price = await getOraclePrice("mainnet", MORPHO_MARKETS["WETH/USDC"]);
    // WETH 18 decimals, USDC 6 -> scale is 10^(36+6-18)
    const ethUsdc = formatPrice(price, 18, 6);
    expect(ethUsdc).toBeGreaterThan(100);
    expect(ethUsdc).toBeLessThan(100_000);

    // Cross-check against Aave's oracle: a completely independent price stack. This is
    // what catches a mistake in the 1e36 scaling, which would otherwise misprice silently.
    const aaveEth = Number(
      await clientFor("mainnet").readContract({
        address: "0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156", // AaveOracle on Base
        abi: [{ type: "function", name: "getAssetPrice", stateMutability: "view",
                inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const,
        functionName: "getAssetPrice",
        args: [MORPHO_MARKETS["WETH/USDC"].collateralToken],
      }),
    ) / 1e8; // Aave quotes USD with 8 decimals
    expect(Math.abs(ethUsdc - aaveEth) / aaveEth).toBeLessThan(0.02);
  }, 20_000);

  test("cbBTC/USDC price is in BTC territory (decimals gap handled)", async () => {
    const price = await getOraclePrice("mainnet", MORPHO_MARKETS["cbBTC/USDC"]);
    const btcUsdc = formatPrice(price, 8, 6); // cbBTC has 8 decimals
    expect(btcUsdc).toBeGreaterThan(10_000);
    expect(btcUsdc).toBeLessThan(1_000_000);
  }, 20_000);

  test("empty position reports zero debt and infinite health", async () => {
    const pos = await getPosition("mainnet", MORPHO_MARKETS["WETH/USDC"], "0x000000000000000000000000000000000000bEEF");
    expect(pos.collateral).toBe(0n);
    expect(pos.borrowAssets).toBe(0n);
    expect(pos.healthFactor).toBe(Infinity);
    expect(pos.maxBorrow).toBe(0n);
    expect(pos.lltv).toBeCloseTo(0.86, 6);
  }, 20_000);
});

describe("share math", () => {
  test("rounds debt up, never down", () => {
    // 1 share of a market with 3 assets / 2 shares must not round the borrower's debt down.
    expect(sharesToAssetsUp(1n, 3n, 2n)).toBe(1n);
    expect(sharesToAssetsUp(10n ** 6n, 0n, 0n)).toBe(1n); // virtual assets: 1e6 shares -> 1 wei
  });

  test("virtual shares dominate an empty market", () => {
    // Without VIRTUAL_SHARES this would divide by zero.
    expect(sharesToAssetsUp(5n, 0n, 0n)).toBe(1n);
  });

  test("virtual shares dilute slightly even on a deep market", () => {
    const total = 10n ** 12n;
    const half = total / 2n;
    const assets = sharesToAssetsUp(half, total, total);
    // Not exactly half: VIRTUAL_SHARES (1e6) stays in the denominator forever.
    expect(assets).toBeLessThan(half);
    expect(Number(half - assets) / Number(half)).toBeLessThan(1e-5);
  });
});
