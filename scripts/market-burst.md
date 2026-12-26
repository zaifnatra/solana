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
sends one buy burst and one sell burst in each scenario. All traders pay
their own network fees.

| Scenario | Signed price limit | Required result |
| --- | --- | --- |
| `sameMarket` | The exact quote, shared by every trader | One fill per burst; the rest fail at instruction zero with the price-limit error |
| `sameMarketTolerant` | The price after every competing order | Every order fills, each at its own consecutive price and within its limit |
| `distinctMarkets` | The exact quote, one market per trader | Every order fills |

Settled amounts come from each trade's on-chain event and are checked against
the signed limit, the curve reserve and every balance.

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
sent. The client signs exact quotes, so Anchor builds the orders in
`sameMarketTolerant`. The application network guard, wallet dialog, priority fee policy,
submission retries and production service are outside this check.

## Reading results

A successful run exits zero and writes a JSON report to stdout. Check
`client`, `mode` and `programSha256` before comparing runs. Latency covers
pre-signed dispatch through confirmed status for fills only. Throughput divides
fills by elapsed burst time, excluding setup, quoting, signing, state checks
and liquidation. `fillComputeUnits` is the program's use per fill, without a
compute budget instruction. Buys vary by 1,500 units for each step of the
search for the trader's token account address. Nearest-rank p99 can be the slowest observation in small
samples. These measurements describe local bursts and cannot predict
sustained production capacity or finalized latency.
