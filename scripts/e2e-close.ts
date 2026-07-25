/**
 * Unwind path through the HTTP API, the same trip the browser takes.
 *
 * Runs deleverage -> partial close -> full close against whatever position the wallet
 * already holds, asserting the invariant for each:
 *   deleverage  debt falls, collateral barely moves, health rises
 *   close f     both sides scale by f, so the health factor is UNCHANGED
 *   close 1     no debt, no collateral, equity returned
 *
 * Needs `make dev-fork` running and an open position (make e2e-ui).
 * Run: make e2e-close
 */
import { createWalletClient, createPublicClient, http, formatUnits, erc20Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

const API = process.env.API_URL ?? "http://localhost:3000";
const ANVIL = "http://127.0.0.1:8545";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const MARKET = process.env.MARKET ?? "WETH/USDC";

function die(msg: string): never {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

/**
 * anvil dev account #0. Hardcoded rather than read from .env on purpose: these scripts
 * only ever touch the fork, and a real key in .env must never be spendable by a test.
 */
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;

const account = privateKeyToAccount(KEY);
const pub = createPublicClient({ chain: base, transport: http(ANVIL) });
const wallet = createWalletClient({ account, chain: base, transport: http(ANVIL) });
const owner = account.address.toLowerCase();

const usdcOf = () =>
  pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
const position = async () => {
  const r = (await (await fetch(`${API}/api/positions?owner=${owner}&network=fork`)).json()) as any;
  return r.positions?.find((p: any) => p.market === MARKET) ?? null;
};

const start = await position();
if (!start) die(`no ${MARKET} position to unwind — run 'make e2e-ui' first`);
console.log(
  `start       coll ${start.collateral.toFixed(6)}  debt ${start.debt.toFixed(2)}  ` +
    `HF ${start.healthFactor.toFixed(4)}  ${start.leverage.toFixed(2)}x\n`,
);

let failures = 0;
const check = (ok: boolean, what: string) => {
  if (!ok) failures++;
  console.log(`              ${ok ? "ok  " : "FAIL"} ${what}`);
};

for (const [mode, fraction] of [
  ["deleverage", 0.3],
  ["close", 0.5],
  ["close", 1],
] as const) {
  const before = await position();
  if (!before) die("position vanished mid-run");

  const res = await fetch(`${API}/api/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ network: "fork", mode, fraction, market: MARKET, api: "pmm", owner, maxSlippage: 0.5, equity: "0", leverage: 0 }),
  });
  const q = (await res.json()) as any;
  if (!res.ok) die(`${mode} ${fraction}: ${q.error}`);

  const usdcBefore = await usdcOf();
  // Forward the server's gas fields. Letting viem estimate under-shoots the nested
  // flash-loan calls (63/64 rule) and the inner swap runs out of gas.
  const hash = await wallet.sendTransaction({ to: q.tx.execute.to, data: q.tx.execute.data, gas: BigInt(q.tx.execute.gas) });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") die(`${mode} reverted — cast run ${hash} --rpc-url ${ANVIL}`);
  const paid = Number(formatUnits((await usdcOf()) - usdcBefore, 6));

  const after = await position();
  console.log(
    `${q.mode.padEnd(11)} gas ${String(receipt.gasUsed).padStart(7)}  +${paid.toFixed(2)} USDC  ` +
      (after
        ? `coll ${after.collateral.toFixed(6)} debt ${after.debt.toFixed(2)} HF ${after.healthFactor.toFixed(4)} ${after.leverage.toFixed(2)}x`
        : "position fully closed"),
  );

  if (mode === "deleverage") {
    check(after!.debt < before.debt * 0.75, "debt fell by roughly the requested share");
    check(after!.healthFactor > before.healthFactor, "health rose");
    check(after!.leverage < before.leverage, "leverage fell");
  } else if (fraction === 0.5) {
    // Both sides of HF = collateral*price*lltv/debt scale by f, so it cancels exactly.
    check(Math.abs(after!.healthFactor - before.healthFactor) / before.healthFactor < 0.001, "health factor unchanged");
    check(Math.abs(after!.collateral - before.collateral / 2) / before.collateral < 0.01, "collateral halved");
    check(paid > 0, "equity share returned");
  } else {
    check(after === null, "position gone");
    check(paid > 0, "remaining equity returned");
  }
}

console.log(failures === 0 ? "\nOK — unwind path works" : `\nFAIL — ${failures} assertion(s)`);
process.exit(failures === 0 ? 0 : 1);
