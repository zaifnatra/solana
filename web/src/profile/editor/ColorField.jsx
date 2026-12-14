import { useId, useState } from 'react';
import { isValidHex } from '../theme.ts';

function toColorInputValue(hex) {
  if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) {
    return hex.slice(0, 7).toLowerCase();
  }
  return '#000000';
}

export default function ColorField({ label, value, onChange, overridden = false, onReset = null }) {
  const inputId = useId();
  const [draftText, setDraftText] = useState(null);
  const shownText = draftText !== null ? draftText : value;
  const isInvalid = draftText !== null && !isValidHex(draftText.trim());

  const handlePickerChange = (event) => {
    const nextRgb = event.target.value.toLowerCase();
    // Preserve existing 8-digit alpha suffix when picking RGB via the swatch.
    const alphaSuffix = value.length === 9 ? value.slice(7, 9).toLowerCase() : '';
    setDraftText(null);
    onChange(`${nextRgb}${alphaSuffix}`);
  };

  const handleTextChange = (event) => {
    const raw = event.target.value;
    setDraftText(raw);
    const trimmed = raw.trim();
    if (isValidHex(trimmed)) {
      onChange(trimmed.toLowerCase());
    }
  };

  const handleTextBlur = () => {
    setDraftText(null);
  };

  return (
    <div className="editor-color-field">
      <div className="editor-field-header">
        <label htmlFor={inputId} className="editor-field-label">
          {label}
          {overridden && <span className="editor-override-dot" title="Overridden from theme" />}
        </label>
        {onReset && overridden && (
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
      <div className="editor-color-inputs">
        <input
          type="color"
          className="editor-color-swatch"
          value={toColorInputValue(value)}
          onChange={handlePickerChange}
          aria-label={`${label} color swatch`}
        />
        <input
          id={inputId}
          type="text"
          className={`editor-input editor-hex-input${isInvalid ? ' is-invalid' : ''}`}
          value={shownText}
          onChange={handleTextChange}
          onBlur={handleTextBlur}
          spellCheck={false}
          maxLength={9}
          data-local-input="true"
          aria-invalid={isInvalid || undefined}
          placeholder="#rrggbb"
        />
      </div>
    </div>
  );
}
