#!/usr/bin/env bash
# Rehearse authority separation and a program upgrade on a throwaway local chain.
#   bash scripts/authority-rehearsal.sh validator|surfpool CURRENT.so NEXT.so IDL.json
# Ordinary test keys stand in for the multisig vaults; no Squads program runs here.
set -euo pipefail

usage() { sed -n '2,4p' "$0" >&2; exit 2; }
[[ $# == 4 && ( $1 == validator || $1 == surfpool ) ]] || usage
runtime=$1
for file in "$2" "$3" "$4"; do [[ -f $file ]] || { echo "Missing $file" >&2; exit 2; }; done
absolute() { echo "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; }
current=$(absolute "$2"); next=$(absolute "$3"); idl=$(absolute "$4")
cd "$(dirname "$0")/.."

port=${REHEARSAL_PORT:-18899}
[[ $port =~ ^[0-9]{4,5}$ && $port != 8899 && $port != 8900 ]] || { echo 'Choose a port other than 8899 and 8900.' >&2; exit 2; }
ws=$((port + 1))
rpc=http://127.0.0.1:$port
server=$([[ $runtime == surfpool ]] && echo surfpool || echo solana-test-validator)
for tool in solana solana-keygen solana-verify node curl nc "$server"; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 2; }
done
for used in "$port" "$ws"; do
  if nc -z 127.0.0.1 "$used" 2>/dev/null; then echo "Port $used is already in use" >&2; exit 2; fi
done

work=$(mktemp -d "${TMPDIR:-/tmp}/authority-rehearsal.XXXXXX")
server_pid=
cleanup() {
  if [[ -n $server_pid ]]; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
umask 077
for role in deployer vault; do
  solana-keygen new --no-bip39-passphrase --silent --outfile "$work/$role.json" >/dev/null
done
deployer=$(solana-keygen pubkey "$work/deployer.json")
program=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).address' "$idl")

if [[ $runtime == validator ]]; then
  solana-test-validator --quiet --bind-address 127.0.0.1 --rpc-port "$port" \
    --faucet-port $((port + 2)) --gossip-port $((port + 3)) \
    --dynamic-port-range $((port + 10))-$((port + 60)) --ledger "$work/ledger" \
    --upgradeable-program "$program" "$current" "$deployer" >"$work/server.log" 2>&1 &
else
  # --offline: no remote chain is read. Run from the work directory so no project runbook is found.
  (cd "$work" && exec surfpool start --offline --no-tui --no-studio --no-deploy --host 127.0.0.1 \
    --port "$port" --ws-port "$ws" --tpu-quic-port $((port + 2)) --airdrop "$deployer" --airdrop-keypair-path "$work/deployer.json" \
    --log-path "$work/surfpool-logs") >"$work/server.log" 2>&1 &
fi
server_pid=$!
healthy() {
  curl -s --noproxy '*' --max-time 1 "$rpc" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"ok"'
}
for _ in {1..60}; do
  if healthy || ! kill -0 "$server_pid" 2>/dev/null; then break; fi
  sleep 0.5
done
healthy || { cat "$work/server.log" >&2; exit 1; }

REHEARSAL_RUNTIME=$runtime REHEARSAL_RPC=$rpc REHEARSAL_WORK=$work REHEARSAL_IDL=$idl \
  CURRENT_SO=$current NEXT_SO=$next node scripts/authority-rehearsal.mjs || {
    status=$?
    tail -n 40 "$work/server.log" >&2
    exit "$status"
  }
