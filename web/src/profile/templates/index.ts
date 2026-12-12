import type {
  Background,
  Block,
  BlockSize,
  BlockType,
  ProfileDoc,
  Theme,
  WideBlockSize,
} from '../doc.ts';
import galleryRaw from './gallery.json' with { type: 'json' };
import posterRaw from './poster.json' with { type: 'json' };
import stageRaw from './stage.json' with { type: 'json' };
import wallRaw from './wall.json' with { type: 'json' };

export type TemplateId = 'gallery' | 'wall' | 'poster' | 'stage';
export type ApplyTemplateMode = 'theme' | 'layout' | 'both';

export interface TemplateBlockSlot {
  readonly type: BlockType;
  readonly size: BlockSize;
  readonly avatarShape?: 'circle' | 'square' | 'theme';
  readonly showUsername?: boolean;
  readonly align?: 'start' | 'center' | 'end';
  readonly view?: 'grid' | 'hero' | 'row' | 'list' | 'cards';
  readonly limit?: number;
}

export interface ProfileTemplate {
  readonly id: TemplateId;
  readonly name: { readonly en: string; readonly fr: string };
  readonly description: { readonly en: string; readonly fr: string };
  readonly artistOnly: boolean;
  readonly theme: Theme;
  readonly background: Background;
  readonly layout: readonly TemplateBlockSlot[];
}

export const GALLERY_TEMPLATE = galleryRaw as unknown as ProfileTemplate;
export const WALL_TEMPLATE = wallRaw as unknown as ProfileTemplate;
export const POSTER_TEMPLATE = posterRaw as unknown as ProfileTemplate;
export const STAGE_TEMPLATE = stageRaw as unknown as ProfileTemplate;

export const STARTER_TEMPLATES: readonly ProfileTemplate[] = [
  GALLERY_TEMPLATE,
  WALL_TEMPLATE,
  POSTER_TEMPLATE,
  STAGE_TEMPLATE,
];

export const TEMPLATE_BY_ID: ReadonlyMap<TemplateId, ProfileTemplate> = new Map(
  STARTER_TEMPLATES.map((tpl) => [tpl.id, tpl]),
);

export interface ApplyTemplateOptions {
  readonly isArtist?: boolean;
  readonly resetBlockStyles?: boolean;
}

function toWideSize(size: BlockSize): WideBlockSize {
  return {
    w: size.w === 4 ? 4 : 2,
    h: size.h,
  };
}

function applySlotToBlock(block: Block, slot: TemplateBlockSlot): Block {
  const cloned = structuredClone(block);

  if (cloned.type === 'trade' || cloned.type === 'supporters') {
    cloned.size = toWideSize(slot.size);
  } else {
    cloned.size = { w: slot.size.w, h: slot.size.h };
  }

  if (cloned.type === 'identity') {
    if (slot.avatarShape) {
      cloned.avatarShape = slot.avatarShape;
    }
    if (slot.showUsername !== undefined) {
      cloned.showUsername = slot.showUsername;
    }
    if (slot.align) {
      cloned.style = { ...(cloned.style ?? {}), align: slot.align };
    }
  } else if (
    cloned.type === 'nfts' &&
    (slot.view === 'grid' || slot.view === 'hero' || slot.view === 'row')
  ) {
    cloned.view = slot.view;
  } else if (cloned.type === 'tokens' && (slot.view === 'list' || slot.view === 'cards')) {
    cloned.view = slot.view;
  } else if (cloned.type === 'supporters' && slot.limit !== undefined) {
    cloned.limit = Math.max(1, Math.min(24, Math.round(slot.limit)));
  }

  return cloned;
}

/**
 * Applies a template's theme, layout, or both to an existing profile document.
 * Rules (§9):
 * - Pure function: never mutates the input document.
 * - Switching template preserves ALL personal content (text, NFTs, tokens, links).
 * - Blocks in `doc` that the template does not include are appended at the end
 *   in their original relative order.
 * - Never drops the required `identity` block.
 */
export function applyTemplate(
  doc: ProfileDoc,
  template: ProfileTemplate,
  mode: ApplyTemplateMode,
  options: ApplyTemplateOptions = {},
): ProfileDoc {
  const next = structuredClone(doc);

  if (mode === 'theme' || mode === 'both') {
    next.theme = structuredClone(template.theme);
    next.background = structuredClone(template.background);
    if (options.resetBlockStyles) {
      for (const block of next.blocks) {
        delete block.style;
      }
    }
  }

  if (mode === 'layout' || mode === 'both') {
    const usedIndices = new Set<number>();
    const arranged: Block[] = [];

    for (const slot of template.layout) {
      if ((slot.type === 'trade' || slot.type === 'supporters') && options.isArtist === false) {
        continue;
      }
      const matchIndex = next.blocks.findIndex(
        (block, idx) => !usedIndices.has(idx) && block.type === slot.type,
      );
      if (matchIndex !== -1) {
        usedIndices.add(matchIndex);
        arranged.push(applySlotToBlock(next.blocks[matchIndex]!, slot));
      }
    }

    // Any existing blocks not matched by the template go to the end, preserving order.
    next.blocks.forEach((block, idx) => {
      if (!usedIndices.has(idx)) {
        arranged.push(block);
      }
    });

    next.blocks = arranged;
  }

  return next;
}

export interface CreateFromTemplateSeed {
  readonly isArtist?: boolean;
  readonly bioText?: string;
  readonly tokenSymbols?: readonly string[];
}

/**
 * Builds a starter ProfileDoc for a new account from a template (§9).
 */
export function createDocFromTemplate(
  template: ProfileTemplate,
  seed: CreateFromTemplateSeed = {},
): ProfileDoc {
  const isArtist = seed.isArtist ?? template.artistOnly;
  const blocks: Block[] = [];
  const counts = new Map<BlockType, number>();

  for (const slot of template.layout) {
    if ((slot.type === 'trade' || slot.type === 'supporters') && !isArtist) {
      continue;
    }
    const n = (counts.get(slot.type) ?? 0) + 1;
    counts.set(slot.type, n);
    const id = n === 1 ? slot.type : `${slot.type}-${n}`;

    switch (slot.type) {
      case 'identity':
        blocks.push({
          id,
          type: 'identity',
          size: { ...slot.size },
          avatarShape: slot.avatarShape ?? 'circle',
          showUsername: slot.showUsername ?? true,
          ...(slot.align ? { style: { align: slot.align } } : {}),
        });
        break;
      case 'bio':
        blocks.push({
          id,
          type: 'bio',
          size: { ...slot.size },
          text: seed.bioText ?? '',
        });
        break;
      case 'nfts':
        blocks.push({
          id,
          type: 'nfts',
          size: { ...slot.size },
          view: slot.view === 'hero' || slot.view === 'row' ? slot.view : 'grid',
          items: [],
        });
        break;
      case 'tokens':
        blocks.push({
          id,
          type: 'tokens',
          size: { ...slot.size },
          view: slot.view === 'cards' ? 'cards' : 'list',
          newTokens: 'hide',
          items: (seed.tokenSymbols ?? []).map((symbol) => ({
            market: { kind: 'paper' as const, symbol },
            hidden: false,
            hideAmount: false,
          })),
        });
        break;
      case 'links':
        blocks.push({
          id,
          type: 'links',
          size: { ...slot.size },
          items: [],
        });
        break;
      case 'trade':
        blocks.push({
          id,
          type: 'trade',
          size: toWideSize(slot.size),
        });
        break;
      case 'supporters':
        blocks.push({
          id,
          type: 'supporters',
          size: toWideSize(slot.size),
          limit: slot.limit ?? 12,
        });
        break;
    }
  }

  return {
    version: 1,
    theme: structuredClone(template.theme),
    background: structuredClone(template.background),
    blocks,
  };
}
