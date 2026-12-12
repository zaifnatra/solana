# Phase 0 throwaway Worker (`edge/`)

This is the Phase 0 prototype Cloudflare Worker for GitHub issue #27. It renders two hard-coded sample snapshots (`/u/demo` for a fan profile and `/u/artist-demo` for an artist profile), a deterministic `/pattern/waves.svg` background, and a shared 404 page with the exact Content Security Policy and headers from `docs/PROFILES_PLAN.md`.

In Phase 3, this prototype is replaced by the production Worker that reads published snapshots from R2 and imports the shared renderer from `web/src/profile/render.ts`.

## Local run

```sh
cd edge
npm install
npm run dev
```

`wrangler dev` listens on `http://127.0.0.1:8788`:

- `http://127.0.0.1:8788/u/demo` — fan profile (0 KB JS)
- `http://127.0.0.1:8788/u/artist-demo` — artist profile (Trade + Supporters blocks)
- `http://127.0.0.1:8788/pattern/waves.svg` — deterministic `waves` SVG pattern
- `http://127.0.0.1:8788/u/unknown` — shared 404 page
