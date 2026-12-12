// Lightweight Trade block price loader for published artist profiles.
// Budget: <= 1.5 KB gzip. Runs under `connect-src 'self'` with zero external deps.

interface MarketPricePayload {
  symbol: string;
  next_token_lamports: number;
  next_token_total_lamports: number;
}

const LAMPORTS_PER_SOL = 1_000_000_000;

export function formatLamportsAsSol(lamports: number): string {
  if (!Number.isSafeInteger(lamports) || lamports < 0) {
    return '';
  }
  const whole = Math.floor(lamports / LAMPORTS_PER_SOL);
  const rem = lamports % LAMPORTS_PER_SOL;
  const fullFrac = String(rem).padStart(9, '0');
  const trimmed = fullFrac.replace(/0+$/, '');
  const frac = trimmed.length <= 4 ? fullFrac.slice(0, 4) : trimmed.slice(0, 6);
  return `${whole}.${frac} SOL`;
}

function loadPrice(el: HTMLElement): void {
  const symbol = el.dataset.symbol;
  if (!symbol || el.dataset.loaded === '1') {
    return;
  }
  el.dataset.loaded = '1';
  const fallback = el.dataset.unavailable || 'Price unavailable';
  if (el.dataset.loading) {
    el.textContent = el.dataset.loading;
  }

  fetch(`/api/v1/markets/${encodeURIComponent(symbol)}`, {
    credentials: 'omit',
    headers: { Accept: 'application/json' },
  })
    .then((res) => (res.ok ? (res.json() as Promise<unknown>) : null))
    .then((data) => {
      const payload = data as Partial<MarketPricePayload> | null;
      const total = payload?.next_token_total_lamports;
      const formatted = typeof total === 'number' ? formatLamportsAsSol(total) : '';
      el.textContent = formatted || fallback;
    })
    .catch(() => {
      el.textContent = fallback;
    });
}

function boot(): void {
  if (typeof document === 'undefined') {
    return;
  }
  const nodes = Array.from(
    document.querySelectorAll<HTMLElement>('[data-mtl-trade-price][data-symbol]'),
  );
  if (nodes.length === 0) {
    return;
  }
  if (typeof IntersectionObserver === 'undefined') {
    nodes.forEach(loadPrice);
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const target = entry.target as HTMLElement;
          observer.unobserve(target);
          loadPrice(target);
        }
      }
    },
    { rootMargin: '120px 0px' },
  );
  nodes.forEach((el) => observer.observe(el));
}

boot();
