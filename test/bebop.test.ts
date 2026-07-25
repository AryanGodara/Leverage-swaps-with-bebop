import { expect, test, describe } from "bun:test";
import { quote, chains, toViemTx, minOut, secondsToExpiry, BebopError, type BebopQuote } from "../src/bebop";
import { TOKENS, env } from "../src/config";

const { WETH, USDC } = TOKENS.base;
const TAKER = "0x2e7E7cc62919eAf4c502dAC34753cFc5A29e9693";

// Aggregation (jam) prices without an API key; RFQ (pmm) 500s without one.
const rfq = env.bebopSourceAuth ? test : test.skip;

describe("bebop live", () => {
  test("chains includes the ones we care about", async () => {
    const pmm = await chains("pmm");
    const jam = await chains("jam");
    expect(pmm.base).toBe(8453);
    expect(pmm.ethereum).toBe(1);
    expect(jam.base).toBe(8453);
    // RFQ covers Solana, aggregation does not.
    expect(jam.solana).toBeUndefined();
  });

  test("jam quote for 0.1 WETH -> USDC is executable", async () => {
    const q = await quote({
      api: "jam",
      chain: "base",
      sellTokens: WETH.address,
      buyTokens: USDC.address,
      sellAmounts: 10n ** 17n,
      takerAddress: TAKER,
      gasless: false,
    });

    expect(q.status).toBe("Success");
    expect(q.chainId).toBe(8453);
    expect(q.quoteId).toBeString();

    // gasless=false must yield broadcastable calldata.
    expect(q.tx).not.toBeNull();
    expect(q.tx!.to.toLowerCase()).toBe(q.settlementAddress.toLowerCase());

    // Approval goes to the balance manager, NOT the settlement contract.
    expect(q.approvalTarget.toLowerCase()).not.toBe(q.settlementAddress.toLowerCase());

    // 0.1 WETH should be worth a few hundred USDC, not zero and not absurd.
    const out = Number(minOut(q, USDC.address)) / 1e6;
    expect(out).toBeGreaterThan(50);
    expect(out).toBeLessThan(50_000);

    // minimumAmount must respect the requested slippage, never exceed the quote.
    const leg = q.buyTokens[USDC.address]!;
    expect(BigInt(leg.minimumAmount!)).toBeLessThanOrEqual(BigInt(leg.amount));

    expect(secondsToExpiry(q)).toBeGreaterThan(0);

    const tx = toViemTx(q);
    expect(tx.value).toBe(0n); // Bebop sends "0x0"; we must get a bigint back
    expect(tx.data.startsWith("0x")).toBe(true);
  }, 20_000);

  rfq("pmm quote is firm (no minimumAmount below amount)", async () => {
    const q = await quote({
      api: "pmm",
      chain: "base",
      sellTokens: WETH.address,
      buyTokens: USDC.address,
      sellAmounts: 10n ** 17n,
      takerAddress: TAKER,
      gasless: false,
    });
    expect(q.status).toBe("Success");
    expect(q.toSign).not.toBeNull();
    const leg = q.buyTokens[USDC.address]!;
    // RFQ is 0% slippage: you get `amount`, so minimum == amount when present.
    if (leg.minimumAmount) expect(BigInt(leg.minimumAmount)).toBe(BigInt(leg.amount));
  }, 20_000);

  test("missing API key surfaces a BebopError, not a crash", async () => {
    if (env.bebopSourceAuth) return; // only meaningful unauthenticated
    const err = await quote({
      api: "pmm",
      chain: "base",
      sellTokens: WETH.address,
      buyTokens: USDC.address,
      sellAmounts: 10n ** 17n,
      takerAddress: TAKER,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(BebopError);
    expect((err as BebopError).errorCode).toBeGreaterThan(0);
  }, 20_000);
});

describe("rate limiting", () => {
  test("three sequential calls take at least 2s (1 RPS gate)", async () => {
    const t0 = Date.now();
    await Promise.all([chains("pmm"), chains("jam"), chains("pmm")]);
    // Slots at t, t+1000, t+2000 — the third can't start before 2s in.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2_000);
  }, 20_000);
});

describe("bebop client guards", () => {
  test("rejects both sellAmounts and buyAmounts", async () => {
    await expect(
      quote({
        sellTokens: WETH.address,
        buyTokens: USDC.address,
        sellAmounts: 1n,
        buyAmounts: 1n,
        takerAddress: TAKER,
      }),
    ).rejects.toThrow("exactly one");
  });

  test("rejects neither", async () => {
    await expect(
      quote({ sellTokens: WETH.address, buyTokens: USDC.address, takerAddress: TAKER }),
    ).rejects.toThrow("exactly one");
  });

  test("toViemTx refuses a gasless quote with no tx", () => {
    expect(() => toViemTx({ quoteId: "x", tx: null } as BebopQuote)).toThrow("no tx");
  });
});
