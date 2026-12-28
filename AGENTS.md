# Working in the Puul engine

This repository is the Solana toolchain behind Puul: an Anchor program
implementing a bonding-curve market for artist tokens, a local-validator
simulator, and devnet preparation. Everything here runs on your own machine.

The Puul application — frontend, API service and production runtime — is
maintained privately and is **not** in this repository. See
[production ownership](docs/OPERATIONS.md).

## Direction

Puul is moving from coins to badges. People mint badges of the artists and startups they
believe in, so they can flex that they were in the know before a creator blew up. Ratings
and rankings are percentiles: the earlier someone is to different startups and artists, the
higher they stand. Charts show both, so everyone can see how niche they are compared with
others. There will be no coins to buy or sell. For tax reasons, badges can't be resold
either.

- Badges are not built yet. The engine and `scout/` still use coins, credits and a price
  curve. Fix them, but add no trading features.
- Do not build, rename or reword anything for badges without an issue that covers it.
- A badge has no cash value. Never present it as an investment.

## Start here

- [Development and troubleshooting](docs/DEVELOPMENT.md): prerequisites and commands.
- [Devnet](docs/DEVNET.md): deploying a test copy of the program.
- [Blockchain coverage](docs/BLOCKCHAIN_COVERAGE.md): what the program implements.
- [Production ownership](docs/OPERATIONS.md), [contributing](CONTRIBUTING.md).

## Taking on an issue

Several people and agents work in parallel. Before your first edit, follow the rules in
the pinned issue [#32](https://github.com/zaifnatra/solana/issues/32). Claim one issue
by assigning yourself and posting a `CLAIM` comment that gives the agent name, branch
and files. Push your own branch and open a draft PR with `Closes #<issue>` early, then
mark it ready for review when done. Edit only the files you claimed, comment `RELEASED`
when you stop early, and never push to `main` or merge any PR.

## Code map

| Path | Responsibility |
| --- | --- |
| `engine/programs/sol_proj/src/curve.rs` | Integer bonding-curve math; unit-tested without a validator |
| `engine/programs/sol_proj/src/accounting.rs` | Fee split and the balance a market must hold; unit-tested |
| `engine/programs/sol_proj/src/` | The Anchor program: artist profile PDAs, bounded buy/sell, fees |
| `staging/` | Disposable local-validator dashboard and seeded/adversarial scenarios |
| `deploy/devnet.py`, `devnet-register.mjs` | Explicitly invoked devnet preparation |
| `scripts/check-docs.py` | Offline Markdown link and anchor check |

## Commands and checks

Run commands in the specified directory; there is no root npm or Cargo workspace.

- Curve math, `engine/`: `cargo test`. Needs no validator.
- Engine changes: load `.agents/skills/engine-e2e/SKILL.md` and run its validator checks.
  Load `engine-staging` for manual scenarios or benchmarks.
- Staging, `staging/`: `npm ci`, then `npm run e2e -- --trades 100` or `npm run up`.
- Docs, root: `python3 scripts/check-docs.py`.
- Devnet tooling, root: `python3 -m unittest discover -s deploy -p 'test_*.py'`.

## Verifying a change

Agents verify all their work with [Lean](https://lean-lang.org/) 4, in every part of the
repository. A different model also reviews it when possible. Both come on top of the
checks above and replace none of them.

- **Prove what the change guarantees.** State it as Lean theorems and prove them: the
  curve, fees, limits, solvency, who may sign what, what a failed instruction leaves
  behind. Commit the proofs with the change, without `sorry`, `admit` or new axioms. A
  theorem that would also hold for a broken version proves nothing.
- **Tie the proof to the code.** Lean checks a copy of the logic, not the Rust or
  JavaScript that runs. Add a test that gives both the same inputs and compares the
  results.
- **Say what Lean cannot cover.** Only what cannot be stated in Lean may go without a
  proof: wording, configuration, and how wallets, validators and networks behave. The PR
  names the theorems and what they cover, then lists the rest with the check used instead.
- **Keep proofs in `proofs/`,** one Lake project with a pinned `lean-toolchain`, which CI
  builds with `lake build`. The first change that needs a proof sets up both.
- **Only a passing run counts.** Smart App Control stops Lean on some Windows machines.
  There, push the proofs and wait for CI before calling the change verified.
- **Get a second opinion.** Before the PR is marked ready, a model other than the one that
  wrote the change reviews it. Fix or answer what it finds, and name the model in the PR.

## Constraints and pitfalls

- **`engine/programs/sol_proj/src/curve.rs` is shared.** The private service compiles
  this exact file to price paper trades, and its CI fails if its copy differs. A change
  here is a change to both repositories. Never replace integer pricing with floats, and
  preserve checked lamport math and fee-inclusive bounds.
- Bounded buy/sell enforce the signed fee-inclusive maximum/minimum and expiry on-chain.
  Do not reintroduce unbounded instruction names.
- Selling must never depend on the pause, a market's approval or cap, or a third party's
  wallet. Fees accrue in the market account and are withdrawn by separate instructions.
- Every instruction that moves market lamports must end with `check_solvent`.
- Do not run staging scenarios on devnet, deploy contracts, publish images or submit
  wallet transactions as routine validation. Devnet uses test funds only, and deploying
  is an explicit operator action.
- The staging runner refuses an existing validator on port 8899 and resets only its own
  ledger. Do not stop unrelated processes or run `anchor keys sync` to force an address.
- Run Cargo from `engine/`, which has its own pinned toolchain; preserve its lockfile.
- `*.sh` must retain LF endings. All `VITE_*` values are public client configuration.
- Keep existing uncommitted changes, generated identities and keypairs intact. Never
  commit environment files, private keys or cloud tokens.
- Prefer small, verified changes over reorganizing established modules. No new features
  or dependencies are implied by a documentation or maintenance task.
- Agents may push their own feature branches and open or update PRs, but must never
  push to `main` or merge any PR. Only maintainers merge PRs.
