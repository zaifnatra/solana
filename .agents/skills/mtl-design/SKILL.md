---
name: mtl-design
description: Use for web and staging UI changes. Follow MTL Minted’s editorial artist directory design in web and preserve the separate dark developer dashboard in staging.
---

# MTL Minted interface

Read web/src/index.css, the adjacent component styles, Header, Navbar, ArtistCard and ServiceUI before editing. Use existing components and inline SVG icons. Keep staging/src/index.css and its dense dark developer dashboard independent.

## Web

- Use warm paper (#f9f9f7), white surfaces, ink (#001d21), muted text (#536361), fine rules (#002b3133), and restrained gold (#8a744a) for large display type. Reserve violet (#5955ff) for focus and interactions. Check text contrast on its actual background.
- Set regular-weight editorial headings with tight tracking and 1.05 line height. Use a system sans for controls and tabular figures for balances. Use generous space, subtle corners and thin borders. Let artist photography carry the color.
- Align the masthead, filters and responsive artist grid to a centered 1200px content area. Use horizontal desktop navigation and safe-area-aware mobile navigation. Keep the full-width sky film, use the poster for reduced motion and data saver, and pause video offscreen. Discover uses upright display type with a short staggered drop-in only when motion is welcome.
- Keep search, genre, sort, reset and result count easy to find. Preserve URL filters, accessible names, focus visibility, keyboard operation, empty states and error recovery. Keep long names and quantities usable at 375px.
- Use solid ink primary actions and outlined secondary actions. Show practice funds and devnet test funds distinctly. Preserve quote limits, recovery, pending order controls and account storage warnings.
- Check at 375px and desktop, with keyboard and reduced motion. Run the web checks in AGENTS.md and browser flows from docs/TESTING.md against disposable data only.
