# Startup discovery game program

> Puul is moving to [badges](../README.md#where-puul-is-going), which have no credits and
> no price curve. This page describes the program as it is today. Fix it, but add no
> trading features.

`scout_game` is a free game on Solana test networks. Players get virtual credits,
buy and sell virtual units of startups on a bonding curve, and keep a dated record
of what they found first. Credits and units are numbers in this program's accounts.
There is no token mint, and no instruction can deposit, transfer, redeem or withdraw
them. They have no value.

This is a separate Anchor workspace. It shares one file with the engine: the pricing
in `engine/programs/sol_proj/src/curve.rs`, which `programs/scout_game/curve`
compiles in place.

## Build and test

Needs the versions that CI uses: Rust 1.89.0 (pinned here), Anchor 0.32.3 and Solana
CLI 4.4.2. Run everything from `scout/`:

```sh
cargo test --workspace --locked      # rules, pricing and golden vectors; no Solana tools
anchor build                         # program in target/deploy, IDL in target/idl
cmp target/idl/scout_game.json programs/scout_game/idl/scout_game.json
(cd programs/scout_game/program-tests && cargo test --locked)   # needs the build above
```

The last command runs the built program in an in-process simulator. It uses no
validator and no network.

`anchor build` also writes a random `target/deploy/scout_game-keypair.json`. It does
not match the declared program ID, and it is ignored by git. To run the program
locally, load it at its declared address with
`solana-test-validator --upgradeable-program <program ID> target/deploy/scout_game.so <authority>`.
Do not run `anchor keys sync`.

## Interface

The checked-in [IDL](programs/scout_game/idl/scout_game.json) is the v1 interface, and
CI fails if the build produces a different one. [Golden vectors](programs/scout_game/vectors/v1.json)
give exact results for quotes and one trading history; integers are decimal strings.

If you change the interface, copy `target/idl/scout_game.json` over the checked-in
file and tell the clients. Add errors at the end only. A changed account layout needs
new `-v2` seeds.

| Account | Seeds | Bytes | Rent-exempt lamports |
| --- | --- | --- | --- |
| Config | `config-v1` | 169 | 2,067,120 |
| Season | `season-v1`, season ID (u64 little-endian) | 83 | 1,468,560 |
| Market | `market-v1`, season, startup ID (32 bytes) | 106 | 1,628,640 |
| Player | `player-v1`, season, wallet | 129 | 1,788,720 |
| Enrollment | `enrollment-v1`, season, enrollment ID (32 bytes) | 105 | 1,621,680 |
| Position | `position-v1`, market, player | 97 | 1,566,000 |

Rent is at the default rate. A sponsor pays for Player and Enrollment on `enroll`, and
for Position on the first `buy` in a market. No account is ever closed.

## Rules

- One credit is 1,000,000 microcredits. Every amount is an integer.
- `enroll` grants 10,000 credits. A wallet and an enrollment ID each work once per
  season, and the enroller must co-sign.
- The fee is 5% of the curve amount, rounded down. It goes to the market's `fees`, and
  nothing can take it out.
- An order carries the player's next sequence, a limit that includes the fee, and an
  expiry at most 60 seconds ahead. A price equal to the limit passes.
- One buy is at most 10,000 units, and a market holds at most 100,000.
- A sell needs only the player's signature. A pause, a closed market, a lower cap or
  the end of the season cannot block it.
- After each trade the program checks that the market's reserve equals the curve from
  zero to its supply, and that the season's credits plus reserves plus fees equal all
  grants.

## Roles

| Role | Can do |
| --- | --- |
| Upgrade authority | Create the configuration once; replace the program |
| Admin | Create seasons, pause enrolling and buying, assign the other roles, hand over |
| Approver | Register startups, open or close buying, set a market's cap |
| Enroller | Co-sign enrollments |
| Payer | Pay rent and network fees, nothing else |

Admin, approver and enroller must be three different keys. No role can change a
balance, a position or a price, but the upgrade authority can replace the program
that enforces this.

## Limits to know about

- One grant per person depends on the enroller giving each person one enrollment ID.
  The program only stops a wallet or an ID from being used twice.
- Everything here is public. Startup and enrollment IDs must be random or keyed, never
  a name, an email address or a plain hash of one. A wallet links a player's activity
  across seasons.
- A program cannot read its cluster's genesis hash. `genesis_hash` is what the admin
  stated, so clients must compare it with `getGenesisHash`. Mainnet's hash is refused.
- Events are ordinary logs, which an RPC can truncate. Put one game instruction in a
  transaction, and check account state before you trust an event.
- A lost wallet cannot be replaced within a season.
- Every trade writes the season account, so trades in one season run one at a time.
