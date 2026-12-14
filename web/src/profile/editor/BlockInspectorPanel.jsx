import { useId, useState } from 'react';
import { CURATED_FONTS, MAX_BIO_LENGTH, MAX_LINKS, MAX_NFTS } from '../doc.ts';
import { isSafeHttpsUrl } from '../html.ts';
import { checkBlockContrast, formatContrastRatio } from './contrast.ts';
import ColorField from './ColorField.jsx';
import { EDITOR_MOCK_NFT_LIST, EDITOR_MOCK_TOKEN_LIST } from './preview.ts';
import { countTotalNfts, getAllowedWidths, getBlockLabel, reorderArray } from './state.ts';

function RangeOverrideField({
  label,
  value,
  min,
  max,
  step = 1,
  unit = 'px',
  overridden,
  onChange,
  onReset,
}) {
  const id = useId();
  return (
    <div className="editor-range-field">
      <div className="editor-field-header">
        <label htmlFor={id} className="editor-field-label">
          {label}:{' '}
          <strong>
            {value}
            {unit}
          </strong>
          {overridden && <span className="editor-override-dot" title="Overridden from theme" />}
        </label>
        {overridden && (
          <button
            type="button"
            className="editor-reset-btn"
            onClick={onReset}
            aria-label={`Reset ${label} to theme`}
          >
            Reset to theme
          </button>
        )}
      </div>
      <input
        id={id}
        type="range"
        className="editor-range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}

function FontOverrideField({ label, value, overridden, onChange, onReset }) {
  const id = useId();
  return (
    <div className="editor-select-field">
      <div className="editor-field-header">
        <label htmlFor={id} className="editor-field-label">
          {label}
          {overridden && <span className="editor-override-dot" title="Overridden from theme" />}
        </label>
        {overridden && (
          <button
            type="button"
            className="editor-reset-btn"
            onClick={onReset}
            aria-label={`Reset ${label} to theme`}
          >
            Reset to theme
          </button>
        )}
      </div>
      <select
        id={id}
        className="editor-select"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {CURATED_FONTS.map((font) => (
          <option key={font.id} value={font.id}>
            {font.name} ({font.category})
          </option>
        ))}
      </select>
    </div>
  );
}

function LinksContentEditor({ block, onUpdateLinks }) {
  const [newLabel, setNewLabel] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [formError, setFormError] = useState('');
  const labelId = useId();
  const urlId = useId();

  const handleAdd = (event) => {
    event.preventDefault();
    const label = newLabel.trim();
    const url = newUrl.trim();
    if (!label) {
      setFormError('Enter a label for the link.');
      return;
    }
    if (!isSafeHttpsUrl(url)) {
      setFormError('Link URL must be a public https:// URL.');
      return;
    }
    if (block.items.length >= MAX_LINKS) {
      setFormError(`At most ${MAX_LINKS} links are allowed.`);
      return;
    }
    const err = onUpdateLinks(block.id, [...block.items, { label, url }]);
    if (err) {
      setFormError(err);
      return;
    }
    setNewLabel('');
    setNewUrl('');
    setFormError('');
  };

  return (
    <div className="editor-subsection">
      <div className="editor-field-header">
        <span className="editor-field-label">Links</span>
        <span className="editor-badge">
          {block.items.length} / {MAX_LINKS}
        </span>
      </div>

      {block.items.length > 0 && (
        <ol className="editor-item-list" aria-label="Links order">
          {block.items.map((item, idx) => (
            <li key={`${item.url}-${idx}`} className="editor-item-row">
              <div className="editor-item-info">
                <span className="editor-item-title">{item.label}</span>
                <span className="editor-item-sub">{item.url}</span>
              </div>
              <div className="editor-layer-controls">
                <button
                  type="button"
                  className="editor-icon-btn"
                  disabled={idx === 0}
                  aria-label={`Move link ${item.label} up`}
                  onClick={() => onUpdateLinks(block.id, reorderArray(block.items, idx, idx - 1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="editor-icon-btn"
                  disabled={idx === block.items.length - 1}
                  aria-label={`Move link ${item.label} down`}
                  onClick={() => onUpdateLinks(block.id, reorderArray(block.items, idx, idx + 1))}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="editor-icon-btn editor-danger-btn"
                  aria-label={`Remove link ${item.label}`}
                  onClick={() =>
                    onUpdateLinks(
                      block.id,
                      block.items.filter((_, i) => i !== idx),
                    )
                  }
                >
                  ×
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}

      {block.items.length < MAX_LINKS && (
        <form className="editor-stack-form" onSubmit={handleAdd}>
          <label htmlFor={labelId} className="editor-field-label">
            Link label
          </label>
          <input
            id={labelId}
            type="text"
            className="editor-input"
            maxLength={60}
            data-local-input="true"
            value={newLabel}
            onChange={(e) => {
              setNewLabel(e.target.value);
              if (formError) setFormError('');
            }}
            placeholder="Bandcamp shelf"
          />
          <label htmlFor={urlId} className="editor-field-label">
            HTTPS URL
          </label>
          <input
            id={urlId}
            type="url"
            className="editor-input"
            maxLength={500}
            data-local-input="true"
            value={newUrl}
            onChange={(e) => {
              setNewUrl(e.target.value);
              if (formError) setFormError('');
            }}
            placeholder="https://example.org/music"
          />
          {formError && (
            <p className="editor-error-text" role="alert">
              {formError}
            </p>
          )}
          <button type="submit" className="editor-btn-small editor-btn-accent">
            Add link
          </button>
        </form>
      )}
    </div>
  );
}

function NftsContentEditor({ block, totalNfts, onUpdateNfts }) {
  const titleId = useId();
  const atLimit = totalNfts >= MAX_NFTS;

  const handleAddNft = (assetId) => {
    if (atLimit) return;
    onUpdateNfts(block.id, {
      items: [...block.items, { id: assetId, size: 1 }],
    });
  };

  return (
    <div className="editor-subsection">
      <div className="editor-field-header">
        <label htmlFor={titleId} className="editor-field-label">
          Block title
        </label>
        <span className="editor-badge">
          {totalNfts} / {MAX_NFTS} NFTs
        </span>
      </div>
      <input
        id={titleId}
        type="text"
        className="editor-input"
        maxLength={80}
        value={block.title ?? ''}
        onChange={(e) => onUpdateNfts(block.id, { title: e.target.value })}
        placeholder="Collection"
      />

      <div className="editor-field-group">
        <span className="editor-field-label">View style</span>
        <div className="editor-seg-row" role="group" aria-label="NFTs view style">
          {['grid', 'hero', 'row'].map((view) => (
            <button
              key={view}
              type="button"
              className={`editor-seg-btn${block.view === view ? ' is-active' : ''}`}
              aria-pressed={block.view === view}
              onClick={() => onUpdateNfts(block.id, { view })}
            >
              {view}
            </button>
          ))}
        </div>
      </div>

      <p className="editor-privacy-note">
        Showing an NFT shows which wallet holds it. Anyone can look the NFT up on an explorer, find
        the wallet, and see everything else in it.
      </p>

      {block.items.length > 0 && (
        <ol className="editor-item-list" aria-label="Selected NFTs order">
          {block.items.map((item, idx) => {
            const meta = EDITOR_MOCK_NFT_LIST.find((n) => n.id === item.id);
            const name = meta?.name ?? item.id.slice(0, 10);
            return (
              <li key={`${item.id}-${idx}`} className="editor-item-card">
                <div className="editor-item-row">
                  <span className="editor-item-title">{name}</span>
                  <div className="editor-layer-controls">
                    <button
                      type="button"
                      className="editor-btn-tiny"
                      aria-label={`Toggle ${name} tile size`}
                      onClick={() => {
                        const next = block.items.map((entry, i) =>
                          i === idx ? { ...entry, size: entry.size === 2 ? 1 : 2 } : entry,
                        );
                        onUpdateNfts(block.id, { items: next });
                      }}
                    >
                      {item.size}×
                    </button>
                    <button
                      type="button"
                      className="editor-icon-btn"
                      disabled={idx === 0}
                      aria-label={`Move NFT ${name} up`}
                      onClick={() =>
                        onUpdateNfts(block.id, { items: reorderArray(block.items, idx, idx - 1) })
                      }
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="editor-icon-btn"
                      disabled={idx === block.items.length - 1}
                      aria-label={`Move NFT ${name} down`}
                      onClick={() =>
                        onUpdateNfts(block.id, { items: reorderArray(block.items, idx, idx + 1) })
                      }
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="editor-icon-btn editor-danger-btn"
                      aria-label={`Remove NFT ${name}`}
                      onClick={() =>
                        onUpdateNfts(block.id, {
                          items: block.items.filter((_, i) => i !== idx),
                        })
                      }
                    >
                      ×
                    </button>
                  </div>
                </div>
                <input
                  type="text"
                  className="editor-input editor-input-compact"
                  maxLength={140}
                  value={item.caption ?? ''}
                  aria-label={`Caption for ${name}`}
                  placeholder="Optional caption…"
                  onChange={(e) => {
                    const next = block.items.map((entry, i) =>
                      i === idx ? { ...entry, caption: e.target.value } : entry,
                    );
                    onUpdateNfts(block.id, { items: next });
                  }}
                />
              </li>
            );
          })}
        </ol>
      )}

      <div className="editor-field-group">
        <span className="editor-field-label">Add from mock collectibles</span>
        <div className="editor-chip-grid">
          {EDITOR_MOCK_NFT_LIST.map((nft) => (
            <button
              key={nft.id}
              type="button"
              className="editor-btn-small"
              disabled={atLimit}
              onClick={() => handleAddNft(nft.id)}
            >
              + {nft.name}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function TokensContentEditor({ block, onUpdateTokens }) {
  const titleId = useId();
  const existingSymbols = new Set(block.items.map((i) => i.market.symbol));
  const missingTokens = EDITOR_MOCK_TOKEN_LIST.filter((t) => !existingSymbols.has(t.symbol));

  return (
    <div className="editor-subsection">
      <label htmlFor={titleId} className="editor-field-label">
        Block title
      </label>
      <input
        id={titleId}
        type="text"
        className="editor-input"
        maxLength={80}
        value={block.title ?? ''}
        onChange={(e) => onUpdateTokens(block.id, { title: e.target.value })}
        placeholder="Artist tokens"
      />

      <div className="editor-field-group">
        <span className="editor-field-label">View style</span>
        <div className="editor-seg-row" role="group" aria-label="Tokens view style">
          {['list', 'cards'].map((view) => (
            <button
              key={view}
              type="button"
              className={`editor-seg-btn${block.view === view ? ' is-active' : ''}`}
              aria-pressed={block.view === view}
              onClick={() => onUpdateTokens(block.id, { view })}
            >
              {view}
            </button>
          ))}
        </div>
      </div>

      <div className="editor-field-group">
        <span className="editor-field-label">New tokens</span>
        <div className="editor-seg-row" role="group" aria-label="New tokens behavior">
          {[
            { value: 'hide', label: 'Hide by default' },
            { value: 'append', label: 'Append to list' },
          ].map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`editor-seg-btn${block.newTokens === opt.value ? ' is-active' : ''}`}
              aria-pressed={block.newTokens === opt.value}
              onClick={() => onUpdateTokens(block.id, { newTokens: opt.value })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <p className="editor-privacy-note">
        A change in a shown amount appears at the next refresh, so people can see roughly when you
        traded. Hiding the amount hides that too.
      </p>

      <ol className="editor-item-list" aria-label="Tokens order">
        {block.items.map((item, idx) => {
          const sym = item.market.symbol;
          const info = EDITOR_MOCK_TOKEN_LIST.find((t) => t.symbol === sym);
          return (
            <li key={sym} className="editor-item-card">
              <div className="editor-item-row">
                <span className="editor-item-title">
                  {info?.name ?? sym} <span className="editor-item-sub">${sym}</span>
                </span>
                <div className="editor-layer-controls">
                  <button
                    type="button"
                    className="editor-icon-btn"
                    disabled={idx === 0}
                    aria-label={`Move token ${sym} up`}
                    onClick={() =>
                      onUpdateTokens(block.id, { items: reorderArray(block.items, idx, idx - 1) })
                    }
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="editor-icon-btn"
                    disabled={idx === block.items.length - 1}
                    aria-label={`Move token ${sym} down`}
                    onClick={() =>
                      onUpdateTokens(block.id, { items: reorderArray(block.items, idx, idx + 1) })
                    }
                  >
                    ↓
                  </button>
                </div>
              </div>
              <div className="editor-toggle-pair">
                <label className="editor-checkbox-row">
                  <input
                    type="checkbox"
                    checked={item.hidden}
                    onChange={(e) => {
                      const next = block.items.map((entry, i) =>
                        i === idx ? { ...entry, hidden: e.target.checked } : entry,
                      );
                      onUpdateTokens(block.id, { items: next });
                    }}
                  />
                  <span>Hide token</span>
                </label>
                <label className="editor-checkbox-row">
                  <input
                    type="checkbox"
                    checked={item.hideAmount}
                    onChange={(e) => {
                      const next = block.items.map((entry, i) =>
                        i === idx ? { ...entry, hideAmount: e.target.checked } : entry,
                      );
                      onUpdateTokens(block.id, { items: next });
                    }}
                  />
                  <span>Hide amount</span>
                </label>
              </div>
            </li>
          );
        })}
      </ol>

      {missingTokens.length > 0 && (
        <div className="editor-chip-grid">
          {missingTokens.map((t) => (
            <button
              key={t.symbol}
              type="button"
              className="editor-btn-small"
              onClick={() =>
                onUpdateTokens(block.id, {
                  items: [
                    ...block.items,
                    {
                      market: { kind: 'paper', symbol: t.symbol },
                      hidden: false,
                      hideAmount: false,
                    },
                  ],
                })
              }
            >
              + {t.name} (${t.symbol})
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function BlockInspectorPanel({
  doc,
  block,
  onResizeBlock,
  onRemoveBlock,
  onUpdateIdentity,
  onUpdateBio,
  onUpdateLinks,
  onUpdateNfts,
  onUpdateTokens,
  onUpdateSupporters,
  onSetBlockStyle,
  onResetBlockStyleKey,
  onResetBlockStyleAll,
  onFixBlockContrast,
}) {
  const bioId = useId();
  const supportersId = useId();

  if (!block) {
    return (
      <section className="editor-section">
        <h2>Selected block</h2>
        <p className="editor-hint">Select a block from the Layers list to edit it.</p>
      </section>
    );
  }

  const label = getBlockLabel(block);
  const allowedWidths = getAllowedWidths(block.type);
  const style = block.style ?? {};
  const overrideCount = Object.keys(style).length;
  const contrastCheck = checkBlockContrast(block, doc.theme);
  const totalNfts = countTotalNfts(doc.blocks);

  return (
    <div className="editor-panel-stack">
      <section aria-labelledby="editor-selected-heading" className="editor-section">
        <div className="editor-section-header">
          <h2 id="editor-selected-heading">{label}</h2>
          {block.type !== 'identity' && (
            <button
              type="button"
              className="editor-btn-small editor-danger-btn"
              onClick={() => onRemoveBlock(block.id)}
            >
              Remove
            </button>
          )}
        </div>

        <div className="editor-size-grid">
          <div className="editor-field-group">
            <span className="editor-field-label">Width (desktop cols)</span>
            <div className="editor-seg-row" role="group" aria-label="Block width">
              {allowedWidths.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`editor-seg-btn${block.size.w === w ? ' is-active' : ''}`}
                  aria-pressed={block.size.w === w}
                  onClick={() => onResizeBlock(block.id, { w, h: block.size.h })}
                >
                  {w} col
                </button>
              ))}
            </div>
          </div>

          <div className="editor-field-group">
            <span className="editor-field-label">Height (rows)</span>
            <div className="editor-seg-row" role="group" aria-label="Block height">
              {[1, 2].map((h) => (
                <button
                  key={h}
                  type="button"
                  className={`editor-seg-btn${block.size.h === h ? ' is-active' : ''}`}
                  aria-pressed={block.size.h === h}
                  onClick={() => onResizeBlock(block.id, { w: block.size.w, h })}
                >
                  {h} row{h === 2 ? 's' : ''}
                </button>
              ))}
            </div>
          </div>
        </div>

        {block.type === 'identity' && (
          <div className="editor-subsection">
            <div className="editor-field-group">
              <span className="editor-field-label">Avatar shape</span>
              <div className="editor-seg-row" role="group" aria-label="Avatar shape">
                {['circle', 'square', 'theme'].map((shape) => (
                  <button
                    key={shape}
                    type="button"
                    className={`editor-seg-btn${block.avatarShape === shape ? ' is-active' : ''}`}
                    aria-pressed={block.avatarShape === shape}
                    onClick={() => onUpdateIdentity(block.id, { avatarShape: shape })}
                  >
                    {shape}
                  </button>
                ))}
              </div>
            </div>
            <label className="editor-checkbox-row">
              <input
                type="checkbox"
                checked={block.showUsername}
                onChange={(e) => onUpdateIdentity(block.id, { showUsername: e.target.checked })}
              />
              <span>Show @username handle</span>
            </label>
          </div>
        )}

        {block.type === 'bio' && (
          <div className="editor-subsection">
            <div className="editor-field-header">
              <label htmlFor={bioId} className="editor-field-label">
                Bio text
              </label>
              <span className="editor-badge">
                {block.text.length} / {MAX_BIO_LENGTH}
              </span>
            </div>
            <textarea
              id={bioId}
              className="editor-textarea"
              maxLength={MAX_BIO_LENGTH}
              rows={5}
              value={block.text}
              onChange={(e) => onUpdateBio(block.id, e.target.value)}
              placeholder="Write your bio… Supports **bold**, *italic*, and line breaks."
            />
            <p className="editor-hint">Supports **bold**, *italic*, and line breaks.</p>
          </div>
        )}

        {block.type === 'links' && (
          <LinksContentEditor block={block} onUpdateLinks={onUpdateLinks} />
        )}

        {block.type === 'nfts' && (
          <NftsContentEditor block={block} totalNfts={totalNfts} onUpdateNfts={onUpdateNfts} />
        )}

        {block.type === 'tokens' && (
          <TokensContentEditor block={block} onUpdateTokens={onUpdateTokens} />
        )}

        {block.type === 'trade' && (
          <p className="editor-hint">
            Trade links open the app trade dialog. Buy, Sell, and price text always keep at least
            4.5:1 contrast regardless of custom colors.
          </p>
        )}

        {block.type === 'supporters' && (
          <div className="editor-subsection">
            <label htmlFor={supportersId} className="editor-field-label">
              Supporters shown: <strong>{block.limit}</strong> (1–24)
            </label>
            <input
              id={supportersId}
              type="range"
              className="editor-range"
              min={1}
              max={24}
              step={1}
              value={block.limit}
              onChange={(e) => onUpdateSupporters(block.id, Number(e.target.value))}
            />
          </div>
        )}
      </section>

      <section aria-labelledby="editor-overrides-heading" className="editor-section">
        <div className="editor-section-header">
          <h2 id="editor-overrides-heading">Block style overrides</h2>
          {overrideCount > 0 && (
            <button
              type="button"
              className="editor-reset-btn"
              onClick={() => onResetBlockStyleAll(block.id)}
            >
              Reset all ({overrideCount})
            </button>
          )}
        </div>

        {contrastCheck && !contrastCheck.ok && (
          <div className="editor-contrast-warning" role="alert">
            <div>
              <strong>Low contrast ({formatContrastRatio(contrastCheck.ratio)})</strong>
              <p>Text on this block is below 4.5:1 readability.</p>
            </div>
            <button
              type="button"
              className="editor-btn-small editor-btn-accent"
              onClick={() => onFixBlockContrast(block.id)}
            >
              Fix contrast
            </button>
          </div>
        )}

        <div className="editor-controls-stack">
          <ColorField
            label="Surface"
            value={style.surface ?? doc.theme.colors.surface}
            overridden={style.surface !== undefined}
            onChange={(hex) => onSetBlockStyle(block.id, { surface: hex })}
            onReset={() => onResetBlockStyleKey(block.id, 'surface')}
          />
          <ColorField
            label="Text"
            value={style.text ?? doc.theme.colors.text}
            overridden={style.text !== undefined}
            onChange={(hex) => onSetBlockStyle(block.id, { text: hex })}
            onReset={() => onResetBlockStyleKey(block.id, 'text')}
          />
          <ColorField
            label="Accent"
            value={style.accent ?? doc.theme.colors.accent}
            overridden={style.accent !== undefined}
            onChange={(hex) => onSetBlockStyle(block.id, { accent: hex })}
            onReset={() => onResetBlockStyleKey(block.id, 'accent')}
          />
          <ColorField
            label="Border"
            value={style.border ?? doc.theme.colors.border}
            overridden={style.border !== undefined}
            onChange={(hex) => onSetBlockStyle(block.id, { border: hex })}
            onReset={() => onResetBlockStyleKey(block.id, 'border')}
          />

          <RangeOverrideField
            label="Corner radius"
            value={style.radius ?? doc.theme.radius.block}
            min={0}
            max={48}
            overridden={style.radius !== undefined}
            onChange={(radius) => onSetBlockStyle(block.id, { radius })}
            onReset={() => onResetBlockStyleKey(block.id, 'radius')}
          />

          <RangeOverrideField
            label="Border width"
            value={style.borderWidth ?? doc.theme.border.width}
            min={0}
            max={12}
            overridden={style.borderWidth !== undefined}
            onChange={(borderWidth) => onSetBlockStyle(block.id, { borderWidth })}
            onReset={() => onResetBlockStyleKey(block.id, 'borderWidth')}
          />

          <FontOverrideField
            label="Heading font"
            value={style.headingFont ?? doc.theme.font.heading}
            overridden={style.headingFont !== undefined}
            onChange={(headingFont) => onSetBlockStyle(block.id, { headingFont })}
            onReset={() => onResetBlockStyleKey(block.id, 'headingFont')}
          />

          <FontOverrideField
            label="Body font"
            value={style.bodyFont ?? doc.theme.font.body}
            overridden={style.bodyFont !== undefined}
            onChange={(bodyFont) => onSetBlockStyle(block.id, { bodyFont })}
            onReset={() => onResetBlockStyleKey(block.id, 'bodyFont')}
          />

          <div className="editor-field-group">
            <div className="editor-field-header">
              <span className="editor-field-label">
                Alignment
                {style.align !== undefined && (
                  <span className="editor-override-dot" title="Overridden from theme" />
                )}
              </span>
              {style.align !== undefined && (
                <button
                  type="button"
                  className="editor-reset-btn"
                  onClick={() => onResetBlockStyleKey(block.id, 'align')}
                  aria-label="Reset Alignment to theme"
                >
                  Reset to theme
                </button>
              )}
            </div>
            <div className="editor-seg-row" role="group" aria-label="Block text alignment">
              {['start', 'center', 'end'].map((align) => {
                const active = (style.align ?? 'start') === align;
                return (
                  <button
                    key={align}
                    type="button"
                    className={`editor-seg-btn${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => onSetBlockStyle(block.id, { align })}
                  >
                    {align}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
