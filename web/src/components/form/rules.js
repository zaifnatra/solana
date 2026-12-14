export function textRule(label, max, required = false) {
  return (value) => {
    if (required && !value.trim()) return `Enter ${label}.`;
    if (value.trim().length > max) return `Use ${max} characters or fewer.`;
    return '';
  };
}

export function publicUrl(value) {
  if (!value.trim()) return '';
  if (value.trim().length > 512) return 'Use a link with 512 characters or fewer.';
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password)
      return 'Use a public HTTPS link, such as https://example.com.';
    if (
      !url.hostname.includes('.') ||
      url.hostname.endsWith('.local') ||
      url.hostname.endsWith('.localhost') ||
      /^[\d.]+$/.test(url.hostname) ||
      url.hostname.includes(':')
    )
      return 'Use a public website link.';
  } catch {
    return 'Enter a full link starting with https://.';
  }
  return '';
}

export function publicImageUrl(value) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (
    trimmed.length <= 512 &&
    /^\/images\/[A-Za-z0-9_.-]+$/.test(trimmed) &&
    !trimmed.includes('..')
  ) {
    return '';
  }
  return publicUrl(value);
}
