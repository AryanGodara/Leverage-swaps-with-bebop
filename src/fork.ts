/**
 * Anvil lifecycle, driven from the UI.
 *
 * The only genuinely stateful thing in the app: a child process. Everything else is
 * resolved per request from a NetworkId.
 *
 * A pidfile survives server restarts (`bun --watch` reloads on every edit), so a reload
 * doesn't orphan an anvil we can no longer stop. The block is pinned on first start and
 * reused: without pinning, restarting re-forks at the latest upstream block while loading
 * saved state on top, and Morpho's adaptive IRM underflows on the resulting inconsistency.
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAINS, MORPHO, env } from "./config";
import { clientFor, factoryFor, FORK_RPC } from "./chain";
import { PositionFactoryAbi, PositionFactoryBytecode } from "./abis.generated";

const root = (f: string) => new URL(`../${f}`, import.meta.url).pathname;
const PID_FILE = root(".anvil.pid");
const BLOCK_FILE = root(".anvil-block");
const STATE_FILE = root(".anvil-state.json");
const FACTORY_FILE = root(".factory.local");

/** anvil dev account #0. Fork only — it is a publicly known key. */
const DEPLOYER = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const BEBOP_ROUTER = "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A" as Address;
const BEBOP_SETTLEMENT = "0xbbbbbBB520d69a9775E85b458C58c648259FAD5F" as Address;

let child: Bun.Subprocess | null = null;

const readPid = () => {
  try {
    const pid = Number(readFileSync(PID_FILE, "utf8").trim());
    process.kill(pid, 0); // throws if the process is gone
    return pid;
  } catch {
    return null;
  }
};

async function reachable() {
  try {
    return (await clientFor("fork").getChainId()) === CHAINS[env.chain].id;
  } catch {
    return false;
  }
}

export async function forkStatus() {
  const up = await reachable();
  let blockNumber: string | null = null;
  if (up) blockNumber = (await clientFor("fork").getBlockNumber()).toString();
  return {
    running: up,
    pid: readPid(),
    blockNumber,
    pinnedBlock: existsSync(BLOCK_FILE) ? readFileSync(BLOCK_FILE, "utf8").trim() : null,
    factory: up ? factoryFor("fork") : null,
    rpcUrl: FORK_RPC,
  };
}

export async function startFork() {
  if (await reachable()) return { ...(await forkStatus()), alreadyRunning: true };

  // Pin on first start so state and chain stay consistent across restarts.
  if (!existsSync(BLOCK_FILE)) {
    const block = await clientFor("mainnet").getBlockNumber();
    writeFileSync(BLOCK_FILE, `${block}\n`);
  }
  const pinned = readFileSync(BLOCK_FILE, "utf8").trim();

  child = Bun.spawn(
    [
      "anvil",
      "--fork-url", env.rpcUrl,
      "--chain-id", String(CHAINS[env.chain].id),
      "--fork-block-number", pinned,
      "--state", STATE_FILE,
      "--host", "127.0.0.1",
      "--silent",
    ],
    { stdout: "ignore", stderr: "pipe", stdin: "ignore" },
  );
  writeFileSync(PID_FILE, `${child.pid}\n`);

  for (let i = 0; i < 120; i++) {
    if (await reachable()) {
      await ensureFactory();
      return { ...(await forkStatus()), alreadyRunning: false };
    }
    if (child.exitCode !== null) {
      const err = await new Response(child.stderr as ReadableStream).text();
      throw new Error(`anvil exited immediately: ${err.slice(0, 300) || "no output"}`);
    }
    await Bun.sleep(500);
  }
  await stopFork();
  throw new Error("anvil did not become reachable within 60s");
}

/**
 * SIGINT, not SIGKILL: anvil dumps --state on a graceful shutdown, so positions and
 * balances survive the next start.
 */
export async function stopFork() {
  const pid = child?.pid ?? readPid();
  if (!pid && (await reachable())) {
    // Someone started anvil outside the app (make anvil). We have no pid to signal, and
    // guessing one would be worse than saying so.
    throw new Error("a fork is running but this server did not start it — stop it in its own terminal (Ctrl-C)");
  }
  if (pid) {
    try {
      process.kill(pid, "SIGINT");
    } catch {
      /* already gone */
    }
  }
  child = null;
  for (let i = 0; i < 30; i++) {
    if (!(await reachable())) break;
    await Bun.sleep(200);
  }
  try {
    unlinkSync(PID_FILE);
  } catch {
    /* nothing to clean */
  }
  return forkStatus();
}

/** Wipe fork state so the next start re-pins to the current block. */
export async function resetFork() {
  await stopFork();
  for (const f of [STATE_FILE, BLOCK_FILE, FACTORY_FILE]) {
    try {
      unlinkSync(f);
    } catch {
      /* not present */
    }
  }
  return forkStatus();
}

/**
 * Deploy the factory to the fork if it isn't there. Checked by bytecode, not by the file:
 * .factory.local can outlive a `fork-reset` and point at an address with no code.
 */
export async function ensureFactory(): Promise<Address> {
  const existing = factoryFor("fork");
  if (existing) {
    const code = await clientFor("fork").getCode({ address: existing });
    if (code && code !== "0x") return existing;
  }

  const account = privateKeyToAccount(DEPLOYER);
  const wallet = createWalletClient({ account, chain: CHAINS[env.chain], transport: http(FORK_RPC) });
  const hash = await wallet.deployContract({
    abi: PositionFactoryAbi,
    bytecode: PositionFactoryBytecode as Hex,
    args: [MORPHO.base.morpho, BEBOP_ROUTER, BEBOP_SETTLEMENT],
  });
  const { contractAddress } = await clientFor("fork").waitForTransactionReceipt({ hash });
  if (!contractAddress) throw new Error("fork factory deployment produced no address");
  writeFileSync(FACTORY_FILE, `${contractAddress}\n`);
  return contractAddress;
}
