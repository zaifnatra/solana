import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTrading } from '../state/TradingContext';
import { publishRelease } from '../engine';
import { publicUrl, textRule } from './form/rules';
import { readDraft, useFields } from './form/useFields';
import Field, { FormError } from './form/Field';

const releaseRules = {
  title: textRule('a release title', 120, true),
  description: textRule('a release update', 1200, true),
  preview_url: publicUrl,
};

export default function ReleaseEditor({ artist }) {
  const { token, reload } = useTrading();
  const key = `mtl.release.pending.${token.slice(0, 16)}`;
  const [pending, setPending] = useState(() => readDraft(key));
  const fields = useFields(
    {
      title: pending?.title || '',
      description: pending?.description || '',
      preview_url: pending?.preview_url || '',
    },
    releaseRules,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const lock = useRef(false);
  async function publish(event) {
    event.preventDefault();
    setError('');
    setSaved(false);
    if (lock.current || (!pending && !fields.validate(event.currentTarget))) return;
    lock.current = true;
    setBusy(true);
    const body = pending || { ...fields.body(), idempotency_key: crypto.randomUUID() };
    try {
      sessionStorage.setItem(key, JSON.stringify(body));
      setPending(body);
      await publishRelease(token, artist.symbol, body);
      sessionStorage.removeItem(key);
      setPending(null);
      fields.setValues({ title: '', description: '', preview_url: '' });
      fields.setErrors({});
      setSaved(true);
      reload();
    } catch (failure) {
      if (failure.status && failure.status < 500) {
        sessionStorage.removeItem(key);
        setPending(null);
      }
      setError(
        failure.status
          ? failure.message
          : 'Publication status is unknown. Check the result to retrieve the same release.',
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="service-panel">
      <h2>Share a release</h2>
      <p className="service-muted">Publish to your artist page and your followers’ feeds.</p>
      <Link to={`/artists/${encodeURIComponent(artist.symbol)}`}>View {artist.name} →</Link>
      <form
        className="service-form"
        noValidate
        onSubmit={publish}
        onChange={() => {
          setError('');
          setSaved(false);
        }}
      >
        <fieldset disabled={busy || Boolean(pending)}>
          <Field label="Release title" {...fields.props('title')} required maxLength={120} />
          <Field
            label="Release update"
            {...fields.props('description')}
            required
            maxLength={1200}
            multiline
          />
          <Field
            label="Audio preview URL (optional)"
            {...fields.props('preview_url')}
            type="url"
            maxLength={512}
            placeholder="https://…/preview.mp3"
            autoCapitalize="none"
            hint="Use an HTTPS audio file you have permission to share."
          />
        </fieldset>
        {pending && (
          <p className="service-muted" role="status">
            This release is waiting for confirmation. Check its result before editing or publishing
            again.
          </p>
        )}
        <FormError>{error}</FormError>
        <button disabled={busy}>
          {busy ? 'Publishing…' : pending ? 'Check release result' : 'Publish release'}
        </button>
      </form>
      {saved && (
        <p role="status" className="service-success">
          Release published.
        </p>
      )}
    </section>
  );
}
