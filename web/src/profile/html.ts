import type { Media } from './doc.ts';

const SAFE_MEDIA_PATH_RE = /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*(\.[a-zA-Z0-9]+)?$/;
const HAS_EXTENSION_RE = /\.[a-zA-Z0-9]+$/;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(value: string): string {
  return escapeHtml(value);
}

export function normalizeFilesOrigin(filesOrigin: string): string {
  return filesOrigin.replace(/\/+$/, '');
}

export function isSafeMediaPath(mediaPath: string): boolean {
  return SAFE_MEDIA_PATH_RE.test(mediaPath);
}

export function buildMediaUrl(media: Media, filesOrigin: string, width?: number): string {
  if (!isSafeMediaPath(media.path)) {
    throw new Error(`Unsafe media path: ${media.path}`);
  }
  const base = normalizeFilesOrigin(filesOrigin);
  if (HAS_EXTENSION_RE.test(media.path)) {
    return `${base}/${media.path}`;
  }
  const sortedWidths = [...media.widths].sort((a, b) => a - b);
  const chosenWidth =
    width !== undefined
      ? (sortedWidths.find((w) => w >= width) ?? sortedWidths[sortedWidths.length - 1])
      : (sortedWidths[Math.floor(sortedWidths.length / 2)] ?? sortedWidths[0]);
  return `${base}/${media.path}/${chosenWidth}.webp`;
}

export interface ResponsiveImgOptions {
  readonly sizes: string;
  readonly className?: string;
  readonly eager?: boolean;
  readonly preferredWidth?: number;
}

export function renderResponsiveImg(
  media: Media,
  alt: string,
  filesOrigin: string,
  options: ResponsiveImgOptions,
): string {
  if (!isSafeMediaPath(media.path)) {
    return '';
  }
  const src = buildMediaUrl(media, filesOrigin, options.preferredWidth ?? 800);
  const hasExplicitExt = HAS_EXTENSION_RE.test(media.path);
  const srcset =
    !hasExplicitExt && media.widths.length > 1
      ? [...media.widths]
          .sort((a, b) => a - b)
          .map((w) => `${buildMediaUrl(media, filesOrigin, w)} ${w}w`)
          .join(', ')
      : '';

  const attrs: string[] = [
    `src="${escapeAttr(src)}"`,
    `alt="${escapeAttr(alt)}"`,
    `width="${Math.max(1, Math.round(media.w))}"`,
    `height="${Math.max(1, Math.round(media.h))}"`,
    `decoding="async"`,
    `loading="${options.eager ? 'eager' : 'lazy'}"`,
  ];
  if (srcset) {
    attrs.push(`srcset="${escapeAttr(srcset)}"`, `sizes="${escapeAttr(options.sizes)}"`);
  }
  if (options.className) {
    attrs.push(`class="${escapeAttr(options.className)}"`);
  }
  return `<img ${attrs.join(' ')}>`;
}

export function extractHostname(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./i, '');
  } catch {
    return url;
  }
}

export function initialsFromName(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return '?';
  }
  if (parts.length === 1) {
    return Array.from(parts[0]!).slice(0, 2).join('').toUpperCase();
  }
  const first = Array.from(parts[0]!)[0] ?? '';
  const last = Array.from(parts[parts.length - 1]!)[0] ?? '';
  return `${first}${last}`.toUpperCase();
}

function formatInlineBio(escapedLine: string): string {
  // Bold (**text**) then italic (*text*), operating only on already-escaped text.
  const withBold = escapedLine.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return withBold.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
}

/**
 * Converts a plain Bio string into safe HTML paragraphs supporting **bold**,
 * *italic*, and line breaks. All raw HTML is escaped first.
 */
export function formatBioHtml(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return '';
  }
  const paragraphs = normalized.split(/\n{2,}/);
  return paragraphs
    .map((paragraph) => {
      const lines = paragraph.split('\n').map((line) => formatInlineBio(escapeHtml(line)));
      return `<p>${lines.join('<br>')}</p>`;
    })
    .join('');
}

export function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && !host.endsWith('.localhost') && !host.endsWith('.local');
  } catch {
    return false;
  }
}
