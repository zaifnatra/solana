import {
  migrateProfileDoc,
  type Background,
  type Block,
  type ProfileDoc,
  type Theme,
} from '../doc.ts';
import type { ProfileTemplate, TemplateBlockSlot } from '../templates/index.ts';
import { validateProfile, type ValidationError } from '../validate.ts';

export const DRAFT_STORAGE_KEY = 'mtl.profile.draft.v1';
export const TEMPLATES_STORAGE_KEY = 'mtl.profile.templates.v1';
export const AUTOSAVE_DELAY_MS = 2000;
export const MAX_SAVED_TEMPLATES = 20;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface EditorDraftRecord {
  readonly doc: ProfileDoc;
  readonly isArtist: boolean;
}

export interface SavedTemplate {
  readonly id: string;
  readonly name: string;
  readonly savedAt: number;
  readonly artistOnly: boolean;
  readonly theme: Theme;
  readonly background: Background;
  readonly layout: readonly TemplateBlockSlot[];
}

export type SaveDraftResult =
  | { readonly ok: true; readonly savedAt: number }
  | { readonly ok: false; readonly reason: 'invalid'; readonly errors: readonly ValidationError[] }
  | { readonly ok: false; readonly reason: 'storage_error'; readonly message: string };

export type LoadDraftResult =
  | { readonly restored: true; readonly draft: EditorDraftRecord; readonly savedAt: number | null }
  | {
      readonly restored: false;
      readonly reason: 'empty' | 'invalid' | 'storage_error';
      readonly error?: string;
    };

interface StoredDraftEnvelope {
  version: 1;
  isArtist: boolean;
  doc: unknown;
  savedAt?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates and saves the current editor draft to localStorage.
 * Every saved draft MUST pass the Phase 1 validator; invalid documents are
 * refused and never written to storage.
 */
export function saveDraftToStorage(
  storage: StorageLike | null | undefined,
  draft: EditorDraftRecord,
  now: number = Date.now(),
): SaveDraftResult {
  const validation = validateProfile(draft.doc, { isArtist: draft.isArtist });
  if (!validation.valid) {
    return { ok: false, reason: 'invalid', errors: validation.errors };
  }

  if (!storage) {
    return { ok: false, reason: 'storage_error', message: 'Browser storage is unavailable' };
  }

  const envelope: StoredDraftEnvelope = {
    version: 1,
    isArtist: draft.isArtist,
    doc: draft.doc,
    savedAt: now,
  };

  try {
    storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(envelope));
    return { ok: true, savedAt: now };
  } catch (err) {
    return {
      ok: false,
      reason: 'storage_error',
      message: err instanceof Error ? err.message : 'Unable to write draft to localStorage',
    };
  }
}

/**
 * Reads, migrates, and validates a saved draft from localStorage.
 */
export function loadDraftFromStorage(storage: StorageLike | null | undefined): LoadDraftResult {
  if (!storage) {
    return { restored: false, reason: 'storage_error', error: 'Browser storage is unavailable' };
  }

  let raw: string | null;
  try {
    raw = storage.getItem(DRAFT_STORAGE_KEY);
  } catch (err) {
    return {
      restored: false,
      reason: 'storage_error',
      error: err instanceof Error ? err.message : 'Unable to read browser storage',
    };
  }

  if (!raw) {
    return { restored: false, reason: 'empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { restored: false, reason: 'invalid', error: 'Saved draft contains malformed JSON' };
  }

  if (!isPlainRecord(parsed)) {
    return { restored: false, reason: 'invalid', error: 'Saved draft must be an object' };
  }

  const isEnvelope = 'doc' in parsed && isPlainRecord(parsed.doc);
  const rawDoc = isEnvelope ? parsed.doc : parsed;
  const isArtist = isEnvelope && typeof parsed.isArtist === 'boolean' ? parsed.isArtist : false;
  const savedAt = isEnvelope && typeof parsed.savedAt === 'number' ? parsed.savedAt : null;

  let migratedDoc: ProfileDoc;
  try {
    migratedDoc = migrateProfileDoc(rawDoc).doc;
  } catch (err) {
    return {
      restored: false,
      reason: 'invalid',
      error: err instanceof Error ? err.message : 'Unsupported draft version',
    };
  }

  const validation = validateProfile(migratedDoc, { isArtist });
  if (!validation.valid) {
    return {
      restored: false,
      reason: 'invalid',
      error: validation.errors[0]?.message ?? 'Saved draft failed validation',
    };
  }

  return {
    restored: true,
    draft: { doc: migratedDoc, isArtist },
    savedAt,
  };
}

export function clearDraftFromStorage(storage: StorageLike | null | undefined): void {
  if (!storage) return;
  try {
    storage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage denial on clear.
  }
}

function blockToTemplateSlot(block: Block): TemplateBlockSlot {
  const base: {
    type: Block['type'];
    size: { w: 1 | 2 | 4; h: 1 | 2 };
    avatarShape?: 'circle' | 'square' | 'theme';
    showUsername?: boolean;
    align?: 'start' | 'center' | 'end';
    view?: 'grid' | 'hero' | 'row' | 'list' | 'cards';
    limit?: number;
  } = {
    type: block.type,
    size: { w: block.size.w, h: block.size.h },
  };

  if (block.type === 'identity') {
    base.avatarShape = block.avatarShape;
    base.showUsername = block.showUsername;
    if (block.style?.align) {
      base.align = block.style.align;
    }
  } else if (block.type === 'nfts') {
    base.view = block.view;
  } else if (block.type === 'tokens') {
    base.view = block.view;
  } else if (block.type === 'supporters') {
    base.limit = block.limit;
  }

  return base;
}

/**
 * Extracts a reusable template from a ProfileDoc, stripping ALL personal
 * content (bio text, links, NFT selections, token holdings) per §9.
 */
export function extractTemplateFromDoc(
  doc: ProfileDoc,
  rawName: string,
  now: number = Date.now(),
  id?: string,
): SavedTemplate {
  const trimmedName = rawName.trim().slice(0, 48) || 'My template';
  const layout = doc.blocks.map(blockToTemplateSlot);
  const artistOnly = doc.blocks.some((b) => b.type === 'trade' || b.type === 'supporters');
  const slug = id ?? `custom-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  return {
    id: slug,
    name: trimmedName,
    savedAt: now,
    artistOnly,
    theme: structuredClone(doc.theme),
    background: structuredClone(doc.background),
    layout,
  };
}

export function savedTemplateToProfileTemplate(saved: SavedTemplate): ProfileTemplate {
  return {
    id: 'gallery',
    name: { en: saved.name, fr: saved.name },
    description: { en: 'Saved personal template', fr: 'Modèle personnel enregistré' },
    artistOnly: saved.artistOnly,
    theme: saved.theme,
    background: saved.background,
    layout: saved.layout,
  };
}

const VALID_BLOCK_TYPES = new Set([
  'identity',
  'nfts',
  'tokens',
  'bio',
  'links',
  'trade',
  'supporters',
]);

function isValidTemplateSlot(slot: unknown): boolean {
  if (!isPlainRecord(slot)) return false;
  if (typeof slot.type !== 'string' || !VALID_BLOCK_TYPES.has(slot.type)) return false;
  if (!isPlainRecord(slot.size)) return false;
  const w = slot.size.w;
  const h = slot.size.h;
  if (h !== 1 && h !== 2) return false;
  if (slot.type === 'trade' || slot.type === 'supporters') {
    if (w !== 2 && w !== 4) return false;
  } else if (w !== 1 && w !== 2 && w !== 4) {
    return false;
  }
  return true;
}

function isValidSavedTemplate(value: unknown): value is SavedTemplate {
  if (!isPlainRecord(value)) return false;
  if (typeof value.id !== 'string' || !value.id) return false;
  if (typeof value.name !== 'string' || !value.name.trim()) return false;
  if (typeof value.savedAt !== 'number') return false;
  if (!Array.isArray(value.layout) || value.layout.length === 0 || value.layout.length > 24) {
    return false;
  }
  if (!value.layout.every(isValidTemplateSlot)) {
    return false;
  }

  // Verify the template's theme + background pass the Phase 1 schema validator
  // by checking them inside a minimal valid ProfileDoc shell.
  const probeDoc = {
    version: 1,
    theme: value.theme,
    background: value.background,
    blocks: [
      {
        id: 'identity',
        type: 'identity',
        size: { w: 2, h: 1 },
        avatarShape: 'circle',
        showUsername: true,
      },
    ],
  };
  const check = validateProfile(probeDoc, { isArtist: true });
  return check.valid;
}

export function loadSavedTemplates(storage: StorageLike | null | undefined): SavedTemplate[] {
  if (!storage) return [];
  let raw: string | null;
  try {
    raw = storage.getItem(TEMPLATES_STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidSavedTemplate).slice(0, MAX_SAVED_TEMPLATES);
  } catch {
    return [];
  }
}

export function saveCustomTemplate(
  storage: StorageLike | null | undefined,
  template: SavedTemplate,
): { readonly ok: boolean; readonly templates: readonly SavedTemplate[]; readonly error?: string } {
  const existing = loadSavedTemplates(storage);
  if (!isValidSavedTemplate(template)) {
    return { ok: false, templates: existing, error: 'Template failed validation' };
  }

  const next = [template, ...existing.filter((item) => item.id !== template.id)].slice(
    0,
    MAX_SAVED_TEMPLATES,
  );

  if (!storage) {
    return { ok: false, templates: existing, error: 'Browser storage is unavailable' };
  }

  try {
    storage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(next));
    return { ok: true, templates: next };
  } catch (err) {
    return {
      ok: false,
      templates: existing,
      error: err instanceof Error ? err.message : 'Unable to save template',
    };
  }
}

export function deleteCustomTemplate(
  storage: StorageLike | null | undefined,
  templateId: string,
): { readonly ok: boolean; readonly templates: readonly SavedTemplate[] } {
  const existing = loadSavedTemplates(storage);
  const next = existing.filter((item) => item.id !== templateId);
  if (!storage) {
    return { ok: false, templates: existing };
  }
  try {
    storage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(next));
    return { ok: true, templates: next };
  } catch {
    return { ok: false, templates: existing };
  }
}
