/**
 * Local-fork faucet. One implementation behind two entry points (CLI + HTTP), same as
 * deploy.ts — "fund from the terminal" and "fund from a button" are the same operation.
 *
 * ETH is funded with anvil_setBalance, USDC with a real transfer, and the asymmetry is
 * deliberate:
 *
 *   On a forked chain, anvil silently drops native transfers into its OWN dev accounts
 *   (0xf39F…, 0x3C44…, …). The transaction succeeds, the sender is debited, the recipient
 *   is never credited. Arbitrary addresses are unaffected. Since the anvil #0 key is
 *   exactly what you import into MetaMask for testing, a transfer-based ETH faucet
 *   appears to work and silently does nothing. setBalance works on every address.
 *
 *   There is no upside to a transfer for ETH anyway: MetaMask reads the native balance
 *   from its own indexer on recognised chains, so it will not see either method on a fork.
 *   ERC-20s go through balanceOf and do show up, so USDC stays a real transfer.
 */
import { formatUnits, parseEther, parseUnits, encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { TOKENS } from "./config";
import { clientFor, type NetworkId } from "./chain";

// The faucet only ever touches the fork; mainnet has no faucet by construction.
const fork = () => clientFor("fork");

/** Aave's aUSDC on Base, ~21M USDC. Deliberately not Morpho: never drain the protocol
 *  under test just to fund a wallet. */
const USDC_SOURCE = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB" as Address;

export class FaucetDisabled extends Error {
  constructor() {
    super("the local fork is not running — start it from the network switch");
    this.name = "FaucetDisabled";
  }
}

const rpc = (method: string, params: unknown[]) => fork().request({ method, params } as never);

async function mined(hash: Hex, label: string) {
  const r = await fork().waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} reverted`);
  return hash;
}

export type FaucetResult = {
  address: Address;
  eth: string;
  usdc: string;
  txs: { eth?: Hex; usdc?: Hex };
};

/**
 * Top the address up to the requested balances. Idempotent-ish: only sends what's missing,
 * so clicking twice doesn't pile on.
 */
export async function fund(to: Address, usdc = "25000", eth = "10"): Promise<FaucetResult> {
  // anvil-only RPC methods; if the fork isn't up this fails fast with a clear message.
  await fork().getChainId().catch(() => {
    throw new FaucetDisabled();
  });

  const token = TOKENS.base.USDC;
  const wantEth = parseEther(eth);
  const wantUsdc = parseUnits(usdc, token.decimals);
  const txs: FaucetResult["txs"] = {};

  // Top up to `eth` rather than adding to it, since setBalance sets an absolute value.
  const haveEth = await fork().getBalance({ address: to });
  if (haveEth < wantEth) await rpc("anvil_setBalance", [to, `0x${wantEth.toString(16)}`]);

  const haveUsdc = await fork().readContract({
    address: token.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [to],
  });
  if (haveUsdc < wantUsdc) {
    await rpc("anvil_impersonateAccount", [USDC_SOURCE]);
    // The holder is a contract with no ETH; give it gas money before it can send.
    await rpc("anvil_setBalance", [USDC_SOURCE, "0xde0b6b3a7640000"]);
    txs.usdc = await mined(
      (await rpc("eth_sendTransaction", [
        {
          from: USDC_SOURCE,
          to: token.address,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: "transfer",
            args: [to, wantUsdc - haveUsdc],
          }),
        },
      ])) as Hex,
      "usdc transfer",
    );
    await rpc("anvil_stopImpersonatingAccount", [USDC_SOURCE]);
  }

  return { address: to, ...(await balances("fork", to)), txs };
}

/**
 * Balances straight off the RPC we control. Worth surfacing in the UI because MetaMask
 * reads the NATIVE balance from its own indexer on recognised chains like Base 8453, so
 * it reports 0 ETH on a fork no matter what the chain actually holds. ERC-20s use
 * balanceOf via eth_call and do show up.
 */
export async function balances(net: NetworkId, address: Address) {
  const token = TOKENS.base.USDC;
  const c = clientFor(net);
  const [wei, units] = await Promise.all([
    c.getBalance({ address }),
    c.readContract({ address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
  ]);
  return { eth: formatUnits(wei, 18), usdc: formatUnits(units, token.decimals) };
}
