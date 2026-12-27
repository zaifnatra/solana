# Market launch rehearsal

Run from the Solana repository root with Anchor, Solana CLI and Node installed.
Port 8899 must be free. The runner builds the engine and starts a disposable
loopback validator. All signers are throwaway local keys.

```sh
(cd staging && npm ci)
bash scripts/market-burst.sh --launch
```

To exercise the MTL Ops fee instructions, use a trusted local checkout with
the ABI 3 client. This executes code from that checkout. With the repositories
side by side, run the following commands.

```sh
web=$(cd ../mtl-ops/web && pwd) || exit 1
(cd "$web" && npm ci && npm run test:devnet) &&
    MTL_WEB_DIR="$web" bash scripts/market-burst.sh --launch
```

The test follows a closed registration through approval and a purchase at
the supply cap. It rotates the controller, sets a payout wallet, prepares
a claim and lets another trade settle before submitting it. The payout must
include the additional fees and leave the reserve intact. Finally the trader
redeems the remaining supply while buys are closed and the recipients withdraw
both fee shares. Success prints JSON and exits zero.

The optional client supplies market decoding and payout instructions. Anchor
builds registration, administrative actions and trades. The test does not
exercise a browser wallet, deploy a contract or use real funds.
