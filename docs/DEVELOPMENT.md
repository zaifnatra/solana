# Local development

Run these commands from the repository root unless a directory is specified.
There is no root `package.json`; `staging/` is an npm project and `engine/` is a
Cargo workspace with its own pinned toolchain.

Everything here runs on your machine against a local validator. The Puul
application and its deployment are not in this repository; see
[production ownership](OPERATIONS.md).

## Curve math without a validator

The pricing is plain Rust with unit tests, so most engine work needs no Solana
tooling at all:

```sh
cd engine
cargo test
```

`engine/rust-toolchain.toml` pins the Rust version (1.89.0). Let rustup install
it rather than substituting a different toolchain.

## On-chain development

For the full program you need that pinned Rust version, Anchor 0.32.3, Solana
CLI 4.4.x, Node 24 and a POSIX shell:

```sh
cd staging
npm ci
npm run e2e -- --trades 100
# Or: npm run up  (dashboard on port 5174; Ctrl-C stops the validator)
```

Older toolchains build a program format (SBPF v0) that Solana's networks no longer accept
for new deployments. A build from them can pass on an old local validator and then fail to
deploy. Solana CLI 4.4 builds v3 by default.

The runner builds the Anchor program and loads it at its declared address into a
fresh local validator. It does not require `anchor keys sync`. It refuses an
existing validator on port 8899 and resets only its staging ledger. Staging
random trades are local-only.

The end-to-end scenario checks solvency: after seeded trades, the reserve must
still cover every token in circulation.

## Devnet preparation

`deploy/devnet.py` prepares a devnet deployment, and `deploy/test_devnet.py`
tests it:

```sh
python3 -m unittest discover -s deploy -p 'test_*.py'
```

See the [devnet guide](DEVNET.md). Devnet uses test funds only. Deploying a program or submitting transactions is an
explicit operator action; do not treat either as routine validation.

## Documentation checks

```sh
python3 scripts/check-docs.py
```

This validates local Markdown links and anchors offline.

## Troubleshooting

| Symptom | Check or correction |
| --- | --- |
| `anchor` or `solana` not found | Install the pinned versions above and ensure both are on `PATH`; the staging runner does not install them for you. |
| Validator refuses to start | Another validator is already on port 8899. Stop it yourself; the runner will not take over a validator it did not start. |
| Program address mismatch | The runner loads the program at its declared address. Do not run `anchor keys sync` to "fix" this. |
| `cargo` uses the wrong toolchain | Run Cargo from `engine/`, which has its own `rust-toolchain.toml`. |
| `npm ci` reports Windows file locks | Stop that project's Vite process before reinstalling dependencies. |
| Shell script fails to execute in a container | Check LF endings. `.gitattributes` enforces LF for `*.sh`. |

Validator output on a failed scenario is in `engine/.anchor/validator.log`.
