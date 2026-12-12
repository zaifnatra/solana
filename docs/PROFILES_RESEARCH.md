# Profiles Phase 0 research and measurements

**Date:** 2026-12-12
**Base commit:** `8cc13be` (`main` / `profiles/implementation`)
**Scope:** Phase 0 of [PROFILES_PLAN.md](PROFILES_PLAN.md) (GitHub issue #27) — source PNG cleanup, bundle baseline, throwaway Worker budget check, embedded wallet provider comparison, Solana DAS provider comparison, and curated WOFF2 font inventory.

Provider choices and real Cloudflare-account measurements remain with the project owner; this document records evidence, trade-offs, and recommendations.

---

## 1. Unused source PNGs moved out of `web/public/images/` (0.1)

Seven unused PNG originals totaling **25,971,187 bytes (24.77 MiB)** were moved from `web/public/images/` to `media-src/`, and `scripts/optimize-media.py` was updated to read from `media-src/` and write WebP outputs into `web/public/images/`.

| File moved to `media-src/` | Size | Active WebP in `web/public/images/` | Active WebP size |
| --- | ---: | --- | ---: |
| `artist_1.png` | 963,463 B | `artist_1.webp` | 25,342 B |
| `artist_2.png` | 82,289 B | `artist_2.webp` | 5,942 B |
| `artist_3.png` | 1,343,012 B | `artist_3.webp` | 37,350 B |
| `artist_4.png` | 253,986 B | `artist_4.webp` | 14,164 B |
| `artist_5.png` | 1,997,490 B | `artist_5.webp` | 51,022 B |
| `friends_bg.png` | 840,404 B | `friends_bg.webp` | 128,218 B |
| `user_profile.png` | 20,490,543 B | `user_profile.webp` | 23,386 B |
| **Total removed from `web/dist/`** | **25,971,187 B** | **WebPs retained** | **285,424 B** |

- `web/public/images/` now holds only the 9 files actively served by `web/src/` and `service/`: `artist_1..5.webp`, `user_profile.webp`, `friends_bg.webp`, `background-poster.webp`, and `background.mp4` (4,918,382 bytes total in `web/dist/images/` vs ~30.9 MB before).
- `git grep` confirmed zero references to any moved `.png` file in `web/src/` or `service/`.
- Verified `scripts/optimize-media.py` runs cleanly against `media-src/` and reproduces byte-identical WebPs for all 7 images.

---

## 2. App JavaScript bundle baseline (0.2)

Measured from `cd web && npm run build` (Vite 7.3.8) at commit `8cc13be` on 2026-12-12, before lazy-loading wallet code (GH-23).

| Asset | Raw size | Gzip size | Note |
| --- | ---: | ---: | --- |
| `dist/index.html` | 0.44 kB | 0.30 kB | Entry HTML |
| `dist/assets/index-CNoMtJwx.css` | 30.17 kB | 6.67 kB | App styles |
| `dist/assets/esm-DuqRqTOL.js` | 31.40 kB | 6.92 kB | Secondary JS chunk |
| `dist/assets/index-B7SBxvm2.js` | 819.50 kB | **254.51 kB** | Main JS bundle (triggers Vite >500 kB chunk warning) |
| **Total JS** | **850.90 kB** | **261.43 kB** | Up from 241 kB gzip at `b5bc7e9` (2026-11-25) |

---

## 3. Throwaway Worker and Section 3 budget check (0.3)

The Phase 0 prototype Worker in `edge/` (`wrangler` 4.173.1, dry-run bundle 31.88 KiB / 9.05 KiB gzip) serves two hard-coded snapshots matching [PROFILES_PLAN.md §5–§11](PROFILES_PLAN.md#5-the-profile-document), a deterministic `waves` SVG pattern, and a shared 404 page on `http://127.0.0.1:8788`:

- `/u/demo` — fan profile: 6 blocks (`identity`, `bio`, 2 `nfts` blocks with 12 NFTs total, `tokens` with 5 artists and month-only dates, `links` with 6 HTTPS links), `waves` pattern background, 2 per-block style overrides, 0 `<script>` tags.
- `/u/artist-demo` — artist profile: 6 blocks (`identity` with artist link, `trade`, `supporters` with 8 supporters, `bio`, 4 `nfts`, 3 `links`), gradient background, 1 deferred `<script>` tag for the external price script.
- `/pattern/waves.svg` — deterministic 12-path SVG pattern.
- `/u/unknown` — shared 404 page with no OpenGraph tags and exact CSP + `X-MTL-Renderer`.

### Page weight vs Section 3 budgets

Measured locally against `wrangler dev --port 8788` with `curl -s --compressed` (verified with Node `zlib` gzip level 6 and brotli):

| Route | Status | Raw bytes | Gzip bytes | Brotli bytes | `<style>` / inline `style=` | `<script>` tags | Section 3 budget | Pass? |
| --- | --- | ---: | ---: | ---: | --- | ---: | --- | --- |
| `/u/demo` (fan) | 200 | 17,519 B | **3,610 B** (3.53 KiB) | 2,984 B | 1 / 0 | 0 | HTML+CSS ≤ 30 KB gzip; JS = 0 KB | Yes (88% under) |
| `/u/artist-demo` (artist) | 200 | 11,173 B | **3,068 B** (3.00 KiB) | 2,582 B | 1 / 0 | 1 (external) | HTML+CSS ≤ 30 KB gzip; JS ≤ 1.5 KB gzip | Yes (90% under) |
| `/pattern/waves.svg` | 200 | 3,201 B | **1,056 B** (1.03 KiB) | 704 B | — | — | ≤ 400 shapes, ≤ 30 KB | Yes (12 shapes, 3.2 KB) |
| `/u/unknown` (404) | 404 | 601 B | **416 B** | 276 B | 1 / 0 | 0 | Exact CSP, no OG tags | Yes |
| `/u/demo` (`If-None-Match`) | 304 | 0 B | 0 B | 0 B | — | — | `ETag` + `304` without rendering | Yes |

Headers verified on `/u/demo` and `/u/artist-demo`:
- `Cache-Control: public, max-age=0, must-revalidate` (`public, max-age=31536000, immutable` on `/pattern/waves.svg`).
- `ETag` combines snapshot tag and `RENDERER_VERSION`; `X-MTL-Renderer` sent on 200, 304, and 404.
- `Content-Security-Policy` uses a per-render SHA-256 hash of the single `<style>` element, forbids inline scripts/styles, and adds `script-src` + `connect-src 'self'` only on artist pages with a Trade block.

### Worker CPU time (local)

| Measurement method | `/u/demo` | `/u/artist-demo` | `/pattern/waves.svg` | `/u/unknown` | Budget |
| --- | ---: | ---: | ---: | ---: | --- |
| In-isolate `Server-Timing` (`workerd` 1 ms clock) | 0–1 ms | 0–1 ms | 0 ms | — | < 5 ms CPU |
| V8 CPU per request (1,000-iter `process.cpuUsage`) | **0.25 ms** | **0.17 ms** | **0.03 ms** | **0.06 ms** | < 5 ms CPU |
| `wrangler dev` local HTTP proxy wall time (n=105+, p50 / p95) | 6 ms / 10 ms | 5 ms / 8 ms | 5 ms / 5 ms | 3 ms / 4 ms | Includes ~3 ms local dev proxy IPC |

**Note for the owner:** Local `wrangler dev` cannot measure Cloudflare's production Workers CPU accounting (Free plan hard limit: 10 ms CPU/request). Deploy `edge/` to a free Cloudflare account (`cd edge && npx wrangler deploy`) and confirm p50/p99 CPU time in the Cloudflare Workers dashboard or `wrangler tail` before Phase 3.

---

## 4. Embedded wallet provider comparison (0.4)

Requirements from [PROFILES_PLAN.md §10 & §14](PROFILES_PLAN.md#14-open-questions):
1. Accepts MTL Minted's own sign-in via **custom JWT + JWKS** (`/.well-known/jwks.json`) so there is only one session system.
2. First-class **Solana** (`ed25519`) embedded wallet support.
3. Supports **user key export** (no permanent lock-in).
4. Minimal client bundle impact and lazy-loadable only on sign-in / wallet flows.

Checked on 2026-12-12 against official documentation and live npm registry metadata:

| Criterion | Phantom Connect (`@phantom/browser-sdk` 2.0.5) | Privy core (`@privy-io/js-sdk-core` 0.82.2) | MetaMask Embedded Wallets / Web3Auth (`@web3auth/no-modal` 11.5.1) |
| --- | --- | --- | --- |
| **Custom JWT + JWKS auth** | Limited / not self-serve JWKS; SDK focuses on Phantom-hosted Google/Apple social auth and injected extension. Requires a Portal `appId` | **Yes** — native Custom Auth / OIDC via JWKS URL in dashboard (`loginWithCustomAccessToken`) | **Yes** — native Custom JWT / JWKS auth connection (`iss`, `aud`, `sub`, JWKS URL) |
| **Solana embedded wallet** | **Yes** — native Solana namespace, sponsored tx support | **Yes** — native SVM/Solana embedded wallets (`signMessage`, `signTransaction`, `signAndSendTransaction`, `@solana/kit` compatible) | **Yes** — native Solana `ed25519` key derivation and signing |
| **Key export** | Restricted / not exposed as a standard developer-triggered raw key export API on embedded TEE wallets | **Yes** — client-side `exportWallet` (and server-side export API) available on all tiers | **Yes** — configurable via `enableKeyExport` / dashboard settings |
| **Onboarding availability** | **Blocked for new apps:** Phantom Portal has paused new developer sign-ups and new App ID issuance (existing App IDs keep working) | Open self-serve dashboard | Open self-serve MetaMask Developer Dashboard |
| **Package footprint (npm unpacked)** | 336 KB (`@phantom/browser-sdk`, 5 files); lean deps (`bs58`, `jose`, `tweetnacl`, `axios`) | 1.42 MB (`@privy-io/js-sdk-core`, 17 files); vanilla JS, no React, no EVM/XRPL/telemetry bloat | **2.72 MB** (`@web3auth/no-modal`, 209 files) + 1.86 MB if adding `@web3auth/modal`; pulls in `ethers`, `xrpl`, `ripple-keypairs`, `@walletconnect/sign-client`, `@segment/analytics-next`, `@toruslabs/loglevel-sentry` |
| **Free tier** | Free (when Portal access exists) | **0–499 MAU free** (up to 50,000 signatures/mo) | **Up to 1,000 MAW free** (Base plan) |
| **Paid pricing** | Free | **$299/mo** (500–2,499 MAU); **$499/mo** (2,500–9,999 MAU); 10k+ PAYG ($2,000 base + $0.05/MAU) | Starts at **$69/mo** above 1,000 MAW |
| **Sources** | [Phantom Browser SDK docs](https://docs.phantom.com/sdks/browser-sdk), [npm](https://www.npmjs.com/package/@phantom/browser-sdk) | [Privy Core JS recipe](https://docs.privy.io/recipes/core-js), [Privy pricing](https://www.privy.io/pricing), [npm](https://www.npmjs.com/package/@privy-io/js-sdk-core) | [MetaMask Embedded Wallets Solana JS docs](https://docs.metamask.io/embedded-wallets/connect-blockchain/solana/javascript/), [MetaMask pricing](https://metamask.io/developer/), [npm](https://www.npmjs.com/package/@web3auth/no-modal) |

### Recommendation (0.4 — owner decides)

**Recommend Privy (`@privy-io/js-sdk-core`, or lazy-loaded `@privy-io/react-auth` on sign-in/export flows):**
- **Phantom Connect** is currently blocked for new projects because Phantom Portal paused new App ID sign-ups, and lacks documented self-serve JWKS + raw key export parity.
- **Privy** meets every architectural requirement cleanly (JWKS custom auth, first-class Solana, user key export on all tiers) with a much cleaner dependency graph and no bundled third-party analytics/telemetry (`@segment/analytics-next`, Sentry) or unrelated chain SDKs (`ethers`, `xrpl`) that `@web3auth/no-modal` pulls in.
- **Cost trade-off to weigh:** Privy's jump from 499 MAU ($0) to 500–2,499 MAU ($299/mo) is steeper than MetaMask Embedded Wallets' 1,000 MAW ($0) to $69/mo step. If keeping early growth under $100/mo is the top priority and the team is willing to isolate `@web3auth/no-modal` behind a dynamic import (and audit/disable telemetry), MetaMask Embedded Wallets is the viable budget alternative.

---

## 5. Solana DAS provider comparison (0.5)

MTL Minted uses two Metaplex DAS JSON-RPC methods from the Rust service only (server-side, key never exposed to browsers):
- `getAssetsByOwner` — paged by the editor's NFT picker (rate-limited per account).
- `getAssetBatch` — one call per publish and per background refresh (up to 62 assets per profile; max 1 refresh per 15 minutes per visited profile = ≤ 96 calls/day/profile; 0 calls for profiles without NFTs).

Checked on 2026-12-12 against official provider documentation and pricing schedules:

| Provider | Free allowance | DAS rate limit | Credit / CU cost per call | Effective price per DAS call (paid) | Cached media (`cdn_uri`) | Sources |
| --- | --- | --- | --- | --- | --- | --- |
| **Helius** | **1,000,000 credits/mo** (= **100,000 DAS calls/mo**) | **2 req/s** DAS on Free; **10 req/s** Developer ($49/mo, 10M credits = 1M DAS calls); 50 req/s Business ($499/mo) | **10 credits** for both `getAssetsByOwner` and `getAssetBatch` (up to 1,000 IDs/call) | **$0.000049–$0.000050 / call** ($49 / 1M calls on Developer; $5 / 1M overage credits) | **Yes** (`cdn_uri` Cloudflare image proxy in DAS response) | [Helius DAS docs](https://www.helius.dev/docs/api-reference/das/getassetsbyowner), [Helius billing/pricing](https://www.helius.dev/pricing) |
| **Alchemy** | **30,000,000 CUs/mo** (= **62,500 `getAssetsByOwner` calls/mo**) | Governed by CU/sec throughput cap (~200+ CU/s on free/PAYG tiers) | **480 CUs** for `getAssetsByOwner`; **80 CUs** for `getAsset` (160–480 CUs for multi-asset queries) | **~$0.00025 / `getAssetsByOwner`** (PAYG ~$0.52 / 1M CUs) | No Helius-equivalent `cdn_uri` | [Alchemy Solana DAS docs](https://www.alchemy.com/docs/reference/solana-das-api), [Alchemy pricing](https://www.alchemy.com/pricing) |
| **QuickNode** | **10M API credits trial** (no large perpetual free DAS tier; Build plan starts at **$49/mo** for 80M credits) | Tier-based RPS (15–50+ RPS) | **60 API credits** for `getAssetsByOwner` / `getAsset*` (Metaplex DAS add-on) | **~$0.000037 / call** on $49/mo Build (1.33M calls/mo) | No | [QuickNode Solana DAS docs](https://www.quicknode.com/docs/solana), [QuickNode pricing](https://www.quicknode.com/pricing) |
| **Triton One (`rpcpool`)** | **None** ($50 prepaid stablecoin deposit minimum) | Flexible / un-gated burst limits | Flat PAYG: **$50 / 1M Metaplex API calls** + **$0.08 / GB** egress | **$0.000050 / call** + bandwidth | No | [Triton One DAS docs](https://docs.triton.one/), [Triton One pricing](https://triton.one/pricing) |
| **Shyft** | Limited dev gateway; focused on gRPC streaming & GraphQL SuperIndexers (production tiers from **~$199/mo**) | Concurrency / RPS throttled (~10 RPS entry) | Plan/stream-based rather than standard DAS credit table | Higher entry floor (~$199/mo) | No | [Shyft docs & pricing](https://shyft.to/pricing) |

### Cost math for MTL Minted

- **100 active NFT profiles** refreshing on visits (worst case 96 refreshes/day × 30 days = 2,880 `getAssetBatch` calls/profile/month; realistic active traffic ~5–15 refreshes/day = 150–450 calls/profile/month):
  - Realistic: **15,000–45,000 DAS calls/month** → **$0/mo** on Helius Free (100,000 DAS calls/mo) or Alchemy Free (62,500 calls/mo).
  - Heavy (1,000 active NFT profiles ≈ 300,000 DAS calls/month): **$49/mo** on Helius Developer (1,000,000 DAS calls/mo, 10 req/s) or **~$15/mo** + bandwidth on Triton One PAYG.

### Recommendation (0.5 — owner decides)

**Recommend Helius:**
- Largest perpetual free DAS allowance (**100,000 DAS calls/month** at a flat 10 credits for both `getAssetsByOwner` and `getAssetBatch` up to 1,000 IDs).
- Native **`cdn_uri`** cached image URLs in DAS responses directly support [PROFILES_PLAN.md §10 (Copying media)](PROFILES_PLAN.md#copying-media), avoiding flaky public IPFS/Arweave gateways during background media ingestion.
- Simple $49/mo upgrade path (1M DAS calls/mo, 10 req/s) once traffic outgrows the Free tier's 2 req/s DAS cap. The Rust service's per-account picker throttle, 15-minute `refresh_not_before` guard, and `429` exponential backoff handle the 2 req/s cap safely during early launch.

---

## 6. Curated fonts summary (0.6)

All 20 curated families (36 WOFF2 files) and 20 license texts are committed under `web/profile-assets/fonts/` with full build commands and per-file sources in `web/profile-assets/fonts/README.md`.

- **Counts:** 20 families (5 sans, 4 serif, 3 mono, 5 display, 3 handwriting), **36 `.woff2` files** (weights 400 and 700, except `bebas-neue`, `archivo-black`, `abril-fatface`, and `permanent-marker` at 400 only), and **20 `LICENSES/{id}.txt` files** (19 SIL OFL 1.1, 1 Apache 2.0).
- **Subset:** Basic Latin (`U+0020-007E`), Latin-1 Supplement (`U+00A0-00FF`), Latin Extended-A (`U+0100-017F`), General Punctuation (`U+2000-206F`), and Euro (`U+20AC`). Variable fonts instanced to static weights before subsetting (`fvar` table verified absent in all 36 files).
- **French coverage check:** **36/36 files pass** for `à é è ê ç œ « »` and `À É È Ê Ç Œ` (0 missing glyphs).
- **Sizes vs Section 3 budget (2 files, 60 KB total):**
  - Total across all 36 files: **614,852 bytes (600.4 KiB)**
  - Average per file: **16.68 KiB**
  - Smallest: `bebas-neue-400.woff2` (**8.23 KiB**)
  - Largest: `caveat-700.woff2` (**28.93 KiB**)
  - Worst-case 2-file pair (`caveat-700` + `permanent-marker-400`): **57.51 KiB (58.89 KB)** — every possible 2-file pair fits under the 60 KB budget. Typical pairs (e.g. `space-grotesk-700` + `inter-400`) total **~29.2 KiB**.

---

## 7. Open decisions for the project owner

1. **Cloudflare-account Worker CPU verification (0.3):** Deploy `edge/` to a free Cloudflare account and record real p50/p99 CPU time against the 5 ms target / 10 ms free-tier limit.
2. **Embedded wallet provider (0.4):** Choose between **Privy** (recommended: clean JWKS + Solana + key export, no telemetry bloat; 499 MAU free, $299/mo next tier) and **MetaMask Embedded Wallets** (1,000 MAW free, $69/mo next tier; heavier SDK with telemetry/multi-chain deps).
3. **Solana DAS provider (0.5):** Choose **Helius** (recommended: 100k DAS calls/mo free, 10 credits/call flat, `cdn_uri` proxy) or an alternative (`Alchemy`, `QuickNode`, `Triton One`).
