FORGE_STD_TAG := v1.16.2
OZ_TAG := v5.6.1

.PHONY: setup test clean

## Everything needed to start coding. Only .env still needs filling in.
setup: node_modules contracts/lib/forge-std contracts/lib/openzeppelin-contracts .env
	@echo "ready. fill in BEBOP_SOURCE_AUTH in .env"

node_modules:
	bun install

# Plain shallow clones, not submodules: nothing to init on fresh clones, and the
# pinned tags keep them reproducible. .git is stripped so they aren't nested repos.
contracts/lib/forge-std:
	git -c advice.detachedHead=false clone --quiet --depth 1 --branch $(FORGE_STD_TAG) \
		https://github.com/foundry-rs/forge-std $@
	rm -rf $@/.git

contracts/lib/openzeppelin-contracts:
	git -c advice.detachedHead=false clone --quiet --depth 1 --branch $(OZ_TAG) \
		https://github.com/OpenZeppelin/openzeppelin-contracts $@
	rm -rf $@/.git

.env:
	cp .env.example .env

test:
	bun test
	cd contracts && forge test

# ---------------------------------------------------------------- local testing
# Three terminals: `make anvil`, then `make deploy-local`, then `make dev`.

# One RPC_URL in .env (keyed endpoint) is the single upstream. `dev-fork` is the only
# thing that points at anvil, so tests and scripts keep reading real Base.
.PHONY: anvil fork-reset deploy deploy-local build backend frontend dev dev-fork fund e2e e2e-ui e2e-close
FORK_RPC := http://127.0.0.1:8545

# --state loads .anvil-state.json on start and dumps it on SIGINT, so Ctrl-C keeps the
# deployed factory, your positions and your balances across restarts.
#
# The pinned block is not optional. Without it anvil re-forks at the LATEST upstream block
# on restart and overlays the saved state, so contracts we touched keep old storage while
# everything else jumps forward. Morpho's adaptive IRM underflows on exactly that
# inconsistency. Pinning keeps the overlay coherent, and makes the fork reproducible.
anvil:
	@[ -f .anvil-block ] || cast block-number --rpc-url $$RPC_URL > .anvil-block
	@echo "forking Base at block $$(cat .anvil-block) (pinned; make fork-reset to move on)"
	anvil --fork-url $$RPC_URL --chain-id 8453 \
	      --fork-block-number $$(cat .anvil-block) \
	      --state .anvil-state.json

## Throw away fork state and re-pin to the current block.
fork-reset:
	rm -f .anvil-state.json .anvil-block .factory.local
	@echo "fork state cleared; run 'make anvil' then 'make deploy-local'"

## Compile contracts and regenerate the typed ABIs the backend and scripts import.
build:
	cd contracts && forge build
	bun run abis

## Deploy PositionFactory to the fork and write .factory.local (the server reads it live).
deploy-local: build
	RPC_URL=$(FORK_RPC) bun scripts/deploy.ts

## Deploy to REAL Base with real funds. Gated so it cannot happen by tab-completion.
#
# forge create -i prompts for the key and never writes it anywhere, unlike the .env
# PRIVATE_KEY path deploy-local uses. NEVER put a real key in .env, and never fund the
# anvil key that lives there — it is publicly known and swept by bots within seconds.
MORPHO_BLUE       := 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb
BEBOP_ROUTER      := 0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A
BEBOP_SETTLEMENT  := 0xbbbbbBB520d69a9775E85b458C58c648259FAD5F

deploy: build
	@[ "$(CONFIRM)" = "yes" ] || { \
	  echo ""; \
	  echo "  This deploys PositionFactory to Base MAINNET and spends real ETH."; \
	  echo "  The contracts are UNAUDITED. Start with 10-20 USDC at 2x."; \
	  echo ""; \
	  echo "  Re-run:  make deploy CONFIRM=yes"; \
	  echo ""; \
	  exit 1; }
	@echo "You will be prompted for a private key. It is not written to disk."
	@cd contracts && forge create src/PositionFactory.sol:PositionFactory \
	  --rpc-url $$RPC_URL --broadcast -i \
	  --constructor-args $(MORPHO_BLUE) $(BEBOP_ROUTER) $(BEBOP_SETTLEMENT)
	@echo ""
	@echo "  Put the 'Deployed to' address in .env as FACTORY_ADDRESS=0x..., then: make dev"
	@echo ""

## API + UI on one port, reading real Base. The frontend is static ES modules served by
## the backend — no bundler, no separate process, no CORS.
#
# --watch, not --hot. --hot swaps modules in place and keeps live state, which for this
# server means the 1 RPS queue and the viem client survive a reload; after a few edits the
# process wedges and every request hangs. --watch restarts clean.
backend dev:
	bun --watch src/server.ts

## Same, but reading the local anvil fork. Use this one for end-to-end testing.
dev-fork:
	RPC_URL=$(FORK_RPC) bun --watch src/server.ts

## Send USDC to an address on the fork so Approve/Open can actually run.
##   make fund TO=0xYourWallet [AMOUNT=5000]
fund:
	RPC_URL=$(FORK_RPC) bun scripts/fund-local.ts $(TO) $(or $(AMOUNT),5000)

frontend:
	@echo "The frontend has no build step. It is served by the backend at http://localhost:$${PORT:-3000}/ — run 'make dev-fork'."

## Real Bebop quote executed against the fork, no browser involved.
e2e: build
	RPC_URL=$(FORK_RPC) bun scripts/e2e-open.ts --api pmm --leverage 3 --equity 1000

## Same trip the browser takes: POST /api/quote, then broadcast the calldata the server
## returns. Needs `make dev-fork` running. Catches server bugs e2e can't.
##   make e2e-ui [MARKET=cbBTC/USDC] [EQUITY=2500] [LEVERAGE=3]
e2e-ui:
	bun scripts/e2e-ui.ts

## Unwind an existing position through the API: deleverage, partial close, full close.
e2e-close:
	bun scripts/e2e-close.ts

clean:
	rm -rf node_modules contracts/lib contracts/out contracts/cache src/abis.generated.ts
