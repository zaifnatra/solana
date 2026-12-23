import { useRef, useState } from 'react';
import { useTrading } from '../state/TradingContext';
import { updateProfile } from '../engine';
import { textRule } from './form/rules';
import useFields from './form/useFields';
import Field, { FormError } from './form/Field';

const profileRules = {
  display_name: textRule('your display name', 80, true),
  bio: textRule('your bio', 500),
};

export default function ProfileEditor({ profile }) {
  const { token, reload } = useTrading();
  const fields = useFields({ display_name: profile.display_name, bio: profile.bio }, profileRules);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const lock = useRef(false);
  async function save(event) {
    event.preventDefault();
    setSaved(false);
    setError('');
    if (lock.current || !fields.validate(event.currentTarget)) return;
    lock.current = true;
    setBusy(true);
    try {
      await updateProfile(token, fields.body());
      reload();
      setSaved(true);
    } catch (failure) {
      setError(failure.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="service-panel">
      <h2>Your profile</h2>
      <form
        className="service-form"
        noValidate
        onSubmit={save}
        onChange={() => {
          setSaved(false);
          setError('');
        }}
      >
        <fieldset disabled={busy}>
          <Field
            label="Display name"
            {...fields.props('display_name')}
            required
            maxLength={80}
            autoComplete="nickname"
          />
          <Field
            label="About you"
            {...fields.props('bio')}
            multiline
            maxLength={500}
            hint="A little about you. Optional."
          />
        </fieldset>
        <FormError>{error}</FormError>
        <button disabled={busy}>{busy ? 'Saving…' : 'Save profile'}</button>
      </form>
      {saved && (
        <p role="status" className="service-success">
          Profile saved.
        </p>
      )}
    </section>
  );
}
