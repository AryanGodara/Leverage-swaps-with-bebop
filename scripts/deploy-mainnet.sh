#!/usr/bin/env bash
#
# Deploy PositionFactory to Base mainnet, verify both contracts, and record the artifacts.
#
# Two contracts get deployed by one transaction: PositionFactory, and the Position
# implementation its constructor creates. forge create --verify only handles the one it
# sends, so the implementation is verified separately with its own constructor args.
#
# The private key is never written to disk and never stored by this script. Either let it
# prompt, or pass it for one command:
#
#   make deploy CONFIRM=yes                          # prompts, nothing in shell history
#    PRIVATE_KEY=0xabc... make deploy CONFIRM=yes     # note the LEADING SPACE
#
set -euo pipefail
cd "$(dirname "$0")/.."

# Capture the caller's key BEFORE .env is sourced. .env holds anvil's dev key for fork
# work; letting it win here would both hijack the interactive prompt and hand mainnet a
# publicly-known key. Only a key passed on this command line counts.
CLI_KEY="${PRIVATE_KEY:-}"

[ -f .env ] && set -a && . ./.env && set +a
: "${RPC_URL:?RPC_URL not set in .env}"

PRIVATE_KEY="$CLI_KEY"

CHAIN_ID=8453
MORPHO_BLUE=0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb
BEBOP_ROUTER=0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A
BEBOP_SETTLEMENT=0xbbbbbBB520d69a9775E85b458C58c648259FAD5F
OUT=deployments/base-${CHAIN_ID}.json

# Refuse to run against anything that isn't Base mainnet.
actual=$(cast chain-id --rpc-url "$RPC_URL")
[ "$actual" = "$CHAIN_ID" ] || { echo "RPC_URL is on chain $actual, expected $CHAIN_ID (Base)"; exit 1; }
case "$RPC_URL" in
  *127.0.0.1*|*localhost*) echo "RPC_URL points at a local fork. Use 'make deploy-local' instead."; exit 1;;
esac

# The anvil dev key is public and swept by bots; it must never be used on mainnet.
ANVIL_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
if [ "$PRIVATE_KEY" = "$ANVIL_KEY" ]; then
  echo "That is anvil's well-known dev key — it is public and bots sweep it. Use your own."
  exit 1
fi

# -i prompts and keeps the key out of argv and history; an explicit PRIVATE_KEY skips it.
if [ -n "${PRIVATE_KEY:-}" ]; then
  SIGNER=(--private-key "$PRIVATE_KEY")
  echo "signing with PRIVATE_KEY from the environment"
else
  SIGNER=(-i)
  echo "you will be prompted for a private key (not written to disk)"
fi

if [ -n "${ETHERSCAN_API_KEY:-}" ]; then
  VERIFY=(--verify --verifier etherscan --etherscan-api-key "$ETHERSCAN_API_KEY")
  echo "verification: Basescan"
else
  VERIFY=()
  echo "verification: SKIPPED (set ETHERSCAN_API_KEY in .env to verify; see the end of this run to do it later)"
fi

echo "gas price:    $(cast gas-price --rpc-url "$RPC_URL" | awk '{printf "%.4f gwei", $1/1e9}')"
echo

# ---------------------------------------------------------------- deploy

# Tee to a file rather than capturing in $(...). Command substitution would swallow the
# interactive key prompt, and stderr must stay attached to the terminal for it to work.
LOG=$(mktemp)
trap 'rm -f "$LOG"' EXIT

(cd contracts && forge create src/PositionFactory.sol:PositionFactory \
  --rpc-url "$RPC_URL" --broadcast ${SIGNER[@]+"${SIGNER[@]}"} ${VERIFY[@]+"${VERIFY[@]}"} \
  --constructor-args "$MORPHO_BLUE" "$BEBOP_ROUTER" "$BEBOP_SETTLEMENT") | tee "$LOG"

FACTORY=$(grep -oE 'Deployed to: 0x[0-9a-fA-F]{40}' "$LOG" | grep -oE '0x[0-9a-fA-F]{40}' | head -1)
TXHASH=$(grep -oE 'Transaction hash: 0x[0-9a-fA-F]{64}' "$LOG" | grep -oE '0x[0-9a-fA-F]{64}' | head -1)
[ -n "$FACTORY" ] || { echo "could not parse the deployed address from forge output"; exit 1; }

IMPL=$(cast call "$FACTORY" "IMPL()(address)" --rpc-url "$RPC_URL")
BLOCK=$(cast block-number --rpc-url "$RPC_URL")

# ---------------------------------------------------------------- verify the implementation

if [ -n "${ETHERSCAN_API_KEY:-}" ]; then
  echo
  echo "verifying the Position implementation at $IMPL"
  args=$(cast abi-encode "constructor(address,address,address,address)" \
    "$MORPHO_BLUE" "$BEBOP_ROUTER" "$BEBOP_SETTLEMENT" "$FACTORY")
  (cd contracts && forge verify-contract "$IMPL" src/Position.sol:Position \
    --chain "$CHAIN_ID" --constructor-args "$args" \
    --etherscan-api-key "$ETHERSCAN_API_KEY" --watch) || \
    echo "  implementation verification failed; rerun the command printed below"
fi

# ---------------------------------------------------------------- artifacts

mkdir -p deployments/abi
for c in PositionFactory Position; do
  jq '.abi' "contracts/out/$c.sol/$c.json" > "deployments/abi/$c.json"
done

cat > "$OUT" <<JSON
{
  "chainId": $CHAIN_ID,
  "network": "base",
  "deployedAtBlock": $BLOCK,
  "txHash": "$TXHASH",
  "contracts": {
    "PositionFactory": "$FACTORY",
    "Position": "$IMPL"
  },
  "constructorArgs": {
    "morpho": "$MORPHO_BLUE",
    "bebopRouter": "$BEBOP_ROUTER",
    "bebopSettlement": "$BEBOP_SETTLEMENT"
  },
  "abi": {
    "PositionFactory": "deployments/abi/PositionFactory.json",
    "Position": "deployments/abi/Position.json"
  }
}
JSON

echo
echo "================================================================"
echo "  PositionFactory   $FACTORY"
echo "  Position impl     $IMPL"
echo "  block             $BLOCK"
echo "  artifacts         $OUT  (+ deployments/abi/)"
echo
echo "  https://basescan.org/address/$FACTORY"
echo "  https://basescan.org/address/$IMPL"
echo
echo "  The server reads $OUT automatically — just run: make dev"
echo "================================================================"

if [ -z "${ETHERSCAN_API_KEY:-}" ]; then
  cat <<TXT

To verify later, put ETHERSCAN_API_KEY in .env (etherscan.io/apidashboard, free, works
for Base via the V2 API) and run:

  cd contracts
  forge verify-contract $FACTORY src/PositionFactory.sol:PositionFactory \\
    --chain $CHAIN_ID --etherscan-api-key \$ETHERSCAN_API_KEY --watch \\
    --constructor-args \$(cast abi-encode "constructor(address,address,address)" \\
      $MORPHO_BLUE $BEBOP_ROUTER $BEBOP_SETTLEMENT)

  forge verify-contract $IMPL src/Position.sol:Position \\
    --chain $CHAIN_ID --etherscan-api-key \$ETHERSCAN_API_KEY --watch \\
    --constructor-args \$(cast abi-encode "constructor(address,address,address,address)" \\
      $MORPHO_BLUE $BEBOP_ROUTER $BEBOP_SETTLEMENT $FACTORY)
TXT
fi
