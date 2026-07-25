# bebop-base-infra

Leverage trading on Base: **Bebop** as the quote/swap engine, **Morpho Blue** as the
credit layer. Aave v3 stays wired up and tested for comparison, but isn't on the hot path.

```
src/
  config.ts     chains, env, Morpho markets, Aave addresses, tokens
  client.ts     viem public client (multicall batching + RPC fallback)
  bebop.ts      Bebop RFQ (/pmm/v3) + Aggregation (/jam/v2), 1 RPS gated
  morpho.ts     Morpho Blue reads: market id, position, oracle, share math
  aave.ts       Aave v3 reads (comparison only)
  leverage.ts   leverage -> health factor arithmetic, shared by both
  server.ts     Bun.serve: GET / form, POST /api/quote
  index.html    the order form (plain HTML, no framework)
contracts/      Foundry. Fork tests against live Base.
test/           bun tests — hit the live API and live RPC, no mocks
scripts/abis.ts forge artifacts -> typed viem ABIs
reference/      the original Python prototype
```

## Setup

```bash
make setup     # bun install, clone forge-std, create .env
```

Then fill in `BEBOP_SOURCE_AUTH` in `.env`.

`forge-std` is a pinned shallow clone under `contracts/lib/`, not a submodule — nothing
to init on a fresh clone, and it's gitignored since `make setup` reproduces it.

## Run

```bash
make test                  # bun tests + forge tests
bun dev                    # http://localhost:3000  (--hot reload)
bun run typecheck
bun run abis               # after `cd contracts && forge build`
anvil --fork-url $RPC_URL  # local fork for execution tests
```

## Bebop

Two APIs, same request/response shape, different guarantees:

| | RFQ — `/pmm/{chain}/v3` | Aggregation — `/jam/{chain}/v2` |
|---|---|---|
| pricing | private market makers, **0% slippage** | solver auction, has `minimumAmount` |
| auth | **required** (500s without it) | optional (widened demo quotes) |
| chains | 9 incl. Solana | 8, EVM only |
| `approvalTarget` | BebopRouter or BebopSettlement | Balance Manager |
| EIP-712 | `BebopRouter` v1 / `BebopSettlement` v2 | `JamSettlement` v2 |

**Auth.** The key is issued as `source=<name>` + `source-auth=<key>`. `bebop.ts` sends
both as query params, plus the key as a `source-auth` header *and* as
`Authorization: Bearer` — the docs describe Bearer, the founder issued source-auth, so
one key fills all three slots and whichever the backend reads, it finds it.

**Rate limiting.** Every Bebop call goes through a 1 RPS gate (`throttle` in
`bebop.ts`). It's admission control, not serialization: a caller waits for its slot, then
its request runs concurrently with any already in flight. Bebop rate-limits `/quote` per
chain per key and degrades integrations that hammer it.

Three more rules the client encodes:

1. **`gasless=false`.** Returns a ready-to-broadcast `tx` with firm pricing and no maker
   last-look. `gasless=true` hands execution to Bebop's relayer, where a maker can still
   fail the order — unusable inside a flashloan. It's also the only mode compatible with
   plain ERC-20 approvals (Permit2 is gasless-only).
2. **Never hardcode `approvalTarget`.** It differs per API *and* per chain.
3. **Quotes live ~90s and caching them is toxic flow.** Bebop degrades fill rates and
   eventually bans integrations that re-evaluate stale quotes. Quote at the moment of
   intent; use the Price API websocket for pre-trade sizing.

Errors arrive **in the response body**, sometimes with HTTP 200 — `bebop.ts` checks
`body.error` before `res.ok`.

## Morpho Blue

Markets are isolated `(loanToken, collateralToken, oracle, irm, lltv)` tuples and the id
is `keccak256(abi.encode(...))` of exactly those five fields — content-addressed, nothing
is registered. Consequences:

- **No `getUserAccountData`.** There's no portfolio-wide health; you compute it per market:
  ```
  collateralValue = collateral × oraclePrice / 1e36     # in loan-token units
  healthFactor    = collateralValue × lltv / 1e18 / debt
  maxLeverage     = 1 / (1 − lltv)
  ```
  The `1e36` scale absorbs the decimals gap, so one formula covers cbBTC(8)/USDC(6) and
  WETH(18)/USDC(6) alike.
- **`borrowShares` is not debt.** Convert with virtual shares (`1e6`) and virtual assets
  (`1`) — Morpho's guard against empty-market share inflation. Dropping them gives wrong
  debt on thin markets and a division by zero on empty ones.
- **`lltv` is immutable per market.** At 0.86 the ceiling is 7.14x, versus 5x at Aave's
  0.80 threshold. The server rejects anything landing at HF ≤ 1.05.
- **Market totals are stale** until someone accrues interest, so `borrowAssets` reads
  slightly low. Fine for a preview; not fine for a liquidation bot.

Configured markets (`src/config.ts`): `cbBTC/USDC` and `WETH/USDC`, both lltv 0.86.
`test/morpho.test.ts` re-derives each market id and round-trips it through
`idToMarketParams` onchain, so a wrong param fails loudly instead of silently reading an
empty market.

## RPC

`src/client.ts` uses multicall batching plus a `fallback` transport over three public
Base endpoints. Public RPCs return `-32016 over rate limit` under modest load, and viem
doesn't retry that code — fallback rotates instead. Point `RPC_URL` at a paid endpoint and
it becomes the primary; the rest stay as backup.

## Contract ABIs in viem

`bun run abis` reads `contracts/out/`, keeps only contracts whose source is in
`contracts/src/`, and writes `src/abis.generated.ts` with `as const` exports. The
`as const` is what gives viem arg/return inference — a plain `Abi[]` degrades everything
to `unknown`. Gitignored; regenerate after `forge build`.

## MCP servers

`.mcp.json` registers two doc servers (streamable HTTP, no auth):
`bebop-docs` → https://docs.bebop.xyz/mcp, `bun-docs` → https://bun.sh/docs/mcp.
Approve them when Claude Code prompts at session start, or run `/mcp`.

## Not built yet

No contracts, no execution, no signing. `POST /api/quote` is a pure preview: it prices
the swap against real Morpho market state and projects the resulting health factor off
Bebop's **minimum** output, so the number it shows is worst-case.

Opening a position needs a Solidity contract that flashloans, supplies collateral,
borrows, and settles the Bebop `tx` atomically. That's when
`forge install morpho-org/morpho-blue` earns its place — the fork tests use minimal
inline interfaces until then.
