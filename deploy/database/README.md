# PostgreSQL backup and recovery

Implementation for [issue #46](https://github.com/zaifnatra/solana/issues/46).
This is opt-in tooling. Live setup and recovery evidence remain prerequisites for
production cutover; the existing SQLite deployment remains available.

Work in progress: least-privilege roles, nightly R2 dumps, isolated restore checks,
private metrics and alert rules. Operator commands and validation evidence are
added alongside the implementation.
