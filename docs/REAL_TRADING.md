# Devnet: wallet-signed artist tokens

The next execution mode is **devnet artist-token trading**. Visitors browse freely;
a wallet is needed when they approve a trade. Existing paper balances never become
real SOL and are never merged with on-chain balances. The original design remains.

This repository supplies source code and preparation tooling, not a deployed
devnet market manifest or evidence of a live wallet trade. Local-validator and
mocked test coverage do not establish remote deployment. **No real-money mode is
implemented.** Devnet uses test tokens with no monetary value. The file retains
its existing path so inbound documentation links continue to work.

## Implemented scope

The browser reads Solana accounts and submits wallet-signed bounded trades directly
to RPC. The Rust paper service is not a custodian, devnet indexer, transaction relay,
or onramp. It never converts paper cash/positions to chain assets. The manifest
identifies configured markets; names/symbols in the paper database do not establish
on-chain ownership. There is no implemented mainnet launch or payment integration.

## Execution boundary

The devnet client reads actual artist profiles, reserves, token mints and holdings
from Solana. It builds a bounded trade instruction, asks the wallet to sign, submits
it, tracks the transaction, and refreshes confirmed state. A quote is not a fill.
An RPC timeout is not proof that a submitted trade failed. Clients must resolve the
original signature before retrying a logically new trade.

Trade ABI version 2 uses distinct `buy_token_bounded` and `sell_token_bounded`
instructions with maximum total debit for buys, minimum net proceeds for sells,
and an expiry timestamp for both. New Anchor discriminators ensure an old program
rejects these instructions instead of ignoring appended arguments. These bounds are enforced by the program, not only
by UI validation. The program, network, fee destination, and artist/mint addresses
are explicit deployment configuration. Display names and symbols are not identity.

The paper service's SHA-256 receipt journal is an integrity feature for paper
receipts; it does not settle or authorize these wallet transactions. See
[blockchain coverage](BLOCKCHAIN_COVERAGE.md) for the distinction.

## Reproducible devnet preparation

Prerequisites: the repository's pinned Rust
engine toolchain, Solana CLI 2.3.x, Anchor 0.32.1, Node, and the locked staging
JavaScript dependencies (`npm ci` in `staging/`). The scripts do not install tools.
Do not run staging's random scenario against devnet: its faucet/funding assumptions
are for a fresh local validator.

Everything private/generated lives in ignored `deploy/devnet-state/`. The local
configuration `deploy/devnet.config.json` is also ignored. Keep both out of Docker
contexts, commits, shared screenshots, and issue attachments. The fee wallet is a
wallet you explicitly choose and control; it is not a copied historical constant.
Never reuse mainnet keys for these steps. Path isolation cannot identify a mainnet
key that someone manually copies into the devnet directory.

After the tools are installed, run these commands locally from the repository root:

```sh
umask 077
mkdir -p deploy/devnet-state/keys
# These commands create LOCAL DEVNET-ONLY keys; --silent suppresses secret output.
solana-keygen new --no-bip39-passphrase --silent --outfile deploy/devnet-state/keys/payer.json
solana-keygen new --no-bip39-passphrase --silent --outfile deploy/devnet-state/keys/artist.json
solana-keygen new --no-bip39-passphrase --silent --outfile deploy/devnet-state/keys/fee.json
cp deploy/devnet.config.example.json deploy/devnet.config.json
solana-keygen pubkey deploy/devnet-state/keys/fee.json
```

Put that last **public key** in `platform_wallet` in the local configuration and
choose the artist's symbol/name. Keys stay on your machine; never paste keypair
contents into chat. Then create the separate program identity:

```sh
python3 deploy/devnet.py init-program
python3 deploy/devnet.py preflight
python3 deploy/devnet.py prepare
python3 deploy/devnet.py build
```

`prepare` copies `engine/` into `deploy/devnet-state/workspace/`, excluding build
outputs, then replaces only that copy's declared program ID and fixed fee wallet.
It writes an isolated Anchor config and copies the program identity into the local
build directory. The shared engine source, original program identity, and staging
configuration are unchanged. An existing prepared workspace is not overwritten;
move it aside and prepare again after changing source/configuration.

`build` validates the resulting IDL's program ID, fee destination, and bounded
trade ABI. It emits public IDL and build hashes under `deploy/devnet-state/public/`.
It does not deploy. CLI errors retain diagnostics in a private mode-600 log under
`deploy/devnet-state/logs/`; inspect those locally, redact before sharing.

The workflow accepts only `https://api.devnet.solana.com` and checks the RPC genesis
against the full RPC genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`. It ignores the Solana CLI's global
network settings. It rejects mainnet/testnet/custom RPC URLs and mismatching genesis
responses. This deliberately excludes paid/provider endpoints from the first setup.

## Explicit devnet deployment and artist registration

These are **explicit operator actions**, not automatic setup or test steps.
Fund only the dedicated devnet payer, artist authority, and fee wallet using the
[Solana devnet faucet](https://faucet.solana.com/). Check their public addresses with
`solana-keygen pubkey`. The payer pays deployment/transaction fees, the artist
pays profile/mint rent, and the fee wallet must exist as an ordinary system wallet.
The scripts do not purchase SOL, call payment services, request airdrops, or move
funds between your wallets.

```sh
# These two commands submit transactions using valueless DEVNET SOL.
python3 deploy/devnet.py deploy
python3 deploy/devnet.py register
```

The program keypair is distinct from all wallet identities. For this test deployment,
the payer retains upgrade authority; **this is not a mainnet custody recommendation**.
The registration tool rechecks genesis, program ownership, deployed bytes against the
local build, and upgrade authority before registering artists. It derives the PDAs,
checks existing records rather than duplicating them, and verifies profile/mint
ownership, authorities, decimals and supply. Mint supply may be less than the curve
counter after holders burn tokens directly; it must never exceed that counter.
It generates the public manifest only
after all configured artists pass. Partial registration may have succeeded if a later
artist fails; rerunning verifies existing artists and continues missing registrations.

## Public deployment manifest

The emitted `deploy/devnet-state/public/devnet-markets.json` contains no keys:

```json
{
  "version": 1,
  "abi_version": 2,
  "cluster": "devnet",
  "genesis_hash": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "program_id": "<generated program public key>",
  "platform_wallet": "<chosen fee-wallet public key>",
  "markets": [{
    "symbol": "DEMO",
    "name": "Your devnet artist",
    "artist_authority": "<artist public key>",
    "artist_profile": "<derived profile PDA>",
    "token_mint": "<derived mint PDA>"
  }]
}
```

There are 1–16 markets with unique symbols of 2–12 uppercase letters/digits,
starting with a letter.
The frontend independently validates the manifest and on-chain accounts; absent or
invalid configuration fails closed instead of showing fake on-chain markets.

After successful registration, copy **only the public manifest** into
`web/public/devnet-markets.json`. Set build-time environment:

```dotenv
VITE_TRADING_MODE=devnet
VITE_SOLANA_RPC_URL=https://api.devnet.solana.com
VITE_DEVNET_MANIFEST_URL=/devnet-markets.json
```

The default mode is `paper`. The devnet experience is at `/devnet`; do not silently
switch existing paper trades or balances. Vite variables are public browser values,
so no private keys, server API secrets, or private RPC credentials belong there.
Docker builds must receive the same explicit build arguments and public manifest;
private deployment state must never be copied into an image. A new image must be
built for a changed Vite configuration.

## Mainnet is a separate launch decision

Mainnet is outside this implementation. Contract audit, upgrade/fee authority
management, operational recovery, RPC reliability, asset identity, product rights
and jurisdiction-specific requirements remain separate launch decisions. This
guide makes no legal conclusion or vendor integration promise. Changing
`VITE_TRADING_MODE` does not enable mainnet; network checks reject other genesis
identities. Keep these boundaries intact during maintenance.

## Offline validation

```sh
python3 -m unittest discover -s deploy -p 'test_devnet.py'
node --check deploy/devnet-register.mjs
```

The tests mock CLI processes and verify network rejection, selected fee identity,
key isolation/permissions, preservation of shared source, configuration drift,
ABI checks, and private failure diagnostics. They do not prove that Anchor compiled,
that the devnet deploy succeeded, or that a wallet trade landed. Complete engine
local-validator tests and then the explicit devnet buy/sell acceptance flow before
claiming those outcomes.
