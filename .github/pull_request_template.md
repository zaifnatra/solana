## What and why

<!-- One or two sentences. Link the issue: Closes #123 -->

## How I tested

- [ ] `cd engine && cargo test` (engine changes)
- [ ] `cd staging && npm run e2e` (engine or staging changes)
- [ ] `python3 -m unittest discover -s deploy -p 'test_*.py'` (devnet tooling changes)
- [ ] `python3 scripts/check-docs.py` (documentation changes)
- [ ] Changes `curve.rs`: the private copy has a matching update
