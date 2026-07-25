/**
 * Deploy PositionFactory to whatever RPC_URL points at.
 *
 * One script for both targets, because "deploy to a fork" and "deploy to mainnet" differ
 * only in which RPC and which key — not in what they do:
 *   make deploy-local   RPC_URL=http://127.0.0.1:8545, writes .factory.local
 *   make deploy CONFIRM=yes                real Base, prints the FACTORY_ADDRESS line
 */
import { createWalletClient, createPublicClient, http, formatEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { PositionFactoryAbi, PositionFactoryBytecode } from "../src/abis.generated";
import { MORPHO, env } from "../src/config";
import { isLocalFork } from "../src/client";

// RFQ settles through BebopSettlement (swapSingle); the router is allow-listed for the
// flows that route through it. Both are immutable in the deployed Position.
const BEBOP_ROUTER = "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A" as Address;
const BEBOP_SETTLEMENT = "0xbbbbbBB520d69a9775E85b458C58c648259FAD5F" as Address;

function die(msg: string): never {
  console.error(`\n  ${msg}\n`);
  process.exit(1);
}

if (!env.privateKey) die("PRIVATE_KEY not set in .env");

const account = privateKeyToAccount(env.privateKey);
const transport = http(env.rpcUrl);
const pub = createPublicClient({ chain: base, transport });
const wallet = createWalletClient({ account, chain: base, transport });

const chainId = await pub.getChainId().catch(() =>
  die(isLocalFork ? `no anvil at ${env.rpcUrl} — run 'make anvil'` : `cannot reach ${env.rpcUrl}`),
);
if (chainId !== 8453) die(`chainId ${chainId}, expected 8453 (Base)`);

const balance = await pub.getBalance({ address: account.address });
console.log(`target      ${isLocalFork ? "LOCAL FORK" : "BASE MAINNET"}`);
console.log(`deployer    ${account.address}  ${formatEther(balance)} ETH`);
if (balance === 0n) die("deployer has no ETH for gas");

const hash = await wallet.deployContract({
  abi: PositionFactoryAbi,
  bytecode: PositionFactoryBytecode as Hex,
  args: [MORPHO.base.morpho, BEBOP_ROUTER, BEBOP_SETTLEMENT],
});
console.log(`tx          ${hash}`);
const { contractAddress, gasUsed } = await pub.waitForTransactionReceipt({ hash });
if (!contractAddress) die("deployment produced no address");

const impl = await pub.readContract({ address: contractAddress, abi: PositionFactoryAbi, functionName: "IMPL" });

console.log(`\nPositionFactory  ${contractAddress}`);
console.log(`Position impl    ${impl}`);
console.log(`gas used         ${gasUsed}`);

if (isLocalFork) {
  // Read per request by the server, so re-forking needs no restart.
  await Bun.write(new URL("../.factory.local", import.meta.url), `${contractAddress}\n`);
  console.log(`\nwrote .factory.local — the server picks it up without a restart`);
} else {
  console.log(`\nAdd this to .env, then restart the server:`);
  console.log(`  FACTORY_ADDRESS=${contractAddress}`);
  console.log(`\nVerify on Basescan:`);
  console.log(`  https://basescan.org/address/${contractAddress}`);
}
