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

The engine checks need Rust, the Solana CLI (2.3.x), and Anchor 0.32.1. See [Run it](README.md#run-it). If you do not have them, CI runs the checks for you.

After artist-page API/UI changes, run `npm run test:artist:browser` in `web/`
against a disposable service (`MTL_TEST_URL`, as for `test:e2e`). It covers editing,
validation, featured-release selection/clearing, reload persistence, anonymous
viewing and responsive layouts. It creates paper accounts and releases.

`npm run test:client` checks paper-client response validation and browser storage.

`npm run test:recovery:browser` checks denied storage and malformed-receipt recovery
with mocked API responses. Set `MTL_TEST_URL` to a local running frontend, as for
`test:e2e`. The existing `test:e2e` suite requires a disposable backend database.

## Where things go

- Engine logic: `engine/programs/sol_proj/src/`. Put pure math in `curve.rs` and add a unit test.
- The frontend calls the paper API only through `web/src/engine/index.js`; the Solana engine is separate.
- Use `make dev` for Docker hot reload, or the native two-terminal flow in the README.
- Browser smoke tests create practice accounts, markets, releases, and trades. Never point them at a shared production database.
- Optimized media is checked in. To regenerate it, install Pillow and run `python3 scripts/optimize-media.py`; video poster regeneration also needs ffmpeg or `--poster-frame`. Preserve originals and their attribution.
- UI styles follow `.agents/skills/mtl-design/SKILL.md`.

## The shared curve source

`engine/programs/sol_proj/src/curve.rs` is compiled both by the on-chain program
here and by the private Puul service, whose CI fails if its copy differs from
this file. Treat a change to the curve as a change to both repositories, and
never replace its integer math with floating point.

Curve changes need no validator: `cd engine && cargo test`.

## Documentation and code conventions

- Keep entry-point instructions in README and link to focused guides in `docs/`.
  Update the relevant guide alongside behavior/configuration changes. Keep dated
  QA reports as historical evidence rather than rewriting their observations.
- Rust follows rustfmt and Clippy; JavaScript in `staging/` follows the checked-in
  Prettier configuration. Explain non-obvious constraints,
  recovery behavior and transaction assumptions; avoid comments restating syntax.
- Keep shell files LF-terminated. Do not commit generated databases, keys, backups,
  browser credentials, local environment files or build outputs.
- Keep the curve source stable; the private service compiles this exact file.
  Renaming established directories requires a concrete maintenance benefit and
  updating imports, tests and docs together.
- Include what changed, why, checks run, and any unavailable checks in PRs. Do not
  treat a passing mock/local test as evidence of remote deployment or a wallet fill.
