import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_BLOCKS, MAX_NFTS, type ProfileDoc } from '../doc.ts';
import { findGridGaps } from '../gaps.ts';
import { MOCK_ASSETS } from '../mocks.ts';
import {
  GALLERY_TEMPLATE,
  POSTER_TEMPLATE,
  STAGE_TEMPLATE,
  WALL_TEMPLATE,
} from '../templates/index.ts';
import { contrastRatio } from '../theme.ts';
import { validateProfile } from '../validate.ts';
import { checkBlockContrast, checkThemeContrast, findAllContrastIssues } from './contrast.ts';
import {
  buildEditorOverlayCss,
  classifyDocDiff,
  renderEditorPreview,
  svgToDataUrl,
} from './preview.ts';
import {
  createDefaultBackground,
  createDefaultDraft,
  createEditorState,
  getAllowedWidths,
  reduceEditorState,
  type EditorAction,
  type EditorState,
} from './state.ts';
import {
  DRAFT_STORAGE_KEY,
  TEMPLATES_STORAGE_KEY,
  clearDraftFromStorage,
  deleteCustomTemplate,
  extractTemplateFromDoc,
  loadDraftFromStorage,
  loadSavedTemplates,
  saveCustomTemplate,
  saveDraftToStorage,
  savedTemplateToProfileTemplate,
  type StorageLike,
} from './storage.ts';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function applyAll(initial: EditorState, actions: readonly EditorAction[]): EditorState {
  let state = initial;
  for (const action of actions) {
    const res = reduceEditorState(state, action);
    assert.equal(res.error, null, `Action ${action.type} failed unexpectedly: ${res.error}`);
    state = res.state;
  }
  return state;
}

test('default editor state is valid and supports add, remove, reorder, and schema-allowed resize', () => {
  const initial = createEditorState();
  assert.equal(validateProfile(initial.present.doc, { isArtist: false }).valid, true);
  const startCount = initial.present.doc.blocks.length;

  // Identity cannot be removed or duplicated.
  const removeIdentity = reduceEditorState(initial, { type: 'REMOVE_BLOCK', blockId: 'identity' });
  assert.equal(removeIdentity.changed, false);
  assert.ok(removeIdentity.error?.includes('identity'));

  const addIdentity = reduceEditorState(initial, { type: 'ADD_BLOCK', blockType: 'identity' });
  assert.equal(addIdentity.changed, false);
  assert.ok(addIdentity.error?.includes('identity'));

  // Artist-only blocks rejected for fan profiles.
  const addTradeFan = reduceEditorState(initial, { type: 'ADD_BLOCK', blockType: 'trade' });
  assert.equal(addTradeFan.changed, false);
  assert.ok(addTradeFan.error?.includes('artist'));

  // Add a bio block, verify unique id and selection.
  const added = reduceEditorState(initial, { type: 'ADD_BLOCK', blockType: 'bio' });
  assert.equal(added.changed, true);
  assert.equal(added.state.present.doc.blocks.length, startCount + 1);
  const newBlockId = added.state.selectedBlockId;
  assert.equal(newBlockId, 'bio-2');

  // Reorder: move last block to index 0, then move down to index 1.
  const movedTop = reduceEditorState(added.state, {
    type: 'MOVE_BLOCK',
    fromIndex: startCount,
    toIndex: 0,
  });
  assert.equal(movedTop.state.present.doc.blocks[0]?.id, newBlockId);
  const movedDown = reduceEditorState(movedTop.state, {
    type: 'MOVE_BLOCK',
    fromIndex: 0,
    toIndex: 1,
  });
  assert.equal(movedDown.state.present.doc.blocks[1]?.id, newBlockId);

  // Resize standard block to 1x2 and 4x1.
  const resized = reduceEditorState(movedDown.state, {
    type: 'RESIZE_BLOCK',
    blockId: newBlockId,
    size: { w: 1, h: 2 },
  });
  assert.deepEqual(resized.state.present.doc.blocks[1]?.size, { w: 1, h: 2 });

  // Remove the added block.
  const removed = reduceEditorState(resized.state, { type: 'REMOVE_BLOCK', blockId: newBlockId });
  assert.equal(removed.state.present.doc.blocks.length, startCount);
  assert.equal(
    removed.state.present.doc.blocks.some((b) => b.id === newBlockId),
    false,
  );
});

test('artist blocks enforce wide-only widths (2 or 4) and are stripped when switching to fan', () => {
  assert.deepEqual(getAllowedWidths('trade'), [2, 4]);
  assert.deepEqual(getAllowedWidths('supporters'), [2, 4]);
  assert.deepEqual(getAllowedWidths('bio'), [1, 2, 4]);

  const artistState = createEditorState(createDefaultDraft(true));
  assert.equal(validateProfile(artistState.present.doc, { isArtist: true }).valid, true);

  const tradeBlock = artistState.present.doc.blocks.find((b) => b.type === 'trade');
  assert.ok(tradeBlock);

  // Width 1 rejected for Trade.
  const badResize = reduceEditorState(artistState, {
    type: 'RESIZE_BLOCK',
    blockId: tradeBlock.id,
    size: { w: 1, h: 1 },
  });
  assert.equal(badResize.changed, false);
  assert.ok(badResize.error);

  // Width 4 allowed for Trade.
  const okResize = reduceEditorState(artistState, {
    type: 'RESIZE_BLOCK',
    blockId: tradeBlock.id,
    size: { w: 4, h: 2 },
  });
  assert.equal(okResize.changed, true);
  const updatedTrade = okResize.state.present.doc.blocks.find((b) => b.id === tradeBlock.id);
  assert.deepEqual(updatedTrade?.size, { w: 4, h: 2 });

  // Switching back to fan removes artist-only blocks cleanly and remains valid.
  const switchedFan = reduceEditorState(okResize.state, {
    type: 'SET_ACCOUNT_ROLE',
    isArtist: false,
  });
  assert.equal(switchedFan.changed, true);
  assert.equal(switchedFan.state.present.isArtist, false);
  assert.equal(
    switchedFan.state.present.doc.blocks.some((b) => b.type === 'trade' || b.type === 'supporters'),
    false,
  );
  assert.equal(validateProfile(switchedFan.state.present.doc, { isArtist: false }).valid, true);
});

test('enforces MAX_BLOCKS (24), MAX_NFTS (60), bio length (1000), and HTTPS links', () => {
  let state = createEditorState();
  while (state.present.doc.blocks.length < MAX_BLOCKS) {
    const res = reduceEditorState(state, { type: 'ADD_BLOCK', blockType: 'bio' });
    assert.equal(res.changed, true);
    state = res.state;
  }
  const overMax = reduceEditorState(state, { type: 'ADD_BLOCK', blockType: 'bio' });
  assert.equal(overMax.changed, false);
  assert.ok(overMax.error?.includes(String(MAX_BLOCKS)));

  const fresh = createEditorState();
  const bioBlock = fresh.present.doc.blocks.find((b) => b.type === 'bio')!;
  const tooLongBio = reduceEditorState(fresh, {
    type: 'UPDATE_BIO',
    blockId: bioBlock.id,
    text: 'a'.repeat(1001),
  });
  assert.equal(tooLongBio.changed, false);
  assert.ok(tooLongBio.error);

  const linksBlock = fresh.present.doc.blocks.find((b) => b.type === 'links')!;
  const badLink = reduceEditorState(fresh, {
    type: 'UPDATE_LINKS',
    blockId: linksBlock.id,
    items: [{ label: 'Insecure', url: 'http://example.org' }],
  });
  assert.equal(badLink.changed, false);
  assert.ok(badLink.error);

  const nftsBlock = fresh.present.doc.blocks.find((b) => b.type === 'nfts')!;
  const tooManyNfts = reduceEditorState(fresh, {
    type: 'UPDATE_NFTS',
    blockId: nftsBlock.id,
    patch: {
      items: Array.from({ length: MAX_NFTS + 1 }, () => ({
        id: MOCK_ASSETS.vinylNight,
        size: 1 as const,
      })),
    },
  });
  assert.equal(tooManyNfts.changed, false);
  assert.ok(tooManyNfts.error?.includes(String(MAX_NFTS)));
});

test('per-block style overrides each support reset-to-theme and delete empty style objects', () => {
  const initial = createEditorState();
  const bioId = initial.present.doc.blocks.find((b) => b.type === 'bio')!.id;

  const styled = applyAll(initial, [
    {
      type: 'SET_BLOCK_STYLE',
      blockId: bioId,
      style: { surface: '#222436', text: '#ffffff', radius: 4, align: 'center' },
    },
  ]);

  const bioStyled = styled.present.doc.blocks.find((b) => b.id === bioId)!;
  assert.deepEqual(bioStyled.style, {
    surface: '#222436',
    text: '#ffffff',
    radius: 4,
    align: 'center',
  });

  // Reset a single key.
  const resetRadius = reduceEditorState(styled, {
    type: 'RESET_BLOCK_STYLE_KEY',
    blockId: bioId,
    key: 'radius',
  });
  assert.equal(resetRadius.changed, true);
  assert.deepEqual(resetRadius.state.present.doc.blocks.find((b) => b.id === bioId)!.style, {
    surface: '#222436',
    text: '#ffffff',
    align: 'center',
  });

  // Reset remaining keys individually -> `style` property is removed cleanly.
  const allCleared = applyAll(resetRadius.state, [
    { type: 'RESET_BLOCK_STYLE_KEY', blockId: bioId, key: 'surface' },
    { type: 'RESET_BLOCK_STYLE_KEY', blockId: bioId, key: 'text' },
    { type: 'RESET_BLOCK_STYLE_KEY', blockId: bioId, key: 'align' },
  ]);
  assert.equal('style' in allCleared.present.doc.blocks.find((b) => b.id === bioId)!, false);
});

test('contrast warnings detect low contrast and one-click fix restores >= 4.5:1', () => {
  const initial = createEditorState();
  const bioId = initial.present.doc.blocks.find((b) => b.type === 'bio')!.id;

  // Low theme contrast (allowed, not blocked, but warned).
  const lowTheme = applyAll(initial, [
    {
      type: 'UPDATE_THEME',
      patch: { colors: { surface: '#1b1d26', text: '#2a2d3a', muted: '#2a2d3a' } },
    },
  ]);
  const themeCheck = checkThemeContrast(lowTheme.present.doc.theme);
  assert.equal(themeCheck.hasWarning, true);
  assert.equal(themeCheck.text.ok, false);
  assert.equal(themeCheck.muted.ok, false);

  const fixedTheme = reduceEditorState(lowTheme, { type: 'FIX_THEME_CONTRAST' });
  assert.equal(fixedTheme.changed, true);
  const afterThemeCheck = checkThemeContrast(fixedTheme.state.present.doc.theme);
  assert.equal(afterThemeCheck.hasWarning, false);
  assert.ok(afterThemeCheck.text.ratio >= 4.5);
  assert.ok(afterThemeCheck.muted.ratio >= 4.5);

  // Low block contrast override + one-click fix.
  const lowBlock = applyAll(fixedTheme.state, [
    {
      type: 'SET_BLOCK_STYLE',
      blockId: bioId,
      style: { surface: '#f5f5f5', text: '#dcdcdc' },
    },
  ]);
  const blockObj = lowBlock.present.doc.blocks.find((b) => b.id === bioId)!;
  const blockCheck = checkBlockContrast(blockObj, lowBlock.present.doc.theme);
  assert.ok(blockCheck && !blockCheck.ok);
  assert.equal(findAllContrastIssues(lowBlock.present.doc).blockIssues.length, 1);

  const fixedBlock = reduceEditorState(lowBlock, { type: 'FIX_BLOCK_CONTRAST', blockId: bioId });
  assert.equal(fixedBlock.changed, true);
  const fixedBio = fixedBlock.state.present.doc.blocks.find((b) => b.id === bioId)!;
  assert.ok(
    contrastRatio(
      fixedBio.style!.text!,
      fixedBio.style!.surface!,
      fixedBlock.state.present.doc.theme.colors.page,
    ) >= 4.5,
  );
  assert.equal(findAllContrastIssues(fixedBlock.state.present.doc).totalIssues, 0);
});

test('background picker supports solid, gradient, NFT, and pattern recipes', () => {
  const initial = createEditorState();
  const theme = initial.present.doc.theme;

  const kinds = ['solid', 'gradient', 'nft', 'pattern'] as const;
  let state = initial;
  for (const kind of kinds) {
    const bg = createDefaultBackground(kind, theme, MOCK_ASSETS.stLaurent);
    const res = reduceEditorState(state, { type: 'SET_BACKGROUND', background: bg });
    assert.equal(res.error, null);
    assert.equal(res.state.present.doc.background.type, kind);
    assert.equal(validateProfile(res.state.present.doc, { isArtist: false }).valid, true);
    state = res.state;
  }

  // Pattern preview produces a valid base64 data URI SVG without network calls.
  const preview = renderEditorPreview(state.present);
  assert.ok(preview.rendered.css.includes('data:image/svg+xml;base64,'));
  assert.ok(svgToDataUrl('<svg></svg>').startsWith('data:image/svg+xml;base64,'));
});

test('templates support theme/layout/both, resetBlockStyles toggle, and save-as-my-template', () => {
  const initial = createEditorState();
  const bioId = initial.present.doc.blocks.find((b) => b.type === 'bio')!.id;

  // Customize a block style override and add an extra bio block.
  const customized = applyAll(initial, [
    { type: 'SET_BLOCK_STYLE', blockId: bioId, style: { surface: '#251a30', radius: 2 } },
    { type: 'ADD_BLOCK', blockType: 'bio' },
    { type: 'UPDATE_BIO', blockId: 'bio-2', text: 'Custom trailing block' },
  ]);

  // Apply Wall theme with resetBlockStyles = false (default) -> preserves override.
  const keepStyles = reduceEditorState(customized, {
    type: 'APPLY_TEMPLATE',
    template: WALL_TEMPLATE,
    mode: 'theme',
    resetBlockStyles: false,
  });
  assert.equal(keepStyles.changed, true);
  assert.deepEqual(keepStyles.state.present.doc.theme, WALL_TEMPLATE.theme);
  assert.deepEqual(keepStyles.state.present.doc.blocks.find((b) => b.id === bioId)!.style, {
    surface: '#251a30',
    radius: 2,
  });

  // Apply Poster theme with resetBlockStyles = true -> clears overrides.
  const resetStyles = reduceEditorState(customized, {
    type: 'APPLY_TEMPLATE',
    template: POSTER_TEMPLATE,
    mode: 'theme',
    resetBlockStyles: true,
  });
  assert.equal(resetStyles.changed, true);
  assert.equal(resetStyles.state.present.doc.blocks.find((b) => b.id === bioId)!.style, undefined);

  // Apply Stage layout to fan profile -> preserves all content, unmatched block goes to end.
  const layoutOnly = reduceEditorState(customized, {
    type: 'APPLY_TEMPLATE',
    template: STAGE_TEMPLATE,
    mode: 'layout',
    resetBlockStyles: false,
  });
  assert.deepEqual(layoutOnly.state.present.doc.theme, GALLERY_TEMPLATE.theme);
  const trailing =
    layoutOnly.state.present.doc.blocks[layoutOnly.state.present.doc.blocks.length - 1]!;
  assert.equal(trailing.id, 'bio-2');
  assert.equal(trailing.type === 'bio' && trailing.text, 'Custom trailing block');

  // Save as my template strips personal content and round-trips via storage.
  const storage = createMemoryStorage();
  const saved = extractTemplateFromDoc(
    customized.present.doc,
    'My Neon Setup',
    1_700_000_000_000,
    'tpl-1',
  );
  assert.equal('text' in JSON.parse(JSON.stringify(saved.layout)), false);
  const saveRes = saveCustomTemplate(storage, saved);
  assert.equal(saveRes.ok, true);
  assert.equal(loadSavedTemplates(storage).length, 1);

  const reapplied = reduceEditorState(resetStyles.state, {
    type: 'APPLY_TEMPLATE',
    template: savedTemplateToProfileTemplate(loadSavedTemplates(storage)[0]!),
    mode: 'both',
    resetBlockStyles: false,
  });
  assert.deepEqual(reapplied.state.present.doc.theme, customized.present.doc.theme);

  const deleted = deleteCustomTemplate(storage, 'tpl-1');
  assert.equal(deleted.ok, true);
  assert.equal(loadSavedTemplates(storage).length, 0);
  assert.equal(storage.getItem(TEMPLATES_STORAGE_KEY), '[]');
});

test('gaps detection and Fill gaps reorder is reversed in ONE undo step, plus redo', () => {
  // Construct a layout with a clear desktop gap:
  // identity (w:2), bio (w:1), nfts (w:4) -> leaves a 1-col desktop gap on row 0;
  // followed by links (w:1) which can be pulled up to close it!
  const initial = createEditorState();
  const prepared = applyAll(initial, [
    { type: 'RESIZE_BLOCK', blockId: 'identity', size: { w: 2, h: 1 } },
    { type: 'RESIZE_BLOCK', blockId: 'bio', size: { w: 1, h: 1 } },
    { type: 'RESIZE_BLOCK', blockId: 'nfts', size: { w: 4, h: 1 } },
    { type: 'RESIZE_BLOCK', blockId: 'links', size: { w: 1, h: 1 } },
  ]);

  const gapsBefore = findGridGaps(prepared.present.doc.blocks, 4);
  assert.ok(gapsBefore.totalGapCells > 0, 'Expected at least one desktop gap');
  const orderBefore = prepared.present.doc.blocks.map((b) => b.id);

  // Fill gaps as ONE undoable step.
  const filled = reduceEditorState(prepared, { type: 'FILL_GAPS' });
  assert.equal(filled.changed, true);
  const gapsAfter = findGridGaps(filled.state.present.doc.blocks, 4);
  assert.ok(gapsAfter.totalGapCells < gapsBefore.totalGapCells);
  assert.notDeepEqual(
    filled.state.present.doc.blocks.map((b) => b.id),
    orderBefore,
  );

  // ONE undo restores the exact pre-fill order!
  const undone = reduceEditorState(filled.state, { type: 'UNDO' });
  assert.equal(undone.changed, true);
  assert.deepEqual(
    undone.state.present.doc.blocks.map((b) => b.id),
    orderBefore,
  );

  // Redo restores the filled order!
  const redone = reduceEditorState(undone.state, { type: 'REDO' });
  assert.equal(redone.changed, true);
  assert.deepEqual(
    redone.state.present.doc.blocks.map((b) => b.id),
    filled.state.present.doc.blocks.map((b) => b.id),
  );
});

test('storage autosave validates with Phase 1 validator and NEVER saves an invalid doc', () => {
  const storage = createMemoryStorage();
  const validDraft = createDefaultDraft(false);

  // Valid draft saves and reloads cleanly.
  const saved = saveDraftToStorage(storage, validDraft, 12345);
  assert.equal(saved.ok, true);
  const loaded = loadDraftFromStorage(storage);
  assert.equal(loaded.restored, true);
  if (loaded.restored) {
    assert.deepEqual(loaded.draft.doc, validDraft.doc);
    assert.equal(loaded.savedAt, 12345);
  }

  // Invalid doc (missing identity block) MUST be rejected and NOT overwrite storage!
  const invalidDoc: ProfileDoc = structuredClone(validDraft.doc);
  invalidDoc.blocks = invalidDoc.blocks.filter((b) => b.type !== 'identity');
  const beforeRaw = storage.getItem(DRAFT_STORAGE_KEY);
  const failedSave = saveDraftToStorage(storage, { doc: invalidDoc, isArtist: false });
  assert.equal(failedSave.ok, false);
  if (!failedSave.ok) {
    assert.equal(failedSave.reason, 'invalid');
  }
  assert.equal(storage.getItem(DRAFT_STORAGE_KEY), beforeRaw);

  // Corrupt or invalid draft already in storage is rejected cleanly on load.
  storage.setItem(
    DRAFT_STORAGE_KEY,
    JSON.stringify({ version: 1, isArtist: false, doc: invalidDoc }),
  );
  const badLoad = loadDraftFromStorage(storage);
  assert.equal(badLoad.restored, false);

  storage.setItem(DRAFT_STORAGE_KEY, '{not-json');
  const malformedLoad = loadDraftFromStorage(storage);
  assert.equal(malformedLoad.restored, false);

  clearDraftFromStorage(storage);
  assert.equal(loadDraftFromStorage(storage).restored, false);

  // Storage throwing SecurityError is handled gracefully.
  const deniedStorage: StorageLike = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('SecurityError');
    },
    removeItem() {
      throw new Error('SecurityError');
    },
  };
  const deniedSave = saveDraftToStorage(deniedStorage, validDraft);
  assert.equal(deniedSave.ok, false);
  assert.equal(loadDraftFromStorage(deniedStorage).restored, false);
});

test('preview diff classifies theme variable changes for in-place updates and builds gap overlay CSS', () => {
  const initial = createEditorState();
  const baseDoc = initial.present.doc;

  // Color/radius/spacing/override change -> 'theme-vars' (no full document re-render).
  const themeTweak = applyAll(initial, [
    { type: 'UPDATE_THEME', patch: { colors: { accent: '#646cff' }, radius: { block: 12 } } },
  ]);
  assert.equal(classifyDocDiff(baseDoc, themeTweak.present.doc), 'theme-vars');

  // Removing a block style override -> 'theme-css' so stale base rules are cleared without re-rendering DOM.
  const bioId = baseDoc.blocks.find((b) => b.type === 'bio')!.id;
  const withOverride = applyAll(initial, [
    { type: 'SET_BLOCK_STYLE', blockId: bioId, style: { surface: '#222436' } },
  ]);
  assert.equal(classifyDocDiff(baseDoc, withOverride.present.doc), 'theme-vars');
  const afterReset = applyAll(withOverride, [
    { type: 'RESET_BLOCK_STYLE_KEY', blockId: bioId, key: 'surface' },
  ]);
  assert.equal(classifyDocDiff(withOverride.present.doc, afterReset.present.doc), 'theme-css');

  // Font or background change -> 'theme-css' (CSS update without replacing block DOM).
  const fontTweak = applyAll(initial, [
    { type: 'UPDATE_THEME', patch: { font: { heading: 'syne' } } },
  ]);
  assert.equal(classifyDocDiff(baseDoc, fontTweak.present.doc), 'theme-css');

  // Block reorder -> 'blocks'.
  const reordered = applyAll(initial, [{ type: 'MOVE_BLOCK', fromIndex: 0, toIndex: 1 }]);
  assert.equal(classifyDocDiff(baseDoc, reordered.present.doc), 'blocks');

  // Gap overlay CSS positions each gap using exact CSS Grid tracks.
  const overlayCss = buildEditorOverlayCss({
    selectedBlockId: 'identity',
    gaps: [{ row: 0, col: 3, w: 1, h: 1 }],
    showGaps: true,
  });
  assert.ok(overlayCss.includes('#b-identity{outline:2px solid #646cff'));
  assert.ok(overlayCss.includes('#editor-gap-0{grid-column:4 / span 1;grid-row:1 / span 1;}'));
});
