# Customizable profiles: architecture and build plan

Every MTL Minted account gets a page at `/u/username`: a small digital gallery that the owner arranges and styles, and that anyone can open without a wallet. This file is the plan for that page, its editor, and the code around it.

**Status: plan.** Nothing here is built yet. The guides in `docs/` describe the current code, and this file describes changes to it.

It builds on `main` at `d5a38c2`, which has the same code as PR #7 (`806315a`): the React app, the Rust/Axum service with SQLite on one DigitalOcean Droplet, paper trading, and the optional devnet trade page. It was revised on 2026-12-11 after a design review, then checked against the repository guides in PR #8. [Section 16](#16-review-log-2026-12-11) records the outcome of each review point, and [section 13](#13-conflicts-to-resolve) lists the documented behavior this plan changes.

Labels used below:
- **Decided**: chosen by the project owner on 2026-11-24/25 or 2026-12-11.
- **Open**: listed in [Open questions](#14-open-questions) with a default.

## 1. Vision

From the project description: *a large part of owning things is being able to show them off.* Today that takes a wallet login or a screenshot. MTL Minted gives each person a link instead.

Four rules follow from that:

1. **A link is enough.** Visitors need no account, no wallet, and almost no JavaScript. The link keeps working while the app server is down.
2. **It should look like its owner.** Any color, rounding, font, background, and arrangement.
3. **Culture over price.** Profiles show support, not portfolio value. No price charts, and no holding shows a SOL or dollar value.
4. **Very light on the computer.** When a person is only looking at a profile, the page should sit at about 0% CPU and GPU.

## 2. Decisions

| Topic | Decision | Status |
|---|---|---|
| Layout | Bento grid. Each block has a size, and all blocks sit in one ordered list. 4 columns on desktop, 2 on tablet, 1 on phones | Decided 2026-12-11 (replaces the freeform snap grid) |
| Styling | Profile theme, plus overrides on any block. No custom CSS | Decided |
| Sign-in | Google with an embedded wallet, or your own wallet. One session system, in the Rust service | Decided |
| Token details | Owner chooses. Amount and "supporter since" by default; amounts or single tokens can be hidden; value is never shown | Decided |
| Token source | Paper holdings from the Rust service in v1. On-chain holdings in phase 6 | Decided 2026-12-11 |
| NFTs | Any Solana NFT in a linked wallet, all treated the same | Decided |
| Artists and fans | One profile system. Artists get extra blocks | Decided |
| Backgrounds | Solid color, gradient, an owned NFT, or a generative pattern (one pattern in v1). No uploaded images or video | Decided |
| Fonts | Curated, self-hosted list | Decided |
| Extra blocks | Bio, links | Decided |
| Friends | A private list that only its owner sees. No counts and no public list | Decided |
| Visibility | Public at `/u/username`, with a private switch. Nothing is public before the first Publish | Decided |
| Backend | Main's Rust service and SQLite hold accounts, drafts, and checks. Cloudflare R2 holds published profiles and media. A Cloudflare Worker serves `/u/*` | Decided 2026-12-11 |
| Front end | React stays for the app and the editor. TypeScript for new code. Profile pages are plain HTML and CSS from one shared renderer | Decided 2026-12-11 (replaces Preact) |

## 3. Keeping it light

### What the app costs today

Checked on `main` at `806315a` on 2026-12-11. JavaScript was last measured on 2026-11-25, at `b5bc7e9`.

| Item | Size | Note |
|---|---|---|
| JavaScript | 241 KB gzip at `b5bc7e9` | Wallet code loads on every page, and main adds the devnet client. Re-measure in phase 0 |
| `background.mp4` | 4.6 MB | Has a poster, and a still image for reduced-motion users. Otherwise it decodes continuously on Discover and Profile |
| Images | WebP, 6–128 KB each | Done in PR #7. The original PNGs (about 26 MB, including the 20.5 MB `user_profile.png`) are unused but still in `web/public/`, so every build copies them |
| `backdrop-filter: blur` | 10 rules | GPU cost on every scroll over video |

### Stack

- **Visitors get finished HTML and CSS from Cloudflare.** A Worker renders `/u/username` from the published snapshot in R2. Fan profiles run no JavaScript.
- **One renderer.** `web/src/profile/render.ts` is plain TypeScript with no framework. It turns a snapshot into HTML and CSS. The editor shows its output in the preview and the Worker runs the same function, so the preview and the page cannot drift apart. A renderer fix reaches every profile on the next Worker deploy, with no re-rendering job.
- **React stays** for the app and the editor's panels. Profile pages never load it. Preact measured smaller (5.8 KB against 69.3 KB gzip on 2026-11-25), but that only matters on pages that ship a framework. Here those are only the signed-in app, which is React and grew a lot in PR #7.
- **TypeScript for new code.** The repo has no type-check step today (`docs/TESTING.md` in PR #8), so phase 1 adds `typescript`, a `tsconfig.json`, and an `npm run typecheck` step in CI. Existing `.jsx` files stay as they are.
- **The Trade block has no wallet code.** Buy and Sell are links into the app's existing trade dialog, and a 1 KB script fills in the live price. The service computes that price, so the browser does no pricing math.
- **Wallet code loads only where it is used:** signing in, linking a wallet, and the devnet page. New wallet code uses Wallet Standard directly. Moving main's devnet client from `@solana/web3.js` (97.9 KB gzip) to `@solana/kit` (20.8 KB) is worth doing, but it is separate from this plan.
- **No general UI, animation, or drag-and-drop library.** Reordering one list needs only pointer events and Move up / Move down buttons.

### Budgets

CI renders the fixture profiles and fails when one goes over.

| Measure | Fan profile | Artist profile |
|---|---|---|
| JavaScript before interaction | 0 KB | 1.5 KB gzip (price script) |
| HTML + CSS | 30 KB gzip | 30 KB gzip |
| Images in the first screen | 300 KB | 300 KB |
| Fonts | 2 files, 60 KB total | 2 files, 60 KB total |
| Idle CPU after load | about 0% | about 0% |
| Worker CPU per page view | under 5 ms (the free plan stops at 10 ms) | same |
| Editor (loaded only by the owner) | 60 KB gzip on top of the shared React app, without wallet code | same |

Rules that keep it there:
- No `backdrop-filter`, video, endless animation, or idle `requestAnimationFrame` loop on profiles. Use translucent colors instead of blur.
- All images have a width and height, come in a few WebP sizes, and lazy-load below the first screen.
- Animated NFTs show a still frame. Clicking opens the original.
- Use `content-visibility: auto` on blocks below the first screen.

## 4. How it fits together

```mermaid
flowchart LR
    V[Visitor] -- "/u/username" --> W[Cloudflare Worker]
    W -- "read snapshot" --> P[("R2: mtl-profiles")]
    V -- "images, fonts" --> F[("R2: mtl-files")]
    O[Owner] --> A[React app and editor]
    A -- "/api/v1" --> S[Rust service]
    S --> D[(SQLite)]
    S -- "NFT lists, ownership" --> H[DAS API]
    S -- "snapshots" --> P
    S -- "media, link cards" --> F
    W -. "older than 15 min: refresh" .-> S
    V -. "Buy / Sell" .-> A
```

- **Visitors only touch Cloudflare.** If the Droplet is down or redeploying, profiles still load. Only the live price and the background refresh wait.
- **Draft and published are separate.** The editor autosaves the draft to SQLite. Visitors see changes only after **Publish**, which writes a new snapshot to R2.
- **SQLite is the source of truth.** R2 holds copies the service can rebuild: snapshots from the published documents, and NFT images from their sources. Uploaded profile pictures are the one exception.
- **Holdings refresh** on publish. After that, if a snapshot is more than 15 minutes old, the Worker serves it anyway and asks the service to refresh it in the background.
- **Going private** deletes the snapshot. A private profile and an unknown username return the same 404. Nothing caches the HTML, so this takes effect on the next request.
- **Module boundaries.** `web/src/engine/index.js` stays the app's only way to call the HTTP API, as `CONTRIBUTING.md` asks. It already holds the profile and follow calls, so account, draft, publish, and friends calls go there too. If the file gets long, move them to a new file that `index.js` re-exports. The profile page's 1 KB price script is the one exception, because profile pages load no app code. Chain code stays in `web/src/devnet/`, because, as the comment in `engine/index.js` says, a paper bearer token cannot authorize a wallet.

### Caching

| What | Served by | `Cache-Control` |
|---|---|---|
| `/u/username` | Worker, rendered on each request | `public, max-age=0, must-revalidate`, with an `ETag` |
| `/pattern/….svg` | Worker | `public, max-age=31536000, immutable` |
| Media, fonts, link cards, price script | `files.<domain>` (R2 public bucket) | `public, max-age=31536000, immutable`. File names are content hashes |
| `/api/v1/*` | Rust service | `no-store`, as today |

- The page `ETag` is the snapshot's R2 ETag plus the renderer version. An unchanged page returns `304` without rendering, and a renderer deploy changes every `ETag`.
- The page is the same for every visitor. The Worker never reads cookies, and owners edit at `/edit` in the app.
- HTML is not cached at the edge in v1. Rendering takes about a millisecond, and with no cache, publishing, going private, and takedowns need no purge step. If traffic grows, add the Workers Cache API and purge on publish.

## 5. The profile document

One JSON document holds the whole customization. It stores *choices*, never balances. The owner edits a draft, and publishing turns it into a snapshot.

```ts
type Hex = string;        // "#rrggbb" or "#rrggbbaa", checked by regex
type FontId = string;     // must be in the curated list
type AssetId = string;    // DAS asset id: the mint for regular NFTs; compressed NFTs have no mint

interface ProfileDoc {
  version: 1;
  theme: Theme;
  background: Background;
  blocks: Block[];        // array order = page order on every screen
}

interface Theme {
  colors: {
    page: Hex; surface: Hex; text: Hex; muted: Hex; accent: Hex; border: Hex;
  };
  radius: { block: number; image: number; button: number };   // 0–48 px
  border: { width: number; style: 'solid' | 'dashed' | 'double' | 'none' };
  font: { heading: FontId; body: FontId; scale: number };      // scale 0.85–1.25
  spacing: { gap: number; padding: number };                   // 0–48 px
  shadow: 'none' | 'soft' | 'hard';
}

type Background =
  | { type: 'solid'; color: Hex }
  | { type: 'gradient'; angle: number; stops: { color: Hex; at: number }[] } // 2–5
  | { type: 'nft'; id: AssetId; fit: 'cover' | 'tile'; scrim: number }      // scrim 0–0.9
  | { type: 'pattern'; recipe: PatternRecipe };

interface PatternRecipe {
  pattern: 'waves';                                            // more patterns later
  seed: number; density: number; scale: number; weight: number;
  colors: ('accent' | 'text' | 'muted' | 'border')[];          // follows the theme
}

interface BlockBase {
  id: string;
  size: { w: 1 | 2 | 4; h: 1 | 2 };                            // desktop columns and rows
  style?: Partial<BlockStyle>;                                 // overrides the theme
}
interface BlockStyle {
  surface: Hex; text: Hex; accent: Hex; border: Hex;
  radius: number; borderWidth: number;
  headingFont: FontId; bodyFont: FontId;
  align: 'start' | 'center' | 'end';
}

type Block = BlockBase & (
  | { type: 'identity'; avatarShape: 'circle' | 'square' | 'theme'; showUsername: boolean }
  | { type: 'nfts'; title?: string; view: 'grid' | 'hero' | 'row'; items: NftRef[] }
  | { type: 'tokens'; title?: string; view: 'list' | 'cards'; items: TokenRef[];
      newTokens: 'hide' | 'append' }
  | { type: 'bio'; text: string }                              // 1,000 characters
  | { type: 'links'; items: { label: string; url: string }[] } // up to 12, https only
  | { type: 'trade' }                                          // artists only; w 2 or 4
  | { type: 'supporters'; limit: number }                      // artists only; w 2 or 4; 1–24
);

interface NftRef { id: AssetId; caption?: string; size: 1 | 2 }
interface TokenRef { market: MarketRef; hidden: boolean; hideAmount: boolean }
type MarketRef = { kind: 'paper'; symbol: string };            // { kind: 'chain'; mint } comes in phase 6
```

- **Limits:** 64 KB per document, 24 blocks, 60 NFTs across all blocks, and exactly one `identity` block.
- **One schema, two checkers.** `web/src/profile/profile.schema.json` (JSON Schema 2020-12) defines the shape and the limits. The editor checks it with a precompiled Ajv validator, and the service checks it again on publish with the `jsonschema` crate. A few rules cannot be written as a schema: unique block ids, the 60-NFT total, and artist-only blocks. Those are written in both languages, and both test suites run the same files in `web/src/profile/fixtures/`. Unknown fields are rejected.
- **Versioned.** Every format change ships with a `v1 -> v2` function, so old profiles keep working.

### Published snapshot

A snapshot is everything the page needs, with hidden data already removed. The service writes it to R2 as `u/{username}.json`, and the Worker renders it.

```ts
interface Snapshot {
  format: 1;
  username: string;
  identity: { displayName: string; avatar?: Media; artistSymbol?: string };
  doc: ProfileDoc;          // hidden tokens and NFTs no longer held are removed
  nfts: Record<AssetId, { name: string; image: Media; animated: boolean; link: string }>;
  tokens: Record<string, {  // by market symbol
    name: string; avatar?: Media;
    amount?: number;        // missing when the owner hides it
    since: number;          // "supporter since", Unix seconds
  }>;
  supporters?: { username: string; displayName: string; avatar?: Media; since: number }[];
  og: { image: string; description: string };
  publishedAt: number;      // Unix seconds
  holdingsAt: number;       // also stored as R2 custom metadata
}

interface Media { path: string; w: number; h: number; widths: number[] }   // under files.<domain>
```

The Worker reads `holdingsAt` from the R2 metadata, so it can spot a stale page without reading the body.

## 6. Styling

Styles become CSS variables. A block override sets the same variable on that block only, so the browser does the inheritance and no JavaScript runs. All of it goes in one `<style>` element with no `style` attributes, so the Content Security Policy can allow exactly that element by its hash.

```html
<style>
  main { --surface:#17131f; --accent:#ff7a59; --r-block:20px }
  #b-3f9a { --surface:#ffe9d6; --r-block:0px }
</style>
<main><section class="block w2 h1" id="b-3f9a">…</section></main>
```

Only validated colors, numbers, known font ids, and paths we generated reach this CSS. That is what makes "any color" safe: nobody can inject CSS. `url()` only ever holds a `files.<domain>` path or a `/pattern/` path, never a URL from NFT metadata.

| Control | Profile-wide | Per block |
|---|---|---|
| Colors (any) | yes | yes |
| Rounding | blocks, images, buttons | block |
| Fonts | heading, body, size scale | heading, body |
| Borders | width, style | color, width |
| Spacing, shadow | yes | no |
| Background | yes | surface color |

**Readability.** The editor shows a warning when text contrast is below 4.5:1 and offers a one-click fix. It does not block the choice. The one exception is the `trade` block: the price and the Buy and Sell labels always keep 4.5:1 contrast and cannot be hidden, because people spend money there.

**App chrome stays fixed.** The renderer adds a small MTL Minted bar (home link, Report, and "Make your own") whose styles theme variables cannot reach. Header, navigation, sign-in, wallet prompts, and trading all stay in the app. A profile can never restyle or imitate them.

**Fonts.** About 20 open-license fonts, self-hosted as subset WOFF2 on `files.<domain>`, and loaded only when used. Cover sans, serif, mono, display, and handwriting, and check French accents in each one.

### Generative patterns

A pattern is a function from a recipe and the theme colors to SVG. The same input always gives the same picture.

- **One pattern in v1, `waves`.** The format leaves room for `flow`, `network`, and `spiral` later.
- The editor draws it in the browser. Visitors load `/pattern/{recipe}.svg`, which the Worker draws with the same function. The recipe is the URL, so identical recipes share one file, and browsers keep it forever.
- Limited to 400 shapes and 30 KB. Past that, the editor lowers the density.
- **Still in version 1.** Motion could come later as an opt-in, off on phones and for reduced-motion users.
- People choose settings. They never supply code or equations.

## 7. Layout

| | Desktop (≥ 900 px) | Tablet (600–899 px) | Mobile (< 600 px) |
|---|---|---|---|
| Columns | 4 | 2 | 1 |
| Block width | `size.w` columns (1, 2, or 4) | 1 stays 1; 2 and 4 become 2 | full width |
| Block height | `size.h` rows | `size.h` rows | content height |
| Max width | 1200 px | full | full |

- Every screen uses the `blocks` order. The grid packs blocks with `grid-auto-flow: row dense`, so a small block can fill a gap that a wider one left. On phones the visual order always matches the list.
- A row is as tall as a column is wide, so a 1×1 block is square. A text block that needs more room makes its row taller, and the other blocks in that row stretch to match. Art is never cropped inside a block: images keep their aspect ratio on the block's surface.
- Blocks cannot overlap, and there is no separate mobile layout to keep in sync.
- The `identity` block can be moved, resized, and styled, but not removed. Visitors must always know whose page it is.

```css
.page { container-type: inline-size; max-width: 1200px; margin: 0 auto }
.grid { display: grid; gap: var(--gap); grid-auto-flow: row dense;
        grid-template-columns: repeat(4, 1fr);
        grid-auto-rows: minmax(calc((100cqi - 3 * var(--gap)) / 4), auto) }
.w2 { grid-column: span 2 }  .w4 { grid-column: span 4 }  .h2 { grid-row: span 2 }

@media (max-width: 899px) {
  .grid { grid-template-columns: repeat(2, 1fr);
          grid-auto-rows: minmax(calc((100cqi - var(--gap)) / 2), auto) }
  .w4 { grid-column: span 2 }
}
@media (max-width: 599px) {
  .grid { grid-template-columns: 1fr; grid-auto-rows: auto }
  .block { grid-column: 1 / -1; grid-row: auto }
}
```

## 8. Blocks

| Block | Shows | Sizes | Available to |
|---|---|---|---|
| Identity | Profile picture, display name, username | any | everyone, required |
| NFTs | NFTs the owner picked, in their order | any | everyone |
| Tokens | Artist, amount, "supporter since", in the owner's order | any | everyone |
| Bio | Plain text with bold, italic, and line breaks | any; grows with its text | everyone |
| Links | Up to 12 external links | any | everyone |
| Trade | The artist's token, its live price, and Buy and Sell links | 2 or 4 wide | artists |
| Supporters | Public supporters of this artist, earliest first | 2 or 4 wide | artists |
| Drops | The artist's NFTs for sale | | artists, after the engine supports NFTs |

- **Trade.** Buy and Sell open `/artists/{symbol}?trade=buy` (or `sell`) in the app, which already has quotes, fees, confirmation, and receipts. When the block scrolls into view, a small script reads `GET /api/v1/markets/{symbol}` and shows what the next whole token costs, fee included. The service computes both figures with the shared curve code: `next_token_lamports`, which is before the fee (as on `/markets` today), and a new fee-inclusive total. Visitors can't use `POST /quotes` because it needs an account. If the service is down, the block says "Price unavailable".
- **Supporters.** A fan appears in an artist's Supporters block when their published profile shows that artist's token. The list updates when the artist's page refreshes.
- **"Supporter since"** is when the current holding started: the first buy after the balance was last zero. Selling everything resets it.

### Ordering

Ordering works at two levels with the same controls: **blocks on the page** and **items inside a block**. Drag in the Layers list or on the preview, or use Move up / Move down for keyboards and screen readers. Each of these changes the same list.

- **NFTs** appear only after the owner picks them. This keeps spam airdrops off profiles without treating any collection differently.
- **Tokens** that are new either stay hidden or go to the end of the list, as `newTokens` says. Default: hide.
- **Sold items** leave the page at the next refresh. Their position and caption stay in the draft, marked "no longer held", in case the owner gets them back.
- If an NFT used as a background or profile picture is sold, the page falls back to the theme's page color or to initials.

### Hiding and privacy

The service removes hidden tokens and amounts before it writes the snapshot, so they are not in R2 or in the HTML. The wallet address is never shown.

The editor says plainly, where the choice is made:
- *Showing an NFT shows which wallet holds it.* Anyone can look the NFT up on an explorer, find the wallet, and see everything else in it, including anything hidden here. Shown when adding the first NFT, an NFT background, or an NFT profile picture.
- *Hiding an amount here does not hide it on the blockchain.* Shown for on-chain tokens once they arrive. Paper holdings are not on a blockchain.

## 9. Templates and editor

A **template** is a theme, a background, and a list of block types and sizes, with no personal content.

| Starter template | Character |
|---|---|
| Gallery | Large NFT hero, quiet text, generous spacing |
| Wall | Dense grid, sharp corners, tokens first |
| Poster | Big display type, strong background |
| Stage | For artists: trade, supporters, and links up front |

- A new account starts from a template with its picture, name, and tokens already in place, so the first page is never blank. The Bio block starts with the account's short bio.
- **Switching template keeps all content.** Blocks the new template does not have go to the end.
- Apply only the theme, only the layout, or both.
- "Save as my template" stores a personal copy. Sharing templates between people can come later.

```
┌──────────────┬──────────────────────────────────┬──────────────┐
│ Add block    │  Desktop | Phone        ↶ ↷      │ Theme        │
│ Templates    │ ┌───────────────┬───────┬──────┐ │  colors      │
│ Layers       │ │ identity  2×1 │ bio   │ NFT  │ │  rounding    │
│  ≡ Identity  │ ├───────────────┼───────┤ 1×2  │ │  fonts       │
│  ≡ Bio       │ │ NFTs  2×2     │ links │      │ │ Selected     │
│  ≡ NFT       │ │               ├───────┴──────┤ │  size  2×1   │
│  ≡ NFTs      │ │               │ tokens  2×1  │ │  overrides   │
│  ≡ Links     │ └───────────────┴──────────────┘ │  reset       │
│  ≡ Tokens    │                                  │              │
└──────────────┴──────────────────────────────────┴──────────────┘
   Draft saved                                  Preview    Publish
```

- The editor lives at `/edit` in the app and loads as its own chunk.
- Live preview, undo/redo, automatic draft saving, and a "reset to theme" on each override.
- **Preview.** The editor runs `renderProfile` on the draft and shows the result in an `<iframe sandbox="allow-same-origin">`. No script can run inside it, and the profile's CSS cannot touch the editor. Theme changes update CSS variables in place, and content changes re-render only the block that changed.
- **Autosave** runs 2 seconds after the last change and when the page closes. Each save sends the draft's `rev`. If another tab saved first, the service answers `409`, and the editor offers "Load the newer draft" or "Keep mine".
- On phones the side panels become bottom sheets, and ordering uses the Layers list.

## 10. Accounts, data, and publishing

### Sign-in

There is one session system, in the Rust service. A session is a random 256-bit token, stored hashed like today's paper tokens, and sent as an `HttpOnly; Secure; SameSite=Lax` cookie. Requests that change data must be JSON and carry our `Origin`.

- **Google.** The service runs the OpenID Connect code flow with PKCE and stores only Google's account id (`sub`). Usernames are chosen by the person and never derived from their Google name. The email is not stored.
- **Embedded wallet.** Google users get one from a provider chosen in phase 0: [Phantom Connect](https://docs.phantom.com/sdks/browser-sdk), [Privy core](https://docs.privy.io/recipes/core-js), or [MetaMask Embedded Wallets](https://docs.metamask.io/embedded-wallets/connect-blockchain/solana/javascript/). The provider must accept our sign-in as the identity (custom JWT authentication). The service gives it a short-lived signed token and publishes the key at `/.well-known/jwks.json`. People sign in once, and there is still only one session system.
- **Own wallet** (Phantom, Solflare, or any Wallet Standard wallet), with Sign In With Solana:
  1. `POST /api/v1/auth/siws/nonce` returns a message with a random nonce that expires in 5 minutes.
  2. The wallet signs it, with `solana:signIn` or else `solana:signMessage`.
  3. `POST /api/v1/auth/siws/verify` checks the domain, address, expiry, and ed25519 signature, and marks the nonce used. It then signs the person in, or links the wallet if they are already signed in.
- **Practice accounts.** Today's anonymous paper accounts keep working. If the browser holds a paper token at first sign-in, the login is added to that account instead of a new one, so its cash, holdings, and history carry over. Its bearer token then stops working: the service replaces its `token_hash` with the hash of a random value that is thrown away.
- **New accounts.** A first sign-in that creates an account goes through the same 30-per-minute admission limit and `MTL_MAX_ACCOUNTS` ceiling as `POST /sessions`.

Wallet rules:
- A wallet belongs to one account. Linking a wallet that is on another account fails with "This wallet is linked to another account. Sign in there and unlink it first." Nothing moves silently.
- Up to 5 wallets per account.
- The embedded wallet cannot be unlinked, and nobody can remove their last way to sign in.
- Unlinking a wallet starts a refresh, so its NFTs leave the page right away.

Usernames are 3–20 characters from `a–z`, `0–9`, and `_`, and are unique without regard to case. Reserved: route names (`u`, `api`, `edit`, `admin`, and so on) and staff words. Usernames also share one namespace with artist handles, which main stores in `artists.username` with a leading `@`. Main sets each new artist's handle to `@` plus its lowercase symbol, so a username may match a handle only when both belong to the same account. That also blocks the demo handles, such as `@neo_beat`, which belong to no account. Registering a market whose handle is someone else's username fails.

### Friends

A private list of people, shown on main's existing `/friends` page ("Your circle"), which already lists the artists you follow and their releases. Adding someone is one-way, sends no notification, and shows nothing on either profile. Friends have no counts. The API returns friends rows only to their owner, and tests check it. Following artists stays as on main, including its public follower counts ([section 13](#13-conflicts-to-resolve)).

### Tables

Migration `004.sql` adds to main's schema (`accounts`, `profiles`, `artists`, `holdings`, `trades`, and the rest). Like 001 to 003, it runs inside the startup transaction and raises `user_version` to 4. It ships with a test that upgrades a version 3 database and a test that rejects version 5, as `docs/DATABASE.md` in PR #8 asks.

| Table or column | Holds | Who can read |
|---|---|---|
| `accounts.username`, `.username_changed_at` | Unique username | public if the profile is public |
| `accounts.visibility` | `public` or `private` | public |
| `accounts.avatar_json` | Uploaded picture or NFT, as a `Media` | public if the profile is public |
| `holdings.since` | Start of the current holding, for "supporter since". Backfilled from `trades` | through snapshots |
| `identities` | `(kind, subject)` → account. `kind` is `google` or `wallet`; `embedded` marks the embedded wallet | owner |
| `sessions` | Token hash, account, expiry | server |
| `auth_nonces` | Nonce, expiry, time used | server |
| `profile_docs` | `draft_json`, `draft_rev`, `published_json`, `published_at`, `holdings_at`, `refresh_lock_until` | owner |
| `public_tokens` | Account, symbol, since: the tokens shown on published profiles | Supporters blocks, through snapshots |
| `friends` | Owner, friend, time added | owner |
| `media` | Source hash, source, sizes, last used | server |
| `username_redirects` | Old name, account, expiry | Worker, through redirect snapshots |
| `reports`, `blocked` | Reports; blocked asset ids and accounts | moderators |

The display name and short bio stay in main's `profiles` table. "Artist" is not a stored role: an account is an artist when it owns a row in `artists`.

### API

These are added to main's `/api/v1` (see `docs/API.md`). Everything under `/me` needs a session. Main's bearer endpoints, such as `/account`, `/quotes`, `/orders`, and `/profile`, also accept the session cookie, so a signed-in account trades the same way. In the browser, `TradingProvider` then keys its state on the account id from `GET /me` instead of a stored token.

| Method | Endpoint | Does |
|---|---|---|
| POST | `/auth/siws/nonce`, `/auth/siws/verify` | Sign in with a wallet, or link one |
| GET | `/auth/google/start`, `/auth/google/callback` | Sign in with Google |
| POST | `/auth/logout` | End the session |
| GET | `/me` | Account, username, wallets, visibility |
| PUT | `/me/username`, `/me/visibility`, `/me/avatar` | Change them |
| DELETE | `/me/wallets/{address}` | Unlink a wallet |
| GET | `/me/nfts?wallet=&cursor=` | The editor's NFT picker, paged from DAS. It shows the provider's thumbnails; only picked NFTs are copied |
| POST | `/me/media` | Copy an NFT image, or upload a profile picture |
| GET, PUT | `/me/draft` | Read or save the draft. `PUT` sends `rev` and gets `409` if the draft changed |
| POST | `/me/publish` | Validate, check ownership, write the snapshot |
| GET, PUT, DELETE | `/me/friends`, `/me/friends/{username}` | The private friends list |
| GET | `/markets/{symbol}` | One market's next-token cost, before and after the fee, for the Trade block. Public |
| POST | `/reports` | Report a profile. Public and rate-limited |
| POST | `/internal/refresh/{username}` | Called by the Worker, with a shared secret |

Main's 16 KB body limit is too small for some of these. In both Axum and nginx, allow 72 KB for `/me/draft` and 5 MB for `/me/media`. Give `/auth/` the same nginx rate limit as `/sessions`.

### Storage in R2

| Bucket | Key | Holds |
|---|---|---|
| `mtl-profiles` (private: only the Worker reads it, and only the service writes) | `u/{username}.json` | A published snapshot, or `{ "redirect": "newname", "until": … }` for 30 days after a rename |
| `mtl-files` (public at `files.<domain>`) | `media/{sha256}/{width}.webp` | NFT images, artist images, and profile pictures |
| | `og/{sha256}.png` | Link preview cards |
| | `fonts/{name}-{hash}.woff2`, `js/price-{hash}.js` | Uploaded by CI |

- The service writes through an S3 client that also has a local-folder backend, such as the `object_store` crate, so `make dev` needs no Cloudflare account.
- `mtl-files` has a CORS rule that lets our origin load the fonts.
- A daily job deletes expired redirects, and media that no draft or published document has used for 30 days.

### Publishing

`POST /me/publish`:
1. Load the draft. Check the size, the schema, and the extra rules.
2. Check that every image the draft uses has been copied. If one is still processing, answer `409`, and the editor waits.
3. Check ownership with one DAS `getAssetBatch` call for every asset the document uses: up to 62, which is 60 NFTs, the background, and the picture. Leave out any asset that no linked wallet owns. The editor marks those "no longer held".
4. Read paper holdings and `holdings.since` from SQLite. Remove hidden tokens and hidden amounts.
5. Build the snapshot. Draw a new link preview card if the name, picture, or first NFTs changed. Write both to R2.
6. Save `published_json`, `published_at`, and `holdings_at`, and replace the account's `public_tokens` rows.

Step 3 calls DAS, and step 5 draws an image and writes to R2, so run them outside `AppState::run`. The service has one SQLite connection behind a mutex, and holding it during a network call or an image render would stall every trade. Read what is needed, release the connection, do the slow work, then write the results in one short transaction. Refreshes follow the same rule.

Going private deletes `u/{username}.json` and the account's `public_tokens` rows. Going public again rebuilds the snapshot from `published_json`.

### Refreshing

When a snapshot's `holdingsAt` is more than 15 minutes old, the Worker serves it and calls `POST /internal/refresh/{username}` inside `waitUntil`. The service takes a lock in `refresh_lock_until`, so a profile refreshes at most once every 15 minutes. It then repeats steps 3 to 6 from `published_json`, which also picks up artists' new names and pictures.

### Reading the chain

- **NFTs** come from a DAS API, such as [Helius](https://www.helius.dev/docs/api-reference/das/getassetsbyowner.md). Only the service calls it, so the key stays private. The picker pages through `getAssetsByOwner` for each linked wallet. Publishing and refreshing make one `getAssetBatch` call for just the assets the document uses, so a wallet full of spam slows nothing down. Compressed NFTs work the same way.
- **Artist tokens in v1** are paper holdings in SQLite, with no chain call.
- **On-chain tokens later** (phase 6): the service reads the linked wallets' token accounts for the mints in the verified devnet manifest. "Supporter since" comes from the `TradeExecuted` events that the bounded program on main already emits. The guides say the service is not a devnet indexer (`docs/REAL_TRADING.md`), so phase 6 must decide where that indexer runs.

### Copying media

Visitors never cause a fetch to anyone else's server. When the owner adds an NFT, picks an NFT background or picture, or uploads a picture, the service makes our own copy once:

1. Find the image in the DAS response. Use the provider's cached copy when it has one (`cdn_uri` on Helius). Otherwise, map `ipfs://` and `ar://` to one fixed gateway.
2. Fetch it over HTTPS only, with a 10-second timeout, a 15 MB limit, and at most 3 redirects. Refuse hosts that are IP addresses, or that resolve to private, loopback, or link-local addresses. Check again on every redirect.
3. Decode PNG, JPEG, WebP, or the first frame of a GIF. Draw SVGs with `resvg`, which runs no scripts. Refuse everything else, including HTML.
4. Strip metadata. Write WebP files at 400, 800, and 1600 px wide, never wider than the original, to `media/{sha256 of the source}/`. A given source is copied once for everyone.

Copies run in the background, two at a time, outside `AppState::run`, and entirely in memory. The production container has a read-only file system, a 16 MB `/tmp`, 512 MB of memory, and one CPU. The editor shows a spinner on an NFT until its copy is ready. Artist images on profiles go through the same steps, because main lets artists give any HTTPS image URL.

### Link previews

People will share profiles in Discord, iMessage, X, and Instagram bios, and those previews never run JavaScript. Each page has `og:title`, `og:description` (the start of the Bio block, or "@username on MTL Minted"), `og:image`, and `twitter:card` set to `summary_large_image`. The image is a 1200×630 PNG card that the service draws with `resvg` from an SVG template: name, username, picture, up to three NFTs, and the theme colors. The 404 page has none of these tags.

## 11. Safety

| Risk | Protection |
|---|---|
| Malicious NFT media | The service copies each image once (section 10). SVG and HTML NFTs show only as flat images |
| Requests to internal addresses | Only the signed-in copy step fetches outside URLs: HTTPS only, public addresses only, checked after DNS and on each redirect |
| Visitor tracking | Visitors load only from our domain and `files.<domain>` |
| Script or CSS injection | No HTML or CSS input. The renderer escapes all text, and only validated values and our own paths reach CSS. `/u/*` sends `default-src 'none'`, then allows the page's `<style>` by hash, images and fonts from `files.<domain>`, and the price script on artist pages only |
| Session theft | `HttpOnly` cookie, JSON-only changes with an `Origin` check, and no third-party code on any page |
| Sign-in replay | SIWS nonces are single-use, expire in 5 minutes, and name our domain |
| Dangerous links | `https` only, `rel="noopener nofollow ugc"`, destination domain shown |
| Impersonation | Unique ASCII usernames, reserved names, a fixed MTL Minted bar on every profile, and trading only inside the app |
| Illegal or abusive content | Report link on each profile. Block by asset id or account. A takedown deletes the snapshot and the account's uploaded media, and purges those files from Cloudflare's cache |
| Showing NFTs you don't own | Ownership checked at publish and at each refresh |
| Uploaded profile pictures | Re-encoded, metadata removed, 5 MB limit |
| Refresh abuse | The Worker's refresh call carries a shared secret, and each profile refreshes at most once every 15 minutes |

## 12. Hosting and local development

- **Domain.** Cloudflare must run the domain's DNS to serve `/u/*` and `files.<domain>`. The demo moves from `duckdns.org` to a real domain, about $10 a year, and Cloudflare then proxies the whole site.
- **Client IPs.** Behind Cloudflare, Caddy sees Cloudflare's addresses. Caddy must trust Cloudflare's IP ranges and pass the real client address to nginx, or the per-IP rate limits stop working.
- **TLS.** Use Cloudflare's Full (strict) mode, with Caddy keeping a valid certificate for the origin.
- **Worker.** `edge/` deploys with Wrangler from CI. It reads `mtl-profiles` through a binding, and keeps the refresh secret and the service URL as Worker secrets.
- **Cost.** The R2 and Workers free tiers cover a hobby project: 10 GB of storage, 1 million writes and 10 million reads a month, free egress, and 100,000 Worker requests a day. Past that, Workers Paid is $5 a month.
- **Local.** The service writes snapshots and media to a folder. A small Vite plugin serves `/u/*` and `/pattern/*` from that folder with the same renderer, so contributors need no Cloudflare account. `make dev` runs the service and Vite in separate containers (`api` and `web` in `compose.dev.yaml`), and `api` mounts the source read-only, so that folder must be a named volume mounted into both. `wrangler dev` is only for testing the Worker itself.

### New configuration

Rust does not load `.env` files, and production Compose forwards only the variables it names. Each variable below needs an entry in `compose.production.yaml`, `deploy/production.env.example`, and `docs/CONFIGURATION.md`.

| Variable | Read by | Holds |
|---|---|---|
| `MTL_PUBLIC_ORIGIN` | service | Our site origin, for the SIWS domain, `Origin` checks, and cookies |
| `MTL_GOOGLE_CLIENT_ID`, `MTL_GOOGLE_CLIENT_SECRET` | service | Google sign-in. The secret is private |
| `MTL_JWT_PRIVATE_KEY` | service | Signs tokens for the embedded wallet provider. Private |
| `MTL_DAS_URL` | service | DAS endpoint, including its API key. Private |
| `MTL_PROFILES_STORE`, `MTL_FILES_STORE` | service | Where snapshots and files go: an `s3://` bucket on R2, or a `file://` folder for local development |
| `MTL_R2_ENDPOINT`, `MTL_R2_ACCESS_KEY_ID`, `MTL_R2_SECRET_ACCESS_KEY` | service | R2 access. The keys are private |
| `MTL_FILES_ORIGIN` | service | `https://files.<domain>`, used in snapshot paths |
| `MTL_REFRESH_SECRET` | service and Worker | Shared secret for `/internal/refresh`. Private |
| `VITE_FILES_ORIGIN` | browser build | The same files origin, for editor previews. Public, like every `VITE_*` value |

## 13. Conflicts to resolve

`HANDOFF-web.md` is on the `handoff/web-platform` branch, not on `main`.

| Topic | Sources disagree | This plan follows |
|---|---|---|
| Sign-in | Project description: Google. `HANDOFF-web.md`: wallets only, no email. Main: anonymous paper tokens | Google and own wallet, with sessions in the Rust service. Paper accounts carry over. Update the handoff |
| Hosting | `HANDOFF-web.md`: static GitHub Pages. Main: the Droplet | The Droplet for the app and API, and Cloudflare for public profiles and media. Update the handoff |
| Database | `HANDOFF-web.md`: Supabase. Main: SQLite | SQLite |
| Balances in the database | `HANDOFF-web.md`: never store balances | Paper balances already live in SQLite. On-chain balances are never stored, only copied into snapshots |
| Design rules | `mtl-design` skill: no new colors, radii, or fonts; dark only | The skill keeps ruling the app; profile pages are exempt. Update the skill |
| Following | Main: following an artist is public. Artist cards and pages show follower counts, and Discover sorts by "Most followed". The friends decision: no counts and no public list | Friends are people and stay private. Artist follows stay as on main. Whether artist follower counts stay public is a product decision |
| Selling tokens | Project description and engine: can be cashed out. Older notes: never convert back to money | Engine and project description |
| Trade fee | Slides: 0.25%. Engine and paper service: 5% | Show the fee the trade dialog computes. Business decision still needed |
| NFT minting | Project description: core feature. Engine: no NFT instruction | Show existing NFTs now; Drops later |
| Profile customization sales | Older notes: buy backgrounds and perks with tokens | Out of version 1 |

### Documented behavior this plan changes

The guides in PR #8 describe the code as it is today. These statements stop being true as phases land. Update the matching guide alongside each change, as `CONTRIBUTING.md` asks.

| The guides say today | After this plan | Update |
|---|---|---|
| The service never fetches submitted URLs or resolves their DNS | It copies images from NFT and artist URLs in background tasks, with the checks in section 10. A daily job cleans up old media and redirects | `docs/ARCHITECTURE.md`, `docs/API.md`, `SECURITY.md` |
| The service does not call Solana | It calls a DAS API, read-only, for NFT lists and ownership | `docs/ARCHITECTURE.md` |
| Paper accounts are anonymous bearer tokens with no recovery | Accounts can add Google or wallet sign-in, with cookie sessions. Anonymous accounts keep working | `docs/ARCHITECTURE.md`, `docs/API.md`, `SECURITY.md` |
| One Rust binary serves the frontend and API, and there is no Node API server | Still true for the app and API. Public profiles add a Cloudflare Worker and R2 | `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md` |
| The code map has no profile or Worker code | Adds `web/src/profile/`, `edge/`, and new `service/src/` modules | `AGENTS.md` |
| The schema is migrations 001 to 003 | Migration 004 adds the tables in section 10 | `docs/DATABASE.md` |
| The routes are `/`, `/artists/:symbol`, `/profile`, `/friends`, and `/my-tokens` | Adds `/edit`, `/report`, and `/u/*`, which the Worker serves | `docs/ARCHITECTURE.md` |
| There is no TypeScript type-check | Adds `npm run typecheck` for the new `.ts` files, and CI checks for `edge/` | `docs/TESTING.md`, `CONTRIBUTING.md` |

## 14. Open questions

| # | Question | Default if unanswered |
|---|---|---|
| 1 | Which embedded wallet provider? | Decide in phase 0. It must accept our sign-in as the identity, support Solana, and allow key export. Then compare bundle size and price |
| 2 | Which domain? | Needed before phase 3 |
| 3 | Does the Tokens block show only MTL artist tokens, or every token in a wallet? | Artist tokens only, to keep speculation off profiles |
| 4 | Can someone sign up with only a wallet, with no Google account? | Yes |
| 5 | Can the profile picture be uploaded, an owned NFT, or both? | Both |
| 6 | Can visitors copy the style of a profile they like? | Not in version 1 |
| 7 | How often can a username change? | Once every 30 days; the old name redirects for 30 days |
| 8 | Do profiles work in French and English from the start? | App text in both; owners write in any language |
| 9 | Should artist profiles show the release updates that main already stores? | Not in version 1. The Trade block links to the artist page, which lists them |

## 15. Build order

Each phase can be released on its own. Branch from `main`.

| Phase | Work | Done when |
|---|---|---|
| 0. Prove it | Render a sample snapshot in a Worker on a free Cloudflare account and measure page weight and Worker CPU. Compare embedded wallet providers. Re-measure main's bundle. Move the original PNGs out of `web/public/`, for example to `media-src/`, and point `scripts/optimize-media.py` there | The section 3 budgets hold for the sample, and a provider is chosen |
| 1. Format and page | `typescript` and a CI type-check; schema, types, validator, fixtures; theme variables; bento grid; blocks; `waves` pattern; four templates; mock snapshots; local `/u/*` preview in Vite | The four templates render at 375, 768, and 1200 px with no JavaScript, and both validators agree on every fixture |
| 2. Editor | `/edit` with the Layers list, sizes, overrides, undo, templates, and the preview frame; drafts in local storage | A person can build a page with mouse, touch, or keyboard only |
| 3. Accounts and publishing | Migration 004; sessions; Google; SIWS; wallet rules; usernames; carrying over paper accounts; drafts with `rev`; publishing; private switch; the Worker with 404s, redirects, and `ETag`; link previews; friends; Cloudflare setup | Tests show nobody can read another person's draft or friends. Publishing and going private take effect on the next request. A profile still loads with the Droplet stopped. Migration 004 upgrades a version 3 database with every balance and receipt intact |
| 4. Real holdings | NFT picker; `getAssetBatch` on publish; media copying; refresh on visit; `public_tokens`; reports and blocking | Sending an NFT out of a linked wallet removes it from the page after the next refresh |
| 5. Artists | Trade and Supporters blocks; `GET /markets/{symbol}`; `?trade=` on the artist page; Stage template | A paper buy started from an artist's profile shows on the buyer's page after a refresh, with `newTokens: append` |
| 6. On-chain tokens | Once the devnet program is deployed: token accounts of linked wallets, a `TradeExecuted` indexer, and a devnet trade link | A devnet buy shows on the buyer's page |
| 7. Drops | After the engine supports NFTs | |

### Folders

```
web/src/
  profile/
    profile.schema.json   format and limits, read by TypeScript and Rust
    doc.ts                types, migrations
    validate.ts           schema check plus the extra rules
    fixtures/             valid and invalid documents, also run by service tests
    theme.ts              ProfileDoc -> CSS variables
    pattern.ts            recipe -> SVG
    blocks/               one render function per block
    render.ts             snapshot -> HTML and CSS, for the editor and the Worker
    templates/            starter templates (JSON)
    editor/               React, loaded only at /edit
  engine/                 HTTP API boundary (exists), plus account, draft, publish, friends calls
  devnet/                 chain client and manifest checks (exists)
web/tsconfig.json         type-check for the new .ts files
web/vite.profiles.ts      local /u/* and /pattern/* for make dev
edge/                     Cloudflare Worker: /u/*, /pattern/*
  wrangler.toml
  src/index.ts            imports ../../web/src/profile/render.ts
service/
  migrations/004.sql
  src/auth.rs             sessions, Google, SIWS
  src/profiles.rs         drafts, publishing, refresh, snapshots
  src/media.rs            copying, resizing, R2
  src/chain.rs            DAS calls
  src/og.rs               link preview cards
```

### New dependencies

The service has 10 dependencies today. This plan adds the ones below. Review them like any new dependency.

| Package | Where | Why |
|---|---|---|
| `typescript`; `ajv` at build time only | `web/`, dev | Type-check; compile the schema into a small validator |
| `wrangler` | `edge/`, dev | Build and deploy the Worker |
| `jsonschema` | service | The same schema check on publish |
| `object_store` | service | R2 and local-folder storage behind one interface |
| `reqwest` | service | DAS, Google, and image fetches |
| `openidconnect`, `jsonwebtoken` | service | Google sign-in; tokens for the embedded wallet provider |
| `ed25519-dalek`, `bs58` | service | SIWS signatures and Solana addresses |
| `image`, `webp`, `resvg` | service | Decode, resize, and encode images; draw SVGs and link cards. `webp` needs libwebp in the Docker build |

## 16. Review log (2026-12-11)

A design review proposed the changes below. Each one was checked against `main` at `806315a`.

| Proposal | Outcome |
|---|---|
| Store published pages, media, and link cards in object storage | Adopted: R2 (section 10) |
| Store draft documents in object storage | Not adopted. Autosave is a small private write that needs a transaction and a revision check. SQLite does both in one place with one backup, and `draft_rev` handles conflicts between tabs |
| Copy images once instead of running a live image proxy | Adopted |
| Keep React and drop the Preact rewrite | Adopted |
| Never bake the price into static HTML | Adopted. The Trade block links to the app's trade dialog and fetches the price live |
| Set browser cache headers and serve the same page to everyone | Adopted. There is no edge HTML cache in v1, so there is no purge step |
| Replace the freeform 2D grid | Adopted: bento sizes and one order (section 7) |
| Use `getAssetBatch` on publish | Adopted |
| Add price limits to `buy_token` / `sell_token` | Already on main: `buy_token_bounded` and `sell_token_bounded` |
| Emit a trade event for "supporter since" | Already on main: `TradeExecuted`. Paper uses `holdings.since`, and the indexer comes in phase 6 |
| One sign-in authority and single-use SIWS nonces | Adopted |
| Never put metadata URLs in CSS | Adopted |
| Warn that showing NFTs reveals the wallet | Adopted |
| OpenGraph link previews | Adopted |
| One generative pattern in v1 | Adopted |
| Ship single-wallet accounts first | Not adopted. A Google user who also uses Phantom already has two wallets. The rules are short, and the cap is 5 |
| Shrink the 20.5 MB `user_profile.png` | Already on main, which serves WebP. Move the unused PNGs out of `web/public/` |
| Use Cloudflare D1 or Supabase as the database | Not adopted. Main already runs SQLite in the Rust service, and paper holdings live there |
