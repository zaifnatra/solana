import type { FontId, Snapshot } from './doc.ts';
import { renderBlockSection } from './blocks/index.ts';
import { escapeAttr, escapeHtml, isSafeMediaPath, normalizeFilesOrigin } from './html.ts';
import { RENDERER_VERSION } from './renderer-version.ts';
import { sha256Base64 } from './sha256.ts';
import { getStrings, type Locale } from './strings.ts';
import {
  NOT_FOUND_CSS,
  buildProfileCss,
  buildThemeVariablesCss,
  collectUsedFontIds,
} from './theme.ts';

export { RENDERER_VERSION } from './renderer-version.ts';

export interface RenderProfileOptions {
  /** Base URL for static files (e.g. "https://files.example.com" or "/files"). */
  readonly filesOrigin?: string;
  /** Optional map of logical asset paths ("fonts/inter-400.woff2", "js/price.js") to hashed paths. */
  readonly assetManifest?: Readonly<Record<string, string>>;
  /** Override path for the trade price script relative to filesOrigin (e.g. "js/price-<hash>.js"). */
  readonly priceScriptPath?: string;
  /** UI language for app-owned strings ("en" default, or "fr"). */
  readonly locale?: Locale;
  /** Optional override for pattern background URLs (useful for inline editor previews). */
  readonly patternUrl?: (canonicalPath: string) => string;
}

export interface RenderedPage {
  readonly html: string;
  readonly css: string;
  readonly styleHash: string;
  readonly csp: string;
  readonly hasTradeBlock: boolean;
  readonly rendererVersion: string;
  readonly usedFonts: readonly FontId[];
}

export interface RenderedEditorBody {
  readonly html: string;
  readonly bodyHtml: string;
  readonly css: string;
  readonly themeVarsCss: string;
  readonly rendererVersion: string;
  readonly usedFonts: readonly FontId[];
}

export interface RenderNotFoundOptions {
  readonly filesOrigin?: string;
  readonly locale?: Locale;
}

const DEFAULT_FILES_ORIGIN = '/files';
const DEFAULT_PRICE_SCRIPT = 'js/price.js';

function resolveFilesCspOrigin(filesOrigin: string): string | null {
  if (filesOrigin.startsWith('https://') || filesOrigin.startsWith('http://')) {
    try {
      return new URL(filesOrigin).origin;
    } catch {
      return null;
    }
  }
  return null;
}

export function resolvePriceScriptUrl(
  filesOrigin: string,
  priceScriptPath?: string,
  assetManifest?: Readonly<Record<string, string>>,
): string {
  const base = normalizeFilesOrigin(filesOrigin);
  const relative = (
    priceScriptPath ??
    assetManifest?.[DEFAULT_PRICE_SCRIPT] ??
    DEFAULT_PRICE_SCRIPT
  ).replace(/^\/+/, '');
  return `${base}/${relative}`;
}

/**
 * Builds the exact Content Security Policy defined in docs/PROFILES_PLAN.md §11.
 */
export function buildProfileCsp(options: {
  readonly styleHash: string;
  readonly filesOrigin: string;
  readonly hasTradeBlock: boolean;
  readonly priceScriptUrl?: string;
}): string {
  const cspFilesOrigin = resolveFilesCspOrigin(options.filesOrigin);
  const imgSrc = cspFilesOrigin ? `'self' ${cspFilesOrigin}` : `'self'`;
  const fontSrc = cspFilesOrigin ? cspFilesOrigin : `'self'`;

  const directives: string[] = [
    `default-src 'none'`,
    `style-src 'sha256-${options.styleHash}'`,
    `img-src ${imgSrc}`,
    `font-src ${fontSrc}`,
    `base-uri 'none'`,
    `form-action 'none'`,
    `frame-ancestors 'none'`,
  ];

  if (options.hasTradeBlock) {
    const scriptSrc = cspFilesOrigin && options.priceScriptUrl ? options.priceScriptUrl : `'self'`;
    directives.push(`script-src ${scriptSrc}`, `connect-src 'self'`);
  }

  return directives.join('; ');
}

function renderMtlBar(username: string | null, locale: Locale): string {
  const strings = getStrings(locale);
  const reportHtml = username
    ? `<a class="mtl-bar-link" href="/report?u=${escapeAttr(encodeURIComponent(username))}">${escapeHtml(strings.barReport)}</a>`
    : '';

  return (
    `<header class="mtl-bar">` +
    `<div class="mtl-bar-inner">` +
    `<a class="mtl-bar-brand" href="/">${escapeHtml(strings.barHome)}</a>` +
    `<nav class="mtl-bar-actions" aria-label="${escapeAttr(strings.brandName)}">` +
    reportHtml +
    `<a class="mtl-bar-cta" href="/edit">${escapeHtml(strings.barMakeYourOwn)}</a>` +
    `</nav>` +
    `</div>` +
    `</header>`
  );
}

function renderProfileGrid(snapshot: Snapshot, filesOrigin: string, locale: Locale): string {
  const strings = getStrings(locale);
  const ctx = {
    snapshot,
    filesOrigin,
    locale,
    strings,
    eagerMedia: true,
  };

  const sections = snapshot.doc.blocks
    .map((block, index) => renderBlockSection(block, index, ctx))
    .join('');

  return (
    `<div class="profile-canvas">` +
    `<main id="profile-main" class="profile-main">` +
    `<div class="page">` +
    `<div class="grid">${sections}</div>` +
    `</div>` +
    `</main>` +
    `</div>`
  );
}

function buildOgMetaTags(snapshot: Snapshot, filesOrigin: string, locale: Locale): string {
  const strings = getStrings(locale);
  const title = `${snapshot.identity.displayName} (@${snapshot.username}) — ${strings.pageTitleSuffix}`;
  const description =
    snapshot.og.description.trim() || strings.ogDefaultDescription(snapshot.username);
  const ogImageUrl = isSafeMediaPath(snapshot.og.image)
    ? `${normalizeFilesOrigin(filesOrigin)}/${snapshot.og.image}`
    : '';

  const tags: string[] = [
    `<meta name="description" content="${escapeAttr(description)}">`,
    `<meta property="og:type" content="profile">`,
    `<meta property="og:title" content="${escapeAttr(title)}">`,
    `<meta property="og:description" content="${escapeAttr(description)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${escapeAttr(title)}">`,
    `<meta name="twitter:description" content="${escapeAttr(description)}">`,
  ];

  if (ogImageUrl) {
    tags.push(
      `<meta property="og:image" content="${escapeAttr(ogImageUrl)}">`,
      `<meta property="og:image:width" content="1200">`,
      `<meta property="og:image:height" content="630">`,
      `<meta name="twitter:image" content="${escapeAttr(ogImageUrl)}">`,
    );
  }

  return tags.join('');
}

/**
 * Renders a complete standalone HTML page for `/u/<username>`.
 * Outputs one `<style>` element, zero `style=` attributes, and zero JavaScript
 * on fan profiles (only the tiny price script when a Trade block is present).
 */
export function renderProfile(
  snapshot: Snapshot,
  options: RenderProfileOptions = {},
): RenderedPage {
  const filesOrigin = options.filesOrigin ?? DEFAULT_FILES_ORIGIN;
  const locale = options.locale ?? 'en';
  const strings = getStrings(locale);

  const css = buildProfileCss(snapshot, {
    filesOrigin,
    assetManifest: options.assetManifest,
    patternUrl: options.patternUrl,
  });
  const styleHash = sha256Base64(css);
  const hasTradeBlock =
    Boolean(snapshot.identity.artistSymbol) &&
    snapshot.doc.blocks.some((block) => block.type === 'trade');
  const priceScriptUrl = hasTradeBlock
    ? resolvePriceScriptUrl(filesOrigin, options.priceScriptPath, options.assetManifest)
    : undefined;
  const csp = buildProfileCsp({
    styleHash,
    filesOrigin,
    hasTradeBlock,
    priceScriptUrl,
  });

  const title = `${snapshot.identity.displayName} (@${snapshot.username}) — ${strings.pageTitleSuffix}`;
  const ogTags = buildOgMetaTags(snapshot, filesOrigin, locale);
  const barHtml = renderMtlBar(snapshot.username, locale);
  const gridHtml = renderProfileGrid(snapshot, filesOrigin, locale);
  const scriptTag = priceScriptUrl
    ? `<script src="${escapeAttr(priceScriptUrl)}" defer></script>`
    : '';

  const html =
    `<!doctype html>` +
    `<html lang="${locale}">` +
    `<head>` +
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escapeHtml(title)}</title>` +
    ogTags +
    `<style>${css}</style>` +
    `</head>` +
    `<body>` +
    `<a class="skip-link" href="#profile-main">${escapeHtml(strings.skipToContent)}</a>` +
    barHtml +
    gridHtml +
    scriptTag +
    `</body>` +
    `</html>`;

  return {
    html,
    css,
    styleHash,
    csp,
    hasTradeBlock,
    rendererVersion: RENDERER_VERSION,
    usedFonts: collectUsedFontIds(snapshot.doc),
  };
}

/**
 * Renders the sandboxed preview document and CSS fragments for the Phase 2
 * editor iframe (`<iframe sandbox="allow-same-origin">`). Never emits scripts.
 */
export function renderEditorBody(
  snapshot: Snapshot,
  options: RenderProfileOptions = {},
): RenderedEditorBody {
  const filesOrigin = options.filesOrigin ?? DEFAULT_FILES_ORIGIN;
  const locale = options.locale ?? 'en';
  const css = buildProfileCss(snapshot, {
    filesOrigin,
    assetManifest: options.assetManifest,
    patternUrl: options.patternUrl,
  });
  const themeVarsCss = buildThemeVariablesCss(snapshot.doc);
  const bodyHtml = renderProfileGrid(snapshot, filesOrigin, locale);

  const html =
    `<!doctype html>` +
    `<html lang="${locale}">` +
    `<head>` +
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<style>${css}</style>` +
    `</head>` +
    `<body>${bodyHtml}</body>` +
    `</html>`;

  return {
    html,
    bodyHtml,
    css,
    themeVarsCss,
    rendererVersion: RENDERER_VERSION,
    usedFonts: collectUsedFontIds(snapshot.doc),
  };
}

/**
 * Renders the shared 404 page used for both unknown usernames and private
 * profiles. Includes no OpenGraph / Twitter preview tags (§10) and uses the
 * exact base Content Security Policy (§11).
 */
export function renderNotFoundPage(options: RenderNotFoundOptions = {}): RenderedPage {
  const filesOrigin = options.filesOrigin ?? DEFAULT_FILES_ORIGIN;
  const locale = options.locale ?? 'en';
  const strings = getStrings(locale);

  const css = NOT_FOUND_CSS;
  const styleHash = sha256Base64(css);
  const csp = buildProfileCsp({
    styleHash,
    filesOrigin,
    hasTradeBlock: false,
  });

  const html =
    `<!doctype html>` +
    `<html lang="${locale}">` +
    `<head>` +
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escapeHtml(strings.notFoundTitle)}</title>` +
    `<style>${css}</style>` +
    `</head>` +
    `<body>` +
    renderMtlBar(null, locale) +
    `<main class="not-found">` +
    `<h1>${escapeHtml(strings.notFoundHeading)}</h1>` +
    `<p>${escapeHtml(strings.notFoundBody)}</p>` +
    `<a href="/">${escapeHtml(strings.notFoundHome)}</a>` +
    `</main>` +
    `</body>` +
    `</html>`;

  return {
    html,
    css,
    styleHash,
    csp,
    hasTradeBlock: false,
    rendererVersion: RENDERER_VERSION,
    usedFonts: [],
  };
}
