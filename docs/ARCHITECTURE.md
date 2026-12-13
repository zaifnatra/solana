# Architecture

```mermaid
flowchart LR
    Browser[React paper pages] -->|same-origin JSON API| API[Rust / Axum]
    API -->|bounded blocking workers| Store[(SQLite WAL)]
    API --> Curve[Shared Rust curve math]
    Anchor[Solana Anchor program] --> Curve
    Devnet[Optional devnet browser page] -->|wallet-signed test transactions| Anchor
```

The release-style service is a single Rust binary. It serves both the built frontend and
API. The React frontend keeps the original artist-card design while using the
service for paper execution, profiles, artist metadata, following, and releases.
Pricing, balance checks, fees, authorization, and persistence live in Rust.
There is no Node API server. During development, Vite serves the frontend and
proxies API calls to Rust; production does not run Vite. See
[configuration](CONFIGURATION.md) and the [database reference](DATABASE.md).

## Browser and process lifecycle

`web/src/main.jsx` mounts the React app. `App.jsx` supplies routing and
`TradingProvider`, and lazy-loads each page. Wallet providers load only with
`/devnet` or a wallet prompt (`components/WalletProviders.jsx`). Public discovery works without
an account; account creation is an explicit action that returns a bearer token.
Routes `/`, `/artists/:symbol`, `/profile`, `/friends` and `/my-tokens` use the
paper API. `/devnet` is added only when the compiled configuration enables it.

`TradingProvider` loads discovery plus account/profile/history when authenticated,
refreshes every 15 seconds after each completed load, and can reload after a
mutation. Identity epochs and effect cleanup discard stale results after account
changes; localStorage events synchronize identity across tabs. Route state is
remounted on token changes. Discovery filters live in URL parameters and execute
in the browser over the downloaded artist list.

The raw paper credential is in localStorage. A paper order whose result is unknown
is kept in per-tab sessionStorage (`engine/pending.js`) and survives a reload in
that tab; closing the tab loses that recovery record. The record is not keyed by
the token. It holds the order body, the credential it was sent with and, once
`GET /account` returns it, the `account_id`.

When the token changes, the pending order stays, and no new order starts until
its result is known. That covers another tab creating or switching an account,
and a token that is cleared. Recovery replays the exact original body and
idempotency key with the original credential, so it always goes to the account
that placed it. If that credential gets `401` with `code: "token_moved"`, the
same body is replayed with the current credential only when the current account
id matches. Otherwise the order stays stored. A record from before this change,
keyed by the token, moves to the new key the first time that token loads. Devnet uses separate wallet/program-scoped localStorage
records and Web Locks. Neither mechanism supplies cross-device recovery.

On the service side, `main.rs` reads environment, initializes/migrates/checks SQLite,
constructs routes and SPA fallback, then binds the listener. A startup failure
prevents traffic. Shutdown signals drain requests. It does not fetch media URLs,
run background settlement, or synchronize paper positions with Solana.

`service/src/lib.rs` owns shared state, migrations, middleware, and router
assembly. Account/session handlers live in `accounts.rs`; market, quote, and
settlement handlers live in `trading.rs`. Artist and audit modules register their
own routes. This layout changes no storage or settlement behavior.

`service/src/lib.rs` includes the pure curve source from the existing Anchor
program. The service does not call Solana or impersonate a wallet. The original
`engine/` and `staging/` remain the separate on-chain development path.

## Transaction boundary

An order opens an SQLite `IMMEDIATE` transaction, authenticates the caller, checks
for an existing idempotency key, validates the deadline, recalculates the quote,
checks price and balance limits, updates cash/holdings/supply/reserve, appends the
receipt and its SHA-256 audit entry, and commits. Any pre-commit failure rolls back all updates. The unique
`(account_id, idempotency_key)` constraint is a second line of duplicate protection.

One connection is guarded by a mutex. SQLite work runs on blocking workers, with a
64-slot admission semaphore. This intentionally serializes execution for a small
self-hosted service. It is not a distributed matching engine. SQLite WAL, full
synchronous writes, a busy timeout, foreign keys, and check constraints protect
stored state. Migrations are transactional and versioned with `user_version`.

## Accounting

For every market, reserve equals the curve area from zero to current supply.
Circulating supply equals aggregate holdings. Across accounts and markets:

```
issued paper SOL = account cash + market reserves + recorded trade fees
```

Fees are retained in the trade ledger; there is no withdrawal API. Buy
and sell calculations use checked integer math from the engine, never floating
point. Market and account caps keep SQLite integers and browser numbers in range.
Tests exercise round trips, competing orders, rollback, isolation, persisted
idempotency, and conservation over 200 fills.

Account holdings are valued at the current curve's hypothetical net sell refund.
These are estimates, not guaranteed future proceeds.

## Operating boundaries

- Single instance, one local durable volume. Do not place SQLite on a shared network filesystem.
- Anonymous paper accounts, bearer credentials, no real funds or custody.
- No resting limit orders, matching book, cancellations or withdrawals. Paper
  settlement does not use the connected Solana wallet; the optional devnet path
  described below signs transactions separately.
- Five seeded showcase artists are explicitly demo profiles; new accounts may
  register one artist-owned paper market. Neither action creates an on-chain mint.
- Health/readiness routes and JSON logs are available; external monitoring and
  ingress abuse controls belong to the operator.
- SIGINT and SIGTERM stop accepting new requests and drain in-flight work.

Future real-money execution should use wallet-signed transactions and an audited
program, with explicit transaction confirmation and reconciliation. It requires a
separate design and security review; flipping an environment variable cannot turn
this simulator into a live exchange.

The proposed read-only analytics pipeline is scoped in [Analytics](ANALYTICS.md).
It would consume committed paper events and finalized devnet events separately;
its availability must not enter the settlement or readiness boundary.

Framework references: [Axum](https://docs.rs/axum/latest/axum/),
[SQLite transactions in rusqlite](https://docs.rs/rusqlite/latest/rusqlite/struct.Connection.html#method.transaction_with_behavior).


## Creator and social state

Schema version 2 adds profiles, artist metadata/ownership, follows, and releases.
All startup migrations run within one `IMMEDIATE` transaction and a newer schema
is rejected. Existing version-1 accounts receive default profiles. The original
ECHO/MUSE/NOVA markets and their balances are preserved; five showcase markets
are inserted under distinct new symbols rather than relabeling old assets.

Anonymous artist discovery can be personalized with a bearer credential. Profile
editing is restricted to that account. Creator registration atomically inserts the
artist and zero-supply market, and a unique owner constraint limits each account
to one artist. Repeating the same registration recovers the existing result. Follow
state is an idempotent set operation scoped to account/artist. Release publication
checks ownership and optionally uses a persistent idempotency key. Feed queries
only select releases from the caller's current following list.

User-authored content is bounded plain text. Media/link URLs require HTTPS and
reject local/private literals and local hostname suffixes; the server never
fetches submitted URLs or resolves their DNS. DNS records may change, so this
syntax check does not guarantee that a hostname resolves to a public address.
Seeded profiles have no claimable owner, fabricated follows, or fabricated releases.
The API uses a 16 KiB request-body limit to accommodate bounded Unicode metadata.

## Admission and monitoring

Anonymous account creation has a process-wide 30-attempt/minute admission limit
in addition to the durable account ceiling. No forwarded client address is trusted.
A public ingress should additionally limit per-client requests; the global limiter
bounds resource use but is not an identity or comprehensive abuse-prevention system.

`/metrics` exposes aggregate account count, market count, committed trade count,
and paper reserve lamports in Prometheus format. It contains no credentials or
profile content. `/healthz` remains process liveness and `/readyz` checks storage.

## Receipt audit journal (schema 3)

Each account has a separate SHA-256 chain of paper-trade receipts. The genesis
hash binds the chain to the account; every entry binds its sequence, predecessor,
and all public receipt fields. Settlement writes the receipt and audit entry in
one transaction. SQL triggers reject updates/deletes to audit entries through
ordinary SQL; receipt mutations are detected by rehashing the joined receipt.

Startup verifies every chain before serving requests. Verification is linear in
history size, so large installations must budget startup time. API exports use a
read snapshot per page with a fixed end checkpoint. The CLI uses a single read
snapshot for the entire export or database check. Account credentials, idempotency
keys, and internal order requests are excluded from exports. No new login is added.

Migration 3 baselines existing receipts in SQLite insertion order and preserves
balances and IDs. It cannot authenticate changes made before migration. This is
an operator-controlled journal, not decentralized settlement. SQL guards can be
removed by the database owner; a retained external checkpoint is needed to detect
an owner rewriting history and recomputing hashes. See [blockchain coverage and
verification](BLOCKCHAIN_COVERAGE.md) for the protocol and threat model.

## Established design decisions

These describe the existing implementation and its consequences, rather than
asserting an undocumented history of design discussions.

| Choice | Reason evident in the code / consequence |
| --- | --- |
| Single SQLite connection with admission control | Serializes settlement and bounds blocking work; scaling to multiple writers/replicas requires a separate design. |
| Shared Rust curve source via `#[path]` | Prevents independent service/contract pricing formulas; source moves must update the service include and Docker copy path. The browser's separate BigInt ABI/math still needs parity checks. |
| Anonymous bearer paper accounts | Supports participation without passwords; possession is authority, with no recovery/revocation endpoint. |
| Exact-body order idempotency | Returns the original receipt after an ambiguous response, including after expiry; changing an order body creates a different intent. |
| Separate devnet client and manifest | Keeps test chain assets and wallet authority outside the paper ledger; chain identity must be verified before signing. |
| `web/src/engine/` retained as the paper HTTP boundary | Existing import path is widely used; document its meaning rather than renaming it for aesthetics. It contains no Anchor program client. |
| Independent Cargo/npm workspaces | Service, engine and staging have distinct build requirements; there is no root install/test command or shared Rust toolchain. |

## Optional wallet-signed devnet execution

`VITE_TRADING_MODE=devnet` adds `/devnet` alongside the paper application. Its market
manifest binds artist authorities, PDAs, mints, program identity and network. The
browser reads on-chain state, previews exact integer amounts, simulates a bounded
instruction, and asks the wallet to sign. The Rust Anchor contract enforces
fee-inclusive price limits, expiry and account ownership. No server-held wallet
keys or customer custody are introduced.

Bounded trades have distinct instruction discriminators from the old unbounded
prototype; pointing the new client at an old program therefore rejects the trade.
The browser persists the signed transaction's identity before broadcast and checks
its chain status after interruptions. A missing RPC history response after expiry
remains unresolved and blocks another trade; only finalized success/failure clears
the pending record. Wallet-scoped records and browser locks coordinate tabs.

There is no server indexer or cross-device transaction recovery in this slice. The
chain is authoritative; browser storage is only local recovery state. The paper
API, database balances and receipt journal remain separate. See [real trading
setup](REAL_TRADING.md) for the manifest, source-only status and deployment steps.
