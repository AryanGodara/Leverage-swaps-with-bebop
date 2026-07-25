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
  leverage.ts   leverage -> health factor arithmetic
  server.ts     Bun.serve: GET / form, POST /api/quote (preview only)
  index.html    the order form (plain HTML, no framework)
contracts/src/
  Position.sol         open / increase / reduce / close, atomically
  PositionFactory.sol  CREATE2 clones with addresses known before deployment
  interfaces/IMorpho.sol
contracts/test/  fork tests against live Base
test/            bun tests — live API and live RPC, no mocks
  chain.ts      the two networks, resolved per request
  fork.ts       anvil lifecycle + fork factory deployment
deployments/    committed mainnet addresses + ABIs
scripts/
  abis.ts        forge artifacts -> typed viem ABIs + bytecode
  deploy-mainnet.sh  deploy + verify on Base, records artifacts
  e2e-open.ts    real Bebop quote -> real leveraged open on an anvil fork
  e2e-ui.ts      the browser's exact path, driven headlessly
  e2e-close.ts   deleverage -> partial close -> full close, with invariants
reference/       the original Python prototype
```

## Setup

```bash
make setup     # bun install, clone forge-std + openzeppelin, create .env
```

Then fill in `BEBOP_SOURCE_AUTH` in `.env`.

`forge-std` and `openzeppelin-contracts` are pinned shallow clones under `contracts/lib/`,
not submodules — nothing to init on a fresh clone, and they're gitignored since
`make setup` reproduces them.

## Run

```bash
make test                  # bun tests + forge tests
make build                 # forge build + regenerate typed ABIs
bun run typecheck
```

## Networks

The app serves **both chains at once**. Pick one with the switch in the header.

Network is a **per-request parameter**, not server state. A "current mode" global would
let one browser tab flip another tab's chain mid-flow, and a quote fetched under one mode
could execute under the other. Every request carries `network`, so a read is always
attributable to a chain by looking at the call.

| | Mainnet | Fork |
|---|---|---|
| RPC | `RPC_URL` (keyed, server-side only) | `http://127.0.0.1:8545` |
| factory | `deployments/base-8453.json` | `.factory.local`, redeployed per fork |
| faucet | none — real money | 10 ETH + 25k USDC per click |
| anvil | — | started/stopped by the switch |

Switching to **Fork** spawns anvil, waits for it, and deploys the factory — one click to a
usable chain, ~2.5s. Switching to **Mainnet** sends SIGINT, so anvil dumps `--state` and
your fork positions survive the next start.

```bash
make dev                          # both networks, http://localhost:3000
make fund TO=0xYourWallet         # headless equivalent of the faucet button
make fork-reset                   # wipe fork state and re-pin to the current block
```

The pinned fork block is not optional. Without it, restarting re-forks at the latest
upstream block while loading saved state on top, and Morpho's adaptive IRM underflows on
the inconsistency — every quote 400s.

Both networks use **chain id 8453**, which is required: the Bebop maker signs over
`chainId`, so a custom id would fail signature recovery in `swapSingle`. They differ only
in the RPC the wallet points at, which `ensureChain()` verifies by comparing the wallet's
block height against the server's — matching chain id alone would let you sign real
mainnet transactions while believing you were on the fork.

## Going on-chain

```bash
make deploy CONFIRM=yes     # real Base, real gas; refuses without CONFIRM
```

Put the printed `FACTORY_ADDRESS=` in `.env`, restart, and run `make dev`. The contracts
are **unaudited** — start with 1–5 USDC at 2x and keep a `PROVEN.md` of tx hashes.

`scripts/deploy.ts` serves both targets; local and mainnet differ only in which RPC and
key, not in what they do.

## Frontend

`frontend/` is two files and has **no build step** — the backend serves them.

The browser has no web3 library. The server holds the Bebop key (required: it must never
reach the client), owns the 1 RPS gate, and does every RPC read; `/api/quote` returns
ready-to-send calldata, and `window.ethereum` is used only to sign and broadcast.

Quotes are fetched **on click only**. A quote is firm for ~60s and caching one to
re-evaluate later is toxic flow Bebop explicitly bans, so there is no polling and no
socket — just a countdown that disables the button when it goes stale.

After a quote you get execution price vs oracle, price impact, slippage room (0% on RFQ),
pre → post health factor, liquidation price and the buffer to it, the resulting position,
and live borrow/supply APY from the market's IRM.

**Positions live at clone addresses, not your wallet**, so Morpho's own UI won't show
them. `/api/positions` scans the factory's first few indices per market and returns
anything with collateral or debt. It refreshes on load, on demand, and after an open.

Each row has a **verify** toggle that prints `cast` one-liners reproducing every number in
it, straight off the chain. The commands are built server-side because deriving a market
id means `keccak256(abi.encode(MarketParams))`, and the browser has no crypto library and
needs none.

**manage** opens the unwind controls. On-chain both are the same `REDUCE` action, differing
only in how much collateral comes out:

| | what it does | effect |
|---|---|---|
| **close f** | repay `f` of the debt, withdraw `f` of the collateral | leverage unchanged, health unchanged, `f` of your equity paid out |
| **deleverage f** | repay `f` of the debt, withdraw only enough collateral to fund it | equity stays in, leverage falls, health rises |

`close 100%` repays by **shares** rather than assets, so the debt clears exactly rather
than leaving dust. It flashes a few wei over the read debt because `repay(shares)` rounds
the asset cost up.

The quote panel serves every mode — the swap direction, labels and the action button flip
off the `mode` field in the response.

`make e2e-close` drives all three through the HTTP API and asserts the invariants,
including that a proportional close leaves the health factor untouched.

### Gas fields are explicit, deliberately

Every transaction the server hands out carries `gas`, `maxFeePerGas` and
`maxPriorityFeePerGas`. Two reasons, both learned the hard way:

- MetaMask prices chain 8453 with its own gas API, which knows real Base and not your
  fork, and renders **"Network fee: Unavailable"** if left to estimate.
- Estimation under-shoots these transactions anyway. The swap runs inside a flash-loan
  callback, so the 63/64 rule starves the inner call and it reverts `OutOfGas`.

The limit is a measured constant, not an estimate — estimating an open would revert before
the ERC-20 approval exists, and an over-sized *limit* is free since you pay for gas used.

## Contracts

One `Position` clone per position. It has to be a contract, and it has to be *this*
contract, because three roles collapse onto one address: the Bebop taker
(`BebopSettlement.swapSingle` has no taker-signature parameter, so `msg.sender` **is** the
authorization), the flash borrower, and the Morpho account holder.

Why a clone rather than authorizing a shared manager over the user's own Morpho account:
**`Morpho.setAuthorization` is global across every market**, so a manager would gain power
over any unrelated Morpho position the user holds.

Open, in one transaction: flash the borrowed leg from Morpho → swap it to collateral via
Bebop → supply the **full realized** collateral balance → borrow exactly the flash amount
→ repay. Morpho charges zero flash fee, so there is no premium rounding to get wrong.

Reduce covers partial close, deleverage and full close in one mode, debt-first inside the
flash window so Morpho never sees an under-collateralised intermediate state.

### Executing calldata we didn't build

Safety comes from bounds, not trust:

1. `target` is allow-listed to Bebop's router and settlement contracts.
2. The sell approval is exactly `maxSell` and is reset to 0 immediately.
3. Success is judged by token balance **deltas**, never by the return value.

Together those make a hostile `approvalTarget` unprofitable: the most it can take is
`maxSell`, and taking it leaves `bought` below `minOut`, which reverts everything. That
matters because `BebopRouter.swap` accepts arbitrary `Hook[]`.
`test_greedyVenueCaughtByMinOut` is the proof.

`minHealthFactor` is asserted as a **postcondition** on every action. Without it, an
under-delivering fill silently pushes the shortfall into the user's debt.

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

## Verified on a fork

- `MorphoReentrancy.t.sol` — the load-bearing assumption: `supplyCollateral` + `borrow`
  succeed **inside** `onMorphoFlashLoan`. Also measures the `repay(shares)` asset round-up,
  which is exactly **1 wei**, and is why a full-close flash needs a small buffer.
- `Position.t.sol` — 22 tests. 3x open lands at HF 1.29; a proportional partial close
  leaves HF **unchanged**; full close by shares leaves zero debt and zero collateral;
  positive slippage reaches the position instead of being stranded; all guards fire.
- `scripts/e2e-open.ts` — deploys the factory, predicts the position address, fetches a
  **real** Bebop quote for that address, and executes.

### Why RFQ replays on a fork and JAM doesn't

Nothing about Bebop RFQ is on-chain price discovery. `/pmm/v3/quote` is an HTTPS call to
Bebop's servers; a real market maker signs a `SingleOrder` struct, and we get back
`swapSingle(order, makerSignature, filledTakerAmount)` calldata for BebopSettlement.

Settling that on a fork works because the fork is a byte-for-byte copy of Base: the real
BebopSettlement bytecode, the maker's real inventory, their real approval to the
settlement contract, and an unconsumed `maker_nonce`. Settlement verifies a signature
(pure crypto), checks `expiry` against `block.timestamp`, and does two `transferFrom`s.
No real funds move — the maker's forked balance is spent, their mainnet balance is not.

Three things must hold: chain id **8453** (it's in the EIP-712 domain), execution within
the ~60s expiry, and no `vm.warp` past it.

JAM is the opposite. A JAM quote embeds one solver's live execution route against pools
and their own inventory, computed at a specific mainnet moment. Replay it on a fork and
you get `MinimalOutputBalanceViolation` inside `InteractionsFailed`. RFQ has no
interactions to go stale, which is exactly why it is the v1 venue.

## Not built yet

- **Gasless / relayer.** The `Action` struct is already the EIP-712 payload shape, and it
  deliberately binds **economic bounds, not calldata** — a quote is fetched seconds before
  execution by whoever submits, so binding `swap` into a signature would make relaying
  impossible. v2 adds `executeSigned(Action, nonce, sig)` additively; no field in `Action`
  changes. A relayer's only degree of freedom is price improvement above `minOut`.
- **HF keeper / stop-loss.** Needs the relayer path. There is no public orderbook here, so
  the trustless stop that CoW got for free becomes a real service.
- **Increase.** `Mode.INCREASE` exists in the contract and is unit-tested, but has no UI.
  Adding to a position today means opening again at the same index.
- **`partialFillOffset` patching** for full-close dust. The on-chain patch is a single
  32-byte write at `4 + offset*32`. Implement when a fork test actually shows drift.
- **Mainnet.** 1–5 USDC of equity at 2x, then keep a `PROVEN.md` with a tx hash per action.

### Open questions for Bebop

1. Register the `Position` implementation and `PositionFactory` addresses (their docs say
   contract takers are screened).
2. Is `origin_address` mandatory for our integration profile?
3. Per-key `/quote` rate limit, and is it per chain? (We gate at 1 RPS.)
4. Is `expiry_type=short` (3s) viable for a keeper-driven stop, or stay on the 60s window?
