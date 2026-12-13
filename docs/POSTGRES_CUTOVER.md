# PostgreSQL cutover preparation

**Draft; not deployment-ready.** This is preparation for [issue #48](https://github.com/zaifnatra/solana/issues/48),
following [the approved plan](POSTGRES_MONITORING_PLAN.md#9-cutover).
There is no configured production hostname, live backup/PITR recovery evidence,
production-backup import rehearsal, or seven-day monitoring baseline in this change.
The issue remains incomplete until the actual cutover and first nightly recovery
checks succeed. Do not infer readiness from merging these files or passing CI.

The opt-in [Compose overlay](../compose.postgres.yaml) preserves the default SQLite
configuration and existing named volume. It requires Docker Compose 2.24.4 or newer,
a pinned image, the provider CA, private database connectivity, and host egress rules.
The remaining runbook, evidence gate, and tests are being prepared in this draft.
