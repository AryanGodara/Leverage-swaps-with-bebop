/**
 * Bebop client. Two APIs, same shape:
 *   pmm -> RFQ      /pmm/{chain}/v3/*   firm maker quotes, 0% slippage, needs an API key
 *   jam -> Aggregation /jam/{chain}/v2/* solver auction, has minimumAmount/slippage
 *
 * Auth: the key is issued as `source=<name>` + `source-auth=<key>`. We send both as
 * query params, plus the key as a `source-auth` header and as `Authorization: Bearer`
 * (the docs describe Bearer, the founder issued source-auth — one key, all three slots,
 * so whichever the backend reads, it finds it).
 *
 * All requests go through a 1 RPS gate. Bebop rate-limits /quote per chain per key and
 * degrades integrations that hammer it.
 */
import type { Address, Hex } from "viem";
import { env, type ChainSlug } from "./config";

const BASE_URL = "https://api.bebop.xyz";
const VERSION = { pmm: "v3", jam: "v2" } as const;

const MIN_INTERVAL_MS = 1_000;
let nextSlot = 0;
let queue: Promise<void> = Promise.resolve();

/**
 * Admission control, not serialization: a caller waits for its 1-per-second slot,
 * then its request runs concurrently with any already in flight.
 * ponytail: one global bucket. Split per (api, chain) only if we ever need >1 RPS.
 */
function throttle<T>(fn: () => Promise<T>): Promise<T> {
  const ticket = queue.then(async () => {
    const wait = nextSlot - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    nextSlot = Date.now() + MIN_INTERVAL_MS;
  });
  queue = ticket; // ticket never rejects, so the chain can't be poisoned
  return ticket.then(fn);
}

function authHeaders(): Record<string, string> {
  const h: Record<string, string> = { accept: "application/json" };
  if (env.bebopSourceAuth) {
    h["source-auth"] = env.bebopSourceAuth;
    h.authorization = `Bearer ${env.bebopSourceAuth}`;
  }
  return h;
}

function authParams(url: URL) {
  if (env.bebopSource) url.searchParams.set("source", env.bebopSource);
  if (env.bebopSourceAuth) url.searchParams.set("source-auth", env.bebopSourceAuth);
}

export type BebopApi = keyof typeof VERSION;
export type ApprovalType = "Standard" | "Permit" | "Permit2";

export type QuoteRequest = {
  chain?: ChainSlug;
  api?: BebopApi;
  sellTokens: Address | Address[];
  buyTokens: Address | Address[];
  /** Base units. Exactly one of sellAmounts / buyAmounts. */
  sellAmounts?: bigint | bigint[];
  buyAmounts?: bigint | bigint[];
  takerAddress: Address;
  receiverAddress?: Address;
  /** false => self-execute the returned `tx` with firm pricing. Always sent explicitly. */
  gasless?: boolean;
  slippage?: number;
  approvalType?: ApprovalType;
  /** RFQ only. "Short" = 5s expiry. */
  expiryType?: "Standard" | "Short";
  /** Partner fee in bps, 0-500. Deducted from the buy side. */
  fee?: number;
  /** Aggregation only, required when `fee` is set. */
  feeRecipient?: Address;
  /** The real user, when taker is a contract we route through. */
  originAddress?: Address;
  /**
   * Skips Bebop's pre-flight validation of the taker's balance and allowance. Required
   * when the taker is a contract that doesn't hold the sell token at quote time — which
   * is our case, since the Position is funded inside the same transaction that swaps (and
   * may not even be deployed yet). Documented in the /v3/quote description prose rather
   * than the parameters list; ParaSwap sets it for the same reason.
   */
  skipValidation?: boolean;
};

export type TokenLeg = {
  amount: string;
  decimals: number;
  symbol: string;
  priceUsd: number | null;
  price: number | null;
  /** RFQ omits this (firm quote); Aggregation sets it from slippage. */
  minimumAmount?: string;
};

export type BebopQuote = {
  requestId: string;
  status: string;
  quoteId: string;
  chainId: number;
  approvalType: ApprovalType;
  taker: Address;
  receiver: Address;
  /** Unix seconds. The quote is dead after this. */
  expiry: number;
  slippage: number;
  gasFee: { native: string; usd: number | null };
  buyTokens: Record<Address, TokenLeg>;
  sellTokens: Record<Address, TokenLeg>;
  /** Contract that executes the trade. */
  settlementAddress: Address;
  /** Contract to ERC20-approve. NEVER hardcode — differs by API and chain. */
  approvalTarget: Address;
  requiredSignatures: string[];
  priceImpact: number | null;
  warnings: { code: number; message: string }[];
  /** Present when gasless=false. Ready to broadcast once you add nonce. */
  tx: { chainId: number; from: Address | null; to: Address; value: Hex; data: Hex; gas: number | null } | null;
  /** EIP-712 message. Shape differs: SingleOrder (RFQ) vs JamOrder (Aggregation). */
  toSign: Record<string, unknown> | null;
  /** RFQ: "SingleOrder" for one-to-one. */
  onchainOrderType?: string | null;
  /**
   * RFQ self-execution only. Word index (0-based, 32-byte words after the 4-byte selector)
   * of the fill amount in tx.data, so it can be patched down to a realized balance:
   *   hexPos = 10 + offset*64   (string)      bytePos = 4 + offset*32   (calldata)
   * This is how we handle full-close dust without needing exactAmount == 0.
   */
  partialFillOffset?: number | null;
};

export class BebopError extends Error {
  constructor(readonly errorCode: number, message: string, readonly requestId?: string) {
    super(`bebop ${errorCode}: ${message}`);
    this.name = "BebopError";
  }
}

const csv = (v: unknown | unknown[]) => (Array.isArray(v) ? v.join(",") : String(v));

async function get<T>(api: BebopApi, chain: ChainSlug, path: string, params: Record<string, string>): Promise<T> {
  const url = new URL(`${BASE_URL}/${api}/${chain}/${VERSION[api]}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  authParams(url);

  const res = await throttle(() => fetch(url, { headers: authHeaders() }));

  const body = (await res.json()) as T & { error?: { errorCode: number; message: string; requestId?: string } };
  // Bebop returns errors in the body, sometimes with HTTP 200. Check the body first.
  if (body.error) throw new BebopError(body.error.errorCode, body.error.message, body.error.requestId);
  if (!res.ok) throw new BebopError(res.status, `HTTP ${res.status} ${res.statusText}`);
  return body;
}

export async function quote(req: QuoteRequest): Promise<BebopQuote> {
  if ((req.sellAmounts == null) === (req.buyAmounts == null)) {
    throw new Error("pass exactly one of sellAmounts / buyAmounts");
  }
  const params: Record<string, string> = {
    sell_tokens: csv(req.sellTokens),
    buy_tokens: csv(req.buyTokens),
    taker_address: req.takerAddress,
    gasless: String(req.gasless ?? false),
  };
  if (req.sellAmounts != null) params.sell_amounts = csv(req.sellAmounts);
  if (req.buyAmounts != null) params.buy_amounts = csv(req.buyAmounts);
  if (req.receiverAddress) params.receiver_address = req.receiverAddress;
  if (req.slippage != null) params.slippage = String(req.slippage);
  if (req.approvalType) params.approval_type = req.approvalType;
  if (req.expiryType) params.expiry_type = req.expiryType;
  if (req.fee != null) params.fee = String(req.fee);
  if (req.feeRecipient) params.fee_recipient = req.feeRecipient;
  if (req.originAddress) params.origin_address = req.originAddress;
  if (req.skipValidation) params.skip_validation = "true";

  return get<BebopQuote>(req.api ?? "pmm", req.chain ?? env.chain, "quote", params);
}

export function orderStatus(quoteId: string, api: BebopApi = "pmm", chain: ChainSlug = env.chain) {
  return get<{ status: string; txHash?: Hex }>(api, chain, "order-status", { quote_id: quoteId });
}

/** Bebop chain slug -> chain id. Source of truth for which chains are live. */
export async function chains(api: BebopApi = "pmm"): Promise<Record<string, number>> {
  const res = await throttle(() => fetch(`${BASE_URL}/${api}/chains`, { headers: authHeaders() }));
  if (!res.ok) throw new BebopError(res.status, `HTTP ${res.status}`);
  return res.json() as Promise<Record<string, number>>;
}

/** Quote `tx` -> viem sendTransaction args. Bebop sends value as hex and gas as a number. */
export function toViemTx(q: BebopQuote) {
  if (!q.tx) throw new Error(`quote ${q.quoteId} has no tx (gasless quote?)`);
  return {
    to: q.tx.to,
    data: q.tx.data,
    value: BigInt(q.tx.value),
    ...(q.tx.gas ? { gas: BigInt(q.tx.gas) } : {}),
  };
}

/** Guaranteed output: RFQ has none (firm), Aggregation exposes minimumAmount. */
export function minOut(q: BebopQuote, token: Address): bigint {
  const leg = q.buyTokens[token] ?? Object.values(q.buyTokens)[0];
  if (!leg) throw new Error(`no buy leg for ${token}`);
  return BigInt(leg.minimumAmount ?? leg.amount);
}

export const secondsToExpiry = (q: BebopQuote) => q.expiry - Math.floor(Date.now() / 1000);
