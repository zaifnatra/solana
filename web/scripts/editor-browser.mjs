// Standalone Playwright browser verification for the Phase 2 profile editor (/edit).
// Uses Vite dev on an ephemeral free port (or MTL_TEST_URL if supplied); no Rust service required.
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { validateProfile } from '../src/profile/validate.ts';

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not resolve free TCP port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function startViteServer() {
  const port = await getFreePort();
  const server = await createServer({
    root: webDir,
    configFile: path.join(webDir, 'vite.config.js'),
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port,
      strictPort: true,
    },
  });
  await server.listen();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => server.close(),
  };
}

async function keyboardActivate(page, locator) {
  await locator.focus();
  await page.keyboard.press('Enter');
}

async function readLayerOrder(page) {
  return page
    .locator('.editor-layers-list > li[data-block-id]')
    .evaluateAll((items) => items.map((el) => el.getAttribute('data-block-id')));
}

async function readPreviewBlockOrder(page) {
  return page.locator('iframe[title="Profile preview"]').evaluate((iframe) => {
    const doc = iframe.contentDocument;
    if (!doc) return [];
    return Array.from(doc.querySelectorAll('.grid > section.block[data-block-id]')).map((el) =>
      el.getAttribute('data-block-id'),
    );
  });
}

async function waitForPreviewReady(page) {
  await page.waitForFunction(() => {
    const iframe = document.querySelector('iframe[title="Profile preview"]');
    if (!iframe || !iframe.contentDocument) return false;
    return (
      iframe.contentDocument.querySelectorAll('.grid > section.block[data-block-id]').length > 0
    );
  });
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `Horizontal overflow at ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
}

const ownedServer = process.env.MTL_TEST_URL ? null : await startViteServer();
const baseURL = process.env.MTL_TEST_URL || ownedServer.baseUrl;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.MTL_BROWSER_EXECUTABLE
    ? { executablePath: process.env.MTL_BROWSER_EXECUTABLE }
    : {}),
});

try {
  const context = await browser.newContext({
    viewport: { width: 1200, height: 900 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message));
  page.setDefaultTimeout(15000);

  // Stub background TradingProvider API probe so no Rust service is needed.
  await page.route('**/api/v1/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/artists')) {
      await route.fulfill({ json: { artists: [], mode: 'paper' } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: 'Not mocked' } });
  });

  await page.goto(`${baseURL}/edit`);
  await page.getByRole('heading', { name: 'Page Editor', exact: true }).waitFor();
  await waitForPreviewReady(page);
  await assertNoHorizontalOverflow(page, '1200px initial');

  // 1. Verify iframe sandbox is strictly "allow-same-origin" (no allow-scripts).
  const sandboxAttr = await page
    .locator('iframe[title="Profile preview"]')
    .getAttribute('sandbox');
  assert.equal(
    sandboxAttr,
    'allow-same-origin',
    `Expected iframe sandbox="allow-same-origin", got "${sandboxAttr}"`,
  );

  // 2. Verify initial Layers list order matches Preview DOM order.
  const initialLayers = await readLayerOrder(page);
  const initialPreview = await readPreviewBlockOrder(page);
  assert.deepEqual(initialPreview, initialLayers, 'Initial preview order must match layers order');

  // 3. Build page with KEYBOARD ONLY: add a Bio block, type text, move it up, verify DOM order.
  await keyboardActivate(page, page.getByRole('button', { name: 'Add Bio block', exact: true }));
  const afterAddLayers = await readLayerOrder(page);
  assert.equal(afterAddLayers.length, initialLayers.length + 1);
  assert.equal(afterAddLayers[afterAddLayers.length - 1], 'bio-2');
  assert.deepEqual(await readPreviewBlockOrder(page), afterAddLayers);

  const bioInput = page.getByLabel('Bio text', { exact: true });
  await bioInput.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Keyboard built **Montreal** showcase');
  const previewHasBio = await page.locator('iframe[title="Profile preview"]').evaluate((iframe) => {
    return iframe.contentDocument?.body?.textContent?.includes('Keyboard built Montreal showcase');
  });
  assert.equal(previewHasBio, true, 'Preview iframe must render edited bio text');

  // Move the newly added bio-2 up twice using keyboard on its Move up button.
  const bio2Row = page.locator('.editor-layers-list > li[data-block-id="bio-2"]');
  await keyboardActivate(page, bio2Row.getByRole('button', { name: 'Move Bio up', exact: true }));
  const movedOnce = await readLayerOrder(page);
  assert.deepEqual(await readPreviewBlockOrder(page), movedOnce);

  await keyboardActivate(page, bio2Row.getByRole('button', { name: 'Move Bio up', exact: true }));
  const movedTwice = await readLayerOrder(page);
  assert.deepEqual(await readPreviewBlockOrder(page), movedTwice);
  assert.equal(movedTwice.indexOf('bio-2'), afterAddLayers.length - 3);

  // Also verify mouse pointer drag on Layers list updates both Layers and Preview DOM order.
  const dragHandle = bio2Row.locator('.editor-drag-handle');
  const lastRow = page.locator('.editor-layers-list > li').last();
  const handleBox = await dragHandle.boundingBox();
  const lastBox = await lastRow.boundingBox();
  assert.ok(handleBox && lastBox);
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height - 2, {
    steps: 6,
  });
  await page.mouse.up();
  const afterDragOrder = await readLayerOrder(page);
  assert.equal(afterDragOrder[afterDragOrder.length - 1], 'bio-2', 'Pointer drag moves item');
  assert.deepEqual(await readPreviewBlockOrder(page), afterDragOrder);

  // 4. Per-block style override + Reset to theme.
  const blockSurfaceInput = page.getByLabel('Surface', { exact: true });
  await blockSurfaceInput.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('#2a1d3d');
  const resetSurfaceBtn = page.getByRole('button', { name: 'Reset Surface to theme', exact: true });
  await resetSurfaceBtn.waitFor();
  const blockSurfaceVar = await page
    .locator('iframe[title="Profile preview"]')
    .evaluate((iframe) => {
      const sec = iframe.contentDocument.getElementById('b-bio-2');
      return iframe.contentWindow.getComputedStyle(sec).getPropertyValue('--surface').trim();
    });
  assert.equal(blockSurfaceVar.toLowerCase(), '#2a1d3d');

  // 5. Templates: "Reset block styles" is unchecked by default; unchecked preserves block override,
  // checked clears block override, and "Save as my template" persists to localStorage.
  await keyboardActivate(page, page.getByRole('tab', { name: 'Templates', exact: true }));
  const resetCheckbox = page.getByRole('checkbox', {
    name: 'Reset block styles when applying a theme',
  });
  assert.equal(
    await resetCheckbox.isChecked(),
    false,
    'Reset block styles checkbox must be unchecked by default',
  );

  await keyboardActivate(
    page,
    page.getByRole('button', { name: 'Apply Wall theme only', exact: true }),
  );
  // Override on bio-2 must remain preserved because resetBlockStyles was unchecked.
  assert.equal(await resetSurfaceBtn.count(), 1, 'Block override preserved when checkbox unchecked');

  // Now check "Reset block styles" and apply Gallery theme -> override clears!
  await resetCheckbox.focus();
  await page.keyboard.press('Space');
  assert.equal(await resetCheckbox.isChecked(), true);
  await keyboardActivate(
    page,
    page.getByRole('button', { name: 'Apply Gallery theme only', exact: true }),
  );
  assert.equal(await resetSurfaceBtn.count(), 0, 'Block override cleared when checkbox checked');

  // Save as my template.
  const tplNameInput = page.getByLabel('Template name', { exact: true });
  await tplNameInput.focus();
  await page.keyboard.type('Keyboard Neon');
  await keyboardActivate(
    page,
    page.getByRole('button', { name: 'Save as my template', exact: true }),
  );
  await page.getByRole('heading', { name: 'Keyboard Neon', exact: true }).waitFor();

  // 6. Verify theme changes update CSS variables IN PLACE without replacing the iframe DOM.
  await page.locator('iframe[title="Profile preview"]').evaluate((iframe) => {
    const main = iframe.contentDocument.querySelector('main.profile-main');
    main.__editorSentinel = 'preserved-node';
  });

  await keyboardActivate(page, page.getByRole('tab', { name: 'Theme', exact: true }));
  const accentInput = page.getByLabel('Accent', { exact: true });
  await accentInput.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('#646cff');

  const inPlaceCheck = await page.locator('iframe[title="Profile preview"]').evaluate((iframe) => {
    const main = iframe.contentDocument.querySelector('main.profile-main');
    const accentVar = iframe.contentWindow
      .getComputedStyle(main)
      .getPropertyValue('--accent')
      .trim();
    return {
      sentinel: main.__editorSentinel,
      accentVar,
    };
  });
  assert.equal(
    inPlaceCheck.sentinel,
    'preserved-node',
    'Theme variable edit must update in place without replacing iframe document',
  );
  assert.equal(inPlaceCheck.accentVar.toLowerCase(), '#646cff');

  // 7. Contrast warning + one-click Fix contrast.
  const textColorInput = page.getByLabel('Text', { exact: true });
  await textColorInput.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('#15171e');
  await page.getByRole('alert').filter({ hasText: 'Low text contrast' }).waitFor();
  await keyboardActivate(page, page.getByRole('button', { name: 'Fix contrast', exact: true }));
  assert.equal(await page.getByRole('alert').filter({ hasText: 'Low text contrast' }).count(), 0);

  // 8. Background picker: cycle Solid, Gradient, NFT, Pattern.
  for (const bgLabel of ['Solid', 'Gradient', 'NFT', 'Pattern']) {
    await keyboardActivate(page, page.getByRole('button', { name: bgLabel, exact: true }));
  }
  const hasInlinePattern = await page
    .locator('iframe[title="Profile preview"]')
    .evaluate((iframe) => {
      const baseStyle = iframe.contentDocument.head.querySelector('style');
      return Boolean(baseStyle?.textContent?.includes('data:image/svg+xml;base64,'));
    });
  assert.equal(hasInlinePattern, true, 'Pattern background must render inline SVG data URI');

  // 9. Gaps outline (desktop + tablet) + Fill gaps + ONE-step Undo + Redo.
  await keyboardActivate(page, page.getByRole('tab', { name: 'Layers', exact: true }));
  await keyboardActivate(page, page.getByRole('tab', { name: 'Block', exact: true }));

  await keyboardActivate(
    page,
    page.locator('.editor-layers-list > li[data-block-id="bio"] .editor-layer-select'),
  );
  await keyboardActivate(page, page.getByRole('button', { name: '1 col', exact: true }));

  await keyboardActivate(
    page,
    page.locator('.editor-layers-list > li[data-block-id="links"] .editor-layer-select'),
  );
  await keyboardActivate(page, page.getByRole('button', { name: '1 col', exact: true }));

  const desktopGapMarkers = await page
    .locator('iframe[title="Profile preview"]')
    .evaluate((iframe) => {
      return iframe.contentDocument.querySelectorAll('[data-editor-gap="true"]').length;
    });
  assert.ok(desktopGapMarkers > 0, `Expected desktop gap outline(s), found ${desktopGapMarkers}`);

  // Switch to Tablet preview and check tablet gap outline renders too (bio=1 followed by nfts=4(->2) creates a tablet gap!).
  await keyboardActivate(page, page.getByRole('button', { name: 'Tablet', exact: true }));
  const tabletGapMarkers = await page
    .locator('iframe[title="Profile preview"]')
    .evaluate((iframe) => {
      return iframe.contentDocument.querySelectorAll('[data-editor-gap="true"]').length;
    });
  assert.ok(tabletGapMarkers > 0, `Expected tablet gap outline(s), found ${tabletGapMarkers}`);
  await keyboardActivate(page, page.getByRole('button', { name: 'Desktop', exact: true }));

  const preFillOrder = await readLayerOrder(page);
  assert.deepEqual(await readPreviewBlockOrder(page), preFillOrder);

  await keyboardActivate(page, page.getByRole('button', { name: 'Fill gaps', exact: true }));
  const postFillOrder = await readLayerOrder(page);
  assert.notDeepEqual(postFillOrder, preFillOrder, 'Fill gaps must reorder blocks');
  assert.deepEqual(
    await readPreviewBlockOrder(page),
    postFillOrder,
    'Preview DOM order must match layers order after Fill gaps',
  );

  // ONE Ctrl+Z undoes Fill gaps completely!
  await page.keyboard.press('Control+z');
  assert.deepEqual(
    await readLayerOrder(page),
    preFillOrder,
    'Single Undo (Ctrl+Z) must reverse Fill gaps completely',
  );
  assert.deepEqual(await readPreviewBlockOrder(page), preFillOrder);

  // Ctrl+Shift+Z redoes Fill gaps!
  await page.keyboard.press('Control+Shift+z');
  assert.deepEqual(
    await readLayerOrder(page),
    postFillOrder,
    'Redo (Ctrl+Shift+Z) must restore Fill gaps',
  );
  assert.deepEqual(await readPreviewBlockOrder(page), postFillOrder);

  // 10. Wait for 2 s debounced autosave, validate saved localStorage draft, reload & verify restoration.
  await page.getByText('Draft saved', { exact: true }).waitFor({ timeout: 6000 });
  const rawSaved = await page.evaluate(() => window.localStorage.getItem('mtl.profile.draft.v1'));
  assert.ok(rawSaved, 'Draft must be written to localStorage');
  const parsedSaved = JSON.parse(rawSaved);
  const validation = validateProfile(parsedSaved.doc, { isArtist: Boolean(parsedSaved.isArtist) });
  assert.equal(
    validation.valid,
    true,
    `Saved localStorage draft must pass Phase 1 validator: ${JSON.stringify(validation.errors)}`,
  );

  // Make one more edit and reload IMMEDIATELY (< 2s) to verify pagehide/beforeunload flush!
  await keyboardActivate(
    page,
    page.locator('.editor-layers-list > li').last().getByRole('button', { name: /Move .* up/ }),
  );
  const flushOrder = await readLayerOrder(page);
  assert.notDeepEqual(flushOrder, postFillOrder);

  await page.reload();
  await page.getByRole('heading', { name: 'Page Editor', exact: true }).waitFor();
  await waitForPreviewReady(page);

  assert.deepEqual(
    await readLayerOrder(page),
    flushOrder,
    'Immediate reload must restore draft flushed on pagehide/beforeunload',
  );
  assert.deepEqual(await readPreviewBlockOrder(page), flushOrder);
  const restoredBioText = await page
    .locator('iframe[title="Profile preview"]')
    .evaluate((iframe) => {
      return iframe.contentDocument?.body?.textContent?.includes(
        'Keyboard built Montreal showcase',
      );
    });
  assert.equal(restoredBioText, true, 'Reload must restore edited bio content');

  // 11. Check responsive widths: 1200, 768, and 375 px with ZERO horizontal overflow,
  // and verify phone width shows bottom sheets + Layers ordering.
  await assertNoHorizontalOverflow(page, '1200px after reload');

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.locator('[data-editor-phone-dock="true"]').waitFor();
  await assertNoHorizontalOverflow(page, '768px compact');

  await page.setViewportSize({ width: 375, height: 812 });
  await page.locator('[data-editor-phone-dock="true"]').waitFor();
  await assertNoHorizontalOverflow(page, '375px phone');

  // Open Layers bottom sheet on phone, verify dialog + Layers list + ordering works.
  await keyboardActivate(
    page,
    page.locator('[data-editor-phone-dock="true"]').getByRole('button', { name: 'Layers', exact: true }),
  );
  const layersSheet = page.locator('[role="dialog"][data-editor-sheet="layers"]');
  await layersSheet.waitFor();
  await assertNoHorizontalOverflow(page, '375px phone with Layers bottom sheet');

  const phoneOrderBefore = await readLayerOrder(page);
  assert.deepEqual(phoneOrderBefore, flushOrder);
  const secondItem = layersSheet.locator('.editor-layers-list > li').nth(1);
  await keyboardActivate(page, secondItem.getByRole('button', { name: /Move .* up/ }));
  const phoneOrderAfter = await readLayerOrder(page);
  assert.notDeepEqual(phoneOrderAfter, phoneOrderBefore);
  assert.deepEqual(await readPreviewBlockOrder(page), phoneOrderAfter);

  // Escape closes bottom sheet cleanly.
  await page.keyboard.press('Escape');
  assert.equal(await layersSheet.count(), 0);

  // Open Theme bottom sheet and close with Done.
  await keyboardActivate(
    page,
    page.locator('[data-editor-phone-dock="true"]').getByRole('button', { name: 'Theme', exact: true }),
  );
  const themeSheet = page.locator('[role="dialog"][data-editor-sheet="theme"]');
  await themeSheet.waitFor();
  await assertNoHorizontalOverflow(page, '375px phone with Theme bottom sheet');
  await keyboardActivate(page, themeSheet.getByRole('button', { name: 'Close panel', exact: true }));
  assert.equal(await themeSheet.count(), 0);

  // Verify Artist mode keeps sandbox strictly "allow-same-origin".
  await keyboardActivate(page, page.getByRole('button', { name: 'Artist', exact: true }));
  assert.equal(
    await page.locator('iframe[title="Profile preview"]').getAttribute('sandbox'),
    'allow-same-origin',
  );

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`);
  console.log(
    JSON.stringify({
      pass: true,
      url: `${baseURL}/edit`,
      sandbox: sandboxAttr,
      widthsChecked: [1200, 768, 375],
      keyboardOnlyBuild: true,
      pointerDragLayers: true,
      inPlaceThemeVars: true,
      templatesResetStylesToggle: true,
      backgroundsChecked: ['solid', 'gradient', 'nft', 'pattern'],
      gapsDesktopAndTablet: true,
      fillGapsOneStepUndo: true,
      autosaveAndPagehideReload: true,
      phoneBottomSheets: true,
    }),
  );
} finally {
  await browser.close();
  if (ownedServer) {
    await ownedServer.close();
  }
}
