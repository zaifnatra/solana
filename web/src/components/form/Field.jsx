import { useId } from 'react';
import './Field.css';

export default function Field({ label, hint, error, multiline = false, ...input }) {
  const id = useId();
  const Control = multiline ? 'textarea' : 'input';
  return (
    <div className="profile-field">
      <label htmlFor={id}>{label}</label>
      <Control
        {...input}
        id={id}
        aria-invalid={Boolean(error)}
        aria-describedby={
          [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined
        }
      />
      {hint && (
        <small id={`${id}-hint`} className="field-hint">
          {hint}
        </small>
      )}
      {error && (
        <span id={`${id}-error`} className="service-error field-error" aria-live="polite">
          {error}
        </span>
      )}
    </div>
  );
}

export function FormError({ children }) {
  return children ? (
    <p role="alert" className="service-error">
      {children}
    </p>
  ) : null;
}
