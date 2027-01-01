# Devnet deployment

`deploy/devnet.py` prepares, builds, deploys and registers artists for your own copy
of the engine on Solana devnet. Devnet tokens have no monetary value. There is no
mainnet path, and nothing here deploys automatically.

## Prepare and build

Prerequisites: the repository's pinned Rust
engine toolchain, Solana CLI 4.4.x, Anchor 0.32.3, Node, and the locked staging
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
outputs, then replaces only that copy's declared program ID.
It writes an isolated Anchor config and copies the program identity into the local
build directory. The shared engine source, original program identity, and staging
configuration are unchanged. An existing prepared workspace is not overwritten;
move it aside and prepare again after changing source/configuration.

`build` validates the resulting IDL's program ID and bounded trade ABI. It emits public IDL and build hashes under `deploy/devnet-state/public/`.
It does not deploy. CLI errors retain diagnostics in a private mode-600 log under
`deploy/devnet-state/logs/`; inspect those locally, redact before sharing.

The workflow accepts only `https://api.devnet.solana.com` and checks the RPC genesis
against the full RPC genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`. It ignores the Solana CLI's global
network settings. It rejects mainnet/testnet/custom RPC URLs and mismatching genesis
responses. This deliberately excludes paid/provider endpoints from the first setup.

## Deploy and register artists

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

`register` also creates the platform configuration, with the payer as admin and guardian,
and opens each market. In the configuration, `startup_share_bps` is the startup's part of
the 5% fee (5000 is half) and each artist's `max_supply` is its supply cap. Rerunning
applies a changed cap. If the on-chain configuration differs from the file, it stops.

## Generated manifest

The emitted `deploy/devnet-state/public/devnet-markets.json` contains no keys:

```json
{
  "version": 1,
  "abi_version": 3,
  "cluster": "devnet",
  "genesis_hash": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "program_id": "<generated program public key>",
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

## Reproducible build pilot

The **Verifiable engine build** workflow builds the committed engine twice, in fresh
directories, with Solana Verify 0.6.2 and the pinned Linux amd64 Agave 4.4.2 image. It
fails if the two executable hashes differ. Both builds target SBPF v3, because
[networks no longer accept new v0 programs](DEVELOPMENT.md#on-chain-development).

It runs on pull requests that change the engine, the script, the toolchain or the
workflow. It can also be started by hand once the workflow is on `main`; GitHub does not
offer manual runs before that. For a manual run, leave `program_id` blank to use the source
declaration, or enter a public program address. The override rewrites `declare_id!` the
same way `prepare` does. The workflow needs no key and deploys nothing.

A passing run publishes `sol_proj.so`, the IDL and `build.json`, which records the source
commit, program ID, toolchain and hashes. To compare a deployed program, run this read-only
command and check its output against `executable_hash`:

```sh
solana-verify get-program-hash "$PROGRAM_ID" --url https://api.devnet.solana.com
```

The hashes match only if the deployed file is the `sol_proj.so` from that run, built with
the same program ID. **A program deployed by `deploy/devnet.py` will not match.** That tool
runs `anchor build`, and Anchor 0.32.3 selects platform-tools v1.51.1; Solana Verify uses
the image's default, v1.57. Different compilers give different bytes from the same source.
Also compare `executable_hash`, not `binary_sha256`: Solana Verify ignores trailing zero
bytes, which the loader adds as padding.

To run it without GitHub Actions, use Linux amd64 with Docker, Python 3, Solana Verify 0.6.2
and Anchor 0.32.3 on `PATH`. The script builds the current commit, not uncommitted changes,
and requires an empty output directory.

```sh
bash scripts/verify-build.sh /path/to/empty/output "$PROGRAM_ID"
```

See the [authority rehearsal](AUTHORITY_REHEARSAL.md) for using a verified build in a
multisig upgrade.
