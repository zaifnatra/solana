import type { IdentityBlock } from '../doc.ts';
import { escapeAttr, escapeHtml, initialsFromName, renderResponsiveImg } from '../html.ts';
import type { BlockRenderContext } from './context.ts';

export function renderIdentityBlock(block: IdentityBlock, ctx: BlockRenderContext): string {
  const { identity, username } = ctx.snapshot;
  const shapeClass =
    block.avatarShape === 'circle'
      ? 'avatar-circle'
      : block.avatarShape === 'square'
        ? 'avatar-square'
        : 'avatar-theme';

  const avatarContent = identity.avatar
    ? renderResponsiveImg(identity.avatar, identity.displayName, ctx.filesOrigin, {
        sizes: '84px',
        eager: true,
        preferredWidth: 400,
      })
    : `<span aria-hidden="true">${escapeHtml(initialsFromName(identity.displayName))}</span>`;

  const usernameHtml = block.showUsername
    ? `<p class="identity-handle">@${escapeHtml(username)}</p>`
    : '';

  const artistLinkHtml = identity.artistSymbol
    ? `<a class="identity-artist-link" href="/artists/${escapeAttr(encodeURIComponent(identity.artistSymbol))}">${escapeHtml(ctx.strings.artistPageLink)}</a>`
    : '';

  return (
    `<div class="identity-wrap">` +
    `<div class="identity-avatar ${shapeClass}">${avatarContent}</div>` +
    `<div class="identity-meta">` +
    `<h1 class="identity-name">${escapeHtml(identity.displayName)}</h1>` +
    usernameHtml +
    artistLinkHtml +
    `</div>` +
    `</div>`
  );
}
