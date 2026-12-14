import { useRef, useState } from 'react';
import { MAX_BLOCKS } from '../doc.ts';
import { ADDABLE_BLOCK_TYPES, getBlockLabel, getBlockMeta } from './state.ts';

export default function LayersPanel({
  blocks,
  isArtist,
  selectedBlockId,
  onSelectBlock,
  onMoveBlock,
  onRemoveBlock,
  onAddBlock,
  showAddSection = true,
}) {
  const listRef = useRef(null);
  const [dragState, setDragState] = useState(null);

  const computeTargetIndex = (clientY, fallbackIndex) => {
    const listEl = listRef.current;
    if (!listEl) return fallbackIndex;
    const rows = Array.from(listEl.querySelectorAll('[data-layer-index]'));
    for (let i = 0; i < rows.length; i += 1) {
      const rect = rows[i].getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      if (clientY < midY) {
        return i;
      }
    }
    return Math.max(0, rows.length - 1);
  };

  const handlePointerDown = (event, blockId, index) => {
    if (event.button !== 0 && event.pointerType === 'mouse') {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragState({
      pointerId: event.pointerId,
      blockId,
      fromIndex: index,
      overIndex: index,
    });
  };

  const handlePointerMove = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) {
      return;
    }
    const nextOver = computeTargetIndex(event.clientY, dragState.overIndex);
    if (nextOver !== dragState.overIndex) {
      setDragState((prev) => (prev ? { ...prev, overIndex: nextOver } : null));
    }
  };

  const handlePointerUp = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) {
      return;
    }
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (dragState.fromIndex !== dragState.overIndex) {
      onMoveBlock(dragState.fromIndex, dragState.overIndex);
    }
    setDragState(null);
  };

  const handlePointerCancel = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) {
      return;
    }
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    setDragState(null);
  };

  const atBlockLimit = blocks.length >= MAX_BLOCKS;

  return (
    <div className="editor-panel-stack">
      <section aria-labelledby="editor-layers-heading" className="editor-section">
        <div className="editor-section-header">
          <h2 id="editor-layers-heading">Layers</h2>
          <span className="editor-badge">
            {blocks.length} / {MAX_BLOCKS}
          </span>
        </div>
        <p className="editor-hint">
          Top-to-bottom order matches the page on desktop, tablet, and phone. Drag the handle or use
          Move up / Move down.
        </p>

        <ol ref={listRef} className="editor-layers-list" aria-label="Page blocks order">
          {blocks.map((block, index) => {
            const label = getBlockLabel(block);
            const isSelected = block.id === selectedBlockId;
            const isDragging = dragState?.blockId === block.id;
            const isDropTarget =
              dragState !== null && dragState.overIndex === index && dragState.fromIndex !== index;

            return (
              <li
                key={block.id}
                data-layer-index={index}
                data-block-id={block.id}
                className={[
                  'editor-layer-item',
                  isSelected ? 'is-selected' : '',
                  isDragging ? 'is-dragging' : '',
                  isDropTarget ? 'is-drop-target' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <span
                  role="presentation"
                  className="editor-drag-handle"
                  title="Drag to reorder"
                  onPointerDown={(e) => handlePointerDown(e, block.id, index)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerCancel}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M5 9h14M5 15h14"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </svg>
                </span>

                <button
                  type="button"
                  className="editor-layer-select"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onSelectBlock(block.id)}
                >
                  <span className="editor-layer-name">{label}</span>
                  <span className="editor-layer-meta">
                    <span
                      className="editor-size-pill"
                      aria-label={`Size ${block.size.w} by ${block.size.h}`}
                    >
                      {block.size.w}×{block.size.h}
                    </span>{' '}
                    {getBlockMeta(block)}
                  </span>
                </button>

                <div className="editor-layer-controls">
                  <button
                    type="button"
                    className="editor-icon-btn"
                    disabled={index === 0}
                    aria-label={`Move ${label} up`}
                    title={`Move ${label} up`}
                    onClick={() => onMoveBlock(index, index - 1)}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path
                        d="M18 15l-6-6-6 6"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="editor-icon-btn"
                    disabled={index === blocks.length - 1}
                    aria-label={`Move ${label} down`}
                    title={`Move ${label} down`}
                    onClick={() => onMoveBlock(index, index + 1)}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path
                        d="M6 9l6 6 6-6"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                  {block.type !== 'identity' && (
                    <button
                      type="button"
                      className="editor-icon-btn editor-danger-btn"
                      aria-label={`Remove ${label}`}
                      title={`Remove ${label}`}
                      onClick={() => onRemoveBlock(block.id)}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M18 6L6 18M6 6l12 12"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {showAddSection && (
        <section aria-labelledby="editor-add-block-heading" className="editor-section">
          <div className="editor-section-header">
            <h2 id="editor-add-block-heading">Add block</h2>
          </div>
          <div className="editor-add-grid">
            {ADDABLE_BLOCK_TYPES.map((item) => {
              const locked = item.artistOnly && !isArtist;
              return (
                <button
                  key={item.type}
                  type="button"
                  className="editor-add-card"
                  disabled={atBlockLimit || locked}
                  onClick={() => onAddBlock(item.type)}
                  aria-label={`Add ${item.label} block`}
                >
                  <span className="editor-add-title">
                    {item.label}
                    {item.artistOnly && <span className="editor-badge">Artist</span>}
                  </span>
                  <span className="editor-add-desc">
                    {locked ? 'Switch to Artist demo to add' : item.description}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
