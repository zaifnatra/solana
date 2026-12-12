import { useId, useRef, useState } from 'react';
import { updateArtist } from '../engine';
import { useTrading } from '../state/TradingContext';

const fields = [
  ['name', 'Artist name', 80],
  ['genre', 'Genre', 40],
  ['description', 'Short description', 300],
  ['bio', 'Biography', 1500],
  ['image_url', 'Artist image URL', 512],
  ['website_url', 'Website URL', 512],
  ['music_url', 'Music URL', 512],
];

export default function ArtistPageEditor({ artist, releases, onSaved, onCancel }) {
  const { token } = useTrading();
  const prefix = useId();
  const [values, setValues] = useState(() =>
    Object.fromEntries(fields.map(([key]) => [key, artist[key] || ''])),
  );
  const [featured, setFeatured] = useState(artist.featured_release_id || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  async function save(event) {
    event.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await updateArtist(token, artist.symbol, {
        ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()])),
        featured_release_id: featured || null,
      });
      onSaved();
    } catch (failure) {
      setError(failure.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="service-panel" aria-labelledby={`${prefix}-heading`}>
      <h2 id={`${prefix}-heading`}>Edit artist page</h2>
      <p className="service-muted">
        Update your story and choose a release to welcome new listeners. Your token symbol stays{' '}
        {artist.symbol}.
      </p>
      <form className="service-form artist-edit-form" onSubmit={save}>
        <fieldset disabled={busy}>
          {fields.map(([key, label, max]) => {
            const Control = ['bio', 'description'].includes(key) ? 'textarea' : 'input';
            return (
              <div className="profile-field" key={key}>
                <label htmlFor={`${prefix}-${key}`}>{label}</label>
                <Control
                  id={`${prefix}-${key}`}
                  name={key}
                  value={values[key]}
                  maxLength={max}
                  required={['name', 'genre', 'description'].includes(key)}
                  onChange={(event) =>
                    setValues((current) => ({ ...current, [key]: event.target.value }))
                  }
                />
              </div>
            );
          })}
          <p className="service-muted">
            Use public HTTPS links. Images can also use a filename under /images/. Leave the image
            blank to use the default.
          </p>
          <label htmlFor={`${prefix}-featured`}>Featured release</label>
          <select
            id={`${prefix}-featured`}
            value={featured}
            onChange={(event) => setFeatured(event.target.value)}
          >
            <option value="">No featured release</option>
            {releases.map((release) => (
              <option key={release.id} value={release.id}>
                {release.title}
              </option>
            ))}
          </select>
          {!releases.length && (
            <p className="service-muted">
              Publish a release from Me, then return here to feature it.
            </p>
          )}
        </fieldset>
        {error && (
          <p role="alert" className="service-error">
            {error}
          </p>
        )}
        <div className="artist-edit-actions">
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button disabled={busy}>{busy ? 'Saving…' : 'Save artist page'}</button>
        </div>
      </form>
    </section>
  );
}
