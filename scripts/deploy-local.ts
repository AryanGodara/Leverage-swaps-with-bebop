/**
 * Deploy PositionFactory to the local anvil fork and record the address in .factory.local,
 * which the server reads per request — so a fresh fork needs no env edit and no restart.
 *
 * Run: bun scripts/deploy-local.ts   (or `make deploy-local`)
 */
import { createWalletClient, createPublicClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { PositionFactoryAbi, PositionFactoryBytecode } from "../src/abis.generated";
import { MORPHO } from "../src/config";

const ANVIL = process.env.ANVIL_URL ?? "http://127.0.0.1:8545";
// anvil account #0. Local fork only.
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;

// RFQ settles through BebopSettlement (swapSingle); the router is allow-listed for the
// flows that route through it. Both are immutable in the deployed Position.
const BEBOP_ROUTER = "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A" as Address;
const BEBOP_SETTLEMENT = "0xbbbbbBB520d69a9775E85b458C58c648259FAD5F" as Address;

const transport = http(ANVIL);
const pub = createPublicClient({ chain: base, transport });
const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport });

const chainId = await pub.getChainId().catch(() => {
  console.error(`\n  no anvil at ${ANVIL}. Start it with:\n    make anvil\n`);
  process.exit(1);
});
if (chainId !== 8453) {
  console.error(`\n  anvil reports chainId ${chainId}, expected 8453. Use --chain-id 8453.\n`);
  process.exit(1);
}

const hash = await wallet.deployContract({
  abi: PositionFactoryAbi,
  bytecode: PositionFactoryBytecode as Hex,
  args: [MORPHO.base.morpho, BEBOP_ROUTER, BEBOP_SETTLEMENT],
});
const { contractAddress } = await pub.waitForTransactionReceipt({ hash });
if (!contractAddress) {
  console.error("deployment produced no address");
  process.exit(1);
}

const impl = await pub.readContract({ address: contractAddress, abi: PositionFactoryAbi, functionName: "IMPL" });

await Bun.write(new URL("../.factory.local", import.meta.url), `${contractAddress}\n`);

console.log(`PositionFactory  ${contractAddress}`);
console.log(`Position impl    ${impl}`);
console.log(`block            ${await pub.getBlockNumber()}`);
console.log(`\nwrote .factory.local — the server picks it up without a restart`);
