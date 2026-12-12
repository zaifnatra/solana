# Security

The Rust service is a paper-trading sandbox. It never accepts real deposits,
private keys, or wallet signatures. The optional browser devnet path signs test
transactions through the user's wallet and submits them directly to Solana RPC;
it does not send them to the paper API. The Anchor program is experimental and
has not been independently audited. Repository documentation does not certify
the version or configuration running on a remote host.

For sensitive vulnerabilities, use the repository's private GitHub vulnerability
reporting feature if enabled. Otherwise contact a maintainer privately before
publishing exploit details. Include affected version, reproduction steps, impact,
and a proposed fix when available. Do not include tokens or personal information.

Operators should use TLS, protect account creation at ingress, restrict database
and backup access, and apply dependency updates. Bearer tokens grant access to a
paper account; treat them as credentials. This version has no account recovery,
credential rotation, or revocation endpoint. Do not use it as a real-money service.

The browser stores raw paper bearer credentials in localStorage; an XSS or access
to that browser profile can expose them. Pending paper requests use per-tab
sessionStorage, and each holds a copy of the credential it was sent with until its
result is known; devnet recovery records use separate localStorage keys. Treat
browser failure captures, receipt exports, database files and backups as private.
Never put keypairs, seed phrases or private RPC tokens in `VITE_*` values: those
are compiled into public JavaScript. See [configuration](docs/CONFIGURATION.md).
