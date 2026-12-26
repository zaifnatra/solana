#!/usr/bin/env bash
# Run from the repository root after (cd staging && npm ci).
# bash scripts/market-burst.sh [rounds] [concurrent traders]
set -euo pipefail
cd "$(dirname "$0")/.."
rpc=http://127.0.0.1:8899
node --input-type=module -e 'import { workload } from "./scripts/market-burst.mjs"; workload(process.argv.slice(1))' -- "$@"
check_port() {
    if nc -z 127.0.0.1 8899; then
        echo "Port 8899 is already occupied" >&2
        exit 2
    fi
}
command -v nc >/dev/null || { echo "Missing nc" >&2; exit 2; }
check_port
(cd engine && anchor build) >&2
check_port
program=$(node -p "require('./engine/target/idl/sol_proj.json').address")
ledger=$(mktemp -d)
solana-test-validator --quiet --bind-address 127.0.0.1 --ledger "$ledger" \
    --bpf-program "$program" engine/target/deploy/sol_proj.so >"$ledger/output.log" 2>&1 &
validator=$!
cleanup() {
    kill "$validator" 2>/dev/null || true
    wait "$validator" 2>/dev/null || true
    rm -rf -- "$ledger"
}
trap cleanup EXIT
for _ in {1..60}; do
    if ! kill -0 "$validator" 2>/dev/null; then break; fi
    if curl -s --max-time 1 "$rpc" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"'; then
        node scripts/market-burst.mjs "$@"
        exit 0
    fi
    sleep 0.5
done
cat "$ledger/output.log" >&2
exit 1
