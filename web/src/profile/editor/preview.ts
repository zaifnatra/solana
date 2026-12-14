import type { Block, ProfileDoc, Snapshot } from '../doc.ts';
import type { GridGap } from '../gaps.ts';
import { MOCK_SNAPSHOTS } from '../mocks.ts';
import { renderPattern } from '../pattern.ts';
import { renderProfile, type RenderProfileOptions, type RenderedPage } from '../render.ts';
import type { Locale } from '../strings.ts';
import { buildThemeVariablesCss, collectUsedFontIds } from '../theme.ts';
import type { EditorDraftRecord } from './storage.ts';

export interface EditorPreviewBundle {
  readonly snapshot: Snapshot;
  readonly rendered: RenderedPage;
  readonly themeVarsCss: string;
}

export type DocDiffKind = 'full' | 'theme-vars' | 'theme-css' | 'blocks';

export interface PreviewAssetEntry {
  readonly id: string;
  readonly name: string;
  readonly animated: boolean;
  readonly previewPath: string;
}

export interface PreviewTokenEntry {
  readonly symbol: string;
  readonly name: string;
  readonly since: string;
  readonly amount: number;
}

/**
 * Mock NFTs available in the Phase 2 editor picker (from the Phase 1 mock snapshot).
 */
export const EDITOR_MOCK_NFTS: Snapshot['nfts'] = structuredClone(MOCK_SNAPSHOTS.gallery.nfts);

export const EDITOR_MOCK_NFT_LIST: readonly PreviewAssetEntry[] = Object.entries(
  EDITOR_MOCK_NFTS,
).map(([id, nft]) => ({
  id,
  name: nft.name,
  animated: nft.animated,
  previewPath: `${nft.image.path}/${nft.image.widths[0] ?? 400}.webp`,
}));

/**
 * Mock token holdings for live preview. Includes an example count for KAYTRA so
 * toggling "Hide amount" in the editor visibly reveals/hides the token count.
 */
export const EDITOR_MOCK_TOKENS: Snapshot['tokens'] = {
  ...structuredClone(MOCK_SNAPSHOTS.gallery.tokens),
  KAYTRA: {
    ...structuredClone(MOCK_SNAPSHOTS.gallery.tokens.KAYTRA!),
    amount: 8,
  },
};

export const EDITOR_MOCK_TOKEN_LIST: readonly PreviewTokenEntry[] = Object.entries(
  EDITOR_MOCK_TOKENS,
).map(([symbol, token]) => ({
  symbol,
  name: token.name,
  since: token.since,
  amount: token.amount ?? 1,
}));

const PUBLIC_MOCK_IMAGE_BY_PATH: Readonly<Record<string, string>> = {
  'media/mock-avatar-user': 'images/user_profile.webp',
  'media/mock-artist-kinji': 'images/artist_1.webp',
  'media/mock-artist-kaytra': 'images/artist_2.webp',
  'media/mock-artist-blue': 'images/artist_5.webp',
  'media/mock-nft-1': 'images/artist_1.webp',
  'media/mock-nft-2': 'images/artist_2.webp',
  'media/mock-nft-3': 'images/artist_3.webp',
  'media/mock-nft-4': 'images/artist_4.webp',
  'media/mock-nft-5': 'images/artist_5.webp',
};

function remapMediaForPublicFallback(
  media: Snapshot['identity']['avatar'],
): Snapshot['identity']['avatar'] {
  if (!media) return media;
  const fallback = PUBLIC_MOCK_IMAGE_BY_PATH[media.path];
  if (!fallback) return media;
  return { ...media, path: fallback };
}

export function getPublicMockImageUrl(mediaPath: string, filesOrigin: string): string {
  if (filesOrigin === '') {
    const fallback = PUBLIC_MOCK_IMAGE_BY_PATH[mediaPath];
    if (fallback) {
      return `/${fallback}`;
    }
  }
  const base = filesOrigin.replace(/\/+$/, '');
  return `${base}/${mediaPath}/400.webp`;
}

export function buildPreviewSnapshot(
  draft: EditorDraftRecord,
  options: { readonly usePublicImageFallback?: boolean } = {},
): Snapshot {
  const base = draft.isArtist ? MOCK_SNAPSHOTS.stage : MOCK_SNAPSHOTS.gallery;
  const useFallback = Boolean(options.usePublicImageFallback);

  const identity = structuredClone(base.identity);
  if (useFallback && identity.avatar) {
    identity.avatar = remapMediaForPublicFallback(identity.avatar);
  }

  const nfts = structuredClone(EDITOR_MOCK_NFTS);
  if (useFallback) {
    for (const nft of Object.values(nfts)) {
      nft.image = remapMediaForPublicFallback(nft.image)!;
    }
  }

  const tokens = structuredClone(EDITOR_MOCK_TOKENS);
  if (useFallback) {
    for (const token of Object.values(tokens)) {
      if (token.avatar) {
        token.avatar = remapMediaForPublicFallback(token.avatar);
      }
    }
  }

  const supporters =
    draft.isArtist && base.supporters
      ? structuredClone(base.supporters).map((s) =>
          useFallback && s.avatar ? { ...s, avatar: remapMediaForPublicFallback(s.avatar) } : s,
        )
      : undefined;

  return {
    format: 1,
    username: base.username,
    identity,
    doc: structuredClone(draft.doc),
    nfts,
    tokens,
    ...(supporters ? { supporters } : {}),
    og: structuredClone(base.og),
    publishedAt: base.publishedAt,
    holdingsAt: base.holdingsAt,
  };
}

/**
 * Encodes an SVG string into a CSS-safe base64 data URI so generative patterns
 * render immediately in the editor iframe without a network round-trip.
 */
export function svgToDataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

export function buildEditorRenderOptions(
  doc: ProfileDoc,
  options: { readonly filesOrigin?: string; readonly locale?: Locale } = {},
): RenderProfileOptions {
  const filesOrigin = options.filesOrigin ?? '/files';
  const locale = options.locale ?? 'en';

  return {
    filesOrigin,
    locale,
    patternUrl: (canonicalPath) => {
      if (doc.background.type !== 'pattern') {
        return canonicalPath;
      }
      const rendered = renderPattern(doc.background.recipe, doc.theme.colors);
      return svgToDataUrl(rendered.svg);
    },
  };
}

export function renderEditorPreview(
  draft: EditorDraftRecord,
  options: { readonly filesOrigin?: string; readonly locale?: Locale } = {},
): EditorPreviewBundle {
  const usePublicImageFallback = options.filesOrigin === '';
  const snapshot = buildPreviewSnapshot(draft, { usePublicImageFallback });
  const rendered = renderProfile(snapshot, buildEditorRenderOptions(draft.doc, options));
  const themeVarsCss = buildThemeVariablesCss(draft.doc);
  return { snapshot, rendered, themeVarsCss };
}

function stripBlockStyle(block: Block): Record<string, unknown> {
  const clone = structuredClone(block) as unknown as Record<string, unknown>;
  delete clone.style;
  return clone;
}

/**
 * Classifies how `prev` and `next` differ so the preview iframe can apply
 * theme-only changes to CSS custom properties in place without re-rendering
 * the document DOM.
 */
export function classifyDocDiff(prev: ProfileDoc | null, next: ProfileDoc): DocDiffKind {
  if (!prev) {
    return 'full';
  }
  if (prev.blocks.length !== next.blocks.length) {
    return 'blocks';
  }

  let alignChanged = false;
  let styleKeyRemoved = false;
  for (let i = 0; i < prev.blocks.length; i += 1) {
    const a = prev.blocks[i]!;
    const b = next.blocks[i]!;
    if (a.id !== b.id || a.type !== b.type) {
      return 'blocks';
    }
    if (a.size.w !== b.size.w || a.size.h !== b.size.h) {
      return 'blocks';
    }
    if (JSON.stringify(stripBlockStyle(a)) !== JSON.stringify(stripBlockStyle(b))) {
      return 'blocks';
    }
    if ((a.style?.align ?? 'start') !== (b.style?.align ?? 'start')) {
      alignChanged = true;
    }
    if (a.style) {
      const nextStyle = b.style ?? {};
      for (const key of Object.keys(a.style)) {
        if (!(key in nextStyle)) {
          styleKeyRemoved = true;
        }
      }
    }
  }

  const prevFonts = collectUsedFontIds(prev).join(',');
  const nextFonts = collectUsedFontIds(next).join(',');
  const backgroundChanged = JSON.stringify(prev.background) !== JSON.stringify(next.background);
  const patternColorsChanged =
    next.background.type === 'pattern' &&
    JSON.stringify(prev.theme.colors) !== JSON.stringify(next.theme.colors);
  const pageBgChanged =
    prev.theme.colors.page !== next.theme.colors.page && next.background.type !== 'solid';

  if (
    alignChanged ||
    styleKeyRemoved ||
    prevFonts !== nextFonts ||
    backgroundChanged ||
    patternColorsChanged ||
    pageBgChanged
  ) {
    return 'theme-css';
  }

  return 'theme-vars';
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

/**
 * Generates editor-only preview overlay CSS (selected block highlight, desktop
 * and tablet gap outlines, stable canvas height, non-navigating links).
 * Injected into a separate `<style data-editor-overlay>` inside the sandboxed
 * preview iframe so Phase 1's rendered profile CSS stays untouched.
 */
export function buildEditorOverlayCss(options: {
  readonly selectedBlockId: string;
  readonly gaps: readonly GridGap[];
  readonly showGaps: boolean;
}): string {
  const rules: string[] = [
    '.profile-canvas{min-height:560px;}',
    '.mtl-bar a,.block a{pointer-events:none;cursor:default;}',
    '.block{scroll-margin-top:24px;}',
  ];

  if (SAFE_ID_RE.test(options.selectedBlockId)) {
    rules.push(
      `#b-${options.selectedBlockId}{outline:2px solid #646cff;outline-offset:3px;box-shadow:0 0 0 5px rgba(100,108,255,0.22),var(--shadow);}`,
    );
  }

  if (options.showGaps && options.gaps.length > 0) {
    rules.push(
      '.editor-gap-marker{pointer-events:none;min-height:96px;border:2px dashed rgba(100,108,255,0.75);background:rgba(100,108,255,0.12);border-radius:var(--r-block,12px);display:flex;align-items:center;justify-content:center;color:#aab0ff;font-family:system-ui,-apple-system,sans-serif;font-size:12px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;text-shadow:0 1px 4px rgba(0,0,0,0.8);}',
    );
    options.gaps.forEach((gap, index) => {
      const colStart = gap.col + 1;
      const rowStart = gap.row + 1;
      rules.push(
        `#editor-gap-${index}{grid-column:${colStart} / span ${gap.w};grid-row:${rowStart} / span 1;}`,
      );
    });
  }

  return rules.join('');
}
