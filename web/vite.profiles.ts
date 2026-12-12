import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin, ViteDevServer } from 'vite';
import { buildPriceScript, type BuiltPriceScript } from './src/profile/build-assets.ts';
import type { Snapshot } from './src/profile/doc.ts';
import { MOCK_MARKETS, MOCK_SNAPSHOTS, MOCK_SNAPSHOT_LIST } from './src/profile/mocks.ts';
import { decodePatternSlug, renderPatternFromPalette } from './src/profile/pattern.ts';
import { RENDERER_VERSION, renderNotFoundPage, renderProfile } from './src/profile/render.ts';
import type { Locale } from './src/profile/strings.ts';
import { validateSnapshot } from './src/profile/validate.ts';

const webDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webDir, '..');
const localStoreProfilesDir = path.join(repoRoot, '.local-store', 'profiles');
const localStoreFilesDir = path.join(repoRoot, '.local-store', 'files');
const profileAssetsDir = path.join(webDir, 'profile-assets');

const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
const MARKET_SYMBOL_RE = /^\/api\/v1\/markets\/([A-Za-z][A-Za-z0-9]{2,11})$/;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.woff2': 'font/woff2',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const SEED_MEDIA_MAP: readonly { readonly target: string; readonly source: string }[] = [
  { target: 'media/mock-avatar-user/400.webp', source: 'user_profile.webp' },
  { target: 'media/mock-artist-kinji/400.webp', source: 'artist_1.webp' },
  { target: 'media/mock-artist-kaytra/400.webp', source: 'artist_2.webp' },
  { target: 'media/mock-artist-blue/400.webp', source: 'artist_5.webp' },
  { target: 'media/mock-nft-1/400.webp', source: 'artist_1.webp' },
  { target: 'media/mock-nft-1/800.webp', source: 'artist_1.webp' },
  { target: 'media/mock-nft-2/400.webp', source: 'artist_2.webp' },
  { target: 'media/mock-nft-2/800.webp', source: 'artist_2.webp' },
  { target: 'media/mock-nft-3/400.webp', source: 'artist_3.webp' },
  { target: 'media/mock-nft-3/800.webp', source: 'artist_3.webp' },
  { target: 'media/mock-nft-4/400.webp', source: 'artist_4.webp' },
  { target: 'media/mock-nft-4/800.webp', source: 'artist_4.webp' },
  { target: 'media/mock-nft-5/400.webp', source: 'artist_5.webp' },
  { target: 'media/mock-nft-5/800.webp', source: 'artist_5.webp' },
];

interface RedirectRecord {
  redirect: string;
  until: number;
}

function isRedirectRecord(value: unknown): value is RedirectRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'redirect' in value &&
    typeof (value as RedirectRecord).redirect === 'string' &&
    'until' in value &&
    typeof (value as RedirectRecord).until === 'number'
  );
}

/**
 * Populates `.local-store/profiles` and `.local-store/files` with the 4 mock
 * template snapshots and sample WebP media on first run without clobbering
 * existing files edited by the developer.
 */
export function ensureLocalDevStore(): void {
  const profilesUDir = path.join(localStoreProfilesDir, 'u');
  fs.mkdirSync(profilesUDir, { recursive: true });
  fs.mkdirSync(localStoreFilesDir, { recursive: true });

  for (const snapshot of MOCK_SNAPSHOT_LIST) {
    const dest = path.join(profilesUDir, `${snapshot.username}.json`);
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    }
  }

  const publicImagesDir = path.join(webDir, 'public', 'images');
  for (const item of SEED_MEDIA_MAP) {
    const dest = path.join(localStoreFilesDir, item.target);
    if (fs.existsSync(dest)) {
      continue;
    }
    const src = path.join(publicImagesDir, item.source);
    if (!fs.existsSync(src)) {
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function resolveSafeChild(baseDir: string, relativePath: string): string | null {
  const normalizedBase = path.resolve(baseDir);
  const candidate = path.resolve(normalizedBase, relativePath);
  const rel = path.relative(normalizedBase, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

function sendBody(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: string | Buffer,
): void {
  res.statusCode = status;
  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function readLocale(url: URL): Locale {
  return url.searchParams.get('lang') === 'fr' ? 'fr' : 'en';
}

function loadProfileEntry(username: string): { raw: string; data: unknown } | null {
  const diskPath = resolveSafeChild(path.join(localStoreProfilesDir, 'u'), `${username}.json`);
  if (diskPath && fs.existsSync(diskPath)) {
    const raw = fs.readFileSync(diskPath, 'utf8');
    return { raw, data: JSON.parse(raw) };
  }
  if (username in MOCK_SNAPSHOTS) {
    const mock = MOCK_SNAPSHOTS[username as keyof typeof MOCK_SNAPSHOTS];
    return { raw: JSON.stringify(mock), data: mock };
  }
  return null;
}

export function profilesPlugin(): Plugin {
  let priceScriptPromise: Promise<BuiltPriceScript> | null = null;

  function getPriceScript(): Promise<BuiltPriceScript> {
    if (!priceScriptPromise) {
      priceScriptPromise = buildPriceScript();
    }
    return priceScriptPromise;
  }

  return {
    name: 'mtl-profiles-dev',
    configureServer(server: ViteDevServer) {
      ensureLocalDevStore();

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || (req.method !== 'GET' && req.method !== 'HEAD')) {
          next();
          return;
        }

        const host = req.headers.host || '127.0.0.1:4373';
        const url = new URL(req.url, `http://${host}`);
        const pathname = url.pathname;

        // 1. Mock GET /api/v1/markets/{symbol} (Phase 5 endpoint, mocked in Phase 1).
        const marketMatch = MARKET_SYMBOL_RE.exec(pathname);
        if (marketMatch) {
          const symbol = marketMatch[1]!.toUpperCase();
          const payload = MOCK_MARKETS[symbol];
          if (!payload) {
            sendBody(
              req,
              res,
              404,
              {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              },
              JSON.stringify({ error: 'Market not found' }),
            );
            return;
          }
          sendBody(
            req,
            res,
            200,
            {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            },
            JSON.stringify(payload),
          );
          return;
        }

        // 2. Serve deterministic generative pattern SVGs at /pattern/<slug>.svg.
        if (pathname.startsWith('/pattern/')) {
          const decoded = decodePatternSlug(pathname);
          if (!decoded) {
            sendBody(
              req,
              res,
              404,
              {
                'Content-Type': 'text/plain; charset=utf-8',
                'X-MTL-Renderer': RENDERER_VERSION,
              },
              'Pattern not found',
            );
            return;
          }
          const rendered = renderPatternFromPalette(
            decoded.recipe,
            decoded.bgHex,
            decoded.paletteHexes,
          );
          sendBody(
            req,
            res,
            200,
            {
              'Content-Type': 'image/svg+xml; charset=utf-8',
              'Cache-Control': 'public, max-age=31536000, immutable',
              'X-Content-Type-Options': 'nosniff',
              'X-MTL-Renderer': RENDERER_VERSION,
            },
            rendered.svg,
          );
          return;
        }

        // 3. Serve /files/* from price script bundle, web/profile-assets/, and .local-store/files/.
        if (pathname.startsWith('/files/')) {
          const relPath = pathname.slice('/files/'.length);
          if (!relPath || relPath.includes('\0')) {
            sendBody(req, res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Not found');
            return;
          }

          if (relPath === 'js/price.js' || /^js\/price-[a-f0-9]{10}\.js$/.test(relPath)) {
            const built = await getPriceScript();
            if (relPath === 'js/price.js' || relPath === built.filename) {
              sendBody(
                req,
                res,
                200,
                {
                  'Content-Type': 'application/javascript; charset=utf-8',
                  'Cache-Control': 'public, max-age=31536000, immutable',
                  'X-Content-Type-Options': 'nosniff',
                },
                built.code,
              );
              return;
            }
          }

          const candidates = [
            resolveSafeChild(profileAssetsDir, relPath),
            resolveSafeChild(localStoreFilesDir, relPath),
          ];
          for (const candidate of candidates) {
            if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              const ext = path.extname(candidate).toLowerCase();
              const headers: Record<string, string> = {
                'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
                'Cache-Control': 'public, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff',
              };
              if (ext === '.woff2') {
                headers['Access-Control-Allow-Origin'] = '*';
              }
              sendBody(req, res, 200, headers, fs.readFileSync(candidate));
              return;
            }
          }

          sendBody(req, res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Not found');
          return;
        }

        // 4. Serve rendered standalone profile pages (and shared 404) at /u/*.
        if (pathname === '/u' || pathname.startsWith('/u/')) {
          const locale = readLocale(url);
          const rawSegment = pathname.startsWith('/u/')
            ? pathname.slice('/u/'.length).replace(/\/+$/, '')
            : '';
          const username = rawSegment.toLowerCase();

          const sendNotFound = (): void => {
            const notFound = renderNotFoundPage({ filesOrigin: '/files', locale });
            sendBody(
              req,
              res,
              404,
              {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'public, max-age=0, must-revalidate',
                'Content-Security-Policy': notFound.csp,
                'X-MTL-Renderer': notFound.rendererVersion,
                'X-Content-Type-Options': 'nosniff',
              },
              notFound.html,
            );
          };

          if (!USERNAME_RE.test(username)) {
            sendNotFound();
            return;
          }

          let entry: { raw: string; data: unknown } | null = null;
          try {
            entry = loadProfileEntry(username);
          } catch {
            sendNotFound();
            return;
          }

          if (!entry) {
            sendNotFound();
            return;
          }

          // Handle 30-day rename redirects stored in u/{username}.json (§10).
          if (isRedirectRecord(entry.data)) {
            const nowSec = Math.floor(Date.now() / 1000);
            if (entry.data.until > nowSec && USERNAME_RE.test(entry.data.redirect)) {
              sendBody(
                req,
                res,
                302,
                {
                  Location: `/u/${entry.data.redirect}`,
                  'Cache-Control': 'public, max-age=0, must-revalidate',
                  'X-MTL-Renderer': RENDERER_VERSION,
                },
                '',
              );
              return;
            }
            sendNotFound();
            return;
          }

          const check = validateSnapshot(entry.data);
          if (!check.valid) {
            sendNotFound();
            return;
          }

          const snapshot = entry.data as Snapshot;
          const builtPrice = await getPriceScript();
          const snapshotHash = createHash('sha256')
            .update(entry.raw, 'utf8')
            .digest('hex')
            .slice(0, 16);
          const etag = `"${snapshotHash}-${RENDERER_VERSION}-${locale}"`;

          if (req.headers['if-none-match'] === etag) {
            sendBody(
              req,
              res,
              304,
              {
                ETag: etag,
                'Cache-Control': 'public, max-age=0, must-revalidate',
                'X-MTL-Renderer': RENDERER_VERSION,
              },
              '',
            );
            return;
          }

          const page = renderProfile(snapshot, {
            filesOrigin: '/files',
            priceScriptPath: builtPrice.filename,
            locale,
          });

          sendBody(
            req,
            res,
            200,
            {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'public, max-age=0, must-revalidate',
              ETag: etag,
              'Content-Security-Policy': page.csp,
              'X-MTL-Renderer': page.rendererVersion,
              'X-Content-Type-Options': 'nosniff',
            },
            page.html,
          );
          return;
        }

        next();
      });
    },
  };
}
