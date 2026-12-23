# Production operations

The private [mtl-ops repository](https://github.com/zaifnatra/mtl-ops) is the production source of truth for image digests, the deployed SQLite volume, operator deployment, backups, restore rehearsals and monitoring. Production access stays with authenticated operators. Public application CI builds and tests images without access to the production host.

The public repository retains the Rust trading engine, the paper application, local development, local validator scenarios, and generic recovery tests. Never commit environment files, account tokens, database snapshots, private keys or cloud access tokens to either repository.

Production Compose and monitoring copies in this repository are being retired through coordinated changes with the open deployment PRs. Use the private operations checkout for production changes. The unmerged PostgreSQL preparation PRs do not activate a database cutover.

The monitoring files have been copied byte-for-byte into the private repository, where their dedicated workflow validates rules, dashboards, routing, Alloy and Compose wiring. Their activation remains an operator action. The active paper deployment stays on its pinned image during dependency review.
