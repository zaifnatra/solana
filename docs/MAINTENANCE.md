# Repository maintenance review — 2026-12-11

Scope: source, documentation, build/deployment configuration and local validation
at base revision `d5a38c2`. This review does not inspect the remote production host,
publish an image, deploy a contract, or change business behavior.

## Audit findings and actions

| Finding verified against source | Action |
| --- | --- |
| Setup assumed Make/POSIX tools and omitted fresh Docker mount preparation | Added native/PowerShell/Docker instructions and troubleshooting; `make dev` prepares its mount directories. |
| CRLF checkout broke shell parsing and caused every frontend file to fail Prettier | Enforced LF in `.gitattributes`, normalized tracked working text and verified syntax/formatting. Binary media and untracked local files are untouched. |
| No root agent guide or task-oriented documentation index | Added `AGENTS.md` and `docs/README.md`, with links to focused references. |
| Runtime, Vite, Compose and test configuration was scattered | Added `CONFIGURATION.md` and `web/.env.example`; clarified which values are public and when they are read. |
| Schema relationships and versioned startup were only discoverable by reading SQL/Rust | Added `DATABASE.md`, including legacy markets, migration boundaries, audit checks and derived accounting. |
| Architecture omitted browser lifecycle and used absolute statements that excluded implemented devnet behavior | Documented identities, polling, stale-response protection, storage lifetimes and separate execution paths. |
| README called the marginal curve price the next whole-token cost | Corrected it to distinguish marginal price, integrated cost and fee-inclusive quotes. |
| Deployment and devnet guides mixed historical authoring status, future integrations and actual implementation | Removed unimplemented provider/indexer implications, scoped deployment claims and labeled dated reports as evidence. |
| No offline documentation reference check | Added standard-library `scripts/check-docs.py` and a CI job for local files/Markdown anchors. |
| Important source constraints were implicit | Added focused comments for SQLite admission/migrations, canonical audit hashing, identity epochs, storage lifetimes and manually mirrored devnet ABI. |

## Organization decision

Kept `web/`, `service/`, `engine/`, `staging/`, `deploy/` and `scripts/` in place:
they already represent distinct UI, API, contract, validator test, operations and
asset-maintenance boundaries. Separate npm/Cargo manifests and Rust pins are
intentional build constraints. Renaming `web/src/engine/` would churn many imports
without changing its responsibility; the guides now identify it as the paper HTTP
boundary. No source files or media were moved or deleted. Historical QA evidence
and inbound documentation paths are retained.

## Validation

Commands and coverage are documented in [testing](TESTING.md). Results from this
review are recorded here so command availability is not confused with proof of
production behavior:

| Check | Result |
| --- | --- |
| Frontend ESLint, Vite build and Prettier | Passed after LF normalization; Vite retains its large-bundle warning. |
| Devnet Node client tests | 14 passed; RPC/signers are mocked. |
| Service rustfmt, Clippy with warnings denied, Cargo tests | Passed; 46 unit/integration tests cover curve, artists, audit, portfolios and trading. |
| Deployment Python tests in Linux | 18 passed; CLI behavior is mocked and temporary key files use POSIX permissions. |
| Native Windows deployment tests | Not portable: permission-sensitive cases reject Windows key-file modes. Documented the Linux/WSL requirement without weakening the guard. |
| Deployment shell syntax and Compose development/local configurations | Passed after LF normalization. |
| Deploy registration JavaScript syntax | Passed (`node --check`). |
| Offline documentation references | Passed across 24 Markdown files; negative fixtures verified missing-file/anchor detection and duplicate-heading anchors. External URLs are not requested. |
| Pure curve, standalone Rust 2021 compilation | Six tests passed using the service container's compiler; this does not validate the pinned Anchor workspace. |
| Browser/API integration on a disposable database | Passed: validation, buy/sell, persistence, responsive controls, unknown-order recovery, creator/release and follow/feed isolation. |
| Mocked devnet browser flow | Passed at 375px and 1440px; mocked RPC reads only, zero transactions submitted. |

The root Rust projects were not upgraded or reorganized. Full Anchor/local-validator
acceptance requires the separately installed pinned engine toolchain; paper-service
tests and mocked devnet tests do not substitute for that check. No live devnet or
mainnet transaction was submitted. Release-image/TLS/backup-restore acceptance
remains distinct from the development-stack checks above.

## Remaining debt, in priority order

1. **Execution and release acceptance:** run the existing local-validator and
   image/backup/restore CI for candidate releases, then separately record explicit
   live devnet acceptance if that path is to be offered. Keep remote deployment
   evidence tied to a source revision and image digest.
2. **Contract/client drift:** `web/src/devnet/client.js` manually mirrors Anchor
   discriminators, account layouts and integer math. Existing fixtures test the
   current ABI; a future change should add automated generated-IDL parity rather
   than trusting manual edits alone.
3. **Growth bounds:** discovery loads the complete artist list, portfolio reads
   replay full history, and audit startup verifies full chains. Measure these
   against the configured account ceiling before changing storage or adding replicas.
4. **Module size:** `service/src/lib.rs`, `artists.rs`, `ProfilePage.jsx` and the
   devnet client combine several related tasks. Extract cohesive modules only
   alongside substantive changes and preserve transaction/identity boundaries.
5. **Identity/recovery limits:** paper accounts have no recovery, rotation or
   revocation API. Pending paper intents are lost when their tab closes; devnet
   recovery is browser-local. These are explicit current limitations, not guarantees
   of production account durability.
6. **Operations and dependencies:** keep pinned releases, dependency advisories,
   media rights, backup tests and per-client ingress controls under review. This
   audit does not certify third-party dependencies or embedded media licenses.

There is no separate TypeScript type-check pipeline or general staging ESLint
configuration. Preserve the existing checks and add stronger ones only when they
address a concrete change; no dependency was added by this review.
