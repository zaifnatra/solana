# Blockchain concepts in the engine

This maps the SOEN 321 "Blockchain overview" lecture (Set 10, 20 pages) to the Anchor
program in this repository. The lecture PDF is not redistributed. The hosted Puul app
is centralized paper trading and does not settle through this program.

| Lecture concept | In this repository |
| --- | --- |
| Transactions and smart contracts (pp. 3, 7, 13) | `engine/programs/sol_proj/src/lib.rs`: artist registration, reserve-backed buy/mint and sell/burn instructions |
| Authorized writers versus readers (p. 8) | Anchor `Signer` accounts and PDA, mint and owner constraints |
| Hash-linked data, genesis, timestamps (pp. 3–6) | Supplied by the Solana ledger |
| Double-spending prevention (pp. 16–17) | Token burns, reserve checks and transaction signers |
| Peer networking, consensus, replication, forks (pp. 6–7, 15) | Delegated to the Solana network |
| Proof of work, Hashcash, nonce mining (pp. 16–20) | Intentionally absent |
| NFTs, supply chains, external truth (pp. 13–14) | Artist metadata and fungible tokens only. Nothing proves that an artist controls real-world rights |

This is not a claim that the program is deployed on mainnet or independently audited.
Solana's [transaction documentation](https://solana.com/docs/core/transactions)
describes the network's signature and atomicity guarantees.
