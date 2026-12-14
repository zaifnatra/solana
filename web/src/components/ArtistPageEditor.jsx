import { useId, useRef, useState } from 'react';
import { updateArtist } from '../engine';
import { useTrading } from '../state/TradingContext';
import { publicImageUrl, publicUrl, textRule } from './form/rules';
import useFields from './form/useFields';
import Field, { FormError } from './form/Field';

const artistFields = [
  ['name', 'Artist name', 80],
  ['genre', 'Genre', 40],
  ['description', 'Short description', 300],
  ['bio', 'Biography', 1500],
  ['image_url', 'Artist image URL', 512],
  ['website_url', 'Website URL', 512],
  ['music_url', 'Music URL', 512],
];

const artistRules = {
  name: textRule('your artist name', 80, true),
  genre: textRule('your genre', 40, true),
  description: textRule('a short description of your sound', 300, true),
  bio: textRule('your biography', 1500),
  image_url: publicImageUrl,
  website_url: publicUrl,
  music_url: publicUrl,
};

export default function ArtistPageEditor({ artist, releases, onSaved, onCancel }) {
  const { token } = useTrading();
  const prefix = useId();
  const fields = useFields(
    Object.fromEntries(artistFields.map(([key]) => [key, artist[key] || ''])),
    artistRules,
  );
  const [featured, setFeatured] = useState(artist.featured_release_id || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  async function save(event) {
    event.preventDefault();
    if (lock.current) return;
    setError('');
    if (!fields.validate(event.currentTarget)) return;
    lock.current = true;
    setBusy(true);
    try {
      await updateArtist(token, artist.symbol, {
        ...fields.body(),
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
      <form
        className="service-form artist-edit-form"
        noValidate
        onSubmit={save}
        onChange={() => setError('')}
      >
        <fieldset disabled={busy}>
          {artistFields.map(([key, label, max]) => (
            <Field
              key={key}
              label={label}
              {...fields.props(key)}
              maxLength={max}
              required={['name', 'genre', 'description'].includes(key)}
              multiline={['bio', 'description'].includes(key)}
              type={['website_url', 'music_url'].includes(key) ? 'url' : undefined}
              autoCapitalize={
                ['image_url', 'website_url', 'music_url'].includes(key) ? 'none' : undefined
              }
            />
          ))}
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
        <FormError>{error}</FormError>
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
