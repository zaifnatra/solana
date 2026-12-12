import type { NftsBlock } from '../doc.ts';
import { escapeAttr, escapeHtml, isSafeHttpsUrl, renderResponsiveImg } from '../html.ts';
import type { BlockRenderContext } from './context.ts';

export function renderNftsBlock(block: NftsBlock, ctx: BlockRenderContext): string {
  const heading = block.title?.trim();
  const titleHtml = heading ? `<h2 class="block-title">${escapeHtml(heading)}</h2>` : '';

  const resolved = block.items
    .map((item) => {
      const nft = ctx.snapshot.nfts[item.id];
      return nft ? { item, nft } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (resolved.length === 0) {
    return `${titleHtml}<p class="block-empty">${escapeHtml(ctx.strings.nftsEmpty)}</p>`;
  }

  const viewClass =
    block.view === 'hero' ? 'nfts-hero' : block.view === 'row' ? 'nfts-row' : 'nfts-grid';

  const cards = resolved
    .map(({ item, nft }, idx) => {
      const isHeroFirst = block.view === 'hero' && idx === 0;
      const sizeClass = block.view === 'grid' && item.size === 2 ? ' nft-size-2' : '';
      const imgSizes = isHeroFirst
        ? '(max-width: 599px) 92vw, (max-width: 899px) 90vw, 1120px'
        : '(max-width: 599px) 45vw, 320px';
      const eager = ctx.eagerMedia && idx < (isHeroFirst ? 1 : 2);
      const imgHtml = renderResponsiveImg(nft.image, nft.name, ctx.filesOrigin, {
        sizes: imgSizes,
        eager,
        preferredWidth: isHeroFirst ? 1600 : 800,
      });
      const badgeHtml = nft.animated
        ? `<span class="nft-badge">${escapeHtml(ctx.strings.nftAnimatedBadge)}</span>`
        : '';
      const captionText = item.caption?.trim() || nft.name;
      const captionHtml = captionText
        ? `<figcaption class="nft-caption">${escapeHtml(captionText)}</figcaption>`
        : '';

      const frameHtml = `<div class="nft-frame">${imgHtml}${badgeHtml}</div>`;
      const bodyHtml = isSafeHttpsUrl(nft.link)
        ? `<a class="nft-link" href="${escapeAttr(nft.link)}" target="_blank" rel="noopener nofollow ugc" title="${escapeAttr(nft.animated ? `${nft.name} — ${ctx.strings.nftOpenOriginal}` : nft.name)}">${frameHtml}${captionHtml}</a>`
        : `${frameHtml}${captionHtml}`;

      return `<figure class="nft-item${sizeClass}">${bodyHtml}</figure>`;
    })
    .join('');

  return `${titleHtml}<div class="${viewClass}">${cards}</div>`;
}
