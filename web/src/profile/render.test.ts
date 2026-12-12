import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { computeRendererVersion } from './build-assets.ts';
import { checkProfileBudgets } from './check-budgets.ts';
import type { Snapshot } from './doc.ts';
import { MOCK_SNAPSHOTS, MOCK_SNAPSHOT_LIST } from './mocks.ts';
import { formatLamportsAsSol } from './price.ts';
import { RENDERER_VERSION, renderEditorBody, renderNotFoundPage, renderProfile } from './render.ts';
import { sha256Base64, sha256Hex } from './sha256.ts';
import {
  GALLERY_TEMPLATE,
  POSTER_TEMPLATE,
  STAGE_TEMPLATE,
  WALL_TEMPLATE,
  applyTemplate,
} from './templates/index.ts';
import { contrastRatio } from './theme.ts';

test('pure-TS SHA-256 matches node:crypto across ASCII, French accents, and long input', () => {
  const samples = [
    '',
    'abc',
    'MTL Minted — à é è ê ç œ « » 🎵',
    'main{--surface:#17131f;--accent:#ff7a59;}'.repeat(40),
  ];
  for (const sample of samples) {
    const expectedHex = createHash('sha256').update(sample, 'utf8').digest('hex');
    const expectedB64 = createHash('sha256').update(sample, 'utf8').digest('base64');
    assert.equal(sha256Hex(sample), expectedHex);
    assert.equal(sha256Base64(sample), expectedB64);
  }
});

test('RENDERER_VERSION stays in sync with renderer source files', () => {
  assert.match(RENDERER_VERSION, /^[a-f0-9]{16}$/);
  assert.equal(
    RENDERER_VERSION,
    computeRendererVersion(),
    'RENDERER_VERSION is stale; run `npm run build:profile-assets`',
  );
});

for (const snapshot of MOCK_SNAPSHOT_LIST) {
  test(`renderProfile invariants and determinism for template: ${snapshot.username}`, () => {
    const opts = {
      filesOrigin: 'https://files.mtlminted.example',
      priceScriptPath: 'js/price-abc1234567.js',
    };
    const a = renderProfile(snapshot, opts);
    const b = renderProfile(snapshot, opts);

    // Deterministic output for identical snapshot.
    assert.equal(a.html, b.html);
    assert.equal(a.css, b.css);
    assert.equal(a.styleHash, b.styleHash);
    assert.equal(a.csp, b.csp);

    // One <style> element, zero style= attributes.
    assert.equal((a.html.match(/<style\b/gi) ?? []).length, 1);
    assert.equal((a.html.match(/\sstyle\s*=/gi) ?? []).length, 0);

    // Grid uses grid-auto-flow: row and NEVER dense; no backdrop-filter.
    assert.ok(a.css.includes('grid-auto-flow:row'));
    assert.equal(/grid-auto-flow\s*:\s*[^;{}]*\bdense\b/i.test(a.css), false);
    assert.equal(/backdrop-filter/i.test(a.css), false);

    // Responsive 4 -> 2 -> 1 breakpoints present.
    assert.ok(a.css.includes('repeat(4,minmax(0,1fr))'));
    assert.ok(a.css.includes('@media (max-width:899px)'));
    assert.ok(a.css.includes('@media (max-width:599px)'));

    // MTL Minted chrome bar is outside <main>.
    const barPos = a.html.indexOf('<header class="mtl-bar">');
    const mainPos = a.html.indexOf('<main id="profile-main"');
    assert.ok(barPos > 0 && mainPos > barPos);

    // Style hash in CSP matches exact SHA-256 of the <style> element contents.
    const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(a.html);
    assert.ok(styleMatch);
    const expectedHash = createHash('sha256').update(styleMatch[1]!, 'utf8').digest('base64');
    assert.equal(a.styleHash, expectedHash);

    // Exact CSP per docs/PROFILES_PLAN.md §11.
    const expectedBaseCsp =
      `default-src 'none'; ` +
      `style-src 'sha256-${expectedHash}'; ` +
      `img-src 'self' https://files.mtlminted.example; ` +
      `font-src https://files.mtlminted.example; ` +
      `base-uri 'none'; ` +
      `form-action 'none'; ` +
      `frame-ancestors 'none'`;

    if (snapshot.identity.artistSymbol) {
      assert.equal(a.hasTradeBlock, true);
      assert.equal(
        a.csp,
        `${expectedBaseCsp}; script-src https://files.mtlminted.example/js/price-abc1234567.js; connect-src 'self'`,
      );
      assert.equal((a.html.match(/<script\b/gi) ?? []).length, 1);
    } else {
      assert.equal(a.hasTradeBlock, false);
      assert.equal(a.csp, expectedBaseCsp);
      assert.equal((a.html.match(/<script\b/gi) ?? []).length, 0);
    }

    // OpenGraph & Twitter preview tags present.
    assert.ok(a.html.includes('property="og:title"'));
    assert.ok(a.html.includes('property="og:description"'));
    assert.ok(a.html.includes('property="og:image"'));
    assert.ok(a.html.includes('name="twitter:card" content="summary_large_image"'));
  });
}

test('block renderers enforce safety, escaping, month-only dates, and sorting', () => {
  const stagePage = renderProfile(MOCK_SNAPSHOTS.stage, {
    filesOrigin: 'https://files.mtlminted.example',
  });

  // Identity links to artist page.
  assert.ok(stagePage.html.includes('href="/artists/KINJI"'));

  // Trade block links to buy & sell dialogs.
  assert.ok(stagePage.html.includes('href="/artists/KINJI?trade=buy"'));
  assert.ok(stagePage.html.includes('href="/artists/KINJI?trade=sell"'));
  assert.ok(stagePage.html.includes('data-mtl-trade-price=""'));

  // Supporters sorted by month ascending, then username ascending.
  // Expected order: amara_v (2025-10), alex_mtl (2025-11), gallery (2025-11), wall (2026-01), zoe_l (2026-01)
  const positions = ['amara_v', 'alex_mtl', 'gallery', 'wall', 'zoe_l'].map((u) =>
    stagePage.html.indexOf(`href="/u/${u}"`),
  );
  assert.ok(positions.every((p) => p > 0));
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(
      positions[i]! > positions[i - 1]!,
      `Supporters must be sorted by month then username; positions=${JSON.stringify(positions)}`,
    );
  }

  // Tokens: hidden amount (KAYTRA) is omitted, visible amount (BLUE) is shown, month only.
  assert.ok(stagePage.html.includes('Supporter since September 2025'));
  assert.ok(stagePage.html.includes('6 tokens'));

  // Links: rel="noopener nofollow ugc" and destination domain shown.
  assert.ok(stagePage.html.includes('rel="noopener nofollow ugc"'));
  assert.ok(stagePage.html.includes('<span class="link-domain">open.spotify.com</span>'));

  // Bio: bold & italic rendered, HTML escaped.
  const xssSnap: Snapshot = structuredClone(MOCK_SNAPSHOTS.gallery);
  const bioBlock = xssSnap.doc.blocks.find((b) => b.type === 'bio');
  assert.ok(bioBlock && bioBlock.type === 'bio');
  bioBlock.text = '<script>alert(1)</script> **Bold** & *Italic*\nSecond line';
  const renderedXss = renderProfile(xssSnap);
  assert.equal(renderedXss.html.includes('<script>alert(1)</script>'), false);
  assert.ok(
    renderedXss.html.includes(
      '&lt;script&gt;alert(1)&lt;/script&gt; <strong>Bold</strong> &amp; <em>Italic</em><br>Second line',
    ),
  );
});

test('Trade block enforces >= 4.5:1 contrast even with low-contrast theme colors', () => {
  const lowContrast: Snapshot = structuredClone(MOCK_SNAPSHOTS.stage);
  lowContrast.doc.theme.colors.surface = '#1a1a1a';
  lowContrast.doc.theme.colors.text = '#222222';
  lowContrast.doc.theme.colors.muted = '#222222';
  lowContrast.doc.theme.colors.accent = '#1f1f1f';

  const rendered = renderProfile(lowContrast);
  const tradeTextMatch = /--trade-text:(#[0-9a-f]{6,8})/.exec(rendered.css);
  const tradeBuyBgMatch = /--trade-buy-bg:(#[0-9a-f]{6,8})/.exec(rendered.css);
  const tradeBuyFgMatch = /--trade-buy-fg:(#[0-9a-f]{6,8})/.exec(rendered.css);
  assert.ok(tradeTextMatch && tradeBuyBgMatch && tradeBuyFgMatch);

  assert.ok(contrastRatio(tradeTextMatch[1]!, '#1a1a1a') >= 4.5);
  assert.ok(contrastRatio(tradeBuyFgMatch[1]!, tradeBuyBgMatch[1]!) >= 4.5);
});

test('sold NFT background falls back to theme page color', () => {
  const snap: Snapshot = structuredClone(MOCK_SNAPSHOTS.gallery);
  snap.doc.background = {
    type: 'nft',
    id: 'Mt1SoldAsset99999999999999999999999999999999',
    fit: 'cover',
    scrim: 0.4,
  };
  const rendered = renderProfile(snap);
  assert.ok(rendered.css.includes('.profile-canvas{background-color:#0c0d11;}'));
  assert.equal(rendered.css.includes('Mt1SoldAsset'), false);
});

test('renderProfile supports French strings table via locale option', () => {
  const fr = renderProfile(MOCK_SNAPSHOTS.stage, { locale: 'fr' });
  assert.ok(fr.html.includes('<html lang="fr">'));
  assert.ok(fr.html.includes('Créer le vôtre'));
  assert.ok(fr.html.includes('Signaler'));
  assert.ok(fr.html.includes('Acheter'));
  assert.ok(fr.html.includes('Vendre'));
  assert.ok(fr.html.includes('Soutien depuis septembre 2025'));
});

test('renderEditorBody omits scripts and returns themeVarsCss for live updates', () => {
  const editor = renderEditorBody(MOCK_SNAPSHOTS.stage);
  assert.equal((editor.html.match(/<script\b/gi) ?? []).length, 0);
  assert.equal((editor.html.match(/\sstyle\s*=/gi) ?? []).length, 0);
  assert.ok(editor.themeVarsCss.includes('main.profile-main{'));
  assert.equal(editor.rendererVersion, RENDERER_VERSION);
});

test('renderNotFoundPage has no OG preview tags, no scripts, and exact base CSP', () => {
  const page = renderNotFoundPage({ filesOrigin: 'https://files.mtlminted.example' });
  assert.equal(page.hasTradeBlock, false);
  assert.equal((page.html.match(/<script\b/gi) ?? []).length, 0);
  assert.equal((page.html.match(/\sstyle\s*=/gi) ?? []).length, 0);
  assert.equal(page.html.includes('og:title'), false);
  assert.equal(page.html.includes('og:image'), false);
  assert.equal(page.html.includes('twitter:card'), false);
  assert.equal(
    page.csp,
    `default-src 'none'; style-src 'sha256-${page.styleHash}'; img-src 'self' https://files.mtlminted.example; font-src https://files.mtlminted.example; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
});

test('applyTemplate respects theme-only, layout-only, and both modes while keeping all content', () => {
  const baseDoc = structuredClone(MOCK_SNAPSHOTS.gallery.doc);
  // Add an extra second bio block not present in Wall's layout.
  baseDoc.blocks.push({
    id: 'bio-extra',
    type: 'bio',
    size: { w: 2, h: 1 },
    text: 'Keep me at the end!',
  });

  // Theme only: theme & background change, block order and sizes stay identical.
  const themeOnly = applyTemplate(baseDoc, WALL_TEMPLATE, 'theme');
  assert.deepEqual(themeOnly.theme, WALL_TEMPLATE.theme);
  assert.deepEqual(themeOnly.background, WALL_TEMPLATE.background);
  assert.deepEqual(
    themeOnly.blocks.map((b) => [b.id, b.size]),
    baseDoc.blocks.map((b) => [b.id, b.size]),
  );

  // Layout only: theme & background stay Gallery, block order changes to Wall, extra block goes to end.
  const layoutOnly = applyTemplate(baseDoc, WALL_TEMPLATE, 'layout');
  assert.deepEqual(layoutOnly.theme, GALLERY_TEMPLATE.theme);
  assert.deepEqual(layoutOnly.background, GALLERY_TEMPLATE.background);
  assert.deepEqual(
    layoutOnly.blocks.map((b) => b.type),
    ['identity', 'tokens', 'nfts', 'bio', 'links', 'bio'],
  );
  assert.equal(layoutOnly.blocks[layoutOnly.blocks.length - 1]?.id, 'bio-extra');
  const tokensBlock = layoutOnly.blocks.find((b) => b.type === 'tokens');
  assert.ok(tokensBlock && tokensBlock.type === 'tokens');
  assert.equal(tokensBlock.items.length, 3, 'all personal token items must be preserved');

  // Both: applies Poster theme + waves background + Poster layout while preserving all blocks.
  const both = applyTemplate(baseDoc, POSTER_TEMPLATE, 'both');
  assert.equal(both.background.type, 'pattern');
  assert.equal(both.blocks.length, baseDoc.blocks.length);
  assert.equal(both.blocks[both.blocks.length - 1]?.id, 'bio-extra');

  // Applying Stage to a fan profile keeps fan blocks and skips artist slots cleanly.
  const fanToStage = applyTemplate(baseDoc, STAGE_TEMPLATE, 'both', { isArtist: false });
  assert.equal(fanToStage.blocks.length, baseDoc.blocks.length);
  assert.equal(
    fanToStage.blocks.some((b) => b.type === 'trade' || b.type === 'supporters'),
    false,
  );
});

test('formatLamportsAsSol uses exact integer arithmetic without float drift', () => {
  assert.equal(formatLamportsAsSol(0), '0.0000 SOL');
  assert.equal(formatLamportsAsSol(15_000_000), '0.0150 SOL');
  assert.equal(formatLamportsAsSol(15_750_000), '0.01575 SOL');
  assert.equal(formatLamportsAsSol(1_000_000_000), '1.0000 SOL');
  assert.equal(formatLamportsAsSol(12_345_678_900), '12.345678 SOL');
  assert.equal(formatLamportsAsSol(-1), '');
  assert.equal(formatLamportsAsSol(Number.NaN), '');
});

test('checkProfileBudgets passes on starter templates and fails when budgets are exceeded', async () => {
  const passReport = await checkProfileBudgets(MOCK_SNAPSHOT_LIST);
  assert.equal(passReport.ok, true, `Expected budgets to pass: ${passReport.failures.join(', ')}`);
  assert.equal(passReport.pages.length, 4);
  assert.ok(passReport.priceScript.gzipBytes <= 1536);

  const failPageBudget = await checkProfileBudgets([MOCK_SNAPSHOTS.gallery], {
    maxPageGzipBytes: 500,
    priceScript: passReport.priceScript,
  });
  assert.equal(failPageBudget.ok, false);
  assert.ok(failPageBudget.failures.some((msg) => msg.includes('HTML+CSS')));

  const failScriptBudget = await checkProfileBudgets([MOCK_SNAPSHOTS.stage], {
    maxPriceScriptGzipBytes: 100,
    priceScript: passReport.priceScript,
  });
  assert.equal(failScriptBudget.ok, false);
  assert.ok(failScriptBudget.failures.some((msg) => msg.includes('Price script')));
});
