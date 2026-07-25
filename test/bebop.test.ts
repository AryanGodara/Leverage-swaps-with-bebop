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

  rfq("pmm quote is firm and needs no taker signature", async () => {
    const q = await quote({
      api: "pmm",
      chain: "base",
      sellTokens: WETH.address,
      buyTokens: USDC.address,
      sellAmounts: 10n ** 17n,
      takerAddress: TAKER,
      gasless: false,
    });

    // RFQ self-execution reports SIG_SUCCESS, not JAM's "Success".
    expect(q.status).toBe("SIG_SUCCESS");

    // THE load-bearing fact for our contract design: a self-executed RFQ order carries no
    // taker signature, so msg.sender IS the taker's authorization. If this ever becomes
    // non-empty, Position.sol cannot be the taker and the architecture must change.
    expect(q.requiredSignatures).toEqual([]);

    // Firm price, 0% slippage: minimumAmount == amount.
    const leg = q.buyTokens[USDC.address]!;
    expect(BigInt(leg.minimumAmount!)).toBe(BigInt(leg.amount));

    // Self-execution must give us swapSingle calldata aimed at BebopSettlement, which is
    // also the approvalTarget for RFQ (unlike JAM, which uses a separate balance manager).
    expect(q.tx).not.toBeNull();
    expect(q.tx!.data.slice(0, 10)).toBe("0x4dcebcba"); // swapSingle
    expect(q.tx!.to.toLowerCase()).toBe(q.approvalTarget.toLowerCase());
    expect(q.onchainOrderType).toBe("SingleOrder");
  }, 20_000);

  rfq("pmm accepts a contract taker when skip_validation is set", async () => {
    // A contract that holds no WETH. Without skip_validation Bebop pre-flights the taker's
    // balance and allowance, which our Position cannot satisfy at quote time.
    const contractTaker = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"; // Morpho, arbitrary contract
    const q = await quote({
      api: "pmm",
      chain: "base",
      sellTokens: USDC.address,
      buyTokens: WETH.address,
      sellAmounts: 1_000_000_000n, // 1000 USDC it does not have
      takerAddress: contractTaker,
      receiverAddress: contractTaker,
      originAddress: TAKER,
      gasless: false,
      skipValidation: true,
    });
    expect(q.status).toBe("SIG_SUCCESS");
    expect(q.taker.toLowerCase()).toBe(contractTaker.toLowerCase());
    // Needed for full-close dust patching: a word index into the calldata.
    expect(typeof q.partialFillOffset).toBe("number");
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
