# Documentation map

Start with the root [README](../README.md), then choose the task you need.

| Guide | Use it for |
| --- | --- |
| [Development](DEVELOPMENT.md) | Fresh setup, native/Docker workflows, Windows troubleshooting |
| [Configuration](CONFIGURATION.md) | Runtime defaults, public Vite values, deployment/test settings |
| [Architecture](ARCHITECTURE.md) | Execution boundaries, lifecycle and established design decisions |
| [Database](DATABASE.md) | Tables, relationships, migrations and storage invariants |
| [API](API.md) | Paper HTTP requests, responses, authentication and retry semantics |
| [Testing](TESTING.md) | Check selection, disposable browser tests and coverage limits |
| [Deployment](DEPLOYMENT.md) | Images, production topology, backups, upgrades and recovery |
| [Blockchain coverage](BLOCKCHAIN_COVERAGE.md) | Contract responsibilities and receipt-chain verification |
| [Devnet](REAL_TRADING.md) | Optional wallet-signed test-fund path and explicit operator setup |
| [Analytics](ANALYTICS.md) | Kafka/Flink event pipeline, dashboard scope, and delivery gates |
| [Profiles plan](PROFILES_PLAN.md) | Planned customizable profile pages, editor, sign-in, and Cloudflare hosting; not built yet |
| [Profiles research](PROFILES_RESEARCH.md) | Phase 0 measurements: bundle baseline, Worker budgets, embedded wallet and DAS comparisons, curated fonts |
| [PostgreSQL and monitoring plan](POSTGRES_MONITORING_PLAN.md) | Approved move from SQLite to PostgreSQL on a Droplet, plus Prometheus and Grafana; hosting, budget and alert decisions open |
| [Maintenance review](MAINTENANCE.md) | Verified documentation gaps and remaining technical debt |

[AGENTS.md](../AGENTS.md) is a concise navigation and safety guide for coding agents.
[CONTRIBUTING.md](../CONTRIBUTING.md) covers contribution policy;
[SECURITY.md](../SECURITY.md) covers reporting and credential boundaries.

## Historical evidence

[Website walkthrough](WEBSITE_AUDIT.md), [toolchain review](TOOLCHAIN_INSTALL_REVIEW.md),
[DigitalOcean plan](DIGITALOCEAN_PLAN.md) and the dated files in `qa/` record earlier
observations or proposals. They are not current setup instructions, deployment
inventories, or guarantees about the running hosted instance. Keep evidence dated;
update the task guides above when implementation changes. This review verifies
repository behavior and local checks, not remote hosting state or current vendor pricing.
