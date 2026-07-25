/**
 * Preview server. GET / serves the order form, POST /api/quote prices it against
 * Morpho Blue + Bebop. Nothing here signs or broadcasts — read-only until we have
 * contracts. Aave stays in src/aave.ts for comparison but is not on this path.
 */
import { parseUnits, formatUnits, isAddress, type Address } from "viem";
import { env, MORPHO, MORPHO_MARKETS, tokenAt, type MarketName } from "./config";
import { quote, chains, minOut, secondsToExpiry, BebopError, type BebopApi } from "./bebop";
import { getMarketState, getOraclePrice, getPosition, formatPrice, ORACLE_PRICE_SCALE } from "./morpho";
import { projectLeverage } from "./leverage";

type Order = {
  market: MarketName;
  type: "spot" | "leverage";
  api: BebopApi;
  /** Human units of the market's collateral token. This is your own capital. */
  equity: string;
  leverage: number;
  maxSlippage: number;
  taker: Address;
};

async function priceOrder(o: Order) {
  const params = MORPHO_MARKETS[o.market];
  if (!params) throw new Error(`unknown market "${o.market}"`);
  if (!isAddress(o.taker)) throw new Error("taker must be an address");
  if (o.type === "leverage" && !(o.leverage > 1)) throw new Error("leverage must be > 1 (use type=spot for 1x)");

  const collateral = tokenAt(params.collateralToken);
  const loan = tokenAt(params.loanToken);
  const lltv = Number(params.lltv) / 1e18;

  const [price, state, position] = await Promise.all([
    getOraclePrice(params),
    getMarketState(params),
    getPosition(params, o.taker),
  ]);

  const equity = parseUnits(o.equity, collateral.decimals);
  // Oracle price is collateral->loan scaled by 1e36, which absorbs the decimals gap.
  const equityValue = (equity * price) / ORACLE_PRICE_SCALE;

  const projection = projectLeverage(1, o.type === "leverage" ? o.leverage : 1, lltv);
  if (projection.healthFactor <= 1.05) {
    throw new Error(
      `${o.leverage}x lands at health factor ${projection.healthFactor.toFixed(3)} — ` +
        `max is ~${projection.maxLeverage.toFixed(2)}x at lltv ${lltv}`,
    );
  }

  // Leverage: borrow (L-1)x the equity value and swap it into collateral.
  // Spot: no borrow, just buy collateral with the equity value.
  const borrow = o.type === "leverage" ? (equityValue * BigInt(Math.round(projection.debt * 1e6))) / 1_000_000n : 0n;
  const sellAmount = borrow > 0n ? borrow : equityValue;

  if (borrow > state.liquidity) {
    throw new Error(
      `market has ${formatUnits(state.liquidity, loan.decimals)} ${loan.symbol} free, ` +
        `this needs ${formatUnits(borrow, loan.decimals)}`,
    );
  }

  const q = await quote({
    api: o.api,
    sellTokens: params.loanToken,
    buyTokens: params.collateralToken,
    sellAmounts: sellAmount,
    takerAddress: o.taker,
    gasless: false, // firm, self-executed — the only mode usable inside a flashloan
    slippage: o.maxSlippage,
  });

  const bought = minOut(q, params.collateralToken);
  const totalCollateral = equity + bought;
  const debtValue = borrow;
  const collateralValue = (totalCollateral * price) / ORACLE_PRICE_SCALE;

  return {
    order: o,
    market: {
      name: o.market,
      lltv,
      oraclePrice: formatPrice(price, collateral.decimals, loan.decimals),
      liquidity: formatUnits(state.liquidity, loan.decimals),
      utilization: state.utilization,
    },
    swap: {
      sell: `${formatUnits(sellAmount, loan.decimals)} ${loan.symbol}`,
      buyExpected: formatUnits(BigInt(Object.values(q.buyTokens)[0]!.amount), collateral.decimals),
      buyMinimum: formatUnits(bought, collateral.decimals),
      priceImpact: q.priceImpact,
      expiresInSeconds: secondsToExpiry(q),
      quoteId: q.quoteId,
      approvalTarget: q.approvalTarget,
      settlementAddress: q.settlementAddress,
      hasTx: q.tx !== null,
      warnings: q.warnings,
    },
    /** Worst case: computed off Bebop's minimum output, not its expected output. */
    projected: {
      totalCollateral: formatUnits(totalCollateral, collateral.decimals),
      debt: formatUnits(debtValue, loan.decimals),
      ltv: collateralValue === 0n ? 0 : Number(debtValue) / Number(collateralValue),
      healthFactor:
        debtValue === 0n ? Infinity : Number((collateralValue * params.lltv) / debtValue) / 1e18,
      maxLeverage: projection.maxLeverage,
    },
    existingPosition: {
      collateral: formatUnits(position.collateral, collateral.decimals),
      debt: formatUnits(position.borrowAssets, loan.decimals),
      healthFactor: position.healthFactor,
    },
  };
}

// JSON.stringify turns Infinity into null, which makes "no debt" indistinguishable from
// "unknown" and silently breaks `hf < 1.05` on the client. Keep Infinity in the math,
// stringify it only at the wire boundary. BigInt needs the same treatment.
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

const server = Bun.serve({
  port: env.port,
  routes: {
    "/": () =>
      new Response(Bun.file(new URL("./index.html", import.meta.url)), {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),

    "/api/config": () =>
      json({
        chain: env.chain,
        markets: Object.keys(MORPHO_MARKETS),
        morpho: MORPHO[env.chain as keyof typeof MORPHO] ?? null,
        hasApiKey: env.bebopSourceAuth.length > 0,
        bebopSource: env.bebopSource || null,
      }),

    "/api/chains": async () => json({ pmm: await chains("pmm"), jam: await chains("jam") }),

    "/api/quote": {
      POST: async (req) => {
        try {
          return json(await priceOrder((await req.json()) as Order));
        } catch (e) {
          if (e instanceof BebopError) {
            const hint = env.bebopSourceAuth ? "" : " (no BEBOP_SOURCE_AUTH set — RFQ needs it; try api=jam)";
            return json({ error: e.message + hint, requestId: e.requestId }, 502);
          }
          return json({ error: e instanceof Error ? e.message : String(e) }, 400);
        }
      },
    },
  },
  error: (e) => json({ error: e.message }, 500),
});

console.log(
  `bebop-base-infra on http://localhost:${server.port}  chain=${env.chain}  auth=${env.bebopSourceAuth ? env.bebopSource || "set" : "none"}`,
);
