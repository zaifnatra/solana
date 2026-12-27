#!/usr/bin/env bash
# Run from the repository root after (cd staging && npm ci).
# bash scripts/market-burst.sh [rounds] [concurrent traders]
set -euo pipefail
cd "$(dirname "$0")/.."
rpc=http://127.0.0.1:8899
scenario=scripts/market-burst.mjs
if [[ ${1:-} == --launch ]]; then
    [[ $# == 1 ]] || { echo "Usage: bash scripts/market-burst.sh --launch" >&2; exit 2; }
    scenario=scripts/market-launch.mjs
    shift
else
    node --input-type=module -e 'import { workload } from "./scripts/market-burst.mjs"; workload(process.argv.slice(1))' -- "$@"
fi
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
mode=$(node --input-type=module -e '
    import { feeMode } from "./scripts/market-client.mjs";
    import { readFileSync } from "node:fs";
    console.log(feeMode(JSON.parse(readFileSync("engine/target/idl/sol_proj.json"))));
')
so=engine/target/deploy/sol_proj.so
load=(--bpf-program "$program" "$so")
if [[ $mode == accrued ]]; then
    admin=$(node --input-type=module -e 'import { localAdmin } from "./staging/src/engine.js"; console.log(localAdmin().publicKey.toBase58())')
    load=(--upgradeable-program "$program" "$so" "$admin")
fi
if [[ -n ${MTL_WEB_DIR:-} ]]; then
    [[ $mode == accrued ]] || { echo "External client requires ABI 3" >&2; exit 2; }
    export MTL_ENGINE_IDL="$PWD/engine/target/idl/sol_proj.json"
    (cd "$MTL_WEB_DIR" && CI=true node --test tests/devnet-idl.test.mjs) >&2
fi
check_port
ledger=$(mktemp -d "${TMPDIR:-/tmp}/market-burst.XXXXXX")
solana-test-validator --quiet --bind-address 127.0.0.1 --ledger "$ledger" \
    "${load[@]}" >"$ledger/output.log" 2>&1 &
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
        node "$scenario" "$@"
        exit 0
    fi
    sleep 0.5
done
cat "$ledger/output.log" >&2
exit 1
