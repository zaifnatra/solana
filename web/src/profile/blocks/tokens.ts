import type { TokensBlock } from '../doc.ts';
import { escapeAttr, escapeHtml, initialsFromName, renderResponsiveImg } from '../html.ts';
import { formatYearMonth } from '../strings.ts';
import type { BlockRenderContext } from './context.ts';

export function renderTokensBlock(block: TokensBlock, ctx: BlockRenderContext): string {
  const heading = block.title?.trim() || ctx.strings.tokensDefaultTitle;
  const titleHtml = `<h2 class="block-title">${escapeHtml(heading)}</h2>`;

  const visible = block.items
    .filter((item) => !item.hidden)
    .map((item) => {
      const token = ctx.snapshot.tokens[item.market.symbol];
      return token ? { item, token } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (visible.length === 0) {
    return `${titleHtml}<p class="block-empty">${escapeHtml(ctx.strings.tokensEmpty)}</p>`;
  }

  const listClass = block.view === 'cards' ? 'tokens-cards' : 'tokens-list';

  const itemsHtml = visible
    .map(({ item, token }) => {
      const symbol = item.market.symbol;
      const avatarHtml = token.avatar
        ? renderResponsiveImg(token.avatar, token.name, ctx.filesOrigin, {
            sizes: '40px',
            eager: ctx.eagerMedia,
            preferredWidth: 400,
          })
        : `<span aria-hidden="true">${escapeHtml(initialsFromName(token.name))}</span>`;

      const monthLabel = formatYearMonth(token.since, ctx.locale);
      const sinceHtml = `<span class="token-since">${escapeHtml(ctx.strings.tokenSupporterSince(monthLabel))}</span>`;

      // Culture over price: never show SOL or dollar valuation; only optional token count.
      const amountHtml =
        !item.hideAmount && token.amount !== undefined
          ? `<span class="token-amount">${escapeHtml(ctx.strings.tokenAmountLabel(token.amount))}</span>`
          : '';

      return (
        `<li>` +
        `<a class="token-row" href="/artists/${escapeAttr(encodeURIComponent(symbol))}">` +
        `<div class="token-avatar">${avatarHtml}</div>` +
        `<div class="token-info">` +
        `<span class="token-name-line">` +
        `<span class="token-name">${escapeHtml(token.name)}</span>` +
        `<span class="token-symbol">$${escapeHtml(symbol)}</span>` +
        `</span>` +
        sinceHtml +
        `</div>` +
        amountHtml +
        `</a>` +
        `</li>`
      );
    })
    .join('');

  return `${titleHtml}<ul class="${listClass}">${itemsHtml}</ul>`;
}
