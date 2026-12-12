import type { BioBlock } from '../doc.ts';
import { formatBioHtml } from '../html.ts';
import type { BlockRenderContext } from './context.ts';

export function renderBioBlock(block: BioBlock, _ctx: BlockRenderContext): string {
  const body = formatBioHtml(block.text);
  if (!body) {
    return `<div class="bio-body"></div>`;
  }
  return `<div class="bio-body">${body}</div>`;
}
