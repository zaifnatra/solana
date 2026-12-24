# Production ownership

The private [mtl-ops repository](https://github.com/zaifnatra/mtl-ops) holds the
Puul application and its production operations: the web frontend, the Rust API
service, image digests, the deployed database, operator deployment, backups,
restore rehearsals and monitoring. Production access stays with authenticated
operators.

This public repository holds the Solana toolchain: the Anchor program, the
local-validator simulator and devnet preparation. Everything here runs on your
own machine.

Never commit environment files, account tokens, database snapshots, private keys
or cloud access tokens to either repository.

## The shared curve source

`engine/programs/sol_proj/src/curve.rs` is compiled by both the on-chain program
here and the private service, so paper prices and on-chain prices agree by
construction. The private repository keeps a copy at the same relative path and
fails its build if that copy differs from this one.

A change to the curve is therefore a change to both repositories. Keep its
integer math intact; never substitute floating point.

## Not activated

The PostgreSQL cutover is prepared but not performed. Its tooling lives in the
private repository, and the live roles, rehearsal and window remain operator
actions.
