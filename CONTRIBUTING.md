# Contributing

1. Open an issue first for anything bigger than a small fix.
2. Make a branch from `main`. Use a descriptive branch name (`codex/...` for agent-created branches).
3. Open a pull request to `main`. Fill in the template.
4. CI must pass. Pull requests are squash-merged, and the branch is deleted after the merge.

You cannot push to `main` directly. Every change goes through a pull request.

## Picking up work

Assign yourself to an issue before you start working on it, and check the
"Files this will touch" section of other assigned issues to avoid overlapping
edits. For the full coordination rules (claiming, claiming files, draft PRs,
and releasing work), see the pinned coordination issue
[#32](https://github.com/zaifnatra/solana/issues/32).

## Checks

For a first checkout, follow [development](docs/DEVELOPMENT.md). The
[documentation map](docs/README.md) links the remaining references. There is no
root npm/Cargo workspace.

CI runs these on every pull request. Run the ones for your change before you push.

| Change | Command |
|---|---|
| Documentation | `python3 scripts/check-docs.py` (offline local-link and anchor check) |
| `engine/` or `staging/` | `cd engine && cargo test`, then `cd staging && npm run e2e` |
| Devnet tooling | `python3 -m unittest discover -s deploy -p "test_*.py"` |

The engine checks need Rust, the Solana CLI (2.3.x or 3.0.x), and Anchor 0.32.1. See [Run it](README.md#run-it). If you do not have them, CI runs the checks for you.

## Where things go

- Engine logic: `engine/programs/sol_proj/src/`. Put pure math in `curve.rs` and add a unit test.
- Local-validator client and scenarios: `staging/`.
- Devnet tooling: `deploy/`.

## The shared curve source

`engine/programs/sol_proj/src/curve.rs` is compiled both by the on-chain program
here and by the private Puul service, whose CI fails if its copy differs from
this file. Treat a change to the curve as a change to both repositories, and
never replace its integer math with floating point.

Curve changes need no validator: `cd engine && cargo test`.

## Documentation and code conventions

- Keep entry-point instructions in README and link to focused guides in `docs/`.
  Update the relevant guide alongside behavior/configuration changes. Put dated QA
  evidence in the pull request, not in `docs/`.
- Rust follows rustfmt and Clippy. Explain non-obvious constraints,
  recovery behavior and transaction assumptions; avoid comments restating syntax.
- Keep shell files LF-terminated. Do not commit generated keys, local environment files or build outputs.
- Keep the curve source stable; the private service compiles this exact file.
  Renaming established directories requires a concrete maintenance benefit and
  updating imports, tests and docs together.
- Include what changed, why, checks run, and any unavailable checks in PRs. Do not
  treat a passing mock/local test as evidence of remote deployment or a wallet fill.
