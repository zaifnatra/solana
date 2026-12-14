import {
  MAX_BLOCKS,
  MAX_NFTS,
  type Background,
  type Block,
  type BlockSize,
  type BlockStyle,
  type BlockType,
  type Hex,
  type LinkItem,
  type NftRef,
  type PatternColorKey,
  type ProfileDoc,
  type Theme,
  type TokenRef,
} from '../doc.ts';
import { fillGaps } from '../gaps.ts';
import { MOCK_ASSETS, MOCK_SNAPSHOTS } from '../mocks.ts';
import { applyTemplate, type ApplyTemplateMode, type ProfileTemplate } from '../templates/index.ts';
import { pickAccessibleText } from '../theme.ts';
import { validateProfile } from '../validate.ts';
import { checkBlockContrast, checkThemeContrast, pickAccessibleMuted } from './contrast.ts';
import type { EditorDraftRecord } from './storage.ts';

export const MAX_HISTORY = 100;

export type PreviewViewport = 'desktop' | 'tablet' | 'phone';

export interface ThemePatch {
  readonly colors?: Partial<Theme['colors']>;
  readonly radius?: Partial<Theme['radius']>;
  readonly border?: Partial<Theme['border']>;
  readonly font?: Partial<Theme['font']>;
  readonly spacing?: Partial<Theme['spacing']>;
  readonly shadow?: Theme['shadow'];
}

export interface EditorState {
  readonly present: EditorDraftRecord;
  readonly past: readonly EditorDraftRecord[];
  readonly future: readonly EditorDraftRecord[];
  readonly selectedBlockId: string;
  readonly revision: number;
}

export interface EditorCommandResult {
  readonly state: EditorState;
  readonly changed: boolean;
  readonly error: string | null;
}

export type EditorAction =
  | { readonly type: 'SELECT_BLOCK'; readonly blockId: string }
  | { readonly type: 'ADD_BLOCK'; readonly blockType: BlockType }
  | { readonly type: 'REMOVE_BLOCK'; readonly blockId: string }
  | { readonly type: 'MOVE_BLOCK'; readonly fromIndex: number; readonly toIndex: number }
  | { readonly type: 'RESIZE_BLOCK'; readonly blockId: string; readonly size: BlockSize }
  | {
      readonly type: 'UPDATE_IDENTITY';
      readonly blockId: string;
      readonly patch: {
        readonly avatarShape?: 'circle' | 'square' | 'theme';
        readonly showUsername?: boolean;
      };
    }
  | { readonly type: 'UPDATE_BIO'; readonly blockId: string; readonly text: string }
  | { readonly type: 'UPDATE_LINKS'; readonly blockId: string; readonly items: readonly LinkItem[] }
  | {
      readonly type: 'UPDATE_NFTS';
      readonly blockId: string;
      readonly patch: {
        readonly title?: string;
        readonly view?: 'grid' | 'hero' | 'row';
        readonly items?: readonly NftRef[];
      };
    }
  | {
      readonly type: 'UPDATE_TOKENS';
      readonly blockId: string;
      readonly patch: {
        readonly title?: string;
        readonly view?: 'list' | 'cards';
        readonly newTokens?: 'hide' | 'append';
        readonly items?: readonly TokenRef[];
      };
    }
  | { readonly type: 'UPDATE_SUPPORTERS'; readonly blockId: string; readonly limit: number }
  | {
      readonly type: 'SET_BLOCK_STYLE';
      readonly blockId: string;
      readonly style: Partial<BlockStyle>;
    }
  | {
      readonly type: 'RESET_BLOCK_STYLE_KEY';
      readonly blockId: string;
      readonly key: keyof BlockStyle;
    }
  | { readonly type: 'RESET_BLOCK_STYLE_ALL'; readonly blockId: string }
  | { readonly type: 'UPDATE_THEME'; readonly patch: ThemePatch }
  | { readonly type: 'SET_BACKGROUND'; readonly background: Background }
  | {
      readonly type: 'APPLY_TEMPLATE';
      readonly template: ProfileTemplate;
      readonly mode: ApplyTemplateMode;
      readonly resetBlockStyles: boolean;
    }
  | { readonly type: 'FILL_GAPS' }
  | {
      readonly type: 'FIX_THEME_CONTRAST';
      readonly target?: 'text' | 'muted' | 'both';
    }
  | { readonly type: 'FIX_BLOCK_CONTRAST'; readonly blockId: string }
  | { readonly type: 'SET_ACCOUNT_ROLE'; readonly isArtist: boolean }
  | { readonly type: 'RESET_DRAFT'; readonly isArtist?: boolean }
  | { readonly type: 'UNDO' }
  | { readonly type: 'REDO' };

export const ADDABLE_BLOCK_TYPES: readonly {
  readonly type: Exclude<BlockType, 'identity'>;
  readonly label: string;
  readonly description: string;
  readonly artistOnly: boolean;
}[] = [
  {
    type: 'bio',
    label: 'Bio',
    description: 'Rich text with bold, italic & breaks',
    artistOnly: false,
  },
  { type: 'nfts', label: 'NFTs', description: 'Showcase selected collectibles', artistOnly: false },
  { type: 'tokens', label: 'Tokens', description: 'Artist tokens you support', artistOnly: false },
  {
    type: 'links',
    label: 'Links',
    description: 'Up to 12 external HTTPS links',
    artistOnly: false,
  },
  {
    type: 'trade',
    label: 'Trade',
    description: 'Live artist token Buy & Sell card',
    artistOnly: true,
  },
  {
    type: 'supporters',
    label: 'Supporters',
    description: 'Public supporters grid',
    artistOnly: true,
  },
];

export const PATTERN_COLOR_KEYS: readonly PatternColorKey[] = ['accent', 'text', 'muted', 'border'];

export function reorderArray<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

export function getAllowedWidths(blockType: BlockType): readonly (1 | 2 | 4)[] {
  return blockType === 'trade' || blockType === 'supporters' ? [2, 4] : [1, 2, 4];
}

export function getBlockLabel(block: Block): string {
  switch (block.type) {
    case 'identity':
      return 'Identity';
    case 'bio':
      return 'Bio';
    case 'nfts':
      return block.title?.trim() || 'NFTs';
    case 'tokens':
      return block.title?.trim() || 'Tokens';
    case 'links':
      return 'Links';
    case 'trade':
      return 'Trade';
    case 'supporters':
      return 'Supporters';
  }
}

export function getBlockMeta(block: Block): string {
  switch (block.type) {
    case 'identity':
      return block.showUsername ? 'Profile header' : 'Name & avatar';
    case 'bio': {
      const len = block.text.trim().length;
      return len > 0 ? `${len} chars` : 'Empty bio';
    }
    case 'nfts':
      return `${block.items.length} ${block.items.length === 1 ? 'NFT' : 'NFTs'} · ${block.view}`;
    case 'tokens': {
      const shown = block.items.filter((i) => !i.hidden).length;
      return `${shown}/${block.items.length} shown · ${block.view}`;
    }
    case 'links':
      return `${block.items.length} ${block.items.length === 1 ? 'link' : 'links'}`;
    case 'trade':
      return 'Artist token card';
    case 'supporters':
      return `Up to ${block.limit}`;
  }
}

export function countTotalNfts(blocks: readonly Block[]): number {
  let total = 0;
  for (const block of blocks) {
    if (block.type === 'nfts') {
      total += block.items.length;
    }
  }
  return total;
}

export function generateBlockId(type: BlockType, existingBlocks: readonly Block[]): string {
  const used = new Set(existingBlocks.map((b) => b.id));
  if (!used.has(type)) {
    return type;
  }
  let n = 2;
  while (used.has(`${type}-${n}`)) {
    n += 1;
  }
  return `${type}-${n}`;
}

export function createDefaultBackground(
  kind: Background['type'],
  theme: Theme,
  fallbackAssetId: string = MOCK_ASSETS.vinylNight,
): Background {
  switch (kind) {
    case 'solid':
      return { type: 'solid', color: theme.colors.page };
    case 'gradient':
      return {
        type: 'gradient',
        angle: 145,
        stops: [
          { color: theme.colors.page, at: 0 },
          { color: theme.colors.surface, at: 100 },
        ],
      };
    case 'nft':
      return {
        type: 'nft',
        id: fallbackAssetId,
        fit: 'cover',
        scrim: 0.45,
      };
    case 'pattern':
      return {
        type: 'pattern',
        recipe: {
          pattern: 'waves',
          seed: 202604,
          density: 40,
          scale: 1.25,
          weight: 2,
          colors: ['accent', 'muted', 'border'],
        },
      };
  }
}

export function createDefaultBlock(
  type: Exclude<BlockType, 'identity'>,
  existingBlocks: readonly Block[],
): Block {
  const id = generateBlockId(type, existingBlocks);
  switch (type) {
    case 'bio':
      return {
        id,
        type: 'bio',
        size: { w: 2, h: 1 },
        text: 'Share what you collect, listen to, or build in Montreal.',
      };
    case 'nfts':
      return {
        id,
        type: 'nfts',
        size: { w: 2, h: 1 },
        title: 'Collection',
        view: 'grid',
        items: [],
      };
    case 'tokens':
      return {
        id,
        type: 'tokens',
        size: { w: 2, h: 1 },
        title: 'Artist tokens',
        view: 'list',
        newTokens: 'hide',
        items: [
          { market: { kind: 'paper', symbol: 'KINJI' }, hidden: false, hideAmount: false },
          { market: { kind: 'paper', symbol: 'KAYTRA' }, hidden: false, hideAmount: true },
          { market: { kind: 'paper', symbol: 'BLUE' }, hidden: false, hideAmount: false },
        ],
      };
    case 'links':
      return {
        id,
        type: 'links',
        size: { w: 2, h: 1 },
        items: [],
      };
    case 'trade':
      return {
        id,
        type: 'trade',
        size: { w: 2, h: 1 },
      };
    case 'supporters':
      return {
        id,
        type: 'supporters',
        size: { w: 2, h: 1 },
        limit: 12,
      };
  }
}

export function createDefaultDraft(isArtist = false): EditorDraftRecord {
  const source = isArtist ? MOCK_SNAPSHOTS.stage : MOCK_SNAPSHOTS.gallery;
  return {
    doc: structuredClone(source.doc),
    isArtist,
  };
}

export function createEditorState(initialDraft?: EditorDraftRecord): EditorState {
  const present = initialDraft ? structuredClone(initialDraft) : createDefaultDraft(false);
  const selectedBlockId = present.doc.blocks[0]?.id ?? 'identity';
  return {
    present,
    past: [],
    future: [],
    selectedBlockId,
    revision: 0,
  };
}

function ensureSelectedId(blocks: readonly Block[], preferredId: string): string {
  if (blocks.some((b) => b.id === preferredId)) {
    return preferredId;
  }
  return blocks[0]?.id ?? 'identity';
}

function commitDraft(
  state: EditorState,
  nextDraft: EditorDraftRecord,
  preferredSelection: string = state.selectedBlockId,
): EditorCommandResult {
  const validation = validateProfile(nextDraft.doc, { isArtist: nextDraft.isArtist });
  if (!validation.valid) {
    return {
      state,
      changed: false,
      error: validation.errors[0]?.message ?? 'Change rejected: invalid profile document',
    };
  }

  const nextPast = [...state.past, state.present];
  if (nextPast.length > MAX_HISTORY) {
    nextPast.splice(0, nextPast.length - MAX_HISTORY);
  }

  return {
    state: {
      present: nextDraft,
      past: nextPast,
      future: [],
      selectedBlockId: ensureSelectedId(nextDraft.doc.blocks, preferredSelection),
      revision: state.revision + 1,
    },
    changed: true,
    error: null,
  };
}

function cleanStyleObject(style: Partial<BlockStyle>): Partial<BlockStyle> | undefined {
  const cleaned: Partial<BlockStyle> = {};
  if (style.surface !== undefined) cleaned.surface = style.surface;
  if (style.text !== undefined) cleaned.text = style.text;
  if (style.accent !== undefined) cleaned.accent = style.accent;
  if (style.border !== undefined) cleaned.border = style.border;
  if (style.radius !== undefined) cleaned.radius = Math.round(style.radius);
  if (style.borderWidth !== undefined) cleaned.borderWidth = Math.round(style.borderWidth);
  if (style.headingFont !== undefined) cleaned.headingFont = style.headingFont;
  if (style.bodyFont !== undefined) cleaned.bodyFont = style.bodyFont;
  if (style.align !== undefined) cleaned.align = style.align;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampNum(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function normalizeHexOrKeep(value: Hex): Hex {
  return value.trim().toLowerCase();
}

export function reduceEditorState(state: EditorState, action: EditorAction): EditorCommandResult {
  const { doc, isArtist } = state.present;

  switch (action.type) {
    case 'SELECT_BLOCK': {
      if (!doc.blocks.some((b) => b.id === action.blockId)) {
        return { state, changed: false, error: null };
      }
      if (state.selectedBlockId === action.blockId) {
        return { state, changed: false, error: null };
      }
      return {
        state: { ...state, selectedBlockId: action.blockId },
        changed: false,
        error: null,
      };
    }

    case 'UNDO': {
      if (state.past.length === 0) {
        return { state, changed: false, error: null };
      }
      const previous = state.past[state.past.length - 1]!;
      const nextPast = state.past.slice(0, -1);
      const nextFuture = [state.present, ...state.future].slice(0, MAX_HISTORY);
      return {
        state: {
          present: previous,
          past: nextPast,
          future: nextFuture,
          selectedBlockId: ensureSelectedId(previous.doc.blocks, state.selectedBlockId),
          revision: state.revision + 1,
        },
        changed: true,
        error: null,
      };
    }

    case 'REDO': {
      if (state.future.length === 0) {
        return { state, changed: false, error: null };
      }
      const nextPresent = state.future[0]!;
      const nextFuture = state.future.slice(1);
      const nextPast = [...state.past, state.present].slice(-MAX_HISTORY);
      return {
        state: {
          present: nextPresent,
          past: nextPast,
          future: nextFuture,
          selectedBlockId: ensureSelectedId(nextPresent.doc.blocks, state.selectedBlockId),
          revision: state.revision + 1,
        },
        changed: true,
        error: null,
      };
    }

    case 'ADD_BLOCK': {
      if (action.blockType === 'identity') {
        return {
          state,
          changed: false,
          error: 'Only one identity block is allowed per profile',
        };
      }
      if (doc.blocks.length >= MAX_BLOCKS) {
        return {
          state,
          changed: false,
          error: `Maximum of ${MAX_BLOCKS} blocks reached`,
        };
      }
      if ((action.blockType === 'trade' || action.blockType === 'supporters') && !isArtist) {
        return {
          state,
          changed: false,
          error: `Block type "${action.blockType}" is only available on artist profiles`,
        };
      }
      const created = createDefaultBlock(action.blockType, doc.blocks);
      const nextDoc = structuredClone(doc);
      nextDoc.blocks.push(created);
      return commitDraft(state, { doc: nextDoc, isArtist }, created.id);
    }

    case 'REMOVE_BLOCK': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) {
        return { state, changed: false, error: null };
      }
      const target = doc.blocks[idx]!;
      if (target.type === 'identity') {
        return {
          state,
          changed: false,
          error: 'The identity block cannot be removed',
        };
      }
      const nextDoc = structuredClone(doc);
      nextDoc.blocks.splice(idx, 1);
      const fallbackBlock = nextDoc.blocks[Math.min(idx, nextDoc.blocks.length - 1)];
      return commitDraft(
        state,
        { doc: nextDoc, isArtist },
        state.selectedBlockId === action.blockId
          ? (fallbackBlock?.id ?? 'identity')
          : state.selectedBlockId,
      );
    }

    case 'MOVE_BLOCK': {
      const { fromIndex, toIndex } = action;
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= doc.blocks.length ||
        toIndex >= doc.blocks.length
      ) {
        return { state, changed: false, error: null };
      }
      const nextDoc = structuredClone(doc);
      nextDoc.blocks = reorderArray(nextDoc.blocks, fromIndex, toIndex);
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'RESIZE_BLOCK': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) {
        return { state, changed: false, error: null };
      }
      const current = doc.blocks[idx]!;
      if (current.size.w === action.size.w && current.size.h === action.size.h) {
        return { state, changed: false, error: null };
      }
      if ((current.type === 'trade' || current.type === 'supporters') && action.size.w === 1) {
        return {
          state,
          changed: false,
          error: `${getBlockLabel(current)} blocks must be 2 or 4 columns wide`,
        };
      }
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.type === 'trade' || target.type === 'supporters') {
        target.size = { w: action.size.w === 4 ? 4 : 2, h: action.size.h };
      } else {
        target.size = { w: action.size.w, h: action.size.h };
      }
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'UPDATE_IDENTITY': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (current.type !== 'identity') return { state, changed: false, error: null };
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.type !== 'identity') return { state, changed: false, error: null };
      if (action.patch.avatarShape !== undefined) target.avatarShape = action.patch.avatarShape;
      if (action.patch.showUsername !== undefined) target.showUsername = action.patch.showUsername;
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'UPDATE_BIO': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (current.type !== 'bio' || current.text === action.text) {
        return { state, changed: false, error: null };
      }
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.type !== 'bio') return { state, changed: false, error: null };
      target.text = action.text;
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'UPDATE_LINKS': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (current.type !== 'links') return { state, changed: false, error: null };
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.type !== 'links') return { state, changed: false, error: null };
      target.items = action.items.map((item) => ({
        label: item.label.trim(),
        url: item.url.trim(),
      }));
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'UPDATE_NFTS': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (current.type !== 'nfts') return { state, changed: false, error: null };
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.type !== 'nfts') return { state, changed: false, error: null };
      if (action.patch.title !== undefined) {
        const trimmed = action.patch.title.trim();
        if (trimmed) {
          target.title = action.patch.title;
        } else {
          delete target.title;
        }
      }
      if (action.patch.view !== undefined) target.view = action.patch.view;
      if (action.patch.items !== undefined) {
        target.items = action.patch.items.map((item) => {
          const cleaned: NftRef = { id: item.id, size: item.size };
          if (item.caption !== undefined && item.caption.trim() !== '') {
            cleaned.caption = item.caption;
          }
          return cleaned;
        });
        if (countTotalNfts(nextDoc.blocks) > MAX_NFTS) {
          return {
            state,
            changed: false,
            error: `Profiles can include at most ${MAX_NFTS} NFTs across all blocks`,
          };
        }
      }
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'UPDATE_TOKENS': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (current.type !== 'tokens') return { state, changed: false, error: null };
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.type !== 'tokens') return { state, changed: false, error: null };
      if (action.patch.title !== undefined) {
        const trimmed = action.patch.title.trim();
        if (trimmed) {
          target.title = action.patch.title;
        } else {
          delete target.title;
        }
      }
      if (action.patch.view !== undefined) target.view = action.patch.view;
      if (action.patch.newTokens !== undefined) target.newTokens = action.patch.newTokens;
      if (action.patch.items !== undefined) {
        target.items = action.patch.items.map((item) => ({
          market: { kind: 'paper', symbol: item.market.symbol },
          hidden: Boolean(item.hidden),
          hideAmount: Boolean(item.hideAmount),
        }));
      }
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'UPDATE_SUPPORTERS': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (current.type !== 'supporters') return { state, changed: false, error: null };
      const limit = clampInt(action.limit, 1, 24);
      if (current.limit === limit) return { state, changed: false, error: null };
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.type !== 'supporters') return { state, changed: false, error: null };
      target.limit = limit;
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'SET_BLOCK_STYLE': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      const merged: Partial<BlockStyle> = { ...(target.style ?? {}), ...action.style };
      if (merged.surface !== undefined) merged.surface = normalizeHexOrKeep(merged.surface);
      if (merged.text !== undefined) merged.text = normalizeHexOrKeep(merged.text);
      if (merged.accent !== undefined) merged.accent = normalizeHexOrKeep(merged.accent);
      if (merged.border !== undefined) merged.border = normalizeHexOrKeep(merged.border);
      if (merged.radius !== undefined) merged.radius = clampInt(merged.radius, 0, 48);
      if (merged.borderWidth !== undefined)
        merged.borderWidth = clampInt(merged.borderWidth, 0, 12);
      const cleaned = cleanStyleObject(merged);
      if (cleaned) {
        target.style = cleaned;
      } else {
        delete target.style;
      }
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'RESET_BLOCK_STYLE_KEY': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (!current.style || current.style[action.key] === undefined) {
        return { state, changed: false, error: null };
      }
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      if (target.style) {
        delete target.style[action.key];
        const cleaned = cleanStyleObject(target.style);
        if (cleaned) {
          target.style = cleaned;
        } else {
          delete target.style;
        }
      }
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'RESET_BLOCK_STYLE_ALL': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const current = doc.blocks[idx]!;
      if (!current.style || Object.keys(current.style).length === 0) {
        return { state, changed: false, error: null };
      }
      const nextDoc = structuredClone(doc);
      delete nextDoc.blocks[idx]!.style;
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'UPDATE_THEME': {
      const nextDoc = structuredClone(doc);
      const { patch } = action;
      if (patch.colors) {
        for (const [key, val] of Object.entries(patch.colors) as Array<
          [keyof Theme['colors'], Hex | undefined]
        >) {
          if (val !== undefined) {
            nextDoc.theme.colors[key] = normalizeHexOrKeep(val);
          }
        }
      }
      if (patch.radius) {
        if (patch.radius.block !== undefined) {
          nextDoc.theme.radius.block = clampInt(patch.radius.block, 0, 48);
        }
        if (patch.radius.image !== undefined) {
          nextDoc.theme.radius.image = clampInt(patch.radius.image, 0, 48);
        }
        if (patch.radius.button !== undefined) {
          nextDoc.theme.radius.button = clampInt(patch.radius.button, 0, 48);
        }
      }
      if (patch.border) {
        if (patch.border.width !== undefined) {
          nextDoc.theme.border.width = clampInt(patch.border.width, 0, 12);
        }
        if (patch.border.style !== undefined) {
          nextDoc.theme.border.style = patch.border.style;
        }
      }
      if (patch.font) {
        if (patch.font.heading !== undefined) nextDoc.theme.font.heading = patch.font.heading;
        if (patch.font.body !== undefined) nextDoc.theme.font.body = patch.font.body;
        if (patch.font.scale !== undefined) {
          nextDoc.theme.font.scale = Math.round(clampNum(patch.font.scale, 0.85, 1.25) * 100) / 100;
        }
      }
      if (patch.spacing) {
        if (patch.spacing.gap !== undefined) {
          nextDoc.theme.spacing.gap = clampInt(patch.spacing.gap, 0, 48);
        }
        if (patch.spacing.padding !== undefined) {
          nextDoc.theme.spacing.padding = clampInt(patch.spacing.padding, 0, 48);
        }
      }
      if (patch.shadow !== undefined) {
        nextDoc.theme.shadow = patch.shadow;
      }
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'SET_BACKGROUND': {
      const nextDoc = structuredClone(doc);
      const bg = structuredClone(action.background);
      if (bg.type === 'solid') {
        bg.color = normalizeHexOrKeep(bg.color);
      } else if (bg.type === 'gradient') {
        bg.angle = Math.round(clampNum(bg.angle, 0, 360));
        bg.stops = bg.stops.map((s) => ({
          color: normalizeHexOrKeep(s.color),
          at: Math.round(clampNum(s.at, 0, 100)),
        }));
      } else if (bg.type === 'nft') {
        bg.scrim = Math.round(clampNum(bg.scrim, 0, 0.9) * 100) / 100;
      } else if (bg.type === 'pattern') {
        bg.recipe.seed = clampInt(bg.recipe.seed, 0, 2_147_483_647);
        bg.recipe.density = clampInt(bg.recipe.density, 1, 100);
        bg.recipe.scale = Math.round(clampNum(bg.recipe.scale, 0.5, 3) * 100) / 100;
        bg.recipe.weight = Math.round(clampNum(bg.recipe.weight, 0.5, 8) * 10) / 10;
      }
      nextDoc.background = bg;
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'APPLY_TEMPLATE': {
      const nextDoc = applyTemplate(doc, action.template, action.mode, {
        isArtist,
        resetBlockStyles: action.resetBlockStyles,
      });
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'FILL_GAPS': {
      const result = fillGaps(doc.blocks);
      if (!result.changed) {
        return { state, changed: false, error: null };
      }
      const nextDoc = structuredClone(doc);
      nextDoc.blocks = structuredClone([...result.blocks]);
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'FIX_THEME_CONTRAST': {
      const report = checkThemeContrast(doc.theme);
      const target = action.target ?? 'both';
      const nextDoc = structuredClone(doc);
      let updated = false;

      if ((target === 'text' || target === 'both') && !report.text.ok) {
        nextDoc.theme.colors.text = pickAccessibleText(
          nextDoc.theme.colors.surface,
          nextDoc.theme.colors.page,
        );
        updated = true;
      }
      if ((target === 'muted' || target === 'both') && !report.muted.ok) {
        nextDoc.theme.colors.muted = pickAccessibleMuted(
          nextDoc.theme.colors.surface,
          nextDoc.theme.colors.page,
        );
        updated = true;
      }

      if (!updated) {
        return { state, changed: false, error: null };
      }
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'FIX_BLOCK_CONTRAST': {
      const idx = doc.blocks.findIndex((b) => b.id === action.blockId);
      if (idx === -1) return { state, changed: false, error: null };
      const block = doc.blocks[idx]!;
      const check = checkBlockContrast(block, doc.theme);
      if (!check || check.ok) {
        return { state, changed: false, error: null };
      }
      const nextDoc = structuredClone(doc);
      const target = nextDoc.blocks[idx]!;
      target.style = { ...(target.style ?? {}), text: check.suggestedFg };
      return commitDraft(state, { doc: nextDoc, isArtist });
    }

    case 'SET_ACCOUNT_ROLE': {
      if (action.isArtist === isArtist) {
        return { state, changed: false, error: null };
      }
      const nextDoc = structuredClone(doc);
      if (!action.isArtist) {
        // Fan profiles cannot contain artist-only blocks (§5).
        nextDoc.blocks = nextDoc.blocks.filter(
          (b) => b.type !== 'trade' && b.type !== 'supporters',
        );
      }
      return commitDraft(state, { doc: nextDoc, isArtist: action.isArtist });
    }

    case 'RESET_DRAFT': {
      const nextDraft = createDefaultDraft(action.isArtist ?? isArtist);
      return commitDraft(state, nextDraft, nextDraft.doc.blocks[0]?.id ?? 'identity');
    }
  }
}
