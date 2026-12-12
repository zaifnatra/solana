import type { TradeBlock } from '../doc.ts';
import { escapeAttr, escapeHtml } from '../html.ts';
import type { BlockRenderContext } from './context.ts';

export function renderTradeBlock(_block: TradeBlock, ctx: BlockRenderContext): string {
  const symbol = ctx.snapshot.identity.artistSymbol;
  if (!symbol) {
    return `<p class="block-empty">${escapeHtml(ctx.strings.tradePriceUnavailable)}</p>`;
  }

  const encodedSymbol = encodeURIComponent(symbol);
  const buyHref = `/artists/${encodedSymbol}?trade=buy`;
  const sellHref = `/artists/${encodedSymbol}?trade=sell`;

  return (
    `<div class="trade-header">` +
    `<h2 class="block-title">${escapeHtml(ctx.strings.tradeHeading)}</h2>` +
    `<span class="trade-symbol">$${escapeHtml(symbol)}</span>` +
    `</div>` +
    `<div class="trade-price-box">` +
    `<span class="trade-price-label">${escapeHtml(ctx.strings.tradeNextTokenLabel)}</span>` +
    `<span class="trade-price-value" data-mtl-trade-price="" data-symbol="${escapeAttr(symbol)}" data-loading="${escapeAttr(ctx.strings.tradeLoadingPrice)}" data-unavailable="${escapeAttr(ctx.strings.tradePriceUnavailable)}">${escapeHtml(ctx.strings.tradePriceUnavailable)}</span>` +
    `</div>` +
    `<div class="trade-actions">` +
    `<a class="trade-btn trade-buy" href="${escapeAttr(buyHref)}">${escapeHtml(ctx.strings.tradeBuy)}</a>` +
    `<a class="trade-btn trade-sell" href="${escapeAttr(sellHref)}">${escapeHtml(ctx.strings.tradeSell)}</a>` +
    `</div>`
  );
}
