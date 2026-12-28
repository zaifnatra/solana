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
#   SCOUT_PROGRAM_DIR         Path to standalone Anchor workspace (default: ../../scout)
#   SCOUT_IDL                 Path to generated IDL JSON (auto-detected under target/idl/ or programs/scout_game/idl/)
#   SCOUT_SO                  Path to compiled .so (auto-detected under target/deploy/scout_game.so)
#   SCOUT_VECTORS             Path to published vectors JSON (auto-detected under programs/scout_game/vectors/v1.json)
#   SCOUT_EXPECTED_SO_SHA256  Expected SHA-256 of .so (required when SCOUT_NO_BUILD=1)
#   SCOUT_EXPECTED_IDL_SHA256 Expected SHA-256 of IDL JSON (required when SCOUT_NO_BUILD=1)
#   SCOUT_RPC_PORT            Local RPC port (default: 18899; WS uses RPC_PORT + 1)
#   SCOUT_FAUCET_PORT         Local faucet port (default: RPC_PORT + 1001, i.e. 19900)
#   SCOUT_GOSSIP_PORT         Local gossip port (default: RPC_PORT + 201, i.e. 19100)
#   SCOUT_DYNAMIC_PORT_RANGE  Dynamic port range MIN-MAX (default: GOSSIP_PORT+1..GOSSIP_PORT+65)
#   SCOUT_NO_BUILD=1          Skip `anchor build` and use prebuilt artifacts (requires both expected SHA-256 vars)
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR"

mode=${1:-}
shift || true

RPC_PORT=${SCOUT_RPC_PORT:-18899}
WS_PORT=$((RPC_PORT + 1))
FAUCET_PORT=${SCOUT_FAUCET_PORT:-$((RPC_PORT + 1001))}
GOSSIP_PORT=${SCOUT_GOSSIP_PORT:-$((RPC_PORT + 201))}
DEFAULT_DYN_START=$((GOSSIP_PORT + 1))
DEFAULT_DYN_END=$((GOSSIP_PORT + 65))
DYNAMIC_PORT_RANGE=${SCOUT_DYNAMIC_PORT_RANGE:-"${DEFAULT_DYN_START}-${DEFAULT_DYN_END}"}
RPC_URL="http://127.0.0.1:${RPC_PORT}"

if [[ "$mode" == "check-ports" ]]; then
    node src/ports.js --check-validator \
        --rpc-port "$RPC_PORT" \
        --faucet-port "$FAUCET_PORT" \
        --gossip-port "$GOSSIP_PORT" \
        --dynamic-range "$DYNAMIC_PORT_RANGE"
    exit 0
fi

if [[ "$mode" != "accept" ]]; then
    sed -n '2,20p' "$0"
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

# Always refuse occupied or self-overlapping ports (TCP + UDP) before starting anything;
# never stop unrelated processes.
node src/ports.js --check-validator \
    --rpc-port "$RPC_PORT" \
    --faucet-port "$FAUCET_PORT" \
    --gossip-port "$GOSSIP_PORT" \
    --dynamic-range "$DYNAMIC_PORT_RANGE"

SCOUT_DIR=${SCOUT_PROGRAM_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}
if [[ "${SCOUT_NO_BUILD:-0}" != "1" ]]; then
    if [[ ! -f "$SCOUT_DIR/Anchor.toml" ]]; then
        echo "Standalone scout Anchor workspace not found at $SCOUT_DIR/Anchor.toml." >&2
        echo "Ensure #96's standalone program workspace is present before running real acceptance." >&2
        exit 2
    fi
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
    if [[ -f "$SCOUT_DIR/target/deploy/scout_game.so" ]]; then
        SO_PATH="$SCOUT_DIR/target/deploy/scout_game.so"
    else
        SO_PATH=$(find "$SCOUT_DIR/target/deploy" -maxdepth 1 -type f -name '*.so' 2>/dev/null | sort | head -n 1 || true)
    fi
fi
if [[ -z "$SO_PATH" || ! -f "$SO_PATH" ]]; then
    echo "Compiled program .so not found at $SCOUT_DIR/target/deploy/scout_game.so." >&2
    exit 1
fi

SO_SHA256=$(shasum -a 256 "$SO_PATH" | awk '{print $1}')
IDL_INFO=$(node --input-type=module -e "import { loadIdl } from './src/idl.js'; const r = loadIdl(process.argv[1]); console.log(r.address + ' ' + r.idlSha256);" "$IDL_PATH")
PROGRAM_ID=$(echo "$IDL_INFO" | awk '{print $1}')
IDL_SHA256=$(echo "$IDL_INFO" | awk '{print $2}')

echo "› program_so: $SO_PATH (sha256: $SO_SHA256)" >&2
echo "› idl:        $IDL_PATH (sha256: $IDL_SHA256)" >&2

# Prebuilt inputs must provide checked hashes of BOTH .so and IDL (fail closed).
if [[ "${SCOUT_NO_BUILD:-0}" == "1" ]]; then
    if [[ -z "${SCOUT_EXPECTED_SO_SHA256:-}" || -z "${SCOUT_EXPECTED_IDL_SHA256:-}" ]]; then
        echo "SCOUT_NO_BUILD=1 requires both SCOUT_EXPECTED_SO_SHA256 and SCOUT_EXPECTED_IDL_SHA256." >&2
        exit 2
    fi
fi

if [[ -n "${SCOUT_EXPECTED_SO_SHA256:-}" && "$SO_SHA256" != "$SCOUT_EXPECTED_SO_SHA256" ]]; then
    echo "Program .so SHA-256 mismatch: expected $SCOUT_EXPECTED_SO_SHA256, got $SO_SHA256" >&2
    exit 1
fi

if [[ -n "${SCOUT_EXPECTED_IDL_SHA256:-}" && "$IDL_SHA256" != "$SCOUT_EXPECTED_IDL_SHA256" ]]; then
    echo "IDL SHA-256 mismatch: expected $SCOUT_EXPECTED_IDL_SHA256, got $IDL_SHA256" >&2
    exit 1
fi

# When building locally, verify generated IDL matches the checked-in companion IDL if present.
COMPANION_IDL="$SCOUT_DIR/programs/scout_game/idl/scout_game.json"
if [[ "${SCOUT_NO_BUILD:-0}" != "1" && -f "$COMPANION_IDL" && "$IDL_PATH" != "$COMPANION_IDL" ]]; then
    COMPANION_SHA256=$(shasum -a 256 "$COMPANION_IDL" | awk '{print $1}')
    if [[ "$IDL_SHA256" != "$COMPANION_SHA256" ]]; then
        echo "Generated IDL ($IDL_SHA256) does not match checked-in companion IDL ($COMPANION_SHA256)." >&2
        exit 1
    fi
fi

# Auto-detect companion vectors/v1.json by default unless caller already passed --vectors.
VECTORS_ARGS=()
HAS_VECTORS_ARG=0
for arg in "$@"; do
    [[ "$arg" == "--vectors" ]] && HAS_VECTORS_ARG=1
done
if [[ $HAS_VECTORS_ARG -eq 0 ]]; then
    VECTORS_PATH=${SCOUT_VECTORS:-}
    if [[ -z "$VECTORS_PATH" && -f "$SCOUT_DIR/programs/scout_game/vectors/v1.json" ]]; then
        VECTORS_PATH="$SCOUT_DIR/programs/scout_game/vectors/v1.json"
    fi
    if [[ -n "$VECTORS_PATH" ]]; then
        if [[ ! -f "$VECTORS_PATH" ]]; then
            echo "Vectors file not found: $VECTORS_PATH" >&2
            exit 1
        fi
        VECTORS_ARGS=(--vectors "$VECTORS_PATH")
    fi
fi

# Isolate all validator state, logs, and throwaway keypairs in a per-run temp directory.
WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/scout-validator.XXXXXX")
LEDGER_DIR="$WORK_DIR/ledger"
VALIDATOR_LOG="$WORK_DIR/validator.log"
AUTH_KEYPAIR="$WORK_DIR/upgrade-authority.json"
MINT_KEYPAIR="$WORK_DIR/faucet-mint.json"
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
solana-keygen new --no-bip39-passphrase --silent --force -o "$MINT_KEYPAIR" >/dev/null
MINT_PUBKEY=$(solana-keygen pubkey "$MINT_KEYPAIR")

echo "› starting isolated solana-test-validator ($PROGRAM_ID) on $RPC_URL (ws:$WS_PORT faucet:$FAUCET_PORT gossip:$GOSSIP_PORT dynamic:$DYNAMIC_PORT_RANGE)" >&2
solana-test-validator \
    --reset \
    --quiet \
    --bind-address 127.0.0.1 \
    --rpc-port "$RPC_PORT" \
    --faucet-port "$FAUCET_PORT" \
    --gossip-port "$GOSSIP_PORT" \
    --dynamic-port-range "$DYNAMIC_PORT_RANGE" \
    --mint "$MINT_PUBKEY" \
    --ledger "$LEDGER_DIR" \
    --upgradeable-program "$PROGRAM_ID" "$SO_PATH" "$UPGRADE_AUTHORITY" \
    >"$VALIDATOR_LOG" 2>&1 &
VALIDATOR_PID=$!

healthy() {
    curl -s "$RPC_URL" -H 'content-type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"'
}

check_owned_identity() {
    local kp="$LEDGER_DIR/validator-keypair.json"
    [[ -f "$kp" ]] || return 1
    local expected raw
    expected=$(solana-keygen pubkey "$kp")
    raw=$(curl -s "$RPC_URL" -H 'content-type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}')
    node --input-type=module -e '
        const expected = process.argv[1];
        const parsed = JSON.parse(process.argv[2] || "{}");
        const actual = parsed?.result?.identity;
        if (!actual) process.exit(1);
        if (actual !== expected) {
            console.error(`Refusing foreign validator on RPC: expected identity ${expected}, got ${actual}`);
            process.exit(3);
        }
    ' "$expected" "$raw"
}

READY=0
for _ in $(seq 60); do
    # Verify our owned validator process is still alive before accepting health.
    if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
        echo "Owned validator exited early. Log:" >&2
        cat "$VALIDATOR_LOG" >&2 || true
        [[ -f "$LEDGER_DIR/validator.log" ]] && tail -n 60 "$LEDGER_DIR/validator.log" >&2 || true
        exit 1
    fi
    if healthy; then
        id_rc=0
        check_owned_identity || id_rc=$?
        if [[ $id_rc -eq 0 ]]; then
            READY=1
            break
        elif [[ $id_rc -eq 3 ]]; then
            exit 2
        fi
    fi
    sleep 0.5
done

if [[ $READY -ne 1 ]] || ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
    echo "Owned validator did not become healthy with expected identity on $RPC_URL within 30s. Log:" >&2
    cat "$VALIDATOR_LOG" >&2
    exit 1
fi

node src/cli.js \
    --rpc-url "$RPC_URL" \
    --idl "$IDL_PATH" \
    --upgrade-authority-keypair "$AUTH_KEYPAIR" \
    ${VECTORS_ARGS[@]+"${VECTORS_ARGS[@]}"} \
    "$@"
