/**
 * Drives the HTTP API exactly as the browser does, then signs with PRIVATE_KEY from .env.
 *
 * This is the counterpart to e2e-open.ts: that script builds the Action itself and calls
 * the Bebop client directly, so it never exercises the server. This one only ever POSTs
 * /api/quote and broadcasts the calldata the server hands back — the same path Rabby
 * takes — which is what catches server-side bugs like a non-checksummed origin_address.
 *
 * Sends the owner address LOWERCASED on purpose, because that is what wallets return
 * from eth_accounts and it is exactly what broke in the browser.
 *
 * Run: make e2e-ui [MARKET=WETH/USDC] [EQUITY=2500] [LEVERAGE=3]
 */
import { createWalletClient, createPublicClient, http, formatUnits, erc20Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

const API = process.env.API_URL ?? "http://localhost:3000";
const ANVIL = "http://127.0.0.1:8545";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;

const market = process.env.MARKET ?? "WETH/USDC";
const equity = process.env.EQUITY ?? "2500";
const leverage = Number(process.env.LEVERAGE ?? 3);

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
const transport = http(ANVIL);
const pub = createPublicClient({ chain: base, transport });
const wallet = createWalletClient({ account, chain: base, transport });

await pub.getChainId().catch(() => die(`no anvil at ${ANVIL} — run 'make anvil'`));

// Lowercased, like a wallet would.
const owner = account.address.toLowerCase() as Address;
console.log(`owner       ${owner}  (lowercased, as a wallet returns it)`);
console.log(`order       ${equity} USDC @ ${leverage}x on ${market}\n`);

// ---------------------------------------------------------------- 1. quote via the API

const res = await fetch(`${API}/api/quote`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ network: "fork", market, api: "pmm", equity, leverage, maxSlippage: 0.5, minHealthFactor: 1.05, owner }),
});
const q = (await res.json()) as any;
if (!res.ok) die(`POST /api/quote -> ${res.status}: ${q.error}`);

console.log(`position    ${q.position.address}`);
console.log(`quote       ${q.swap.quoteId}  expires in ${q.swap.expiresInSeconds}s`);
console.log(`swap        ${q.swap.sell} ${q.market.loanSymbol} -> ${q.swap.minOut} ${q.market.collateralSymbol}`);
console.log(`health      ${q.health.preHf ?? "—"} -> ${q.health.postHf}  (min ${q.health.minHf})`);

if (q.health.postHf < q.health.minHf) {
  die(`post-open HF ${q.health.postHf} is below the ${q.health.minHf} floor; the contract would revert`);
}

// ---------------------------------------------------------------- 2. send what it gave us

async function sendTx(tx: { to: Address; data: Hex; gas?: Hex }, label: string) {
  // Same gas fields the browser forwards; estimation under-shoots nested flash calls.
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, ...(tx.gas ? { gas: BigInt(tx.gas) } : {}) });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") die(`${label} reverted — trace: cast run ${hash} --rpc-url ${ANVIL}`);
  console.log(`  ${label} ok  gas ${r.gasUsed}`);
  return hash;
}

console.log("\nexecuting...");
if (q.tx.approve) await sendTx(q.tx.approve, "approve");
await sendTx(q.tx.execute, "open");

// ---------------------------------------------------------------- 3. read back via the API

const pos = (await (await fetch(`${API}/api/positions?owner=${owner}&network=fork`)).json()) as any;
if (!pos.positions?.length) die("open succeeded but /api/positions returned nothing");

console.log("\npositions (as the UI table sees them)");
for (const p of pos.positions) {
  console.log(
    `  ${p.market} #${p.index}  ${p.collateral} ${p.collateralSymbol}` +
      `  debt ${p.debt.toFixed(2)} ${p.loanSymbol}` +
      `  ${p.leverage?.toFixed(2)}x  HF ${p.healthFactor.toFixed(3)}  liq ${p.liquidationPrice.toFixed(0)}`,
  );
}

const expectedHf = (leverage * q.market.lltv) / (leverage - 1);
const hit = pos.positions.find((p: any) => p.market === market);
const ok = hit && Math.abs(hit.healthFactor - expectedHf) / expectedHf < 0.02;
console.log(
  ok
    ? `\nOK — full UI path works (expected HF ${expectedHf.toFixed(4)})`
    : `\nFAIL — HF ${hit?.healthFactor} != expected ${expectedHf.toFixed(4)}`,
);

const bal = await pub.readContract({
  address: USDC,
  abi: erc20Abi,
  functionName: "balanceOf",
  args: [account.address],
});
console.log(`wallet USDC left ${formatUnits(bal, 6)}`);
process.exit(ok ? 0 : 1);
