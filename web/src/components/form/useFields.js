import { useState } from 'react';

export function readDraft(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}

export function useFields(initial, rules) {
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState({});
  function validate(form, names = Object.keys(rules)) {
    const next = Object.fromEntries(names.map((name) => [name, rules[name](values[name] || '')]));
    setErrors(next);
    const first = names.find((name) => next[name]);
    if (first) form.elements.namedItem(first)?.focus();
    return !first;
  }
  function props(name) {
    return {
      name,
      value: values[name] || '',
      error: errors[name],
      onChange: (event) => {
        const value = event.target.value;
        setValues((old) => ({ ...old, [name]: value }));
        setErrors((old) => ({ ...old, [name]: old[name] ? rules[name](value) : '' }));
      },
    };
  }
  return {
    values,
    setValues,
    errors,
    setErrors,
    validate,
    props,
    body: () =>
      Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()])),
  };
}

export default useFields;
