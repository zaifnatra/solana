import {
  FONT_BY_ID,
  type Block,
  type FontId,
  type Hex,
  type ProfileDoc,
  type Snapshot,
  type Theme,
} from './doc.ts';
import { buildMediaUrl } from './html.ts';
import { encodePatternPath } from './pattern.ts';

const HEX_RE = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const BLOCK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export function isValidHex(value: string): boolean {
  return HEX_RE.test(value);
}

function safeHex(value: string, fallback: Hex): Hex {
  return HEX_RE.test(value) ? value.toLowerCase() : fallback;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampNum(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function parseHex(hex: Hex): RgbaColor {
  const clean = safeHex(hex, '#000000').slice(1);
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const a = clean.length === 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

export function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = fg.a;
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  };
}

function channelLuminance(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(color: RgbaColor): number {
  return (
    0.2126 * channelLuminance(color.r) +
    0.7152 * channelLuminance(color.g) +
    0.0722 * channelLuminance(color.b)
  );
}

/**
 * Computes WCAG 2.1 contrast ratio between two hex colors. If either has alpha,
 * it is composited over `backdropHex` (defaults to black).
 */
export function contrastRatio(fgHex: Hex, bgHex: Hex, backdropHex: Hex = '#000000'): number {
  const backdrop = parseHex(backdropHex);
  const bg = compositeOver(parseHex(bgHex), backdrop);
  const fg = compositeOver(parseHex(fgHex), bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function pickAccessibleText(bgHex: Hex, backdropHex: Hex = '#000000'): Hex {
  const whiteContrast = contrastRatio('#ffffff', bgHex, backdropHex);
  const darkContrast = contrastRatio('#11131a', bgHex, backdropHex);
  return whiteContrast >= darkContrast ? '#ffffff' : '#11131a';
}

export function ensureMinContrast(
  fgHex: Hex,
  bgHex: Hex,
  minRatio = 4.5,
  backdropHex: Hex = '#000000',
): Hex {
  if (contrastRatio(fgHex, bgHex, backdropHex) >= minRatio) {
    return safeHex(fgHex, '#ffffff');
  }
  return pickAccessibleText(bgHex, backdropHex);
}

function fontStack(fontId: FontId): string {
  const spec = FONT_BY_ID.get(fontId) ?? FONT_BY_ID.get('inter')!;
  return `'${spec.name}', ${spec.fallback}`;
}

export function collectUsedFontIds(doc: ProfileDoc): FontId[] {
  const used = new Set<FontId>([doc.theme.font.heading, doc.theme.font.body]);
  for (const block of doc.blocks) {
    if (block.style?.headingFont) {
      used.add(block.style.headingFont);
    }
    if (block.style?.bodyFont) {
      used.add(block.style.bodyFont);
    }
  }
  return Array.from(used).filter((id) => FONT_BY_ID.has(id));
}

export interface ThemeCssOptions {
  readonly filesOrigin: string;
  readonly assetManifest?: Readonly<Record<string, string>>;
  readonly patternUrl?: (recipePath: string) => string;
}

function resolveAssetUrl(
  logicalPath: string,
  filesOrigin: string,
  assetManifest?: Readonly<Record<string, string>>,
): string {
  const mapped = assetManifest?.[logicalPath] ?? logicalPath;
  const base = filesOrigin.replace(/\/+$/, '');
  return `${base}/${mapped.replace(/^\/+/, '')}`;
}

function buildFontFaceRules(
  doc: ProfileDoc,
  filesOrigin: string,
  assetManifest?: Readonly<Record<string, string>>,
): string {
  const usedIds = collectUsedFontIds(doc);
  const rules: string[] = [];

  for (const id of usedIds) {
    const spec = FONT_BY_ID.get(id);
    if (!spec) {
      continue;
    }
    for (const weight of spec.weights) {
      const logical = `fonts/${spec.id}-${weight}.woff2`;
      const url = resolveAssetUrl(logical, filesOrigin, assetManifest);
      rules.push(
        `@font-face{font-family:'${spec.name}';font-style:normal;font-weight:${weight};font-display:swap;src:url("${url}") format("woff2");}`,
      );
    }
  }
  return rules.join('');
}

function shadowCssValue(shadow: Theme['shadow'], borderColor: Hex): string {
  if (shadow === 'none') {
    return 'none';
  }
  if (shadow === 'hard') {
    return `6px 6px 0 0 ${borderColor}`;
  }
  return '0 14px 36px -14px rgba(0,0,0,0.45),0 2px 8px rgba(0,0,0,0.22)';
}

function buildThemeVarDeclarations(theme: Theme): string {
  const page = safeHex(theme.colors.page, '#0f1016');
  const surface = safeHex(theme.colors.surface, '#191b24');
  const text = safeHex(theme.colors.text, '#f5f6fa');
  const muted = safeHex(theme.colors.muted, '#9ca3b4');
  const accent = safeHex(theme.colors.accent, '#ff7a59');
  const border = safeHex(theme.colors.border, '#2d3142');

  const rBlock = clampInt(theme.radius.block, 0, 48);
  const rImage = clampInt(theme.radius.image, 0, 48);
  const rButton = clampInt(theme.radius.button, 0, 48);

  const borderW = theme.border.style === 'none' ? 0 : clampInt(theme.border.width, 0, 12);
  const borderStyle = theme.border.style;

  const fontScale = clampNum(theme.font.scale, 0.85, 1.25);
  const gap = clampInt(theme.spacing.gap, 0, 48);
  const pad = clampInt(theme.spacing.padding, 0, 48);

  const accentFg = pickAccessibleText(accent, surface);

  return [
    `--page:${page}`,
    `--surface:${surface}`,
    `--text:${text}`,
    `--muted:${muted}`,
    `--accent:${accent}`,
    `--accent-fg:${accentFg}`,
    `--border:${border}`,
    `--r-block:${rBlock}px`,
    `--r-image:${rImage}px`,
    `--r-button:${rButton}px`,
    `--border-w:${borderW}px`,
    `--border-style:${borderStyle}`,
    `--font-heading:${fontStack(theme.font.heading)}`,
    `--font-body:${fontStack(theme.font.body)}`,
    `--font-scale:${fontScale}`,
    `--gap:${gap}px`,
    `--pad:${pad}px`,
    `--shadow:${shadowCssValue(theme.shadow, border)}`,
    `--align:start`,
  ].join(';');
}

function buildBackgroundRule(snapshot: Snapshot, options: ThemeCssOptions): string {
  const bg = snapshot.doc.background;
  const pageHex = safeHex(snapshot.doc.theme.colors.page, '#0f1016');

  if (bg.type === 'solid') {
    const color = safeHex(bg.color, pageHex);
    return `.profile-canvas{background-color:${color};}`;
  }

  if (bg.type === 'gradient') {
    const angle = clampNum(bg.angle, 0, 360);
    const stops = bg.stops
      .map((s) => `${safeHex(s.color, pageHex)} ${clampNum(s.at, 0, 100)}%`)
      .join(',');
    return `.profile-canvas{background-color:${pageHex};background-image:linear-gradient(${angle}deg,${stops});}`;
  }

  if (bg.type === 'nft') {
    const nft = snapshot.nfts[bg.id];
    if (!nft) {
      // Sold or unavailable NFT background falls back to theme page color.
      return `.profile-canvas{background-color:${pageHex};}`;
    }
    const scrim = clampNum(bg.scrim, 0, 0.9);
    const imgUrl = buildMediaUrl(nft.image, options.filesOrigin, 1600);
    const fitDecl =
      bg.fit === 'tile'
        ? 'background-repeat:repeat;background-size:320px auto;background-position:top left;'
        : 'background-repeat:no-repeat;background-size:cover;background-position:center;background-attachment:scroll;';
    return `.profile-canvas{background-color:${pageHex};background-image:linear-gradient(rgba(0,0,0,${scrim}),rgba(0,0,0,${scrim})),url("${imgUrl}");${fitDecl}}`;
  }

  // Pattern background
  const canonicalPath = encodePatternPath(bg.recipe, snapshot.doc.theme.colors);
  const patternHref = options.patternUrl ? options.patternUrl(canonicalPath) : canonicalPath;
  return `.profile-canvas{background-color:${pageHex};background-image:url("${patternHref}");background-repeat:no-repeat;background-size:cover;background-position:center;}`;
}

function buildBlockOverrideRules(doc: ProfileDoc): string {
  const rules: string[] = [];
  const pageHex = safeHex(doc.theme.colors.page, '#0f1016');

  for (const block of doc.blocks) {
    if (!BLOCK_ID_RE.test(block.id)) {
      continue;
    }
    const decls: string[] = [];
    const s = block.style;
    if (s) {
      if (s.surface) decls.push(`--surface:${safeHex(s.surface, doc.theme.colors.surface)}`);
      if (s.text) decls.push(`--text:${safeHex(s.text, doc.theme.colors.text)}`);
      if (s.accent) {
        const resolvedSurface = safeHex(s.surface ?? doc.theme.colors.surface, '#191b24');
        const resolvedAccent = safeHex(s.accent, doc.theme.colors.accent);
        decls.push(`--accent:${resolvedAccent}`);
        decls.push(`--accent-fg:${pickAccessibleText(resolvedAccent, resolvedSurface)}`);
      }
      if (s.border) decls.push(`--border:${safeHex(s.border, doc.theme.colors.border)}`);
      if (s.radius !== undefined) decls.push(`--r-block:${clampInt(s.radius, 0, 48)}px`);
      if (s.borderWidth !== undefined) {
        decls.push(`--border-w:${clampInt(s.borderWidth, 0, 12)}px`);
      }
      if (s.headingFont) decls.push(`--font-heading:${fontStack(s.headingFont)}`);
      if (s.bodyFont) decls.push(`--font-body:${fontStack(s.bodyFont)}`);
      if (s.align) decls.push(`--align:${s.align}`);
    }

    // Trade block readability rule (§6): price and Buy/Sell labels must always
    // maintain at least 4.5:1 contrast regardless of custom colors.
    if (block.type === 'trade') {
      const surface = safeHex(s?.surface ?? doc.theme.colors.surface, '#191b24');
      const text = ensureMinContrast(s?.text ?? doc.theme.colors.text, surface, 4.5, pageHex);
      const muted = ensureMinContrast(doc.theme.colors.muted, surface, 4.5, pageHex);
      const accent = safeHex(s?.accent ?? doc.theme.colors.accent, '#ff7a59');
      const buyBg =
        contrastRatio('#ffffff', accent, surface) >= 4.5 ||
        contrastRatio('#11131a', accent, surface) >= 4.5
          ? accent
          : '#166534';
      const buyFg = pickAccessibleText(buyBg, surface);
      const sellBg = surface;
      const sellFg = text;
      const sellBorder = ensureMinContrast(
        s?.border ?? doc.theme.colors.border,
        surface,
        3.0,
        pageHex,
      );

      decls.push(
        `--trade-text:${text}`,
        `--trade-muted:${muted}`,
        `--trade-buy-bg:${buyBg}`,
        `--trade-buy-fg:${buyFg}`,
        `--trade-sell-bg:${sellBg}`,
        `--trade-sell-fg:${sellFg}`,
        `--trade-sell-border:${sellBorder}`,
      );
    }

    if (decls.length > 0) {
      rules.push(`#b-${block.id}{${decls.join(';')}}`);
    }
  }

  return rules.join('');
}

/**
 * Exports only the theme CSS custom property map for in-place preview updates
 * in the Phase 2 editor.
 */
export function buildThemeVariablesCss(doc: ProfileDoc): string {
  return `main.profile-main{${buildThemeVarDeclarations(doc.theme)}}${buildBlockOverrideRules(doc)}`;
}

// Base stylesheet shared by every profile page.
// Zero backdrop-filter, zero animation, grid-auto-flow: row (never dense).
const PROFILE_BASE_CSS = [
  '*,*::before,*::after{box-sizing:border-box}',
  'html{margin:0;padding:0;-webkit-text-size-adjust:100%}',
  'body{margin:0;padding:0;min-height:100vh;color:#f5f6fa;background:#0f1016;font-family:system-ui,-apple-system,sans-serif;line-height:1.5}',
  'img{display:block;max-width:100%;height:auto}',
  'a{color:inherit}',
  '.skip-link{position:absolute;left:-9999px;top:0;background:#11131a;color:#fff;padding:10px 14px;z-index:100;text-decoration:none;font-weight:700}',
  '.skip-link:focus{left:12px;top:12px;outline:2px solid #818cf8;border-radius:8px}',
  // Fixed MTL Minted chrome bar outside <main> so theme variables cannot reach it.
  '.mtl-bar{position:relative;z-index:10;background:#09090d;color:#f4f4f7;border-bottom:1px solid #23242f;font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.4}',
  '.mtl-bar-inner{max-width:1240px;margin:0 auto;padding:10px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
  '.mtl-bar-brand{font-weight:800;letter-spacing:0.04em;text-transform:uppercase;color:#ffffff;text-decoration:none}',
  '.mtl-bar-actions{display:flex;align-items:center;gap:14px}',
  '.mtl-bar-link{color:#c9ccd9;text-decoration:none;font-weight:500}',
  '.mtl-bar-link:hover,.mtl-bar-link:focus-visible{color:#ffffff;text-decoration:underline;outline:none}',
  '.mtl-bar-cta{background:#646cff;color:#ffffff;text-decoration:none;font-weight:700;padding:6px 12px;border-radius:999px}',
  '.mtl-bar-cta:hover,.mtl-bar-cta:focus-visible{background:#7880ff;outline:2px solid #ffffff;outline-offset:2px}',
  // Profile canvas & bento container (§7)
  '.profile-canvas{min-height:calc(100vh - 44px);padding:24px 20px 56px}',
  'main.profile-main{color:var(--text);font-family:var(--font-body);font-size:calc(16px * var(--font-scale));line-height:1.55}',
  '.page{container-type:inline-size;max-width:1200px;margin:0 auto}',
  '.grid{display:grid;gap:var(--gap);grid-auto-flow:row;grid-template-columns:repeat(4,minmax(0,1fr));grid-auto-rows:minmax(calc((100cqi - 3 * var(--gap)) / 4),auto)}',
  '.w1{grid-column:span 1}.w2{grid-column:span 2}.w4{grid-column:span 4}.h1{grid-row:span 1}.h2{grid-row:span 2}',
  '@media (max-width:899px){.grid{grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:minmax(calc((100cqi - var(--gap)) / 2),auto)}.w4{grid-column:span 2}}',
  '@media (max-width:599px){.profile-canvas{padding:16px 12px 40px}.grid{grid-template-columns:minmax(0,1fr);grid-auto-rows:auto}.block{grid-column:1 / -1;grid-row:auto}}',
  // Block card surface
  '.block{background:var(--surface);color:var(--text);border:var(--border-w) var(--border-style) var(--border);border-radius:var(--r-block);padding:var(--pad);box-shadow:var(--shadow);display:flex;flex-direction:column;gap:14px;min-width:0;overflow:hidden;text-align:var(--align)}',
  '.block-below-fold{content-visibility:auto;contain-intrinsic-size:auto 280px}',
  '.block-title{margin:0;font-family:var(--font-heading);font-size:calc(1.15em * var(--font-scale));font-weight:700;font-synthesis-weight:none;line-height:1.25;letter-spacing:-0.01em}',
  '.block-empty{margin:0;color:var(--muted);font-size:0.92em}',
  // Identity block
  '.block-identity{justify-content:center}',
  '.identity-wrap{display:flex;align-items:center;gap:16px;flex-wrap:wrap}',
  '.block-identity.align-center .identity-wrap{flex-direction:column;text-align:center}',
  '.block-identity.align-center .identity-meta{flex:0 1 auto;align-items:center}',
  '.block-identity.align-end .identity-wrap{flex-direction:row-reverse}',
  '.identity-avatar{width:84px;height:84px;flex:0 0 84px;overflow:hidden;border:2px solid var(--border);background:var(--page);display:flex;align-items:center;justify-content:center;font-family:var(--font-heading);font-weight:700;font-size:1.5em;color:var(--accent)}',
  '.identity-avatar img{width:100%;height:100%;object-fit:cover}',
  '.avatar-circle{border-radius:9999px}.avatar-square{border-radius:6px}.avatar-theme{border-radius:var(--r-image)}',
  '.identity-meta{min-width:0;flex:1 1 160px;display:flex;flex-direction:column;gap:4px}',
  '.identity-name{margin:0;font-family:var(--font-heading);font-size:calc(1.75em * var(--font-scale));font-weight:700;font-synthesis-weight:none;line-height:1.12;word-break:break-word}',
  '.identity-handle{margin:0;color:var(--muted);font-size:0.95em}',
  '.identity-artist-link{align-self:flex-start;margin-top:6px;display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:var(--r-button);background:var(--accent);color:var(--accent-fg);font-weight:700;font-size:0.86em;text-decoration:none}',
  '.block-identity.align-center .identity-artist-link{align-self:center}',
  '.block-identity.align-end .identity-artist-link{align-self:flex-end}',
  '.identity-artist-link:focus-visible{outline:2px solid var(--text);outline-offset:2px}',
  // NFTs block (art is never cropped: object-fit: contain on subtle frame)
  '.nfts-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:12px}',
  '.nfts-grid .nft-item.nft-size-2{grid-column:span 2}',
  '@media (max-width:599px){.nfts-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.nfts-grid .nft-item.nft-size-2{grid-column:span 2}}',
  '.nfts-hero{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}',
  '.nfts-hero .nft-item:first-child{grid-column:1 / -1}',
  '.nfts-hero .nft-item:first-child .nft-frame{aspect-ratio:16 / 10}',
  '@media (max-width:599px){.nfts-hero{grid-template-columns:repeat(2,minmax(0,1fr))}}',
  '.nfts-row{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(160px,1fr);gap:12px;overflow-x:auto;padding-bottom:4px}',
  '.nft-item{margin:0;display:flex;flex-direction:column;gap:6px;min-width:0}',
  '.nft-link{text-decoration:none;display:flex;flex-direction:column;gap:6px;min-width:0}',
  '.nft-link:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:var(--r-image)}',
  '.nft-frame{position:relative;aspect-ratio:1 / 1;background:rgba(128,128,128,0.08);border:1px solid var(--border);border-radius:var(--r-image);overflow:hidden;display:flex;align-items:center;justify-content:center;padding:6px}',
  '.nft-frame img{max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;border-radius:calc(max(0px,var(--r-image) - 4px))}',
  '.nft-badge{position:absolute;top:8px;right:8px;background:#09090d;color:#ffffff;font-size:11px;font-weight:700;padding:3px 7px;border-radius:999px;letter-spacing:0.03em}',
  '.nft-caption{font-size:0.86em;color:var(--muted);line-height:1.35;overflow-wrap:anywhere}',
  // Tokens block (culture over price: never shows SOL/USD valuation)
  '.tokens-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}',
  '.tokens-cards{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(165px,1fr));gap:10px}',
  '.tokens-cards li{display:flex}',
  '.token-row{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--r-image);text-decoration:none;background:rgba(128,128,128,0.05);min-width:0}',
  '.tokens-cards .token-row{flex-direction:column;align-items:flex-start;gap:8px;width:100%}',
  '.token-row:hover,.token-row:focus-visible{border-color:var(--accent);outline:none}',
  '.token-avatar{width:40px;height:40px;flex:0 0 40px;border-radius:9999px;overflow:hidden;border:1px solid var(--border);background:var(--page);display:flex;align-items:center;justify-content:center;font-family:var(--font-heading);font-weight:700;font-size:0.85em;color:var(--accent)}',
  '.token-avatar img{width:100%;height:100%;object-fit:cover}',
  '.token-info{min-width:0;flex:1 1 auto;display:flex;flex-direction:column;gap:2px}',
  '.token-name-line{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}',
  '.token-name{font-family:var(--font-heading);font-weight:700;font-size:0.96em}',
  '.token-symbol{font-size:0.78em;color:var(--muted);letter-spacing:0.04em}',
  '.token-since{font-size:0.82em;color:var(--muted)}',
  '.token-amount{margin-left:auto;font-family:var(--font-heading);font-weight:700;font-size:0.9em;color:var(--accent);white-space:nowrap}',
  '.tokens-cards .token-amount{margin-left:0}',
  // Bio block
  '.bio-body{display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}',
  '.bio-body p{margin:0}',
  // Links block (shows label + destination domain)
  '.links-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}',
  '.link-card{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border:1px solid var(--border);border-radius:var(--r-button);text-decoration:none;background:rgba(128,128,128,0.06);min-width:0}',
  '.link-card:hover,.link-card:focus-visible{border-color:var(--accent);outline:none}',
  '.link-label{font-weight:600;overflow-wrap:anywhere}',
  '.link-domain{font-size:0.8em;color:var(--muted);white-space:nowrap;flex-shrink:0}',
  // Trade block (guaranteed >= 4.5:1 contrast via --trade-* variables)
  '.block-trade{color:var(--trade-text);justify-content:space-between}',
  '.trade-header{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap}',
  '.trade-symbol{font-family:var(--font-heading);font-weight:700;font-size:0.9em;letter-spacing:0.06em;color:var(--trade-muted)}',
  '.trade-price-box{display:flex;flex-direction:column;gap:2px}',
  '.trade-price-label{font-size:0.84em;color:var(--trade-muted)}',
  '.trade-price-value{font-family:var(--font-heading);font-size:calc(1.5em * var(--font-scale));font-weight:700;color:var(--trade-text);font-variant-numeric:tabular-nums}',
  '.trade-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:4px}',
  '.trade-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 14px;border-radius:var(--r-button);font-family:var(--font-heading);font-weight:700;text-decoration:none;font-size:0.98em}',
  '.trade-btn:focus-visible{outline:2px solid var(--trade-text);outline-offset:2px}',
  '.trade-buy{background:var(--trade-buy-bg);color:var(--trade-buy-fg);border:2px solid var(--trade-buy-bg)}',
  '.trade-sell{background:var(--trade-sell-bg);color:var(--trade-sell-fg);border:2px solid var(--trade-sell-border)}',
  // Supporters block
  '.supporters-list{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(175px,1fr));gap:10px}',
  '.supporter-card{display:flex;align-items:center;gap:10px;padding:9px 11px;border:1px solid var(--border);border-radius:var(--r-image);text-decoration:none;background:rgba(128,128,128,0.05);min-width:0}',
  '.supporter-card:hover,.supporter-card:focus-visible{border-color:var(--accent);outline:none}',
  '.supporter-avatar{width:36px;height:36px;flex:0 0 36px;border-radius:9999px;overflow:hidden;border:1px solid var(--border);background:var(--page);display:flex;align-items:center;justify-content:center;font-family:var(--font-heading);font-weight:700;font-size:0.8em;color:var(--accent)}',
  '.supporter-avatar img{width:100%;height:100%;object-fit:cover}',
  '.supporter-meta{min-width:0;display:flex;flex-direction:column;gap:1px}',
  '.supporter-name{font-weight:600;font-size:0.9em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.supporter-since{font-size:0.78em;color:var(--muted)}',
].join('');

export const NOT_FOUND_CSS = [
  '*,*::before,*::after{box-sizing:border-box}',
  'html,body{margin:0;padding:0;min-height:100vh;background:#09090d;color:#f4f4f7;font-family:system-ui,-apple-system,sans-serif;line-height:1.5}',
  '.mtl-bar{background:#09090d;color:#f4f4f7;border-bottom:1px solid #23242f;font-size:13px}',
  '.mtl-bar-inner{max-width:1240px;margin:0 auto;padding:10px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px}',
  '.mtl-bar-brand{font-weight:800;letter-spacing:0.04em;text-transform:uppercase;color:#ffffff;text-decoration:none}',
  '.mtl-bar-cta{background:#646cff;color:#ffffff;text-decoration:none;font-weight:700;padding:6px 12px;border-radius:999px}',
  '.not-found{max-width:520px;margin:14vh auto 0;padding:32px 24px;text-align:center;background:#14151d;border:1px solid #272938;border-radius:16px}',
  '.not-found h1{margin:0 0 10px;font-size:1.75rem;line-height:1.2}',
  '.not-found p{margin:0 0 22px;color:#b4b8c8}',
  '.not-found a{display:inline-block;padding:10px 18px;border-radius:10px;background:#646cff;color:#ffffff;font-weight:700;text-decoration:none}',
  '.not-found a:focus-visible{outline:2px solid #ffffff;outline-offset:2px}',
].join('');

export function buildProfileCss(snapshot: Snapshot, options: ThemeCssOptions): string {
  const fontFaces = buildFontFaceRules(snapshot.doc, options.filesOrigin, options.assetManifest);
  const vars = `main.profile-main{${buildThemeVarDeclarations(snapshot.doc.theme)}}`;
  const bg = buildBackgroundRule(snapshot, options);
  const overrides = buildBlockOverrideRules(snapshot.doc);

  return `${fontFaces}${PROFILE_BASE_CSS}${vars}${bg}${overrides}`;
}
