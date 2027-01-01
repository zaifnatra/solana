# Authority and upgrade rehearsal

How to split the engine's powers between people, move the upgrade authority to a
[Squads](https://docs.squads.xyz/) v4 multisig, and upgrade with a
[verified build](DEVNET.md#reproducible-build-pilot). Rehearse only, on a local chain or
devnet. The engine is unaudited and this is not a mainnet procedure.

Part 1 is a script that runs locally. Part 2 is for operators and has **not been executed**:
it needs real Squads members and devnet transactions.

## Roles

| Role | Can | Cannot | Rehearsal holder |
| --- | --- | --- | --- |
| Upgrade authority | Replace the program; run `initialize_config` once | Call admin instructions directly | Squads vault A |
| Admin | Open and cap markets, pause and resume buying, set guardian, fee wallet and split, replace a market's controller, propose the next admin | Upgrade the program, withdraw the reserve, pause selling | Squads vault B |
| Guardian | Pause buying | Resume, or anything else | One on-call key, held separately |
| Fee wallet | Receive platform fees | Anything else; collection does not need its signature | Squads vault C, or another ordinary wallet |

- The upgrade authority outranks every other role, because new code can change any rule.
  Give it the highest threshold and a time lock.
- Use separate multisigs for A and B if different people should approve. Two vaults of one
  multisig share its members, threshold and time lock, so they separate funds, not people.
- Keep the guardian outside the multisig so that pausing takes one signature. A stolen
  guardian key can only stop buying; the admin replaces it and resumes.
- An admin time lock also delays resuming and replacing a stolen guardian key.
- `update_config` writes guardian, fee wallet and split together. Copy the two values you
  are not changing from the current account.
- Nothing recovers a lost admin except a program upgrade.

## Part 1: local rehearsal

You need the staging dependencies (`npm ci` in `staging/`), Solana CLI 4.4.x, Solana Verify
0.6.2, two different builds of the engine, and their IDL:

```sh
bash scripts/authority-rehearsal.sh validator current.so next.so sol_proj.json
bash scripts/authority-rehearsal.sh surfpool  current.so next.so sol_proj.json
```

Each run uses new keys and a new ledger on `127.0.0.1:18899`, and deletes both afterwards.
Set `REHEARSAL_PORT` to change the port; 8899 is refused. Surfpool runs with `--offline`, so
it reads no remote chain, though version 1.12.0 still tries to contact `cloud.txtx.run` at
startup; block that host if it matters. Surfpool 1.12.0 is the tested version.

The Agave validator is the reference. Treat a Surfpool result as a second opinion, and
investigate any difference on the validator before relying on it.

| Scenario | Expected |
| --- | --- |
| Admin calls `initialize_config` | `Unauthorized`; only the upgrade authority succeeds |
| Upgrade, guardian, fee or unknown key calls admin instructions | `Unauthorized` |
| Guardian pauses, then resumes | Pause works, resume is refused, selling stays open |
| Admin replaces the guardian | The old guardian can no longer pause |
| Platform fees sent to another wallet | `InvalidAddress` |
| Admin proposal cancelled, accepted by a stranger, then accepted properly | Refused, refused, and the old admin loses power |
| Old upgrade authority takes back authority or upgrades | Refused; program hash unchanged |
| New authority upgrades from a hash-checked buffer | Hash matches, configuration, market and roles unchanged, holders can sell everything |

What this does not show:

- No Squads program runs. Ordinary keys stand in for the vaults, so thresholds, time locks
  and signing by a vault address are untested.
- The first program load is not a normal deployment. The validator loads it at genesis and
  Surfpool writes it directly. Writing the buffer and upgrading are ordinary transactions.
- Surfpool simulates the Solana runtime. It has no validators, voting or forks, and passing
  on it says nothing about network congestion or landing a transaction.

## Part 2: Squads rehearsal on devnet

**Not executed.** Each step that sends a transaction is an explicit operator action. Use
only devnet keys and test funds. Squads v4 is at
`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` on
[mainnet and devnet](https://github.com/Squads-Protocol/v4). Confirm that the client you use
supports devnet before starting; if it does not, stop and record that.

> **Use the vault address for every role, never the multisig account address.** Squads
> cannot sign as the multisig account, so an authority given to it is
> [permanently lost](https://docs.squads.xyz/app-guide/developer-assets/programs).

Record for each step: the date, operator, transaction signature, expected and actual result,
or "not run" with the reason. Put the record in the pull request.

### Before any transaction

1. Create the multisigs with at least a 2-of-3 threshold and members on separate devices.
   Give the proposer, voter and executor permissions deliberately. Leave the time lock at
   zero for the first pass, then repeat the upgrade with one set.
2. Write down each multisig account address and each vault address. Have a second person
   derive the vault addresses independently.
3. Send each vault a little devnet SOL. An empty fee wallet may refuse its first collection
   if the amount is below the rent minimum.
4. Run a small transfer out of each vault through propose, approve and execute. This proves
   that the address can sign. Do not continue until it has.

### Hand over the roles

5. Deploy `sol_proj.so` from a passing verification run, built with your program ID. Do not
   use `deploy/devnet.py build` for this, because its output
   [cannot match](DEVNET.md#reproducible-build-pilot). Compare `solana-verify
   get-program-hash` with `executable_hash`.
6. Run `initialize_config` while the deployer still holds the upgrade authority: the caller
   pays for the account. Make the deployer the first admin. This instruction does not check
   that the named admin can sign, so do not name the vault here.
7. As the deployer, call `propose_admin` with vault B. Then execute `accept_admin` from
   vault B. Accepting proves that the vault can sign.
8. From vault B, call `update_config` with the guardian and vault C. Read the account back
   and compare every field.
9. Transfer the upgrade authority to vault A. Prefer Squads' Safe Authority Transfer, where
   both sides sign. The CLI alternative needs `--skip-new-upgrade-authority-signer-check`,
   which removes the protection against a wrong address. Never pass `--final`.
10. Run `solana program show "$PROGRAM_ID" --url https://api.devnet.solana.com` and check that
    `Authority` is vault A. Confirm that the deployer can neither upgrade nor change the
    configuration.

### Upgrade through the multisig

11. Build the new commit with the verification workflow and the same program ID. A second
    person downloads the artifact and checks `binary_sha256` and the commit.
12. Write that `sol_proj.so` to a buffer with `solana program write-buffer`.
13. Transfer the buffer to vault A with `solana program set-buffer-authority`. Check it
    **after** the transfer, because until then the old authority could still change it:
    `solana-verify get-buffer-hash "$BUFFER" --url https://api.devnet.solana.com` must equal
    `executable_hash`.
14. Propose the upgrade. Each approver checks the program ID, buffer address, refund address
    and buffer hash themselves before voting. Squads documents a limit of 10 KiB of growth
    for each upgrade; extend the program first if the new file needs more.
15. Execute and wait until the transaction is finalized. Solana Verify reads finalized
    state, so an earlier check shows the old hash. Then compare `get-program-hash` with `executable_hash`. Check that the
    configuration is unchanged, and that one buy and one sell work.

### Scenarios to record

| Scenario | Expected |
| --- | --- |
| Execute with one approval too few | Refused |
| Execute before the time lock ends | Refused |
| Member without the voter permission approves | Refused |
| Approvers find a buffer hash that does not match | Reject the proposal and close the buffer |
| Guardian pauses with one signature; vault B resumes | Buying stops at once; selling stays open throughout |
| One member key is lost | The rest still reach the threshold and replace the member |
| Roll back to the previous verified build | Same procedure as an upgrade; hash matches the old build |

Stop and keep the current authority if any hash, address or account field is not what you
expected. Do not retry an upgrade until you have checked whether the first one landed.
