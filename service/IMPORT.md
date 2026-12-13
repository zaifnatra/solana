# SQLite to PostgreSQL import

Preparatory work for issue #47. The live production-backup rehearsal, recorded
rehearsal duration, and issue #46 backup/PITR prerequisites remain pending.
Do not use this document as production cutover approval.

The importer will accept one verified schema 5 SQLite snapshot, preserve receipt
and audit bytes, and create the PostgreSQL baseline and copied data in a single
transaction. The destination schema must be empty. It will refuse populated or
already migrated schemas; it will never clear an existing application database.

Build from the reviewed commit in `service/` with
`cargo build --locked --release --bin mtl-import-sqlite`. The production runtime
image does not currently package this administrative binary. Rehearsals must use
a separately built, commit-pinned artifact and a disposable PostgreSQL database.
