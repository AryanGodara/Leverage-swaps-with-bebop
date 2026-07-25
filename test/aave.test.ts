import { expect, test, describe } from "bun:test";
import { getAccountData, getAssetPriceUsd, addressesProviderAbi } from "../src/aave";
import { clientFor } from "../src/chain";
import { projectLeverage } from "../src/leverage";
import { AAVE, TOKENS } from "../src/config";

const { WETH, USDC } = TOKENS.base;

describe("aave reads (live Base)", () => {
  test("configured pool matches Aave's own registry", async () => {
    const [pool, oracle] = await Promise.all([
      clientFor("mainnet").readContract({
        address: AAVE.base.addressesProvider,
        abi: addressesProviderAbi,
        functionName: "getPool",
      }),
      clientFor("mainnet").readContract({
        address: AAVE.base.addressesProvider,
        abi: addressesProviderAbi,
        functionName: "getPriceOracle",
      }),
    ]);
    expect(pool.toLowerCase()).toBe(AAVE.base.pool.toLowerCase());
    expect(oracle.toLowerCase()).toBe(AAVE.base.oracle.toLowerCase());
  }, 20_000);

  test("oracle prices are sane and denominated in USD", async () => {
    const eth = await getAssetPriceUsd(WETH.address);
    const usdc = await getAssetPriceUsd(USDC.address);
    expect(eth).toBeGreaterThan(100);
    expect(eth).toBeLessThan(100_000);
    expect(usdc).toBeCloseTo(1, 1);
  }, 20_000);

  test("empty account reports infinite health factor, not a giant number", async () => {
    const a = await getAccountData("0x000000000000000000000000000000000000bEEF");
    expect(a.debtUsd).toBe(0);
    expect(a.healthFactor).toBe(Infinity);
  }, 20_000);
});

describe("leverage math", () => {
  test("3x on $1000 borrows $2000 and holds $3000", () => {
    const p = projectLeverage(1000, 3, 0.8);
    expect(p.exposure).toBe(3000);
    expect(p.debt).toBe(2000);
    // HF = collateral * threshold / debt = 3000 * 0.8 / 2000
    expect(p.healthFactor).toBeCloseTo(1.2, 6);
  });

  test("maxLeverage is where HF hits exactly 1", () => {
    const threshold = 0.8;
    const { maxLeverage } = projectLeverage(1000, 2, threshold);
    expect(maxLeverage).toBeCloseTo(5, 6); // 1/(1-0.8)
    expect(projectLeverage(1000, maxLeverage, threshold).healthFactor).toBeCloseTo(1, 6);
  });

  test("beyond maxLeverage the position opens already liquidatable", () => {
    expect(projectLeverage(1000, 6, 0.8).healthFactor).toBeLessThan(1);
  });

  test("1x has no debt and infinite health factor", () => {
    const p = projectLeverage(1000, 1, 0.8);
    expect(p.debt).toBe(0);
    expect(p.healthFactor).toBe(Infinity);
  });
});
