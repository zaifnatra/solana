# Concurrent market checks

Use a local Solana toolchain compatible with the engine revision being tested.
Run from the repository root with port 8899 free. The runner builds the program,
starts a disposable local validator and uses throwaway local keys. It never
needs a funded wallet, a devnet manifest or production credentials.

```sh
(cd staging && npm ci)
node --test scripts/market-burst.test.mjs
bash scripts/market-burst.sh 5 4
```

The two arguments are rounds (1–20) and independent traders (2–8). Each round
sends one buy burst and one sell burst in each scenario. The first scenario
gives all traders the same exact quote for one market. Exactly one fill is
valid per burst. The others must fail at instruction zero with the program's
price-limit error. In the second scenario each trader has a separate market
and every order must fill. All traders pay their own network fees.

The IDL selects either direct payment to a shared fee wallet or per-market
accrual. For accrued fees, the runner opens each market, checks both fee
shares after each burst and verifies exact payouts after liquidation.

## Check a compatible application client

Use a trusted local MTL Ops web directory with its dependencies installed.
This option executes code from that directory. It requires the ABI 3 engine,
staging helpers and matching ABI 3 web client. Until the program changes land,
run these scripts with the engine and staging files from [PR #87](https://github.com/zaifnatra/solana/pull/87)
in a disposable build directory. Keep the client outside this repository.

```sh
export MTL_WEB_DIR=/absolute/path/to/mtl-ops/web
(cd "$MTL_WEB_DIR" && npm ci && npm run test:devnet)
MTL_WEB_DIR="$MTL_WEB_DIR" bash scripts/market-burst.sh 20 8 > burst.json
```

The runner supplies the newly generated IDL to the client's parity tests.
It reads the local markets through the client's decoder and compares each
client quote, instruction data, program ID and ordered account permissions
against Anchor. Only matching instructions from the client are signed and
sent. The application network guard, wallet dialog, priority fee policy,
submission retries and production service are outside this check.

## Reading results

A successful run exits zero and writes a JSON report to stdout. Check
`client`, `mode` and `programSha256` before comparing runs. Latency covers
pre-signed dispatch through confirmed status for fills only. Throughput divides
fills by elapsed burst time, excluding setup, quoting, signing, state checks
and liquidation. Nearest-rank p99 can be the slowest observation in small
samples. These measurements describe local bursts and cannot predict
sustained production capacity or finalized latency.
