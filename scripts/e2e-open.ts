/**
 * Layer 3: open a real leveraged position on an anvil fork of Base, using a REAL Bebop
 * quote and real Morpho Blue.
 *
 * Deliberately TypeScript rather than a forge test with a JSON fixture. The maker signs
 * over `taker_address`, so the Position address must exist before the quote is fetched —
 * which a fresh `forge test` fork can't provide, since it deploys the factory in setUp.
 * Driving it from here also keeps the quote inside its ~60s expiry window and exercises
 * the actual client (auth headers + the 1 RPS gate) that production will use.
 *
 * Prereqs:
 *   BEBOP_SOURCE_AUTH in .env   (RFQ /pmm returns 500 without it)
 *   anvil --fork-url $RPC_URL --chain-id 8453
 *
 * Run: bun scripts/e2e-open.ts [--api jam|pmm] [--leverage 3] [--equity 1000]
 */
import {
  createWalletClient,
  createPublicClient,
  http,
  parseUnits,
  formatUnits,
  erc20Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { PositionFactoryAbi, PositionFactoryBytecode } from "../src/abis.generated";
import { MORPHO, MORPHO_MARKETS, tokenAt, env } from "../src/config";
import { factoryFor } from "../src/chain";
import { quote, minOut, secondsToExpiry, type BebopApi } from "../src/bebop";
import { marketId, ORACLE_PRICE_SCALE, morphoAbi, morphoOracleAbi } from "../src/morpho";

/**
 * Bebop's on-chain venues, same on every supported EVM chain except zkSync Era.
 *
 * The Position allow-lists two call targets because RFQ's tx.to varies: ParaSwap receives
 * swapSingle calldata aimed at BebopSettlement, while the docs describe BebopRouter.swap.
 *
 * JAM is listed so the harness can exercise the full pipeline without an API key, but it
 * is NOT the v1 venue: JamSettlement validates the taker via EIP-1271, and our Position
 * deliberately implements no isValidSignature. Expect a revert inside the swap on --api jam.
 */
const VENUES = {
  pmm: {
    router: "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A" as Address,
    settlement: "0xbbbbbBB520d69a9775E85b458C58c648259FAD5F" as Address,
  },
  jam: {
    router: "0xbeb0b0623f66bE8cE162EbDfA2ec543A522F4ea6" as Address, // JamSettlement
    settlement: "0xbeb0b0623f66bE8cE162EbDfA2ec543A522F4ea6" as Address,
  },
} as const;

const ANVIL = "http://127.0.0.1:8545";
// anvil account #0. Only ever used against a local fork.
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const api = arg("api", "pmm") as BebopApi;
const leverage = Number(arg("leverage", "3"));
const equityHuman = arg("equity", "1000");
const marketName = arg("market", "WETH/USDC") as keyof typeof MORPHO_MARKETS;

// A declaration, not a const arrow: TS only narrows through never-returning *declarations*.
function die(msg: string): never {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

/// Aave's aUSDC on Base holds ~21M USDC. Used only to fund the fork, and deliberately not
/// Morpho itself, so we never perturb the protocol under test.
const USDC_WHALE = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB" as Address;

if (api === "pmm" && !env.bebopSourceAuth) {
  die("BEBOP_SOURCE_AUTH is not set — RFQ (/pmm) returns 500. Set it in .env, or pass --api jam.");
}

const account = privateKeyToAccount(KEY);
const transport = http(ANVIL);
const pub = createPublicClient({ chain: base, transport });
const wallet = createWalletClient({ account, chain: base, transport });

const chainId = await pub.getChainId().catch(() => die(`no anvil at ${ANVIL}. Start it with:\n    anvil --fork-url $RPC_URL --chain-id 8453`));
if (chainId !== 8453) die(`anvil reports chainId ${chainId}, expected 8453. Use --chain-id 8453.`);

const params = MORPHO_MARKETS[marketName];
if (!params) die(`unknown market ${marketName}`);
const collateral = tokenAt(params.collateralToken);
const loan = tokenAt(params.loanToken);
const equity = parseUnits(equityHuman, loan.decimals);

console.log(`market      ${marketName}  lltv ${Number(params.lltv) / 1e18}`);
console.log(`equity      ${equityHuman} ${loan.symbol}   leverage ${leverage}x   api ${api}`);

// ---------------------------------------------------------------- 1. deploy factory

// Reuse the factory `make deploy-local` deployed, so positions opened here show up in the
// UI. Its allow-list is the RFQ venue pair, so --api jam still needs its own deployment.
const existing = api === "pmm" ? factoryFor("fork") : null;
let factory: Address;
if (existing && (await pub.getCode({ address: existing }))) {
  factory = existing;
  console.log(`factory     ${factory}  (reusing .factory.local)`);
} else {
  const deployHash = await wallet.deployContract({
    abi: PositionFactoryAbi,
    bytecode: PositionFactoryBytecode as Hex,
    args: [MORPHO.base.morpho, VENUES[api].router, VENUES[api].settlement],
  });
  const receipt = await pub.waitForTransactionReceipt({ hash: deployHash });
  if (!receipt.contractAddress) die("factory deployment produced no address");
  factory = receipt.contractAddress;
  console.log(`factory     ${factory}  (freshly deployed)`);
}

const position = await pub.readContract({
  address: factory,
  abi: PositionFactoryAbi,
  functionName: "positionOf",
  args: [account.address, 0n],
});
console.log(`position    ${position}  (predicted, not yet deployed)`);

// ---------------------------------------------------------------- 2. fund + approve

const rpc = (method: string, params: unknown[]) =>
  pub.request({ method, params } as never) as Promise<unknown>;

const held = () =>
  pub.readContract({ address: params.loanToken, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });

if ((await held()) < equity) {
  // anvil_setBalance only mints native ETH, so top up the ERC20 from a real holder.
  // The holder is a contract with no ETH, so give it gas money first.
  await rpc("anvil_impersonateAccount", [USDC_WHALE]);
  await rpc("anvil_setBalance", [USDC_WHALE, "0xde0b6b3a7640000"]); // 1 ETH
  await pub.waitForTransactionReceipt({
    hash: (await rpc("eth_sendTransaction", [
      {
        from: USDC_WHALE,
        to: params.loanToken,
        data: `0xa9059cbb${account.address.slice(2).padStart(64, "0")}${equity.toString(16).padStart(64, "0")}`,
      },
    ])) as Hex,
  });
  await rpc("anvil_stopImpersonatingAccount", [USDC_WHALE]);
  if ((await held()) < equity) die(`failed to fund ${equityHuman} ${loan.symbol} on the fork`);
  console.log(`funded      ${equityHuman} ${loan.symbol} from ${USDC_WHALE}`);
}

await pub.waitForTransactionReceipt({
  hash: await wallet.writeContract({
    address: params.loanToken,
    abi: erc20Abi,
    functionName: "approve",
    args: [position, equity],
  }),
});
console.log(`approved    ${equityHuman} ${loan.symbol} -> position`);

// ---------------------------------------------------------------- 3. real Bebop quote

const flash = (equity * BigInt(Math.round((leverage - 1) * 1e6))) / 1_000_000n;
const sellAmount = equity + flash;

console.log(`\nquoting     sell ${formatUnits(sellAmount, loan.decimals)} ${loan.symbol} -> ${collateral.symbol}`);
const q = await quote({
  api,
  chain: "base",
  sellTokens: params.loanToken,
  buyTokens: params.collateralToken,
  sellAmounts: sellAmount,
  takerAddress: position, // the maker signs over this; msg.sender must match at execution
  receiverAddress: position,
  originAddress: account.address, // the real user behind the contract taker
  gasless: false, // firm price, no maker last-look, self-executed
  skipValidation: true, // the position holds nothing at quote time
  slippage: 0.5,
});

const expectedOut = minOut(q, params.collateralToken);
console.log(`quote       ${q.quoteId}  expires in ${secondsToExpiry(q)}s`);
console.log(`            minOut ${formatUnits(expectedOut, collateral.decimals)} ${collateral.symbol}`);
console.log(`            tx.to ${q.tx?.to}  approvalTarget ${q.approvalTarget}`);


const tx = q.tx;
if (!tx) die("quote has no tx — gasless=false was not honoured");
const target = tx.to.toLowerCase();
if (target !== VENUES[api].router.toLowerCase() && target !== VENUES[api].settlement.toLowerCase()) {
  die(`tx.to ${tx.to} is not an allow-listed ${api} venue — update VENUES in this script and the factory args`);
}

// ---------------------------------------------------------------- 4. execute

const action = {
  mode: 0, // OPEN
  market: params,
  deadline: BigInt(q.expiry), // never outlive the quote
  minHealthFactor: parseUnits("1.05", 18),
  receiver: account.address,
  equity,
  flash,
  borrowAmount: 0n,
  repayShares: 0n,
  repayAssets: 0n,
  withdrawAmount: 0n,
  maxSell: sellAmount,
  minOut: expectedOut,
};

const swap = { target: tx.to, approvalTarget: q.approvalTarget, data: tx.data };

console.log("\nexecuting...");
const hash = await wallet.writeContract({
  address: factory,
  abi: PositionFactoryAbi,
  functionName: "execute",
  args: [0n, action, swap],
});
const receipt = await pub.waitForTransactionReceipt({ hash });
console.log(`  ${receipt.status}  gas used ${receipt.gasUsed}`);
if (receipt.status !== "success") {
  die(
    `execution reverted. Trace it with:\n    cast run ${hash} --rpc-url ${ANVIL}\n` +
      (api === "jam"
        ? `\n  Expected on --api jam: a JAM quote's calldata embeds one solver's live\n` +
          `  execution route, so it does not replay on a fork (you'll see\n` +
          `  MinimalOutputBalanceViolation inside InteractionsFailed). Use --api pmm:\n` +
          `  an RFQ order is a signed EIP-712 struct settled straight against maker\n` +
          `  balances, which does replay. That needs BEBOP_SOURCE_AUTH in .env.`
        : ""),
  );
}

// ---------------------------------------------------------------- 5. assert state

const id = marketId(params);
const [, borrowShares, coll] = await pub.readContract({
  address: MORPHO.base.morpho,
  abi: morphoAbi,
  functionName: "position",
  args: [id, position],
});
const [, , totalBorrowAssets, totalBorrowShares] = await pub.readContract({
  address: MORPHO.base.morpho,
  abi: morphoAbi,
  functionName: "market",
  args: [id],
});
const price = await pub.readContract({
  address: params.oracle,
  abi: morphoOracleAbi,
  functionName: "price",
});

const debt = (borrowShares * (totalBorrowAssets + 1n) + (totalBorrowShares + 10n ** 6n) - 1n) / (totalBorrowShares + 10n ** 6n);
const collateralValue = (coll * price) / ORACLE_PRICE_SCALE;
const hf = debt === 0n ? Infinity : Number((collateralValue * params.lltv) / debt) / 1e18;

console.log(`\nposition on Morpho`);
console.log(`  collateral  ${formatUnits(coll, collateral.decimals)} ${collateral.symbol}`);
console.log(`  debt        ${formatUnits(debt, loan.decimals)} ${loan.symbol}`);
console.log(`  value       ${formatUnits(collateralValue, loan.decimals)} ${loan.symbol}`);
console.log(`  healthFactor ${hf.toFixed(4)}`);

const expectedHf = (leverage * (Number(params.lltv) / 1e18)) / (leverage - 1);
console.log(`  expected HF  ${expectedHf.toFixed(4)}`);

const ok =
  coll > 0n &&
  debt > 0n &&
  Math.abs(debt - flash > 0n ? Number(debt - flash) : Number(flash - debt)) <= 2 &&
  Math.abs(hf - expectedHf) / expectedHf < 0.02;

console.log(ok ? "\nOK — leveraged open through real Bebop RFQ + Morpho Blue" : "\nFAIL — state does not match expectations");
process.exit(ok ? 0 : 1);
