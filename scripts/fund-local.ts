/**
 * CLI entry point for the fork faucet. The logic lives in src/faucet.ts so the button in
 * the UI and this script cannot drift apart.
 *
 * Run: make fund TO=0xYourWallet [AMOUNT=25000]
 */
import { isAddress, getAddress, type Address } from "viem";
import { fund, FaucetDisabled } from "../src/faucet";
import { env } from "../src/config";

const to = process.argv[2];
const amount = process.argv[3] ?? "25000";

if (!to || !isAddress(to)) {
  console.error("\n  usage: make fund TO=0xYourWallet [AMOUNT=25000]\n");
  process.exit(1);
}

try {
  const r = await fund(getAddress(to) as Address, amount);
  console.log(`funded ${r.address}`);
  console.log(`  USDC ${r.usdc}`);
  console.log(`  ETH  ${r.eth}`);
  if (r.txs.eth) console.log(`  eth tx  ${r.txs.eth}`);
  if (r.txs.usdc) console.log(`  usdc tx ${r.txs.usdc}`);
  console.log(
    `\nIf MetaMask still shows 0 ETH: it reads the native balance from its own indexer on` +
      `\nchain 8453, not from your RPC. The app header shows the real fork balance.`,
  );
} catch (e) {
  if (e instanceof FaucetDisabled) {
    console.error(`\n  ${e.message}. RPC_URL is ${env.rpcUrl}; start anvil and use 'make fund'.\n`);
    process.exit(1);
  }
  throw e;
}
