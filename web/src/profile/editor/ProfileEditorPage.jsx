import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { fillGaps, findGridGaps } from '../gaps.ts';
import BlockInspectorPanel from './BlockInspectorPanel.jsx';
import { findAllContrastIssues } from './contrast.ts';
import LayersPanel from './LayersPanel.jsx';
import PreviewFrame from './PreviewFrame.jsx';
import { createDefaultDraft, createEditorState, reduceEditorState } from './state.ts';
import {
  AUTOSAVE_DELAY_MS,
  deleteCustomTemplate,
  extractTemplateFromDoc,
  loadDraftFromStorage,
  loadSavedTemplates,
  saveCustomTemplate,
  saveDraftToStorage,
} from './storage.ts';
import TemplatesPanel from './TemplatesPanel.jsx';
import ThemePanel from './ThemePanel.jsx';
import './ProfileEditorPage.css';

const COMPACT_QUERY = '(max-width: 899px)';

function getSafeLocalStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function subscribeCompact(callback) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia(COMPACT_QUERY);
  mql.addEventListener('change', callback);
  return () => mql.removeEventListener('change', callback);
}

function getCompactSnapshot() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(COMPACT_QUERY).matches;
}

function useCompactLayout() {
  return useSyncExternalStore(subscribeCompact, getCompactSnapshot, () => false);
}

function initializeEditor() {
  const storage = getSafeLocalStorage();
  const loaded = loadDraftFromStorage(storage);
  if (loaded.restored) {
    return {
      editor: createEditorState(loaded.draft),
      initialSaved: {
        revision: 0,
        status: 'saved',
        message: 'Restored saved draft',
      },
    };
  }
  return {
    editor: createEditorState(createDefaultDraft(false)),
    initialSaved: {
      revision: 0,
      status: loaded.reason === 'invalid' ? 'error' : 'ready',
      message:
        loaded.reason === 'invalid'
          ? 'Ignored invalid saved draft; started fresh'
          : 'Local draft ready',
    },
  };
}

export default function ProfileEditorPage() {
  const isCompact = useCompactLayout();
  const [init] = useState(initializeEditor);
  const [editorState, setEditorState] = useState(init.editor);
  const [savedInfo, setSavedInfo] = useState(init.initialSaved);
  const [savedTemplates, setSavedTemplates] = useState(() =>
    loadSavedTemplates(getSafeLocalStorage()),
  );
  const [actionError, setActionError] = useState(null);
  const [liveNotice, setLiveNotice] = useState('');

  const [viewport, setViewport] = useState(() => (getCompactSnapshot() ? 'phone' : 'desktop'));
  const [showGaps, setShowGaps] = useState(true);
  const [leftTab, setLeftTab] = useState('layers');
  const [rightTab, setRightTab] = useState('block');
  const [activeSheet, setActiveSheet] = useState(null);
  const lastSheetTriggerRef = useRef(null);

  const latestRef = useRef({
    present: editorState.present,
    revision: editorState.revision,
    savedRevision: savedInfo.revision,
  });

  useEffect(() => {
    latestRef.current = {
      present: editorState.present,
      revision: editorState.revision,
      savedRevision: savedInfo.revision,
    };
  }, [editorState.present, editorState.revision, savedInfo.revision]);

  const dispatchAction = useCallback((action, notice = '') => {
    let errorOut = null;
    setEditorState((prev) => {
      const result = reduceEditorState(prev, action);
      errorOut = result.error;
      return result.state;
    });
    setActionError(errorOut);
    if (!errorOut && notice) {
      setLiveNotice(notice);
    }
    return errorOut;
  }, []);

  // Debounced autosave 2 seconds after the last change (§9).
  const isDirty = editorState.revision !== savedInfo.revision;
  useEffect(() => {
    if (!isDirty) {
      return undefined;
    }
    const targetRevision = editorState.revision;
    const draftToSave = editorState.present;
    const timer = window.setTimeout(() => {
      const result = saveDraftToStorage(getSafeLocalStorage(), draftToSave);
      if (result.ok) {
        setSavedInfo({
          revision: targetRevision,
          status: 'saved',
          message: 'Draft saved locally',
        });
      } else {
        setSavedInfo({
          revision: -1,
          status: 'error',
          message:
            result.reason === 'invalid'
              ? 'Draft failed validation and was not saved'
              : result.message,
        });
      }
    }, AUTOSAVE_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [editorState.present, editorState.revision, isDirty]);

  // Flush unsaved valid drafts on pagehide, beforeunload, and unmount.
  useEffect(() => {
    const flushNow = () => {
      const snap = latestRef.current;
      if (snap.revision === snap.savedRevision) {
        return;
      }
      const res = saveDraftToStorage(getSafeLocalStorage(), snap.present);
      if (res.ok) {
        latestRef.current.savedRevision = snap.revision;
      }
    };
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
    return () => {
      window.removeEventListener('pagehide', flushNow);
      window.removeEventListener('beforeunload', flushNow);
      flushNow();
    };
  }, []);

  // Global keyboard shortcuts: Ctrl/Cmd+Z (undo), Ctrl/Cmd+Shift+Z or Ctrl+Y (redo).
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && activeSheet) {
        event.preventDefault();
        setActiveSheet(null);
        lastSheetTriggerRef.current?.focus?.();
        return;
      }
      if (!(event.ctrlKey || event.metaKey) || event.altKey) {
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('[data-local-input="true"]')) {
        return;
      }
      const lower = event.key.toLowerCase();
      if (lower === 'z' && !event.shiftKey) {
        event.preventDefault();
        dispatchAction({ type: 'UNDO' }, 'Undid last change');
      } else if ((lower === 'z' && event.shiftKey) || (lower === 'y' && !event.shiftKey)) {
        event.preventDefault();
        dispatchAction({ type: 'REDO' }, 'Redid change');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeSheet, dispatchAction]);

  const { doc, isArtist } = editorState.present;
  const selectedBlock = useMemo(
    () => doc.blocks.find((b) => b.id === editorState.selectedBlockId) ?? doc.blocks[0] ?? null,
    [doc.blocks, editorState.selectedBlockId],
  );

  const desktopGapReport = useMemo(() => findGridGaps(doc.blocks, 4), [doc.blocks]);
  const tabletGapReport = useMemo(() => findGridGaps(doc.blocks, 2), [doc.blocks]);
  const fillPreview = useMemo(() => fillGaps(doc.blocks), [doc.blocks]);
  const contrastSummary = useMemo(() => findAllContrastIssues(doc), [doc]);

  const canUndo = editorState.past.length > 0;
  const canRedo = editorState.future.length > 0;
  const totalGapCount = desktopGapReport.gaps.length + tabletGapReport.gaps.length;

  const openSheet = (sheetName, triggerEl) => {
    lastSheetTriggerRef.current = triggerEl ?? null;
    setActiveSheet((prev) => (prev === sheetName ? null : sheetName));
  };

  const closeSheet = () => {
    setActiveSheet(null);
    lastSheetTriggerRef.current?.focus?.();
  };

  const handleSelectBlock = (blockId) => {
    dispatchAction({ type: 'SELECT_BLOCK', blockId });
    if (!isCompact) {
      setRightTab('block');
    }
  };

  const handleSaveTemplate = (rawName) => {
    const template = extractTemplateFromDoc(doc, rawName);
    const res = saveCustomTemplate(getSafeLocalStorage(), template);
    if (res.ok) {
      setSavedTemplates(res.templates);
      setLiveNotice(`Saved template "${template.name}"`);
    }
    return res;
  };

  const handleDeleteTemplate = (templateId) => {
    const res = deleteCustomTemplate(getSafeLocalStorage(), templateId);
    setSavedTemplates(res.templates);
    setLiveNotice('Deleted saved template');
  };

  const handleJumpToContrast = () => {
    if (contrastSummary.theme.hasWarning) {
      if (isCompact) {
        setActiveSheet('theme');
      } else {
        setRightTab('theme');
      }
      return;
    }
    const firstBlock = contrastSummary.blockIssues[0];
    if (firstBlock) {
      dispatchAction({ type: 'SELECT_BLOCK', blockId: firstBlock.blockId });
      if (isCompact) {
        setActiveSheet('block');
      } else {
        setRightTab('block');
      }
    }
  };

  const layersContent = (
    <LayersPanel
      blocks={doc.blocks}
      isArtist={isArtist}
      selectedBlockId={editorState.selectedBlockId}
      onSelectBlock={handleSelectBlock}
      onMoveBlock={(fromIndex, toIndex) =>
        dispatchAction({ type: 'MOVE_BLOCK', fromIndex, toIndex }, 'Reordered block')
      }
      onRemoveBlock={(blockId) =>
        dispatchAction({ type: 'REMOVE_BLOCK', blockId }, 'Removed block')
      }
      onAddBlock={(blockType) =>
        dispatchAction({ type: 'ADD_BLOCK', blockType }, `Added ${blockType} block`)
      }
    />
  );

  const templatesContent = (
    <TemplatesPanel
      isArtist={isArtist}
      savedTemplates={savedTemplates}
      onApplyTemplate={(template, mode, resetBlockStyles) =>
        dispatchAction(
          { type: 'APPLY_TEMPLATE', template, mode, resetBlockStyles },
          `Applied ${template.name.en} (${mode})`,
        )
      }
      onSaveTemplate={handleSaveTemplate}
      onDeleteTemplate={handleDeleteTemplate}
    />
  );

  const blockInspectorContent = (
    <BlockInspectorPanel
      doc={doc}
      block={selectedBlock}
      onResizeBlock={(blockId, size) =>
        dispatchAction(
          { type: 'RESIZE_BLOCK', blockId, size },
          `Resized block to ${size.w}×${size.h}`,
        )
      }
      onRemoveBlock={(blockId) =>
        dispatchAction({ type: 'REMOVE_BLOCK', blockId }, 'Removed block')
      }
      onUpdateIdentity={(blockId, patch) =>
        dispatchAction({ type: 'UPDATE_IDENTITY', blockId, patch })
      }
      onUpdateBio={(blockId, text) => dispatchAction({ type: 'UPDATE_BIO', blockId, text })}
      onUpdateLinks={(blockId, items) => dispatchAction({ type: 'UPDATE_LINKS', blockId, items })}
      onUpdateNfts={(blockId, patch) => dispatchAction({ type: 'UPDATE_NFTS', blockId, patch })}
      onUpdateTokens={(blockId, patch) => dispatchAction({ type: 'UPDATE_TOKENS', blockId, patch })}
      onUpdateSupporters={(blockId, limit) =>
        dispatchAction({ type: 'UPDATE_SUPPORTERS', blockId, limit })
      }
      onSetBlockStyle={(blockId, style) =>
        dispatchAction({ type: 'SET_BLOCK_STYLE', blockId, style })
      }
      onResetBlockStyleKey={(blockId, key) =>
        dispatchAction({ type: 'RESET_BLOCK_STYLE_KEY', blockId, key }, `Reset ${key} to theme`)
      }
      onResetBlockStyleAll={(blockId) =>
        dispatchAction({ type: 'RESET_BLOCK_STYLE_ALL', blockId }, 'Reset all block styles')
      }
      onFixBlockContrast={(blockId) =>
        dispatchAction({ type: 'FIX_BLOCK_CONTRAST', blockId }, 'Fixed block contrast')
      }
    />
  );

  const themeContent = (
    <ThemePanel
      doc={doc}
      onUpdateTheme={(patch) => dispatchAction({ type: 'UPDATE_THEME', patch })}
      onSetBackground={(background) => dispatchAction({ type: 'SET_BACKGROUND', background })}
      onFixThemeContrast={(target) =>
        dispatchAction({ type: 'FIX_THEME_CONTRAST', target }, 'Fixed theme contrast')
      }
    />
  );

  const saveStatusText = isDirty
    ? 'Unsaved changes…'
    : savedInfo.status === 'saved'
      ? 'Draft saved'
      : savedInfo.status === 'error'
        ? savedInfo.message
        : savedInfo.message;

  const sheetTitleMap = {
    layers: 'Layers & Add block',
    templates: 'Templates',
    block: 'Selected block',
    theme: 'Theme & Background',
  };

  return (
    <div className="editor-page">
      <div className="square-pattern-bg" aria-hidden="true" />

      <div className="editor-shell">
        <header className="editor-topbar">
          <div className="editor-topbar-left">
            <Link to="/" className="editor-back-link">
              ← Discover
            </Link>
            <div className="editor-title-group">
              <h1>Page Editor</h1>
              <span className="paper-indicator">LOCAL DRAFT · NO ACCOUNT REQUIRED</span>
            </div>
          </div>

          <div className="editor-topbar-center">
            <div className="editor-seg-row" role="group" aria-label="Preview width">
              {[
                { id: 'desktop', label: 'Desktop' },
                { id: 'tablet', label: 'Tablet' },
                { id: 'phone', label: 'Phone' },
              ].map((vp) => (
                <button
                  key={vp.id}
                  type="button"
                  className={`editor-seg-btn${viewport === vp.id ? ' is-active' : ''}`}
                  aria-pressed={viewport === vp.id}
                  onClick={() => setViewport(vp.id)}
                >
                  {vp.label}
                </button>
              ))}
            </div>

            <div className="editor-history-group" role="group" aria-label="History">
              <button
                type="button"
                className="editor-btn-small"
                disabled={!canUndo}
                onClick={() => dispatchAction({ type: 'UNDO' }, 'Undid last change')}
                aria-label="Undo"
                title="Undo (Ctrl+Z)"
              >
                ↶ Undo
              </button>
              <button
                type="button"
                className="editor-btn-small"
                disabled={!canRedo}
                onClick={() => dispatchAction({ type: 'REDO' }, 'Redid change')}
                aria-label="Redo"
                title="Redo (Ctrl+Shift+Z)"
              >
                ↷ Redo
              </button>
            </div>
          </div>

          <div className="editor-topbar-right">
            <div className="editor-seg-row" role="group" aria-label="Preview account type">
              <button
                type="button"
                className={`editor-seg-btn${!isArtist ? ' is-active' : ''}`}
                aria-pressed={!isArtist}
                onClick={() =>
                  dispatchAction(
                    { type: 'SET_ACCOUNT_ROLE', isArtist: false },
                    'Switched to Fan preview',
                  )
                }
              >
                Fan
              </button>
              <button
                type="button"
                className={`editor-seg-btn${isArtist ? ' is-active' : ''}`}
                aria-pressed={isArtist}
                onClick={() =>
                  dispatchAction(
                    { type: 'SET_ACCOUNT_ROLE', isArtist: true },
                    'Switched to Artist preview',
                  )
                }
              >
                Artist
              </button>
            </div>
          </div>
        </header>

        {actionError && (
          <div className="editor-error-banner" role="alert">
            <span>{actionError}</span>
            <button type="button" className="editor-reset-btn" onClick={() => setActionError(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div className={`editor-workspace${isCompact ? ' is-compact' : ''}`}>
          {!isCompact && (
            <aside className="editor-sidebar editor-sidebar-left" aria-label="Layers and templates">
              <div className="editor-tabs" role="tablist" aria-label="Left panels">
                <button
                  type="button"
                  role="tab"
                  className={`editor-tab${leftTab === 'layers' ? ' is-active' : ''}`}
                  aria-selected={leftTab === 'layers'}
                  onClick={() => setLeftTab('layers')}
                >
                  Layers
                </button>
                <button
                  type="button"
                  role="tab"
                  className={`editor-tab${leftTab === 'templates' ? ' is-active' : ''}`}
                  aria-selected={leftTab === 'templates'}
                  onClick={() => setLeftTab('templates')}
                >
                  Templates
                </button>
              </div>
              <div className="editor-sidebar-body">
                {leftTab === 'layers' ? layersContent : templatesContent}
              </div>
            </aside>
          )}

          <main className="editor-center" aria-label="Profile preview">
            <div className="editor-preview-meta">
              <span className="editor-preview-label">
                {viewport === 'desktop'
                  ? 'Desktop (4 cols)'
                  : viewport === 'tablet'
                    ? 'Tablet (2 cols)'
                    : 'Phone (1 col)'}
              </span>
              {viewport !== 'phone' && (
                <label className="editor-checkbox-row editor-gap-toggle">
                  <input
                    type="checkbox"
                    checked={showGaps}
                    onChange={(e) => setShowGaps(e.target.checked)}
                  />
                  <span>Show gaps</span>
                </label>
              )}
            </div>

            <PreviewFrame
              draft={editorState.present}
              selectedBlockId={editorState.selectedBlockId}
              viewport={viewport}
              showGaps={showGaps}
            />
          </main>

          {!isCompact && (
            <aside
              className="editor-sidebar editor-sidebar-right"
              aria-label="Block and theme settings"
            >
              <div className="editor-tabs" role="tablist" aria-label="Right panels">
                <button
                  type="button"
                  role="tab"
                  className={`editor-tab${rightTab === 'block' ? ' is-active' : ''}`}
                  aria-selected={rightTab === 'block'}
                  onClick={() => setRightTab('block')}
                >
                  Block
                </button>
                <button
                  type="button"
                  role="tab"
                  className={`editor-tab${rightTab === 'theme' ? ' is-active' : ''}`}
                  aria-selected={rightTab === 'theme'}
                  onClick={() => setRightTab('theme')}
                >
                  Theme
                </button>
              </div>
              <div className="editor-sidebar-body">
                {rightTab === 'block' ? blockInspectorContent : themeContent}
              </div>
            </aside>
          )}
        </div>

        <footer className="editor-statusbar">
          <div className="editor-status-left">
            <span
              className={`editor-save-pill${
                savedInfo.status === 'error'
                  ? ' is-error'
                  : !isDirty && savedInfo.status === 'saved'
                    ? ' is-saved'
                    : ''
              }`}
              role="status"
              aria-live="polite"
            >
              {saveStatusText}
            </span>
            {liveNotice && (
              <span className="sr-only" role="status" aria-live="polite">
                {liveNotice}
              </span>
            )}
          </div>

          <div className="editor-status-right">
            {contrastSummary.totalIssues > 0 && (
              <button
                type="button"
                className="editor-btn-small editor-contrast-pill"
                onClick={handleJumpToContrast}
              >
                {contrastSummary.totalIssues} contrast{' '}
                {contrastSummary.totalIssues === 1 ? 'warning' : 'warnings'}
              </button>
            )}

            <span className="editor-gap-summary">
              {totalGapCount === 0
                ? 'No layout gaps'
                : `${desktopGapReport.gaps.length} desktop · ${tabletGapReport.gaps.length} tablet ${
                    totalGapCount === 1 ? 'gap' : 'gaps'
                  }`}
            </span>

            <button
              type="button"
              className="editor-btn-small editor-btn-accent"
              disabled={!fillPreview.changed}
              onClick={() => dispatchAction({ type: 'FILL_GAPS' }, 'Reordered blocks to fill gaps')}
            >
              Fill gaps
            </button>
          </div>
        </footer>

        {isCompact && (
          <nav
            className="editor-phone-dock"
            data-editor-phone-dock="true"
            aria-label="Editor panels"
          >
            {[
              { id: 'layers', label: 'Layers' },
              { id: 'block', label: 'Block' },
              { id: 'theme', label: 'Theme' },
              { id: 'templates', label: 'Templates' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                className={`editor-dock-btn${activeSheet === item.id ? ' is-active' : ''}`}
                aria-expanded={activeSheet === item.id}
                aria-controls={activeSheet === item.id ? 'editor-bottom-sheet' : undefined}
                onClick={(e) => openSheet(item.id, e.currentTarget)}
              >
                {item.label}
              </button>
            ))}
          </nav>
        )}

        {isCompact && activeSheet && (
          <div className="editor-sheet-backdrop" onClick={closeSheet}>
            <div
              id="editor-bottom-sheet"
              role="dialog"
              aria-modal="true"
              aria-labelledby="editor-sheet-title"
              data-editor-sheet={activeSheet}
              className="editor-bottom-sheet"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="editor-sheet-grab" aria-hidden="true" />
              <div className="editor-sheet-header">
                <h2 id="editor-sheet-title">{sheetTitleMap[activeSheet]}</h2>
                <button
                  type="button"
                  className="editor-btn-small"
                  onClick={closeSheet}
                  aria-label="Close panel"
                >
                  Done
                </button>
              </div>
              <div className="editor-sheet-body">
                {activeSheet === 'layers' && layersContent}
                {activeSheet === 'templates' && templatesContent}
                {activeSheet === 'block' && blockInspectorContent}
                {activeSheet === 'theme' && themeContent}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
