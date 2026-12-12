import type { LinksBlock } from '../doc.ts';
import { escapeAttr, escapeHtml, extractHostname, isSafeHttpsUrl } from '../html.ts';
import type { BlockRenderContext } from './context.ts';

export function renderLinksBlock(block: LinksBlock, ctx: BlockRenderContext): string {
  const titleHtml = `<h2 class="block-title">${escapeHtml(ctx.strings.linksHeading)}</h2>`;
  const safeItems = block.items.filter((item) => isSafeHttpsUrl(item.url));

  if (safeItems.length === 0) {
    return `${titleHtml}<p class="block-empty">${escapeHtml(ctx.strings.linksEmpty)}</p>`;
  }

  const listItems = safeItems
    .map((item) => {
      const domain = extractHostname(item.url);
      return (
        `<li>` +
        `<a class="link-card" href="${escapeAttr(item.url)}" target="_blank" rel="noopener nofollow ugc">` +
        `<span class="link-label">${escapeHtml(item.label)}</span>` +
        `<span class="link-domain">${escapeHtml(domain)}</span>` +
        `</a>` +
        `</li>`
      );
    })
    .join('');

  return `${titleHtml}<ul class="links-list">${listItems}</ul>`;
}
