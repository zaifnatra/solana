import { SAMPLE_SNAPSHOTS, type Block, type Media, type Snapshot } from './sample.ts';

export interface Env {
  FILES_ORIGIN?: string;
}

const RENDERER_VERSION = 'phase0-proto-1';
const PRICE_SCRIPT_PATH = '/js/price-phase0.js';

const FONT_FAMILIES: Record<string, { label: string; weights: number[]; fallback: string }> = {
  inter: { label: 'Inter', weights: [400, 700], fallback: 'sans-serif' },
  'space-grotesk': { label: 'Space Grotesk', weights: [400, 700], fallback: 'sans-serif' },
  'dm-sans': { label: 'DM Sans', weights: [400, 700], fallback: 'sans-serif' },
  syne: { label: 'Syne', weights: [400, 700], fallback: 'sans-serif' },
};

const MONTHS_EN = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatMonth(ym: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!match) return escapeHtml(ym);
  const year = match[1];
  const monthIdx = Number(match[2]) - 1;
  if (monthIdx < 0 || monthIdx > 11) return escapeHtml(ym);
  return `${MONTHS_EN[monthIdx]} ${year}`;
}

function formatBio(text: string): string {
  const paragraphs = text.split(/\n{2,}/);
  return paragraphs
    .map((p) => {
      let safe = escapeHtml(p);
      safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      safe = safe.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
      safe = safe.replace(/\n/g, '<br>');
      return `<p>${safe}</p>`;
    })
    .join('');
}

function renderMediaImg(
  media: Media,
  filesOrigin: string,
  alt: string,
  sizes: string,
  eager: boolean,
  className: string,
): string {
  const widths = media.widths.length > 0 ? media.widths : [400];
  const defaultWidth = widths.includes(800) ? 800 : widths[0];
  const src = `${filesOrigin}/${media.path}/${defaultWidth}.webp`;
  const srcset = widths.map((w) => `${filesOrigin}/${media.path}/${w}.webp ${w}w`).join(', ');
  const loading = eager ? 'eager' : 'lazy';
  return `<img class="${className}" src="${escapeHtml(src)}" srcset="${escapeHtml(srcset)}" sizes="${escapeHtml(sizes)}" width="${media.w}" height="${media.h}" loading="${loading}" decoding="async" alt="${escapeHtml(alt)}">`;
}

function sanitizeId(id: string): string {
  return `b-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function buildFontFaces(usedFonts: Set<string>, filesOrigin: string): string {
  const rules: string[] = [];
  for (const id of usedFonts) {
    const meta = FONT_FAMILIES[id];
    if (!meta) continue;
    for (const weight of meta.weights) {
      rules.push(
        `@font-face{font-family:'${meta.label}';src:url('${filesOrigin}/fonts/${id}-${weight}.woff2') format('woff2');font-weight:${weight};font-style:normal;font-display:swap}`,
      );
    }
  }
  return rules.join('\n');
}

function fontStack(id: string): string {
  const meta = FONT_FAMILIES[id];
  if (!meta) return 'system-ui,sans-serif';
  return `'${meta.label}',${meta.fallback}`;
}

function buildCss(snapshot: Snapshot, filesOrigin: string): string {
  const { theme, background, blocks } = snapshot.doc;
  const usedFonts = new Set<string>([theme.font.heading, theme.font.body]);
  for (const b of blocks) {
    if (b.style?.headingFont) usedFonts.add(b.style.headingFont);
    if (b.style?.bodyFont) usedFonts.add(b.style.bodyFont);
  }

  let bgRule = `background-color:${theme.colors.page}`;
  if (background.type === 'solid') {
    bgRule = `background-color:${background.color}`;
  } else if (background.type === 'gradient') {
    const stops = background.stops.map((s) => `${s.color} ${s.at}%`).join(',');
    bgRule = `background-color:${theme.colors.page};background-image:linear-gradient(${background.angle}deg,${stops})`;
  } else if (background.type === 'pattern') {
    const r = background.recipe;
    const query = `seed=${r.seed}&density=${r.density}&scale=${r.scale}&weight=${r.weight}`;
    bgRule = `background-color:${theme.colors.page};background-image:url('/pattern/waves.svg?${query}');background-size:640px 640px`;
  }

  const shadowValue =
    theme.shadow === 'hard'
      ? '4px 4px 0 rgba(0,0,0,.55)'
      : theme.shadow === 'soft'
        ? '0 10px 30px rgba(0,0,0,.32)'
        : 'none';

  const overrideRules = blocks
    .filter((b) => b.style && Object.keys(b.style).length > 0)
    .map((b) => {
      const s = b.style!;
      const decls: string[] = [];
      if (s.surface) decls.push(`--surface:${s.surface}`);
      if (s.text) decls.push(`--text:${s.text}`);
      if (s.accent) decls.push(`--accent:${s.accent}`);
      if (s.border) decls.push(`--border:${s.border}`);
      if (typeof s.radius === 'number') decls.push(`--r-block:${s.radius}px`);
      if (typeof s.borderWidth === 'number') decls.push(`--bw:${s.borderWidth}px`);
      if (s.headingFont) decls.push(`--f-head:${fontStack(s.headingFont)}`);
      if (s.bodyFont) decls.push(`--f-body:${fontStack(s.bodyFont)}`);
      if (s.align) decls.push(`text-align:${s.align}`);
      return `#${sanitizeId(b.id)}{${decls.join(';')}}`;
    })
    .join('\n');

  return [
    buildFontFaces(usedFonts, filesOrigin),
    `*{box-sizing:border-box}`,
    `html,body{margin:0;padding:0;min-height:100%;${bgRule};color:${theme.colors.text};font-family:${fontStack(theme.font.body)};font-size:${Math.round(16 * theme.font.scale)}px;line-height:1.5}`,
    `.mtl-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 18px;background:#0a0a0f;color:#e8e6f0;border-bottom:1px solid #242230;font:500 13px/1.2 system-ui,-apple-system,sans-serif}`,
    `.mtl-bar a{color:#e8e6f0;text-decoration:none}`,
    `.mtl-bar a:hover{text-decoration:underline}`,
    `.mtl-bar-actions{display:flex;gap:14px;align-items:center}`,
    `.mtl-bar-cta{padding:6px 12px;border-radius:999px;background:#ffffff;color:#0a0a0f;font-weight:600}`,
    `main.page{--surface:${theme.colors.surface};--text:${theme.colors.text};--muted:${theme.colors.muted};--accent:${theme.colors.accent};--border:${theme.colors.border};--r-block:${theme.radius.block}px;--r-img:${theme.radius.image}px;--r-btn:${theme.radius.button}px;--bw:${theme.border.width}px;--bs:${theme.border.style};--gap:${theme.spacing.gap}px;--pad:${theme.spacing.padding}px;--shadow:${shadowValue};--f-head:${fontStack(theme.font.heading)};--f-body:${fontStack(theme.font.body)};container-type:inline-size;max-width:1200px;margin:0 auto;padding:24px 16px 48px}`,
    `.grid{display:grid;gap:var(--gap);grid-auto-flow:row;grid-template-columns:repeat(4,1fr);grid-auto-rows:minmax(calc((100cqi - 3 * var(--gap)) / 4),auto)}`,
    `.block{background:var(--surface);color:var(--text);border:var(--bw) var(--bs) var(--border);border-radius:var(--r-block);padding:var(--pad);box-shadow:var(--shadow);font-family:var(--f-body);display:flex;flex-direction:column;gap:12px;min-width:0}`,
    `.block.below{content-visibility:auto;contain-intrinsic-size:280px}`,
    `.block h1,.block h2,.block h3{font-family:var(--f-head);margin:0;line-height:1.15}`,
    `.block p{margin:0}`,
    `.muted{color:var(--muted);font-size:.9em}`,
    `.w2{grid-column:span 2}.w4{grid-column:span 4}.h2{grid-row:span 2}`,
    `.id-wrap{display:flex;align-items:center;gap:16px}`,
    `.avatar{width:76px;height:76px;object-fit:cover;flex:none;background:#221c30}`,
    `.avatar.circle{border-radius:999px}.avatar.square{border-radius:4px}.avatar.theme{border-radius:var(--r-img)}`,
    `.artist-link{display:inline-block;margin-top:6px;color:var(--accent);font-weight:600;text-decoration:none}`,
    `.nft-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px}`,
    `.nft-row{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}`,
    `.nft-card{margin:0;display:flex;flex-direction:column;gap:6px}`,
    `.nft-card a{display:block;text-decoration:none;color:inherit}`,
    `.nft-img{width:100%;height:auto;max-height:260px;object-fit:contain;border-radius:var(--r-img);background:rgba(0,0,0,.22);display:block}`,
    `.nft-cap{font-size:.82em;color:var(--muted)}`,
    `.token-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}`,
    `.token-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:8px;border-bottom:1px solid var(--border)}`,
    `.token-item:last-child{border-bottom:0;padding-bottom:0}`,
    `.token-left{display:flex;align-items:center;gap:10px;min-width:0}`,
    `.token-ava{width:34px;height:34px;border-radius:999px;object-fit:cover;flex:none}`,
    `.token-amt{font-weight:700;color:var(--accent);white-space:nowrap}`,
    `.links-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}`,
    `.link-item a{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 14px;border-radius:var(--r-btn);border:1px solid var(--border);color:var(--text);text-decoration:none}`,
    `.link-item a:hover{border-color:var(--accent)}`,
    `.trade-box{background:#11141d;color:#f5f7fb;border-radius:calc(var(--r-block) - 4px);padding:14px;display:flex;flex-direction:column;gap:12px}`,
    `.trade-price{font-size:1.25rem;font-weight:700;color:#ffffff}`,
    `.trade-actions{display:flex;gap:10px;flex-wrap:wrap}`,
    `.trade-btn{padding:10px 18px;border-radius:var(--r-btn);font-weight:700;text-decoration:none;text-align:center;flex:1}`,
    `.trade-buy{background:#f5b700;color:#11141d}`,
    `.trade-sell{background:#263046;color:#ffffff}`,
    `.supporters-list{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}`,
    `.supporter-item{padding:8px 10px;border-radius:10px;border:1px solid var(--border);display:flex;flex-direction:column;gap:2px}`,
    `@media (max-width:899px){.grid{grid-template-columns:repeat(2,1fr);grid-auto-rows:minmax(calc((100cqi - var(--gap)) / 2),auto)}.w4{grid-column:span 2}.nft-row{grid-template-columns:repeat(2,1fr)}}`,
    `@media (max-width:599px){.grid{grid-template-columns:1fr;grid-auto-rows:auto}.block{grid-column:1 / -1;grid-row:auto}.supporters-list{grid-template-columns:1fr}}`,
    overrideRules,
  ]
    .filter(Boolean)
    .join('\n');
}

function renderBlock(block: Block, index: number, snapshot: Snapshot, filesOrigin: string): string {
  const classes = ['block'];
  if (block.size.w === 2) classes.push('w2');
  if (block.size.w === 4) classes.push('w4');
  if (block.size.h === 2) classes.push('h2');
  if (index >= 3) classes.push('below');
  const eager = index < 3;

  let inner = '';
  switch (block.type) {
    case 'identity': {
      const avatar = snapshot.identity.avatar
        ? renderMediaImg(
            snapshot.identity.avatar,
            filesOrigin,
            snapshot.identity.displayName,
            '76px',
            true,
            `avatar ${block.avatarShape}`,
          )
        : '';
      const handle = block.showUsername
        ? `<div class="muted">@${escapeHtml(snapshot.username)}</div>`
        : '';
      const artistLink = snapshot.identity.artistSymbol
        ? `<a class="artist-link" href="/artists/${encodeURIComponent(snapshot.identity.artistSymbol)}">View artist page</a>`
        : '';
      inner = `<div class="id-wrap">${avatar}<div><h1>${escapeHtml(snapshot.identity.displayName)}</h1>${handle}${artistLink}</div></div>`;
      break;
    }
    case 'bio': {
      inner = `<div>${formatBio(block.text)}</div>`;
      break;
    }
    case 'nfts': {
      const heading = block.title ? `<h2>${escapeHtml(block.title)}</h2>` : '';
      const listClass = block.view === 'row' ? 'nft-row' : 'nft-grid';
      const cards = block.items
        .map((item, idx) => {
          const nft = snapshot.nfts[item.id];
          if (!nft) return '';
          const img = renderMediaImg(
            nft.image,
            filesOrigin,
            nft.name,
            '(max-width: 599px) 92vw, 260px',
            eager && idx < 4,
            'nft-img',
          );
          const capText = item.caption ? `${nft.name} — ${item.caption}` : nft.name;
          return `<figure class="nft-card"><a href="${escapeHtml(nft.link)}" rel="noopener nofollow ugc">${img}</a><figcaption class="nft-cap">${escapeHtml(capText)}</figcaption></figure>`;
        })
        .join('');
      inner = `${heading}<div class="${listClass}">${cards}</div>`;
      break;
    }
    case 'tokens': {
      const heading = block.title ? `<h2>${escapeHtml(block.title)}</h2>` : '';
      const rows = block.items
        .filter((t) => !t.hidden)
        .map((item) => {
          const tok = snapshot.tokens[item.market.symbol];
          if (!tok) return '';
          const ava = tok.avatar
            ? renderMediaImg(tok.avatar, filesOrigin, tok.name, '34px', eager, 'token-ava')
            : '';
          const amt =
            !item.hideAmount && typeof tok.amount === 'number'
              ? `<span class="token-amt">${tok.amount}</span>`
              : '';
          return `<li class="token-item"><div class="token-left">${ava}<div><strong>${escapeHtml(tok.name)}</strong><div class="muted">Supporter since ${formatMonth(tok.since)}</div></div></div>${amt}</li>`;
        })
        .join('');
      inner = `${heading}<ul class="token-list">${rows}</ul>`;
      break;
    }
    case 'links': {
      const rows = block.items
        .filter((l) => l.url.startsWith('https://'))
        .slice(0, 12)
        .map(
          (l) =>
            `<li class="link-item"><a href="${escapeHtml(l.url)}" rel="noopener nofollow ugc"><span>${escapeHtml(l.label)}</span><span class="muted">${escapeHtml(domainOf(l.url))}</span></a></li>`,
        )
        .join('');
      inner = `<ul class="links-list">${rows}</ul>`;
      break;
    }
    case 'trade': {
      const symbol = snapshot.identity.artistSymbol ?? 'DEMO';
      inner = `<div class="trade-box" data-mtl-trade="${escapeHtml(symbol)}"><h2>${escapeHtml(symbol)} token</h2><div class="trade-price" data-mtl-price>Loading live price...</div><div class="trade-actions"><a class="trade-btn trade-buy" href="/artists/${encodeURIComponent(symbol)}?trade=buy">Buy</a><a class="trade-btn trade-sell" href="/artists/${encodeURIComponent(symbol)}?trade=sell">Sell</a></div></div>`;
      break;
    }
    case 'supporters': {
      const list = (snapshot.supporters ?? []).slice(0, block.limit);
      const rows = list
        .map(
          (s) =>
            `<li class="supporter-item"><strong>${escapeHtml(s.displayName)}</strong><span class="muted">@${escapeHtml(s.username)} · ${formatMonth(s.since)}</span></li>`,
        )
        .join('');
      inner = `<h2>Supporters</h2><ul class="supporters-list">${rows}</ul>`;
      break;
    }
  }

  return `<section class="${classes.join(' ')}" id="${sanitizeId(block.id)}">${inner}</section>`;
}

async function sha256Base64(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let binary = '';
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary);
}

function renderWavesSvg(params: URLSearchParams): string {
  const seed = Number(params.get('seed') ?? 42) || 42;
  const density = Math.min(24, Math.max(4, Number(params.get('density') ?? 12) || 12));
  const weight = Math.min(6, Math.max(1, Number(params.get('weight') ?? 2) || 2));
  const width = 640;
  const height = 640;

  let state = (seed >>> 0) || 1;
  const nextRand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };

  const paths: string[] = [];
  for (let i = 0; i < density; i += 1) {
    const yBase = Math.round(((i + 0.5) / density) * height);
    const amp = 14 + Math.round(nextRand() * 28);
    const phase = nextRand() * Math.PI * 2;
    const stroke = i % 2 === 0 ? '#ff7a59' : '#322b44';
    const opacity = (0.12 + nextRand() * 0.16).toFixed(2);
    const pts: string[] = [];
    for (let x = 0; x <= width; x += 40) {
      const y = (yBase + Math.sin((x / width) * Math.PI * 2 + phase) * amp).toFixed(1);
      pts.push(x === 0 ? `M0 ${y}` : `L${x} ${y}`);
    }
    paths.push(
      `<path d="${pts.join(' ')}" fill="none" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${weight}"/>`,
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${paths.join('')}</svg>`;
}

async function renderProfileResponse(
  snapshot: Snapshot,
  filesOrigin: string,
  request: Request,
): Promise<Response> {
  const start = performance.now();
  const etag = `"${snapshot.etag}-${RENDERER_VERSION}"`;

  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'public, max-age=0, must-revalidate',
        'X-MTL-Renderer': RENDERER_VERSION,
      },
    });
  }

  const css = buildCss(snapshot, filesOrigin);
  const styleHash = await sha256Base64(css);
  const hasTrade = snapshot.doc.blocks.some((b) => b.type === 'trade');
  const blocksHtml = snapshot.doc.blocks
    .map((block, index) => renderBlock(block, index, snapshot, filesOrigin))
    .join('\n');

  const scriptTag = hasTrade
    ? `<script src="${escapeHtml(filesOrigin)}${PRICE_SCRIPT_PATH}" defer></script>`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(snapshot.identity.displayName)} (@${escapeHtml(snapshot.username)}) · MTL Minted</title>
<meta property="og:title" content="${escapeHtml(snapshot.identity.displayName)} (@${escapeHtml(snapshot.username)})">
<meta property="og:description" content="${escapeHtml(snapshot.og.description)}">
<meta property="og:image" content="${escapeHtml(snapshot.og.image)}">
<meta name="twitter:card" content="summary_large_image">
<style>${css}</style>
</head>
<body>
<header class="mtl-bar">
  <a href="/">MTL Minted</a>
  <nav class="mtl-bar-actions">
    <a href="/report?u=${encodeURIComponent(snapshot.username)}">Report</a>
    <a class="mtl-bar-cta" href="/edit">Make your own</a>
  </nav>
</header>
<main class="page">
  <div class="grid">
${blocksHtml}
  </div>
</main>
${scriptTag}
</body>
</html>`;

  const cspParts = [
    "default-src 'none'",
    `style-src 'sha256-${styleHash}'`,
    `img-src 'self' ${filesOrigin}`,
    `font-src ${filesOrigin}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ];
  if (hasTrade) {
    cspParts.push(`script-src ${filesOrigin}${PRICE_SCRIPT_PATH}`);
    cspParts.push("connect-src 'self'");
  }

  const elapsedMs = performance.now() - start;
  console.log(`[phase0-worker] /u/${snapshot.username} render=${elapsedMs.toFixed(3)}ms bytes=${html.length}`);

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=0, must-revalidate',
      ETag: etag,
      'Content-Security-Policy': cspParts.join('; '),
      'X-MTL-Renderer': RENDERER_VERSION,
      'Server-Timing': `render;dur=${elapsedMs.toFixed(3)}`,
    },
  });
}

async function render404Response(filesOrigin: string): Promise<Response> {
  const css = `*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0c14;color:#f5f2eb;font:16px/1.5 system-ui,-apple-system,sans-serif;padding:24px}main{max-width:420px;text-align:center}a{color:#ff7a59}`;
  const styleHash = await sha256Base64(css);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Profile not found · MTL Minted</title>
<style>${css}</style>
</head>
<body>
<main>
  <h1>Profile not found</h1>
  <p>This profile does not exist or is private.</p>
  <p><a href="/">Back to MTL Minted</a></p>
</main>
</body>
</html>`;

  return new Response(html, {
    status: 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=0, must-revalidate',
      'Content-Security-Policy': [
        "default-src 'none'",
        `style-src 'sha256-${styleHash}'`,
        `img-src 'self' ${filesOrigin}`,
        `font-src ${filesOrigin}`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
      'X-MTL-Renderer': RENDERER_VERSION,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const filesOrigin = env.FILES_ORIGIN ?? 'https://files.mtlminted.example';

    if (url.pathname === '/pattern/waves.svg') {
      const start = performance.now();
      const svg = renderWavesSvg(url.searchParams);
      const elapsedMs = performance.now() - start;
      console.log(`[phase0-worker] /pattern/waves.svg render=${elapsedMs.toFixed(3)}ms bytes=${svg.length}`);
      return new Response(svg, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-MTL-Renderer': RENDERER_VERSION,
          'Server-Timing': `render;dur=${elapsedMs.toFixed(3)}`,
        },
      });
    }

    if (url.pathname.startsWith('/u/')) {
      const username = decodeURIComponent(url.pathname.slice(3)).replace(/\/+$/, '').toLowerCase();
      const snapshot = SAMPLE_SNAPSHOTS[username];
      if (snapshot) {
        return renderProfileResponse(snapshot, filesOrigin, request);
      }
      return render404Response(filesOrigin);
    }

    if (url.pathname === '/') {
      return Response.redirect(new URL('/u/demo', url).toString(), 302);
    }

    return render404Response(filesOrigin);
  },
};
