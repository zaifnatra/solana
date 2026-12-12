import type { Block } from '../doc.ts';
import { escapeAttr } from '../html.ts';
import { renderBioBlock } from './bio.ts';
import type { BlockRenderContext } from './context.ts';
import { renderIdentityBlock } from './identity.ts';
import { renderLinksBlock } from './links.ts';
import { renderNftsBlock } from './nfts.ts';
import { renderSupportersBlock } from './supporters.ts';
import { renderTokensBlock } from './tokens.ts';
import { renderTradeBlock } from './trade.ts';

const SAFE_BLOCK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

export function renderBlockInner(block: Block, ctx: BlockRenderContext): string {
  switch (block.type) {
    case 'identity':
      return renderIdentityBlock(block, ctx);
    case 'nfts':
      return renderNftsBlock(block, ctx);
    case 'tokens':
      return renderTokensBlock(block, ctx);
    case 'bio':
      return renderBioBlock(block, ctx);
    case 'links':
      return renderLinksBlock(block, ctx);
    case 'trade':
      return renderTradeBlock(block, ctx);
    case 'supporters':
      return renderSupportersBlock(block, ctx);
  }
}

export function renderBlockSection(block: Block, index: number, ctx: BlockRenderContext): string {
  const safeId = SAFE_BLOCK_ID_RE.test(block.id) ? block.id : `block-${index}`;
  const alignClass = block.style?.align ? ` align-${block.style.align}` : '';
  const foldClass = index >= 2 ? ' block-below-fold' : '';
  const className = `block block-${block.type} w${block.size.w} h${block.size.h}${alignClass}${foldClass}`;
  const blockCtx: BlockRenderContext = {
    ...ctx,
    eagerMedia: index < 2,
  };
  const inner = renderBlockInner(block, blockCtx);

  return (
    `<section class="${className}" id="b-${escapeAttr(safeId)}" data-block-id="${escapeAttr(safeId)}" data-block-type="${block.type}">` +
    inner +
    `</section>`
  );
}
