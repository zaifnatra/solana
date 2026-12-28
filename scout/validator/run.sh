#!/usr/bin/env bash
# Isolated local-validator runner for the Scout startup discovery game program.
#
# Usage:
#   ./run.sh accept [cli flags]    Build scout/ Anchor workspace, start an isolated
#                                  solana-test-validator, run acceptance against the
#                                  generated IDL, and stop only the owned validator.
#   ./run.sh check-ports           Verify the configured RPC, WS, and faucet ports are free.
#
# Environment overrides:
#   SCOUT_PROGRAM_DIR   Path to standalone Anchor workspace (default: ../../scout)
#   SCOUT_IDL           Path to generated IDL JSON (auto-detected under target/idl/*.json)
#   SCOUT_SO            Path to compiled .so (auto-detected under target/deploy/*.so)
#   SCOUT_RPC_PORT      Local RPC port (default: 18899; WS uses RPC_PORT + 1)
#   SCOUT_FAUCET_PORT   Local faucet port (default: 19900)
#   SCOUT_NO_BUILD=1    Skip `anchor build` and use prebuilt artifacts in SCOUT_PROGRAM_DIR
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR"

mode=${1:-}
shift || true

RPC_PORT=${SCOUT_RPC_PORT:-18899}
WS_PORT=$((RPC_PORT + 1))
FAUCET_PORT=${SCOUT_FAUCET_PORT:-19900}
RPC_URL="http://127.0.0.1:${RPC_PORT}"

if [[ "$mode" == "check-ports" ]]; then
    node src/ports.js --check-ports "${RPC_PORT},${WS_PORT},${FAUCET_PORT}"
    exit 0
fi

if [[ "$mode" != "accept" ]]; then
    sed -n '2,15p' "$0"
    exit 2
fi

for tool in node npm solana-test-validator solana-keygen curl; do
    command -v "$tool" >/dev/null 2>&1 || {
        echo "Missing required tool: $tool" >&2
        exit 2
    }
done

if [[ "${SCOUT_NO_BUILD:-0}" != "1" ]]; then
    command -v anchor >/dev/null 2>&1 || {
        echo "Missing required tool: anchor" >&2
        exit 2
    }
fi

# Always refuse occupied ports before starting anything; never stop unrelated processes.
node src/ports.js --check-ports "${RPC_PORT},${WS_PORT},${FAUCET_PORT}"

SCOUT_DIR=${SCOUT_PROGRAM_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}
if [[ ! -f "$SCOUT_DIR/Anchor.toml" ]]; then
    echo "Standalone scout Anchor workspace not found at $SCOUT_DIR/Anchor.toml." >&2
    echo "Ensure #96's standalone program workspace is present before running real acceptance." >&2
    exit 2
fi

if [[ ! -d "$SCRIPT_DIR/node_modules" ]]; then
    npm ci --no-audit --no-fund
fi

if [[ "${SCOUT_NO_BUILD:-0}" != "1" ]]; then
    echo "› anchor build ($SCOUT_DIR)" >&2
    (cd "$SCOUT_DIR" && anchor build)
fi

IDL_PATH=${SCOUT_IDL:-}
if [[ -z "$IDL_PATH" ]]; then
    if [[ -f "$SCOUT_DIR/target/idl/scout_game.json" ]]; then
        IDL_PATH="$SCOUT_DIR/target/idl/scout_game.json"
    elif [[ -f "$SCOUT_DIR/programs/scout_game/idl/scout_game.json" ]]; then
        IDL_PATH="$SCOUT_DIR/programs/scout_game/idl/scout_game.json"
    else
        IDL_PATH=$(find "$SCOUT_DIR/target/idl" -maxdepth 1 -type f -name '*.json' 2>/dev/null | sort | head -n 1 || true)
    fi
fi
if [[ -z "$IDL_PATH" || ! -f "$IDL_PATH" ]]; then
    echo "Generated IDL JSON not found under $SCOUT_DIR/target/idl/ or $SCOUT_DIR/programs/scout_game/idl/." >&2
    exit 1
fi

SO_PATH=${SCOUT_SO:-}
if [[ -z "$SO_PATH" ]]; then
    SO_PATH=$(find "$SCOUT_DIR/target/deploy" -maxdepth 1 -type f -name '*.so' 2>/dev/null | sort | head -n 1 || true)
fi
if [[ -z "$SO_PATH" || ! -f "$SO_PATH" ]]; then
    echo "Compiled program .so not found under $SCOUT_DIR/target/deploy/." >&2
    exit 1
fi

PROGRAM_ID=$(node --input-type=module -e "import { loadIdl } from './src/idl.js'; console.log(loadIdl(process.argv[1]).address);" "$IDL_PATH")

# Isolate all validator state, logs, and throwaway keypairs in a per-run temp directory.
WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/scout-validator.XXXXXX")
LEDGER_DIR="$WORK_DIR/ledger"
VALIDATOR_LOG="$WORK_DIR/validator.log"
AUTH_KEYPAIR="$WORK_DIR/upgrade-authority.json"
VALIDATOR_PID=""

cleanup() {
    local code=$?
    if [[ -n "$VALIDATOR_PID" ]]; then
        kill "$VALIDATOR_PID" 2>/dev/null || true
        wait "$VALIDATOR_PID" 2>/dev/null || true
    fi
    rm -rf "$WORK_DIR"
    exit "$code"
}
trap cleanup EXIT INT TERM

solana-keygen new --no-bip39-passphrase --silent --force -o "$AUTH_KEYPAIR" >/dev/null
UPGRADE_AUTHORITY=$(solana-keygen pubkey "$AUTH_KEYPAIR")

echo "› starting isolated solana-test-validator ($PROGRAM_ID) on $RPC_URL" >&2
solana-test-validator \
    --reset \
    --quiet \
    --bind-address 127.0.0.1 \
    --rpc-port "$RPC_PORT" \
    --faucet-port "$FAUCET_PORT" \
    --ledger "$LEDGER_DIR" \
    --upgradeable-program "$PROGRAM_ID" "$SO_PATH" "$UPGRADE_AUTHORITY" \
    >"$VALIDATOR_LOG" 2>&1 &
VALIDATOR_PID=$!

healthy() {
    curl -s "$RPC_URL" -H 'content-type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"'
}

for _ in $(seq 60); do
    if healthy; then
        break
    fi
    if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
        echo "Validator exited early. Log:" >&2
        cat "$VALIDATOR_LOG" >&2
        exit 1
    fi
    sleep 0.5
done

if ! healthy; then
    echo "Validator did not become healthy on $RPC_URL within 30s. Log:" >&2
    cat "$VALIDATOR_LOG" >&2
    exit 1
fi

node src/cli.js \
    --rpc-url "$RPC_URL" \
    --idl "$IDL_PATH" \
    --upgrade-authority-keypair "$AUTH_KEYPAIR" \
    "$@"
