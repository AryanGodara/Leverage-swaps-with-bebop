/**
 * Send USDC (and a little ETH for gas) to an address on the local fork, so Approve and
 * Open can actually run from a browser wallet.
 *
 * Run: make fund TO=0xYourWallet [AMOUNT=5000]
 */
import { createPublicClient, http, parseUnits, formatUnits, erc20Abi, isAddress, type Address, type Hex } from "viem";
import { base } from "viem/chains";
import { TOKENS } from "../src/config";

const ANVIL = "http://127.0.0.1:8545";
/** Aave's aUSDC on Base holds ~21M USDC. Deliberately not Morpho: never perturb the
 *  protocol under test just to fund a wallet. */
const WHALE = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB" as Address;

const to = process.argv[2] as Address | undefined;
const amount = process.argv[3] ?? "5000";

if (!to || !isAddress(to)) {
  console.error("\n  usage: make fund TO=0xYourWallet [AMOUNT=5000]\n");
  process.exit(1);
}

const pub = createPublicClient({ chain: base, transport: http(ANVIL) });
const rpc = (method: string, params: unknown[]) => pub.request({ method, params } as never);

const chainId = await pub.getChainId().catch(() => {
  console.error(`\n  no anvil at ${ANVIL}. Start it with: make anvil\n`);
  process.exit(1);
});
if (chainId !== 8453) {
  console.error(`\n  anvil reports chainId ${chainId}, expected 8453\n`);
  process.exit(1);
}

const usdc = TOKENS.base.USDC;
const value = parseUnits(amount, usdc.decimals);

// Gas money for the recipient, then the ERC20 from a real holder (setBalance only mints ETH).
await rpc("anvil_setBalance", [to, "0x8ac7230489e80000"]); // 10 ETH
await rpc("anvil_impersonateAccount", [WHALE]);
await rpc("anvil_setBalance", [WHALE, "0xde0b6b3a7640000"]);
const hash = (await rpc("eth_sendTransaction", [
  {
    from: WHALE,
    to: usdc.address,
    data: `0xa9059cbb${to.slice(2).padStart(64, "0")}${value.toString(16).padStart(64, "0")}`,
  },
])) as Hex;
await pub.waitForTransactionReceipt({ hash });
await rpc("anvil_stopImpersonatingAccount", [WHALE]);

const [bal, eth] = await Promise.all([
  pub.readContract({ address: usdc.address, abi: erc20Abi, functionName: "balanceOf", args: [to] }),
  pub.getBalance({ address: to }),
]);

console.log(`funded ${to}`);
console.log(`  USDC ${formatUnits(bal, usdc.decimals)}`);
console.log(`  ETH  ${formatUnits(eth, 18)}`);
