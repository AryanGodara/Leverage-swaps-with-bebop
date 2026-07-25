/**
 * API + static UI on one port.
 *
 * The browser never talks to Bebop directly: the API key must stay server-side, and every
 * quote has to pass through the 1 RPS gate in bebop.ts. The frontend therefore needs no
 * web3 library — it asks here for a quote and gets back ready-to-send calldata, then uses
 * window.ethereum only to sign and broadcast.
 */
import { parseUnits, formatUnits, isAddress, getAddress, encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { env, CHAINS, MORPHO, MORPHO_MARKETS, tokenAt, type MarketName } from "./config";
import { quote, chains, secondsToExpiry, BebopError, type BebopApi, type BebopQuote } from "./bebop";
import {
  getMarketState,
  getOraclePrice,
  getPosition,
  getRates,
  listPositions,
  liquidationPrice,
  formatPrice,
  factoryAbi,
  marketId,
  ORACLE_PRICE_SCALE,
  WAD,
} from "./morpho";
import { clientFor, factoryFor, isFork, isNetworkId, deploymentRecord, rpcUrlFor, type NetworkId } from "./chain";
import { fund, balances, FaucetDisabled } from "./faucet";
import { startFork, stopFork, resetFork, forkStatus } from "./fork";
import { PositionFactoryAbi } from "./abis.generated";

/**
 * Bebop's on-chain venues. RFQ tx.to is BebopSettlement (selector 0x4dcebcba swapSingle);
 * the router exists for other flows. Both are allow-listed in the deployed factory.
 */
const VENUES = {
  pmm: {
    router: "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A",
    settlement: "0xbbbbbBB520d69a9775E85b458C58c648259FAD5F",
  },
  jam: {
    router: "0xbeb0b0623f66bE8cE162EbDfA2ec543A522F4ea6",
    settlement: "0xbeb0b0623f66bE8cE162EbDfA2ec543A522F4ea6",
  },
} as const satisfies Record<BebopApi, { router: Address; settlement: Address }>;

/**
 * EIP-3085 descriptor for wallet_addEthereumChain / wallet_switchEthereumChain.
 *
 * Both networks share chain id 8453 — that is required, since the Bebop maker signs over
 * chainId and a custom id would fail signature recovery. They differ only in the RPC the
 * wallet should be pointed at, which is what the UI has to get right when you switch.
 */
function walletChainParams(net: NetworkId) {
  const chainId = CHAINS[env.chain].id;
  return {
    chainId: `0x${chainId.toString(16)}`,
    chainName: isFork(net) ? `${CHAINS[env.chain].name} (local fork)` : CHAINS[env.chain].name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    // Never env.rpcUrl off the fork: it carries our API key and must not reach the browser.
    rpcUrls: [isFork(net) ? rpcUrlFor("fork") : "https://mainnet.base.org"],
    blockExplorerUrls: isFork(net) ? [] : ["https://basescan.org"],
  };
}

/**
 * Explicit gas fields on every transaction we hand the wallet.
 *
 * MetaMask prices transactions on recognised chains with its own gas API, which knows
 * real Base and not your fork, so it renders "Network fee: Unavailable" and refuses to
 * proceed. Supplying gas + fees ourselves means it never has to estimate.
 *
 * The limit is a measured constant rather than an estimate: estimating the open would
 * revert before the ERC-20 approval exists, and an over-sized *limit* costs nothing —
 * you are billed for gas used, not gas requested.
 */
const GAS_LIMIT = { approve: 80_000n, execute: 1_200_000n } as const; // measured: 55k / 435k-620k

async function gasFields(net: NetworkId, kind: keyof typeof GAS_LIMIT) {
  const block = await clientFor(net).getBlock();
  const base = block.baseFeePerGas ?? 0n;
  const priority = 1_000_000n; // 0.001 gwei; Base blocks are not contested
  return {
    gas: `0x${GAS_LIMIT[kind].toString(16)}`,
    maxPriorityFeePerGas: `0x${priority.toString(16)}`,
    // 2x base leaves room for a few blocks of increase before the tx goes stale.
    maxFeePerGas: `0x${(base * 2n + priority).toString(16)}`,
  };
}

/** `cast` one-liners so a position can be verified straight off the chain. */
function verifyCommands(net: NetworkId, morpho: Address, id: Hex, position: Address, oracle: Address) {
  const rpc = isFork(net) ? rpcUrlFor("fork") : "$RPC_URL";
  const at = (sig: string, target: Address, args = "") => `cast call ${target} "${sig}" ${args}--rpc-url ${rpc}`;
  return [
    { label: "position (supplyShares, borrowShares, collateral)",
      cmd: at("position(bytes32,address)(uint256,uint128,uint128)", morpho, `${id} ${position} `) },
    { label: "market totals (supply, supplyShares, borrow, borrowShares, lastUpdate, fee)",
      cmd: at("market(bytes32)(uint128,uint128,uint128,uint128,uint128,uint128)", morpho, `${id} `) },
    { label: "market params from the id (proves the id is this market)",
      cmd: at("idToMarketParams(bytes32)(address,address,address,address,uint256)", morpho, `${id} `) },
    { label: "oracle price, collateral in loan units scaled 1e36",
      cmd: at("price()(uint256)", oracle) },
    { label: "who owns this position clone",
      cmd: at("owner()(address)", position) },
  ];
}

type QuoteBody = {
  network?: NetworkId;
  mode?: "open" | "close" | "deleverage";
  market: MarketName;
  api: BebopApi;
  /** open: human units of the loan (debt) token — the user's own capital. */
  equity: string;
  leverage: number;
  /** close/deleverage: share of the position (or of the debt) to unwind, 0 < f <= 1. */
  fraction?: number;
  maxSlippage: number;
  owner: Address;
  index?: number;
  minHealthFactor?: number;
};

/** Resolve the caller's position address and everything both modes need to read. */
async function context(b: QuoteBody) {
  const net: NetworkId = isNetworkId(b.network) ? b.network : "mainnet";
  const params = MORPHO_MARKETS[b.market];
  if (!params) throw new Error(`unknown market "${b.market}"`);
  if (!isAddress(b.owner)) throw new Error("connect a wallet first");

  // Wallets return accounts lowercased from eth_accounts, and Bebop rejects a non-EIP-55
  // origin_address with `InvalidApiRequest: Origin address not checksummed`.
  const owner = getAddress(b.owner);

  // Check liveness before any read: otherwise a stopped fork surfaces as a wall of viem
  // connection detail instead of the one fact that matters.
  if (isFork(net) && !(await forkStatus()).running) {
    throw new Error("the local fork is not running — switch to Fork in the header to start it");
  }

  const factory = factoryFor(net);
  if (!factory) {
    throw new Error(
      isFork(net)
        ? "no PositionFactory on the fork — restart the fork from the network switch"
        : "no PositionFactory on Base — run `make deploy CONFIRM=yes`",
    );
  }

  const index = BigInt(b.index ?? 0);
  // The maker signs over taker_address, so the position address must be known first.
  const position = await clientFor(net).readContract({
    address: factory,
    abi: factoryAbi,
    functionName: "positionOf",
    args: [owner, index],
  });

  const [price, state, existing] = await Promise.all([
    getOraclePrice(net, params),
    getMarketState(net, params),
    getPosition(net, params, position),
  ]);

  return {
    net,
    params,
    owner,
    factory,
    index,
    position,
    price,
    state,
    existing,
    rates: await getRates(net, params, state),
    collateral: tokenAt(params.collateralToken),
    loan: tokenAt(params.loanToken),
    lltv: Number(params.lltv) / 1e18,
  };
}
type Ctx = Awaited<ReturnType<typeof context>>;

/** Market block of the response. Identical for every mode. */
function marketBlock(c: Ctx, name: string) {
  return {
    name,
    lltv: c.lltv,
    collateralSymbol: c.collateral.symbol,
    loanSymbol: c.loan.symbol,
    oraclePrice: formatPrice(c.price, c.collateral.decimals, c.loan.decimals),
    liquidity: Number(formatUnits(c.state.liquidity, c.loan.decimals)),
    utilization: c.state.utilization,
    borrowApy: c.rates.borrowApy,
    supplyApy: c.rates.supplyApy,
    maxLeverage: 1 / (1 - c.lltv),
  };
}

/** Swap block of the response, from a Bebop quote. `sellDec`/`buyDec` follow direction. */
function swapBlock(q: BebopQuote, sellAmount: bigint, buyToken: Address, sellDec: number, buyDec: number) {
  const leg = q.buyTokens[buyToken] ?? Object.values(q.buyTokens)[0];
  if (!leg) throw new Error("quote returned no buy leg");
  if (!q.tx) throw new Error("quote returned no tx — gasless=false was not honoured");

  const expected = BigInt(leg.amount);
  const minOut = BigInt(leg.minimumAmount ?? leg.amount);
  const sell = Number(formatUnits(sellAmount, sellDec));
  const out = Number(formatUnits(minOut, buyDec));

  return {
    minOut,
    expected,
    tx: q.tx,
    block: {
      sell,
      expected: Number(formatUnits(expected, buyDec)),
      minOut: out,
      /** RFQ is firm: expected == minOut, so this is 0. JAM leaves real slippage room. */
      slippageRoom: expected === 0n ? 0 : Number(((expected - minOut) * 10_000n) / expected) / 100,
      executionPrice: out === 0 ? 0 : sell / out,
      priceImpact: q.priceImpact,
      quoteId: q.quoteId,
      expiry: q.expiry,
      expiresInSeconds: secondsToExpiry(q),
      venue: q.tx.to,
      approvalTarget: q.approvalTarget,
      warnings: q.warnings,
    },
  };
}

/** Reject calldata aimed anywhere the deployed factory would refuse. */
function assertVenue(q: BebopQuote, api: BebopApi) {
  const venue = VENUES[api];
  const to = q.tx!.to.toLowerCase();
  if (to !== venue.router.toLowerCase() && to !== venue.settlement.toLowerCase()) {
    throw new Error(`Bebop returned an unrecognised venue ${q.tx!.to}; the factory would reject it`);
  }
}

/**
 * Unwind an existing position. One function covers both directions because on-chain they
 * are the same REDUCE action, differing only in how much collateral comes out:
 *
 *   close f       repay f of the debt, withdraw f of the collateral. Leverage is
 *                 unchanged (both sides of HF scale together) and f of your equity is
 *                 returned. f = 1 closes out entirely, using shares so the debt clears
 *                 exactly.
 *   deleverage f  repay f of the debt, withdraw only enough collateral to fund it.
 *                 Equity stays in, leverage falls, health rises.
 */
async function priceClose(b: QuoteBody) {
  const c = await context(b);
  const { params, existing, price, collateral, loan } = c;
  const f = b.fraction ?? 1;
  if (!(f > 0 && f <= 1)) throw new Error("fraction must be between 0 and 1");
  if (existing.borrowAssets === 0n && existing.collateral === 0n) throw new Error("no position to close");

  const scaled = BigInt(Math.round(f * 1e6));
  const full = b.mode === "close" && f >= 0.999;

  // repay(shares) clears the debt exactly but rounds the ASSET cost up by ~1 wei, so a
  // full close must flash slightly more than the debt reads.
  const repayShares = full ? existing.borrowShares : 0n;
  const repayAssets = full ? 0n : (existing.borrowAssets * scaled) / 1_000_000n;
  const flash = full ? existing.borrowAssets + 10n : repayAssets;
  if (flash === 0n) throw new Error("nothing to repay");
  if (flash > c.state.liquidity) {
    throw new Error(`market has only ${formatUnits(c.state.liquidity, loan.decimals)} ${loan.symbol} free`);
  }

  // How much collateral to pull and sell.
  const withdrawAmount = full
    ? existing.collateral
    : b.mode === "deleverage"
      // Just enough to raise `flash`, plus headroom for slippage so the swap can't fall short.
      ? min(
          existing.collateral,
          (((flash * ORACLE_PRICE_SCALE) / price) * BigInt(Math.round((1 + b.maxSlippage / 100 + 0.01) * 1e6))) /
            1_000_000n,
        )
      : (existing.collateral * scaled) / 1_000_000n;
  if (withdrawAmount === 0n || withdrawAmount > existing.collateral) {
    throw new Error("not enough collateral for that size");
  }

  const q = await quote({
    api: b.api,
    chain: "base",
    sellTokens: params.collateralToken, // selling collateral back into debt token
    buyTokens: params.loanToken,
    sellAmounts: withdrawAmount,
    takerAddress: c.position,
    receiverAddress: c.position,
    originAddress: c.owner,
    gasless: false,
    skipValidation: true,
    slippage: b.maxSlippage,
  });
  assertVenue(q, b.api);
  const s = swapBlock(q, withdrawAmount, params.loanToken, collateral.decimals, loan.decimals);

  // The flash has to be repayable out of the swap proceeds, or the whole tx reverts.
  if (s.minOut < flash) {
    throw new Error(
      `selling ${formatUnits(withdrawAmount, collateral.decimals)} ${collateral.symbol} guarantees only ` +
        `${formatUnits(s.minOut, loan.decimals)} ${loan.symbol}, short of the ${formatUnits(flash, loan.decimals)} needed to repay the flash loan`,
    );
  }

  const newCollateral = existing.collateral - withdrawAmount;
  const newDebt = full ? 0n : existing.borrowAssets - repayAssets;
  const newValue = (newCollateral * price) / ORACLE_PRICE_SCALE;
  const postHf = newDebt === 0n ? null : Number((newValue * params.lltv) / newDebt) / 1e18;
  // Surplus over the flash repayment goes back to the receiver.
  const returned = s.minOut - flash;

  // A full close leaves no debt, so there is no health floor to enforce.
  const minHf = full ? 0n : BigInt(Math.round((b.minHealthFactor ?? 1.05) * 1e18));

  const action = {
    mode: 2, // REDUCE
    market: params,
    deadline: BigInt(q.expiry),
    minHealthFactor: minHf,
    receiver: c.owner,
    equity: 0n,
    flash,
    borrowAmount: 0n,
    repayShares,
    repayAssets,
    withdrawAmount,
    maxSell: withdrawAmount,
    minOut: s.minOut,
  };

  return {
    mode: full ? "close-full" : b.mode,
    position: { address: c.position, index: Number(c.index), deployed: true },
    market: marketBlock(c, b.market),
    swap: s.block,
    health: {
      preHf: existing.borrowAssets === 0n ? null : existing.healthFactor,
      postHf,
      minHf: Number(minHf) / 1e18,
      preCollateral: Number(formatUnits(existing.collateral, collateral.decimals)),
      postCollateral: Number(formatUnits(newCollateral, collateral.decimals)),
      preDebt: Number(formatUnits(existing.borrowAssets, loan.decimals)),
      postDebt: Number(formatUnits(newDebt, loan.decimals)),
      equityAdded: 0,
      exposure: Number(formatUnits(newValue, loan.decimals)),
      postEquity: Number(formatUnits(newValue > newDebt ? newValue - newDebt : 0n, loan.decimals)),
      postLeverage:
        newValue > newDebt && newDebt > 0n
          ? Number((newValue * WAD) / (newValue - newDebt) / 10n ** 14n) / 1e4
          : null,
      /** Debt token paid out to you by this action. */
      returned: Number(formatUnits(returned, loan.decimals)),
      priceDropToLiquidation: postHf && postHf > 0 ? 1 - 1 / postHf : null,
      liquidationPrice: formatPrice(
        liquidationPrice(newCollateral, newDebt, params.lltv),
        collateral.decimals,
        loan.decimals,
      ),
    },
    // Nothing is pulled from the wallet: the position already holds the collateral.
    tx: {
      approve: null,
      execute: {
        to: c.factory,
        data: encodeFunctionData({
          abi: PositionFactoryAbi,
          functionName: "execute",
          args: [c.index, action, { target: q.tx!.to, approvalTarget: q.approvalTarget, data: q.tx!.data }],
        }),
        ...(await gasFields(c.net, "execute")),
      },
    },
  };
}

const min = (a: bigint, x: bigint) => (a < x ? a : x);

async function priceOrder(b: QuoteBody) {
  if (b.mode === "close" || b.mode === "deleverage") return priceClose(b);
  if (!(b.leverage > 1)) throw new Error("leverage must be greater than 1");

  const c = await context(b);
  const { params, owner, factory, index, position, price, state, existing, collateral, loan, lltv } = c;

  const equity = parseUnits(b.equity, loan.decimals);
  const flash = (equity * BigInt(Math.round((b.leverage - 1) * 1e6))) / 1_000_000n;
  const sellAmount = equity + flash;

  const maxLeverage = 1 / (1 - lltv);
  if (b.leverage >= maxLeverage) {
    throw new Error(`${b.leverage}x exceeds the ${maxLeverage.toFixed(2)}x ceiling at lltv ${lltv}`);
  }
  if (flash > state.liquidity) {
    throw new Error(
      `market has ${formatUnits(state.liquidity, loan.decimals)} ${loan.symbol} free, this needs ${formatUnits(flash, loan.decimals)}`,
    );
  }

  const q = await quote({
    api: b.api,
    chain: "base",
    sellTokens: params.loanToken,
    buyTokens: params.collateralToken,
    sellAmounts: sellAmount,
    takerAddress: position,
    receiverAddress: position,
    originAddress: owner, // the real user behind the contract taker
    gasless: false, // firm price, self-executed — the only mode usable in a flashloan
    skipValidation: true, // the position holds nothing at quote time
    slippage: b.maxSlippage,
  });

  const leg = q.buyTokens[params.collateralToken] ?? Object.values(q.buyTokens)[0];
  if (!leg) throw new Error("quote returned no buy leg");
  if (!q.tx) throw new Error("quote returned no tx — gasless=false was not honoured");

  const venue = VENUES[b.api];
  const to = q.tx.to.toLowerCase();
  if (to !== venue.router.toLowerCase() && to !== venue.settlement.toLowerCase()) {
    throw new Error(`Bebop returned an unrecognised venue ${q.tx.to}; the factory would reject it`);
  }

  const expected = BigInt(leg.amount);
  const minOut = BigInt(leg.minimumAmount ?? leg.amount);

  // Worst case: everything below is computed from minOut, not the expected fill.
  const newCollateral = existing.collateral + minOut;
  const newDebt = existing.borrowAssets + flash;
  const newValue = (newCollateral * price) / ORACLE_PRICE_SCALE;
  const postHf = newDebt === 0n ? null : Number((newValue * params.lltv) / newDebt) / 1e18;

  const minHf = BigInt(Math.round((b.minHealthFactor ?? 1.05) * 1e18));

  const action = {
    mode: 0, // OPEN
    market: params,
    deadline: BigInt(q.expiry), // never outlive the quote
    minHealthFactor: minHf,
    receiver: owner,
    equity,
    flash,
    borrowAmount: 0n,
    repayShares: 0n,
    repayAssets: 0n,
    withdrawAmount: 0n,
    maxSell: sellAmount,
    minOut,
  };

  const allowance = await clientFor(c.net).readContract({
    address: params.loanToken,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, position],
  });

  return {
    mode: "open",
    position: { address: position, index: Number(index), deployed: existing.collateral > 0n },
    market: {
      name: b.market,
      lltv,
      collateralSymbol: collateral.symbol,
      loanSymbol: loan.symbol,
      oraclePrice: formatPrice(price, collateral.decimals, loan.decimals),
      liquidity: Number(formatUnits(state.liquidity, loan.decimals)),
      utilization: state.utilization,
      borrowApy: c.rates.borrowApy,
      supplyApy: c.rates.supplyApy,
      maxLeverage,
    },
    swap: {
      sell: Number(formatUnits(sellAmount, loan.decimals)),
      expected: Number(formatUnits(expected, collateral.decimals)),
      minOut: Number(formatUnits(minOut, collateral.decimals)),
      /** RFQ is firm: expected == minOut, so this is 0. JAM leaves real slippage room. */
      slippageRoom: expected === 0n ? 0 : Number(((expected - minOut) * 10_000n) / expected) / 100,
      executionPrice: Number(formatUnits(sellAmount, loan.decimals)) / Number(formatUnits(minOut, collateral.decimals)),
      priceImpact: q.priceImpact,
      quoteId: q.quoteId,
      expiry: q.expiry,
      expiresInSeconds: secondsToExpiry(q),
      venue: q.tx.to,
      approvalTarget: q.approvalTarget,
      warnings: q.warnings,
    },
    health: {
      preHf: existing.borrowAssets === 0n ? null : existing.healthFactor,
      postHf,
      minHf: Number(minHf) / 1e18,
      preCollateral: Number(formatUnits(existing.collateral, collateral.decimals)),
      postCollateral: Number(formatUnits(newCollateral, collateral.decimals)),
      preDebt: Number(formatUnits(existing.borrowAssets, loan.decimals)),
      postDebt: Number(formatUnits(newDebt, loan.decimals)),
      /** What the user puts in on THIS action. */
      equityAdded: Number(b.equity),
      exposure: Number(formatUnits(newValue, loan.decimals)),
      /**
       * Resulting leverage of the whole position, not of this action. Dividing total
       * exposure by only the newly added equity overstates it badly when topping up an
       * existing position, so equity here is exposure - debt.
       */
      postEquity: Number(formatUnits(newValue > newDebt ? newValue - newDebt : 0n, loan.decimals)),
      postLeverage:
        newValue > newDebt ? Number(((newValue * WAD) / (newValue - newDebt)) / 10n ** 14n) / 1e4 : null,
      liquidationPrice: formatPrice(
        liquidationPrice(newCollateral, newDebt, params.lltv),
        collateral.decimals,
        loan.decimals,
      ),
      /** How far the collateral can fall before liquidation. */
      priceDropToLiquidation:
        postHf && postHf > 0 ? 1 - 1 / postHf : null,
    },
    /** Everything the browser needs to send. No web3 library required client-side. */
    tx: {
      approve:
        allowance >= equity
          ? null
          : {
              to: params.loanToken,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [position, equity],
              }),
              ...(await gasFields(c.net, "approve")),
            },
      execute: {
        to: factory,
        data: encodeFunctionData({
          abi: PositionFactoryAbi,
          functionName: "execute",
          args: [index, action, { target: q.tx.to, approvalTarget: q.approvalTarget, data: q.tx.data }],
        }),
        ...(await gasFields(c.net, "execute")),
      },
    },
  };
}

// JSON.stringify destroys both BigInt (throws) and Infinity (becomes null, which makes
// "no debt" indistinguishable from "unknown"). Handle both at the wire boundary only.
const json = (body: unknown, status = 200) =>
  new Response(
    JSON.stringify(
      body,
      (_k, v) =>
        typeof v === "bigint" ? v.toString() : typeof v === "number" && !Number.isFinite(v) ? String(v) : v,
      2,
    ),
    { status, headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );

const fail = (e: unknown) => {
  if (e instanceof BebopError) {
    const hint = env.bebopSourceAuth ? "" : " (no BEBOP_SOURCE_AUTH set — RFQ needs it; try api=jam)";
    return json({ error: e.message + hint, requestId: e.requestId }, 502);
  }
  return json({ error: e instanceof Error ? e.message : String(e) }, 400);
};

const ui = (path: string) => new URL(`../frontend/${path}`, import.meta.url);

const server = Bun.serve({
  port: env.port,
  routes: {
    "/": () => new Response(Bun.file(ui("index.html")), { headers: { "content-type": "text/html; charset=utf-8" } }),
    "/app.js": () =>
      new Response(Bun.file(ui("app.js")), { headers: { "content-type": "text/javascript; charset=utf-8" } }),

    /**
     * Describes BOTH networks in one response, so the UI can render the switch without a
     * round trip per mode. Only the fork's liveness is dynamic.
     */
    "/api/config": async () => {
      const head = async (net: NetworkId) => {
        try {
          return (await clientFor(net).getBlockNumber()).toString();
        } catch {
          return null; // mainnet: RPC down. fork: anvil not running.
        }
      };
      const [mainnetBlock, fork] = await Promise.all([head("mainnet"), forkStatus()]);

      return json({
        chain: env.chain,
        hasApiKey: env.bebopSourceAuth.length > 0,
        bebopSource: env.bebopSource || null,
        morpho: MORPHO[env.chain as keyof typeof MORPHO] ?? null,
        deployment: deploymentRecord(),
        networks: {
          mainnet: {
            id: "mainnet",
            label: "Base mainnet",
            live: mainnetBlock !== null,
            blockNumber: mainnetBlock,
            factory: factoryFor("mainnet"),
            faucet: false, // real money; there is no faucet by construction
            explorer: "https://basescan.org",
            // EIP-3085, passed verbatim to wallet_addEthereumChain. rpcUrls never carries
            // env.rpcUrl here — that's our keyed endpoint and must not reach the browser.
            wallet: walletChainParams("mainnet"),
          },
          fork: {
            id: "fork",
            label: "Local fork",
            live: fork.running,
            blockNumber: fork.blockNumber,
            factory: fork.factory,
            faucet: fork.running,
            explorer: null,
            pinnedBlock: fork.pinnedBlock,
            rpcUrl: fork.rpcUrl,
            wallet: walletChainParams("fork"),
          },
        },
        markets: Object.entries(MORPHO_MARKETS).map(([name, p]) => ({
          name,
          lltv: Number(p.lltv) / 1e18,
          maxLeverage: 1 / (1 - Number(p.lltv) / 1e18),
          collateral: tokenAt(p.collateralToken).symbol,
          loan: tokenAt(p.loanToken).symbol,
        })),
      });
    },

    /** Fork lifecycle. Start deploys the factory too, so one click gets a usable chain. */
    "/api/fork": {
      GET: async () => json(await forkStatus()),
      POST: async (req) => {
        try {
          const { action } = (await req.json()) as { action: "start" | "stop" | "reset" };
          if (action === "start") return json(await startFork());
          if (action === "stop") return json(await stopFork());
          if (action === "reset") return json(await resetFork());
          throw new Error(`unknown action "${action}"`);
        } catch (e) {
          return fail(e);
        }
      },
    },

    "/api/chains": async () => {
      try {
        return json({ pmm: await chains("pmm"), jam: await chains("jam") });
      } catch (e) {
        return fail(e);
      }
    },

    "/api/quote": {
      POST: async (req) => {
        try {
          return json(await priceOrder((await req.json()) as QuoteBody));
        } catch (e) {
          return fail(e);
        }
      },
    },

    /**
     * Fork-truth wallet balances. Worth its own endpoint because MetaMask reads the NATIVE
     * balance from its own indexer on chain 8453 and reports 0 ETH against a fork.
     */
    "/api/balances": async (req) => {
      try {
        const u = new URL(req.url);
        const raw = u.searchParams.get("address");
        const net = u.searchParams.get("network");
        if (!raw || !isAddress(raw)) throw new Error("address query param must be an address");
        if (!isNetworkId(net)) throw new Error("network query param must be mainnet or fork");
        if (isFork(net) && !(await forkStatus()).running) throw new Error("the local fork is not running");
        return json({ address: getAddress(raw), network: net, ...(await balances(net, getAddress(raw))) });
      } catch (e) {
        return fail(e);
      }
    },

    /** Local fork only — guarded in src/faucet.ts, not just hidden in the UI. */
    "/api/faucet": {
      POST: async (req) => {
        try {
          const { address } = (await req.json()) as { address: string };
          if (!isAddress(address)) throw new Error("address must be an address");
          return json(await fund(getAddress(address)));
        } catch (e) {
          if (e instanceof FaucetDisabled) return json({ error: e.message }, 403);
          return fail(e);
        }
      },
    },

    "/api/positions": async (req) => {
      try {
        const u = new URL(req.url);
        const raw = u.searchParams.get("owner");
        const net = u.searchParams.get("network");
        if (!raw || !isAddress(raw)) throw new Error("owner query param must be an address");
        if (!isNetworkId(net)) throw new Error("network query param must be mainnet or fork");
        const owner = getAddress(raw); // wallets hand us lowercase
        const factory = isFork(net) && !(await forkStatus()).running ? null : factoryFor(net);
        if (!factory) return json({ owner, network: net, factory: null, positions: [] });

        const morphoAddress = MORPHO[env.chain as keyof typeof MORPHO]!.morpho;
        const positions = await listPositions(net, factory, owner);
        const enriched = await Promise.all(
          positions.map(async (p) => {
            const params = MORPHO_MARKETS[p.market as MarketName]!;
            const collateral = tokenAt(params.collateralToken);
            const loan = tokenAt(params.loanToken);
            const price = await getOraclePrice(net, params);
            const value = (p.collateral * price) / ORACLE_PRICE_SCALE;
            const equity = value > p.borrowAssets ? value - p.borrowAssets : 0n;
            return {
              index: p.index,
              address: p.address,
              market: p.market,
              collateral: Number(formatUnits(p.collateral, collateral.decimals)),
              collateralSymbol: collateral.symbol,
              debt: Number(formatUnits(p.borrowAssets, loan.decimals)),
              loanSymbol: loan.symbol,
              exposure: Number(formatUnits(value, loan.decimals)),
              equity: Number(formatUnits(equity, loan.decimals)),
              leverage: equity === 0n ? null : Number((value * WAD) / equity) / 1e18,
              healthFactor: p.healthFactor,
              ltv: p.ltv,
              lltv: p.lltv,
              oraclePrice: formatPrice(price, collateral.decimals, loan.decimals),
              liquidationPrice: formatPrice(
                liquidationPrice(p.collateral, p.borrowAssets, params.lltv),
                collateral.decimals,
                loan.decimals,
              ),
              // keccak stays server-side; the browser has no crypto lib and needs none.
              verify: verifyCommands(net, morphoAddress, marketId(params), p.address, params.oracle),
            };
          }),
        );
        return json({ owner, network: net, factory, positions: enriched });
      } catch (e) {
        return fail(e);
      }
    },
  },
  error: (e) => json({ error: e.message }, 500),
});

console.log(
  `bebop-base-infra  http://localhost:${server.port}\n` +
    `  mainnet  factory=${factoryFor("mainnet") ?? "not deployed"}\n` +
    `  fork     started from the UI (${rpcUrlFor("fork")})\n` +
    `  bebop    ${env.bebopSourceAuth ? env.bebopSource || "authed" : "NO KEY"}`,
);
