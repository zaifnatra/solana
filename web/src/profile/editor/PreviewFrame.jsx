import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { findGridGaps } from '../gaps.ts';
import { buildThemeVariablesCss } from '../theme.ts';
import { buildEditorOverlayCss, classifyDocDiff, renderEditorPreview } from './preview.ts';

const VIEWPORT_WIDTHS = {
  desktop: 960,
  tablet: 720,
  phone: 375,
};

function getFilesOrigin() {
  const configured = import.meta.env?.VITE_FILES_ORIGIN;
  if (typeof configured === 'string' && configured.trim()) {
    return configured.trim();
  }
  // In Vite dev, vite.profiles.ts serves /files/* (fonts + seeded mock media).
  // In static preview/prod without VITE_FILES_ORIGIN, fall back to public /images/*.
  return import.meta.env?.DEV ? '/files' : '';
}

function ensureStyleElement(doc, attrName) {
  let styleEl = doc.head.querySelector(`style[${attrName}]`);
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.setAttribute(attrName, 'true');
    doc.head.appendChild(styleEl);
  }
  return styleEl;
}

function getBaseStyleElement(doc) {
  const styles = doc.head.querySelectorAll('style');
  for (const el of styles) {
    if (!el.hasAttribute('data-editor-theme-vars') && !el.hasAttribute('data-editor-overlay')) {
      return el;
    }
  }
  const created = doc.createElement('style');
  doc.head.insertBefore(created, doc.head.firstChild);
  return created;
}

function syncBlockAlignClasses(doc, blocks) {
  for (const block of blocks) {
    const section = doc.getElementById(`b-${block.id}`);
    if (!section) continue;
    section.classList.remove('align-start', 'align-center', 'align-end');
    if (block.style?.align) {
      section.classList.add(`align-${block.style.align}`);
    }
  }
}

function syncGapMarkers(doc, gaps, showGaps) {
  const grid = doc.querySelector('.grid');
  if (!grid) return;

  for (const existing of grid.querySelectorAll('[data-editor-gap="true"]')) {
    existing.remove();
  }

  if (!showGaps || gaps.length === 0) {
    return;
  }

  gaps.forEach((gap, index) => {
    const marker = doc.createElement('div');
    marker.id = `editor-gap-${index}`;
    marker.className = 'editor-gap-marker';
    marker.setAttribute('data-editor-gap', 'true');
    marker.setAttribute('aria-hidden', 'true');
    marker.textContent = `Gap ${gap.w}×1`;
    grid.appendChild(marker);
  });
}

export default function PreviewFrame({ draft, selectedBlockId, viewport, showGaps }) {
  const filesOrigin = useMemo(() => getFilesOrigin(), []);
  const stageRef = useRef(null);
  const iframeRef = useRef(null);
  const loadedRef = useRef(false);
  const prevDocRef = useRef(null);
  const prevIsArtistRef = useRef(null);

  // Render initial srcDoc once via Phase 1's renderProfile. Subsequent edits
  // patch CSS custom properties or grid sections in place without reloading.
  const [initialSrcDoc] = useState(() => renderEditorPreview(draft, { filesOrigin }).rendered.html);
  const [stageWidth, setStageWidth] = useState(VIEWPORT_WIDTHS.desktop);
  const [iframeHeight, setIframeHeight] = useState(640);

  const activeGaps = useMemo(() => {
    if (!showGaps || viewport === 'phone') {
      return [];
    }
    const cols = viewport === 'desktop' ? 4 : 2;
    return findGridGaps(draft.doc.blocks, cols).gaps;
  }, [draft.doc.blocks, showGaps, viewport]);

  const measureIframeHeight = useCallback(() => {
    const iframeDoc = iframeRef.current?.contentDocument;
    if (!iframeDoc?.body) return;
    const measured = Math.max(
      580,
      Math.ceil(Math.max(iframeDoc.body.scrollHeight, iframeDoc.documentElement.scrollHeight)),
    );
    setIframeHeight((prev) => (Math.abs(prev - measured) > 2 ? measured : prev));
  }, []);

  const syncIframe = useCallback(
    (forceFull = false) => {
      const iframeDoc = iframeRef.current?.contentDocument;
      if (!iframeDoc?.head || !iframeDoc.body) {
        return;
      }

      const roleChanged =
        prevIsArtistRef.current !== null && prevIsArtistRef.current !== draft.isArtist;
      const diff =
        forceFull || roleChanged ? 'blocks' : classifyDocDiff(prevDocRef.current, draft.doc);

      const baseStyle = getBaseStyleElement(iframeDoc);
      const themeVarsStyle = ensureStyleElement(iframeDoc, 'data-editor-theme-vars');
      const overlayStyle = ensureStyleElement(iframeDoc, 'data-editor-overlay');

      if (diff === 'theme-vars') {
        // Update CSS custom properties in place without touching the document DOM.
        themeVarsStyle.textContent = buildThemeVariablesCss(draft.doc);
      } else if (diff === 'theme-css') {
        const bundle = renderEditorPreview(draft, { filesOrigin });
        baseStyle.textContent = bundle.rendered.css;
        themeVarsStyle.textContent = '';
        syncBlockAlignClasses(iframeDoc, draft.doc.blocks);
      } else {
        const bundle = renderEditorPreview(draft, { filesOrigin });
        baseStyle.textContent = bundle.rendered.css;
        themeVarsStyle.textContent = '';

        const parsed = new DOMParser().parseFromString(bundle.rendered.html, 'text/html');
        const nextGrid = parsed.querySelector('.grid');
        const currentGrid = iframeDoc.querySelector('.grid');
        if (nextGrid && currentGrid) {
          currentGrid.replaceChildren(
            ...Array.from(nextGrid.children).map((node) => iframeDoc.importNode(node, true)),
          );
        }
        if (roleChanged) {
          const nextBar = parsed.querySelector('.mtl-bar');
          const currentBar = iframeDoc.querySelector('.mtl-bar');
          if (nextBar && currentBar) {
            currentBar.replaceWith(iframeDoc.importNode(nextBar, true));
          }
        }
      }

      syncGapMarkers(iframeDoc, activeGaps, showGaps && viewport !== 'phone');
      overlayStyle.textContent = buildEditorOverlayCss({
        selectedBlockId,
        gaps: activeGaps,
        showGaps: showGaps && viewport !== 'phone',
      });

      prevDocRef.current = draft.doc;
      prevIsArtistRef.current = draft.isArtist;

      requestAnimationFrame(measureIframeHeight);
    },
    [activeGaps, draft, filesOrigin, measureIframeHeight, selectedBlockId, showGaps, viewport],
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const updateWidth = () => {
      const next = Math.max(240, stage.clientWidth - 24);
      setStageWidth(next);
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateWidth);
      return () => window.removeEventListener('resize', updateWidth);
    }
    const observer = new ResizeObserver(updateWidth);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!loadedRef.current) {
      return;
    }
    syncIframe(false);
  }, [syncIframe]);

  const handleLoad = () => {
    loadedRef.current = true;
    prevDocRef.current = null;
    syncIframe(true);
  };

  const targetWidth = VIEWPORT_WIDTHS[viewport] ?? VIEWPORT_WIDTHS.desktop;
  const scale = Math.min(1, stageWidth / targetWidth);
  const scaledWidth = Math.round(targetWidth * scale);
  const scaledHeight = Math.round(iframeHeight * scale);

  return (
    <div className="editor-preview-stage" ref={stageRef}>
      <div
        className="editor-preview-shell"
        data-preview-viewport={viewport}
        style={{ width: `${scaledWidth}px`, height: `${scaledHeight}px` }}
      >
        <iframe
          ref={iframeRef}
          className="editor-preview-iframe"
          title="Profile preview"
          sandbox="allow-same-origin"
          srcDoc={initialSrcDoc}
          onLoad={handleLoad}
          style={{
            width: `${targetWidth}px`,
            height: `${iframeHeight}px`,
            transform: scale < 1 ? `scale(${scale})` : 'none',
          }}
        />
      </div>
    </div>
  );
}
