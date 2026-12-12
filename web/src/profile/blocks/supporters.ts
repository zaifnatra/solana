import type { SnapshotSupporter, SupportersBlock } from '../doc.ts';
import { escapeAttr, escapeHtml, initialsFromName, renderResponsiveImg } from '../html.ts';
import { formatYearMonth } from '../strings.ts';
import type { BlockRenderContext } from './context.ts';

/**
 * Sorts public supporters by earliest month first (YYYY-MM ascending), then by
 * username ascending — never by exact timestamp (§8).
 */
export function sortSupporters(supporters: readonly SnapshotSupporter[]): SnapshotSupporter[] {
  return [...supporters].sort((a, b) => {
    const monthCmp = a.since.localeCompare(b.since);
    if (monthCmp !== 0) {
      return monthCmp;
    }
    return a.username.localeCompare(b.username);
  });
}

export function renderSupportersBlock(block: SupportersBlock, ctx: BlockRenderContext): string {
  const titleHtml = `<h2 class="block-title">${escapeHtml(ctx.strings.supportersHeading)}</h2>`;
  const limit = Math.max(1, Math.min(24, Math.round(block.limit)));
  const ordered = sortSupporters(ctx.snapshot.supporters ?? []).slice(0, limit);

  if (ordered.length === 0) {
    return `${titleHtml}<p class="block-empty">${escapeHtml(ctx.strings.supportersEmpty)}</p>`;
  }

  const cards = ordered
    .map((supporter) => {
      const avatarHtml = supporter.avatar
        ? renderResponsiveImg(supporter.avatar, supporter.displayName, ctx.filesOrigin, {
            sizes: '36px',
            eager: false,
            preferredWidth: 400,
          })
        : `<span aria-hidden="true">${escapeHtml(initialsFromName(supporter.displayName))}</span>`;
      const monthLabel = formatYearMonth(supporter.since, ctx.locale);

      return (
        `<li>` +
        `<a class="supporter-card" href="/u/${escapeAttr(encodeURIComponent(supporter.username))}">` +
        `<div class="supporter-avatar">${avatarHtml}</div>` +
        `<div class="supporter-meta">` +
        `<span class="supporter-name">${escapeHtml(supporter.displayName)}</span>` +
        `<span class="supporter-since">${escapeHtml(ctx.strings.supportersSince(monthLabel))}</span>` +
        `</div>` +
        `</a>` +
        `</li>`
      );
    })
    .join('');

  return `${titleHtml}<ul class="supporters-list">${cards}</ul>`;
}
