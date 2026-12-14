import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTrading } from '../state/TradingContext';
import { registerArtist } from '../engine';
import { publicUrl, textRule } from './form/rules';
import { readDraft, useFields } from './form/useFields';
import Field, { FormError } from './form/Field';

const creatorRules = {
  name: textRule('your artist name', 80, true),
  symbol: (value) =>
    /^[A-Z][A-Z0-9]{2,11}$/i.test(value.trim())
      ? ''
      : 'Use 3–12 letters or numbers, starting with a letter.',
  genre: textRule('your genre', 40, true),
  description: textRule('a short description of your sound', 300, true),
  bio: textRule('your biography', 1500),
  website_url: publicUrl,
  music_url: publicUrl,
};
const creatorSteps = ['Artist identity', 'Story & links', 'Review'];
const creatorFields = [
  ['name', 'symbol', 'genre'],
  ['description', 'bio', 'website_url', 'music_url'],
];

export default function CreatorRegistration() {
  const { token, reload } = useTrading();
  const pendingKey = `mtl.creator.pending.${token.slice(0, 16)}`;
  const [pending, setPending] = useState(() => readDraft(pendingKey));
  const fields = useFields(
    pending || {
      name: '',
      symbol: '',
      genre: '',
      description: '',
      bio: '',
      website_url: '',
      music_url: '',
    },
    creatorRules,
  );
  const [expanded, setExpanded] = useState(Boolean(pending));
  const [step, setStep] = useState(pending ? 2 : 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState(null);
  const heading = useRef(null);
  const lock = useRef(false);
  function goTo(next) {
    setError('');
    setStep(next);
    requestAnimationFrame(() => heading.current?.focus());
  }
  async function register(event) {
    event.preventDefault();
    if (lock.current) return;
    setError('');
    if (step < 2) {
      if (fields.validate(event.currentTarget, creatorFields[step])) goTo(step + 1);
      return;
    }
    const body = pending || { ...fields.body(), symbol: fields.values.symbol.trim().toUpperCase() };
    lock.current = true;
    setBusy(true);
    try {
      sessionStorage.setItem(pendingKey, JSON.stringify(body));
      setPending(body);
      const result = await registerArtist(token, body);
      sessionStorage.removeItem(pendingKey);
      setPending(null);
      setCreated(result.artist);
      reload();
    } catch (failure) {
      if (failure.status && failure.status < 500) {
        sessionStorage.removeItem(pendingKey);
        setPending(null);
      }
      setError(
        failure.status
          ? failure.message
          : 'We could not confirm whether your profile was created. Check its result to safely continue.',
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  if (created)
    return (
      <section className="service-panel" role="status">
        <h2>Your artist profile is ready.</h2>
        <p className="service-muted">Share your first release with your listeners.</p>
        <Link to={`/artists/${encodeURIComponent(created.symbol)}`}>View {created.name} →</Link>
      </section>
    );
  return (
    <section className="service-panel">
      <h2>Make space for your sound.</h2>
      <p className="service-muted">
        Introduce yourself, share your sound, and open your paper artist market. No real money
        moves.
      </p>
      {!expanded ? (
        <button
          className="creator-action"
          onClick={() => {
            setExpanded(true);
            requestAnimationFrame(() => heading.current?.focus());
          }}
        >
          Create artist profile
        </button>
      ) : (
        <>
          <ol className="creator-steps" aria-label="Artist profile setup">
            {creatorSteps.map((label, index) => (
              <li key={label} aria-current={index === step ? 'step' : undefined}>
                <span aria-hidden="true">{index + 1}</span>
                <span>{label}</span>
              </li>
            ))}
          </ol>
          <h3 ref={heading} tabIndex={-1} className="creator-step-heading">
            {creatorSteps[step]}
          </h3>
          <p className="service-muted creator-step-copy">
            {
              [
                'Choose how listeners will find you. All three fields are required.',
                'Describe your sound. Your biography and links are optional.',
                'Take a final look. Your token symbol is permanent once your market is created.',
              ][step]
            }
          </p>
          <form
            className="service-form"
            noValidate
            onSubmit={register}
            onChange={() => setError('')}
          >
            {step === 0 && (
              <fieldset disabled={busy}>
                <Field
                  label="Artist name"
                  {...fields.props('name')}
                  required
                  maxLength={80}
                  autoComplete="organization"
                />
                <Field
                  label="Token symbol"
                  {...fields.props('symbol')}
                  required
                  maxLength={12}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="YOURNAME"
                  hint="3–12 letters or numbers, starting with a letter. Saved in uppercase."
                />
                <Field
                  label="Genre"
                  {...fields.props('genre')}
                  required
                  maxLength={40}
                  placeholder="Jazz, house, hip-hop…"
                />
              </fieldset>
            )}
            {step === 1 && (
              <fieldset disabled={busy}>
                <Field
                  label="Short description"
                  {...fields.props('description')}
                  required
                  maxLength={300}
                  multiline
                  hint="The introduction listeners see on your artist card."
                />
                <Field
                  label="Artist biography (optional)"
                  {...fields.props('bio')}
                  multiline
                  maxLength={1500}
                />
                <Field
                  label="Artist website (optional)"
                  {...fields.props('website_url')}
                  type="url"
                  maxLength={512}
                  placeholder="https://…"
                  autoCapitalize="none"
                />
                <Field
                  label="Music link (optional)"
                  {...fields.props('music_url')}
                  type="url"
                  maxLength={512}
                  placeholder="https://…"
                  autoCapitalize="none"
                />
              </fieldset>
            )}
            {step === 2 && (
              <div className="creator-review">
                <div className="creator-review-heading">
                  <div>
                    <h3>{fields.values.name.trim()}</h3>
                    <span className="creator-symbol">
                      {fields.values.symbol.trim().toUpperCase()} · {fields.values.genre.trim()}
                    </span>
                  </div>
                  {!pending && (
                    <button
                      type="button"
                      onClick={() => goTo(0)}
                      disabled={busy}
                      aria-label="Edit artist identity"
                    >
                      Edit
                    </button>
                  )}
                </div>
                <p>{fields.values.description.trim()}</p>
                {fields.values.bio.trim() && (
                  <p className="service-muted">{fields.values.bio.trim()}</p>
                )}
                {(fields.values.website_url || fields.values.music_url) && (
                  <dl className="creator-review-links">
                    {fields.values.website_url && (
                      <>
                        <dt>Website</dt>
                        <dd>{fields.values.website_url.trim()}</dd>
                      </>
                    )}
                    {fields.values.music_url && (
                      <>
                        <dt>Music</dt>
                        <dd>{fields.values.music_url.trim()}</dd>
                      </>
                    )}
                  </dl>
                )}
                {!pending && (
                  <button type="button" onClick={() => goTo(1)} disabled={busy}>
                    Edit story & links
                  </button>
                )}
              </div>
            )}
            {pending && (
              <p className="service-muted" role="status">
                Your submission is saved in this tab. Check its result before making any changes.
              </p>
            )}
            <FormError>{error}</FormError>
            <div className="creator-form-actions">
              {step > 0 && !pending && (
                <button type="button" disabled={busy} onClick={() => goTo(step - 1)}>
                  Back
                </button>
              )}
              <button className={step === 2 ? 'creator-action' : ''} disabled={busy}>
                {busy
                  ? 'Creating…'
                  : step === 0
                    ? 'Continue to story'
                    : step === 1
                      ? 'Review artist profile'
                      : pending
                        ? 'Check artist profile'
                        : 'Create paper artist market'}
              </button>
            </div>
            {step === 2 && (
              <p className="service-muted">
                This creates a public artist profile and a practice market. It does not launch an
                on-chain token.
              </p>
            )}
          </form>
        </>
      )}
    </section>
  );
}
