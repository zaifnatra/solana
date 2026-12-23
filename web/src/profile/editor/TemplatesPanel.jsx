import { useId, useState } from 'react';
import { STARTER_TEMPLATES } from '../templates/index.ts';
import { savedTemplateToProfileTemplate } from './storage.ts';

function TemplateSwatches({ theme }) {
  const colors = [theme.colors.page, theme.colors.surface, theme.colors.accent, theme.colors.text];
  return (
    <span className="editor-swatches" aria-hidden="true">
      {colors.map((hex, idx) => (
        <span key={idx} className="editor-swatch-dot" style={{ backgroundColor: hex }} />
      ))}
    </span>
  );
}

export default function TemplatesPanel({
  isArtist,
  savedTemplates,
  onApplyTemplate,
  onSaveTemplate,
  onDeleteTemplate,
}) {
  const [resetBlockStyles, setResetBlockStyles] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [saveFeedback, setSaveFeedback] = useState('');
  const nameInputId = useId();
  const resetCheckId = useId();

  const handleSaveSubmit = (event) => {
    event.preventDefault();
    const result = onSaveTemplate(templateName);
    if (result?.ok) {
      setTemplateName('');
      setSaveFeedback('Saved to your templates.');
    } else {
      setSaveFeedback(result?.error || 'Could not save template.');
    }
  };

  return (
    <div className="editor-panel-stack">
      <section aria-labelledby="editor-templates-heading" className="editor-section">
        <div className="editor-section-header">
          <h2 id="editor-templates-heading">Templates</h2>
        </div>
        <p className="editor-hint">
          Switching keeps all your content. Blocks not in a template move to the end.
        </p>

        <label htmlFor={resetCheckId} className="editor-checkbox-row">
          <input
            id={resetCheckId}
            type="checkbox"
            checked={resetBlockStyles}
            onChange={(e) => setResetBlockStyles(e.target.checked)}
          />
          <span>Reset block styles when applying a theme</span>
        </label>

        <div className="editor-template-list">
          {STARTER_TEMPLATES.map((tpl) => (
            <article key={tpl.id} className="editor-template-card">
              <div className="editor-template-head">
                <div>
                  <h3>
                    {tpl.name.en}
                    {tpl.artistOnly && <span className="editor-badge">Artist</span>}
                  </h3>
                  <p className="editor-template-desc">{tpl.description.en}</p>
                </div>
                <TemplateSwatches theme={tpl.theme} />
              </div>
              {tpl.artistOnly && !isArtist && (
                <p className="editor-hint">Artist slots are skipped while in Fan demo mode.</p>
              )}
              <div className="editor-template-actions">
                <button
                  type="button"
                  className="editor-btn-small"
                  onClick={() => onApplyTemplate(tpl, 'theme', resetBlockStyles)}
                  aria-label={`Apply ${tpl.name.en} theme only`}
                >
                  Theme only
                </button>
                <button
                  type="button"
                  className="editor-btn-small"
                  onClick={() => onApplyTemplate(tpl, 'layout', resetBlockStyles)}
                  aria-label={`Apply ${tpl.name.en} layout only`}
                >
                  Layout only
                </button>
                <button
                  type="button"
                  className="editor-btn-small editor-btn-accent"
                  onClick={() => onApplyTemplate(tpl, 'both', resetBlockStyles)}
                  aria-label={`Apply ${tpl.name.en} theme and layout`}
                >
                  Both
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="editor-my-templates-heading" className="editor-section">
        <div className="editor-section-header">
          <h2 id="editor-my-templates-heading">My templates</h2>
        </div>
        <form className="editor-inline-form" onSubmit={handleSaveSubmit}>
          <label htmlFor={nameInputId} className="sr-only">
            Template name
          </label>
          <input
            id={nameInputId}
            type="text"
            className="editor-input"
            value={templateName}
            onChange={(e) => {
              setTemplateName(e.target.value);
              if (saveFeedback) setSaveFeedback('');
            }}
            maxLength={48}
            data-local-input="true"
            placeholder="Name your template…"
          />
          <button type="submit" className="editor-btn-small editor-btn-accent">
            Save as my template
          </button>
        </form>
        {saveFeedback && (
          <p className="editor-hint" role="status">
            {saveFeedback}
          </p>
        )}

        {savedTemplates.length === 0 ? (
          <p className="editor-hint">
            No personal templates yet. Saved copies store theme, background, and layout only.
          </p>
        ) : (
          <div className="editor-template-list">
            {savedTemplates.map((saved) => {
              const tpl = savedTemplateToProfileTemplate(saved);
              return (
                <article key={saved.id} className="editor-template-card">
                  <div className="editor-template-head">
                    <div>
                      <h3>{saved.name}</h3>
                      <p className="editor-template-desc">
                        {saved.layout.length} {saved.layout.length === 1 ? 'block' : 'blocks'}
                      </p>
                    </div>
                    <TemplateSwatches theme={saved.theme} />
                  </div>
                  <div className="editor-template-actions">
                    <button
                      type="button"
                      className="editor-btn-small"
                      onClick={() => onApplyTemplate(tpl, 'theme', resetBlockStyles)}
                      aria-label={`Apply ${saved.name} theme only`}
                    >
                      Theme only
                    </button>
                    <button
                      type="button"
                      className="editor-btn-small"
                      onClick={() => onApplyTemplate(tpl, 'layout', resetBlockStyles)}
                      aria-label={`Apply ${saved.name} layout only`}
                    >
                      Layout only
                    </button>
                    <button
                      type="button"
                      className="editor-btn-small editor-btn-accent"
                      onClick={() => onApplyTemplate(tpl, 'both', resetBlockStyles)}
                      aria-label={`Apply ${saved.name} theme and layout`}
                    >
                      Both
                    </button>
                    <button
                      type="button"
                      className="editor-btn-small editor-danger-btn"
                      onClick={() => onDeleteTemplate(saved.id)}
                      aria-label={`Delete template ${saved.name}`}
                    >
                      Delete
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
