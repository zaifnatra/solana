import { useId } from 'react';
import { CURATED_FONTS } from '../doc.ts';
import { checkThemeContrast, formatContrastRatio } from './contrast.ts';
import ColorField from './ColorField.jsx';
import { EDITOR_MOCK_NFTS, EDITOR_MOCK_NFT_LIST, getPublicMockImageUrl } from './preview.ts';
import { createDefaultBackground, PATTERN_COLOR_KEYS } from './state.ts';

function SliderField({ label, value, min, max, step = 1, unit = '', onChange }) {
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
        </label>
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

function BackgroundPicker({ theme, background, onSetBackground }) {
  const seedId = useId();
  const filesOrigin =
    typeof import.meta.env?.VITE_FILES_ORIGIN === 'string' &&
    import.meta.env.VITE_FILES_ORIGIN.trim()
      ? import.meta.env.VITE_FILES_ORIGIN.trim()
      : import.meta.env?.DEV
        ? '/files'
        : '';

  const handleKindChange = (kind) => {
    if (background.type === kind) return;
    onSetBackground(createDefaultBackground(kind, theme));
  };

  return (
    <section aria-labelledby="editor-bg-heading" className="editor-section">
      <div className="editor-section-header">
        <h2 id="editor-bg-heading">Background</h2>
      </div>

      <div className="editor-seg-row" role="group" aria-label="Background type">
        {[
          { type: 'solid', label: 'Solid' },
          { type: 'gradient', label: 'Gradient' },
          { type: 'nft', label: 'NFT' },
          { type: 'pattern', label: 'Pattern' },
        ].map((opt) => (
          <button
            key={opt.type}
            type="button"
            className={`editor-seg-btn${background.type === opt.type ? ' is-active' : ''}`}
            aria-pressed={background.type === opt.type}
            onClick={() => handleKindChange(opt.type)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {background.type === 'solid' && (
        <div className="editor-controls-stack">
          <ColorField
            label="Background color"
            value={background.color}
            onChange={(color) => onSetBackground({ type: 'solid', color })}
          />
        </div>
      )}

      {background.type === 'gradient' && (
        <div className="editor-controls-stack">
          <SliderField
            label="Angle"
            value={background.angle}
            min={0}
            max={360}
            step={1}
            unit="°"
            onChange={(angle) => onSetBackground({ ...background, angle })}
          />

          <div className="editor-field-header">
            <span className="editor-field-label">Color stops ({background.stops.length}/5)</span>
            <button
              type="button"
              className="editor-btn-tiny"
              disabled={background.stops.length >= 5}
              onClick={() =>
                onSetBackground({
                  ...background,
                  stops: [...background.stops, { color: theme.colors.accent, at: 50 }],
                })
              }
            >
              + Add stop
            </button>
          </div>

          {background.stops.map((stop, idx) => (
            <div key={idx} className="editor-stop-card">
              <div className="editor-field-header">
                <span className="editor-field-label">Stop {idx + 1}</span>
                {background.stops.length > 2 && (
                  <button
                    type="button"
                    className="editor-reset-btn editor-danger-text"
                    onClick={() =>
                      onSetBackground({
                        ...background,
                        stops: background.stops.filter((_, i) => i !== idx),
                      })
                    }
                  >
                    Remove
                  </button>
                )}
              </div>
              <ColorField
                label={`Stop ${idx + 1} color`}
                value={stop.color}
                onChange={(color) =>
                  onSetBackground({
                    ...background,
                    stops: background.stops.map((s, i) => (i === idx ? { ...s, color } : s)),
                  })
                }
              />
              <SliderField
                label={`Stop ${idx + 1} position`}
                value={stop.at}
                min={0}
                max={100}
                step={1}
                unit="%"
                onChange={(at) =>
                  onSetBackground({
                    ...background,
                    stops: background.stops.map((s, i) => (i === idx ? { ...s, at } : s)),
                  })
                }
              />
            </div>
          ))}
        </div>
      )}

      {background.type === 'nft' && (
        <div className="editor-controls-stack">
          <p className="editor-privacy-note">
            Showing an NFT shows which wallet holds it. Anyone can look the NFT up on an explorer,
            find the wallet, and see everything else in it.
          </p>

          <div className="editor-nft-bg-grid" role="group" aria-label="Choose NFT background">
            {EDITOR_MOCK_NFT_LIST.map((nft) => {
              const active = background.id === nft.id;
              return (
                <button
                  key={nft.id}
                  type="button"
                  className={`editor-nft-bg-option${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => onSetBackground({ ...background, id: nft.id })}
                >
                  <img
                    src={getPublicMockImageUrl(EDITOR_MOCK_NFTS[nft.id].image.path, filesOrigin)}
                    alt=""
                    width="44"
                    height="44"
                    loading="lazy"
                  />
                  <span>{nft.name}</span>
                </button>
              );
            })}
          </div>

          <div className="editor-field-group">
            <span className="editor-field-label">Fit</span>
            <div className="editor-seg-row" role="group" aria-label="NFT background fit">
              {['cover', 'tile'].map((fit) => (
                <button
                  key={fit}
                  type="button"
                  className={`editor-seg-btn${background.fit === fit ? ' is-active' : ''}`}
                  aria-pressed={background.fit === fit}
                  onClick={() => onSetBackground({ ...background, fit })}
                >
                  {fit}
                </button>
              ))}
            </div>
          </div>

          <SliderField
            label="Dark scrim"
            value={Math.round(background.scrim * 100)}
            min={0}
            max={90}
            step={5}
            unit="%"
            onChange={(pct) => onSetBackground({ ...background, scrim: pct / 100 })}
          />
        </div>
      )}

      {background.type === 'pattern' && (
        <div className="editor-controls-stack">
          <div className="editor-field-header">
            <span className="editor-field-label">Recipe: waves</span>
            <button
              type="button"
              className="editor-btn-tiny"
              onClick={() =>
                onSetBackground({
                  type: 'pattern',
                  recipe: {
                    ...background.recipe,
                    seed: Math.floor(Math.random() * 999_999) + 1,
                  },
                })
              }
            >
              Randomize seed
            </button>
          </div>

          <div className="editor-field-group">
            <label htmlFor={seedId} className="editor-field-label">
              Seed
            </label>
            <input
              id={seedId}
              type="number"
              className="editor-input"
              min={0}
              max={2147483647}
              value={background.recipe.seed}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(parsed)) {
                  onSetBackground({
                    type: 'pattern',
                    recipe: { ...background.recipe, seed: parsed },
                  });
                }
              }}
            />
          </div>

          <SliderField
            label="Density"
            value={background.recipe.density}
            min={1}
            max={100}
            step={1}
            onChange={(density) =>
              onSetBackground({
                type: 'pattern',
                recipe: { ...background.recipe, density },
              })
            }
          />

          <SliderField
            label="Scale"
            value={background.recipe.scale}
            min={0.5}
            max={3}
            step={0.05}
            unit="×"
            onChange={(scale) =>
              onSetBackground({
                type: 'pattern',
                recipe: { ...background.recipe, scale },
              })
            }
          />

          <SliderField
            label="Stroke weight"
            value={background.recipe.weight}
            min={0.5}
            max={8}
            step={0.5}
            unit="px"
            onChange={(weight) =>
              onSetBackground({
                type: 'pattern',
                recipe: { ...background.recipe, weight },
              })
            }
          />

          <div className="editor-field-group">
            <span className="editor-field-label">Pattern colors (follows theme)</span>
            <div className="editor-chip-grid">
              {PATTERN_COLOR_KEYS.map((key) => {
                const selected = background.recipe.colors.includes(key);
                const disabled = selected && background.recipe.colors.length <= 1;
                return (
                  <label key={key} className="editor-checkbox-row">
                    <input
                      type="checkbox"
                      checked={selected}
                      disabled={disabled}
                      onChange={(e) => {
                        const nextColors = e.target.checked
                          ? [...background.recipe.colors, key]
                          : background.recipe.colors.filter((c) => c !== key);
                        if (nextColors.length >= 1) {
                          onSetBackground({
                            type: 'pattern',
                            recipe: { ...background.recipe, colors: nextColors },
                          });
                        }
                      }}
                    />
                    <span>{key}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export default function ThemePanel({ doc, onUpdateTheme, onSetBackground, onFixThemeContrast }) {
  const { theme, background } = doc;
  const contrastReport = checkThemeContrast(theme);
  const headingFontId = useId();
  const bodyFontId = useId();

  return (
    <div className="editor-panel-stack">
      <section aria-labelledby="editor-theme-colors-heading" className="editor-section">
        <div className="editor-section-header">
          <h2 id="editor-theme-colors-heading">Theme colors</h2>
        </div>

        {contrastReport.hasWarning && (
          <div className="editor-contrast-warning" role="alert">
            <div>
              <strong>Low text contrast</strong>
              <p>
                {!contrastReport.text.ok &&
                  `Body text ${formatContrastRatio(contrastReport.text.ratio)} `}
                {!contrastReport.muted.ok &&
                  `Muted text ${formatContrastRatio(contrastReport.muted.ratio)} `}
                (needs 4.5:1).
              </p>
            </div>
            <button
              type="button"
              className="editor-btn-small editor-btn-accent"
              onClick={() => onFixThemeContrast('both')}
            >
              Fix contrast
            </button>
          </div>
        )}

        <div className="editor-controls-stack">
          <ColorField
            label="Page"
            value={theme.colors.page}
            onChange={(page) => onUpdateTheme({ colors: { page } })}
          />
          <ColorField
            label="Surface"
            value={theme.colors.surface}
            onChange={(surface) => onUpdateTheme({ colors: { surface } })}
          />
          <ColorField
            label="Text"
            value={theme.colors.text}
            onChange={(text) => onUpdateTheme({ colors: { text } })}
          />
          <ColorField
            label="Muted text"
            value={theme.colors.muted}
            onChange={(muted) => onUpdateTheme({ colors: { muted } })}
          />
          <ColorField
            label="Accent"
            value={theme.colors.accent}
            onChange={(accent) => onUpdateTheme({ colors: { accent } })}
          />
          <ColorField
            label="Border"
            value={theme.colors.border}
            onChange={(border) => onUpdateTheme({ colors: { border } })}
          />
        </div>
      </section>

      <BackgroundPicker theme={theme} background={background} onSetBackground={onSetBackground} />

      <section aria-labelledby="editor-theme-type-heading" className="editor-section">
        <div className="editor-section-header">
          <h2 id="editor-theme-type-heading">Typography & shape</h2>
        </div>
        <div className="editor-controls-stack">
          <div className="editor-select-field">
            <label htmlFor={headingFontId} className="editor-field-label">
              Heading font
            </label>
            <select
              id={headingFontId}
              className="editor-select"
              value={theme.font.heading}
              onChange={(e) => onUpdateTheme({ font: { heading: e.target.value } })}
            >
              {CURATED_FONTS.map((font) => (
                <option key={font.id} value={font.id}>
                  {font.name} ({font.category})
                </option>
              ))}
            </select>
          </div>

          <div className="editor-select-field">
            <label htmlFor={bodyFontId} className="editor-field-label">
              Body font
            </label>
            <select
              id={bodyFontId}
              className="editor-select"
              value={theme.font.body}
              onChange={(e) => onUpdateTheme({ font: { body: e.target.value } })}
            >
              {CURATED_FONTS.map((font) => (
                <option key={font.id} value={font.id}>
                  {font.name} ({font.category})
                </option>
              ))}
            </select>
          </div>

          <SliderField
            label="Font scale"
            value={theme.font.scale}
            min={0.85}
            max={1.25}
            step={0.01}
            unit="×"
            onChange={(scale) => onUpdateTheme({ font: { scale } })}
          />

          <SliderField
            label="Block radius"
            value={theme.radius.block}
            min={0}
            max={48}
            unit="px"
            onChange={(block) => onUpdateTheme({ radius: { block } })}
          />
          <SliderField
            label="Image radius"
            value={theme.radius.image}
            min={0}
            max={48}
            unit="px"
            onChange={(image) => onUpdateTheme({ radius: { image } })}
          />
          <SliderField
            label="Button radius"
            value={theme.radius.button}
            min={0}
            max={48}
            unit="px"
            onChange={(button) => onUpdateTheme({ radius: { button } })}
          />

          <SliderField
            label="Border width"
            value={theme.border.width}
            min={0}
            max={12}
            unit="px"
            onChange={(width) => onUpdateTheme({ border: { width } })}
          />

          <div className="editor-field-group">
            <span className="editor-field-label">Border style</span>
            <div className="editor-seg-row" role="group" aria-label="Border style">
              {['solid', 'dashed', 'double', 'none'].map((style) => (
                <button
                  key={style}
                  type="button"
                  className={`editor-seg-btn${theme.border.style === style ? ' is-active' : ''}`}
                  aria-pressed={theme.border.style === style}
                  onClick={() => onUpdateTheme({ border: { style } })}
                >
                  {style}
                </button>
              ))}
            </div>
          </div>

          <SliderField
            label="Grid gap"
            value={theme.spacing.gap}
            min={0}
            max={48}
            unit="px"
            onChange={(gap) => onUpdateTheme({ spacing: { gap } })}
          />
          <SliderField
            label="Block padding"
            value={theme.spacing.padding}
            min={0}
            max={48}
            unit="px"
            onChange={(padding) => onUpdateTheme({ spacing: { padding } })}
          />

          <div className="editor-field-group">
            <span className="editor-field-label">Shadow</span>
            <div className="editor-seg-row" role="group" aria-label="Block shadow">
              {['none', 'soft', 'hard'].map((shadow) => (
                <button
                  key={shadow}
                  type="button"
                  className={`editor-seg-btn${theme.shadow === shadow ? ' is-active' : ''}`}
                  aria-pressed={theme.shadow === shadow}
                  onClick={() => onUpdateTheme({ shadow })}
                >
                  {shadow}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
