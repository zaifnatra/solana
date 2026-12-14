// Run against a disposable service: creates a paper account and artist releases.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
const base = process.env.MTL_TEST_URL || 'http://127.0.0.1:8080';
const browser = await chromium.launch({ headless: true, ...(process.env.MTL_BROWSER_EXECUTABLE ? { executablePath: process.env.MTL_BROWSER_EXECUTABLE } : {}) });
try {
  const owner = await browser.newContext({ reducedMotion: 'reduce' });
  const errors = [];
  const signup = await owner.request.post(`${base}/api/v1/sessions`);
  assert.equal(signup.status(), 201);
  const { token } = await signup.json();
  const headers = { Authorization: `Bearer ${token}` };
  const symbol = `ART${Date.now().toString(36)}`.toUpperCase();
  assert.equal((await owner.request.post(`${base}/api/v1/artists`, { headers, data: { symbol, name: 'Before edit', genre: 'Jazz', description: 'Original story' } })).status(), 201);
  const first = await owner.request.post(`${base}/api/v1/artists/${symbol}/releases`, { headers, data: { title: 'First song', description: 'The featured story' } });
  const release = (await first.json()).release;
  await owner.request.post(`${base}/api/v1/artists/${symbol}/releases`, { headers, data: { title: 'Second song', description: 'A newer release' } });
  await owner.addInitScript(value => localStorage.setItem('mtl.paper.token.v1', value), token);
  const page = await owner.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/artists/${symbol}`);
  await page.getByRole('button', { name: 'Edit artist page', exact: true }).click();
  await page.getByLabel('Artist name', { exact: true }).fill('Discard this');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('heading', { name: 'Before edit', level: 1 }).waitFor();
  await page.getByRole('button', { name: 'Edit artist page', exact: true }).click();
  await page.getByLabel('Artist name', { exact: true }).fill('Updated artist');
  await page.getByLabel('Biography', { exact: true }).fill('A new chapter in my work.');
  await page.getByLabel('Artist image URL', { exact: true }).fill('/images/user_profile.webp');
  await page.getByLabel('Website URL', { exact: true }).fill('https://127.0.0.1/private');
  await page.getByRole('combobox', { name: 'Featured release', exact: true }).selectOption(release.id);
  await page.getByRole('button', { name: 'Save artist page', exact: true }).click();
  await page.getByText('Use a public website link.', { exact: true }).waitFor();
  await page.getByLabel('Website URL', { exact: true }).fill('http://example.com/artist');
  await page.getByRole('button', { name: 'Save artist page', exact: true }).click();
  await page.getByText('Use a public HTTPS link, such as https://example.com.', { exact: true }).waitFor();
  await page.getByLabel('Website URL', { exact: true }).fill('https://user:pass@example.com/artist');
  await page.getByRole('button', { name: 'Save artist page', exact: true }).click();
  await page.getByText('Use a public HTTPS link, such as https://example.com.', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Artist name', { exact: true }).inputValue(), 'Updated artist');
  await page.getByLabel('Website URL', { exact: true }).fill('https://example.com/artist');
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await mkdir('test-results/artist-pages', { recursive: true });
    await page.screenshot({ path: `test-results/artist-pages/editor-${width}.png`, fullPage: true, animations: 'disabled' });
  }
  await page.getByRole('button', { name: 'Save artist page', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Artist page saved.' }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Updated artist', level: 1 }).waitFor();
  const featured = page.getByRole('region', { name: 'Featured release', exact: true });
  await featured.getByRole('heading', { name: 'First song', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'First song', exact: true }).count(), 1);
  const visitor = await browser.newContext({ reducedMotion: 'reduce' });
  const publicPage = await visitor.newPage();
  publicPage.on('pageerror', error => errors.push(error.message));
  await publicPage.goto(`${base}/artists/${symbol}`);
  await publicPage.getByRole('region', { name: 'Featured release', exact: true }).waitFor();
  assert.equal(await publicPage.getByRole('button', { name: 'Edit artist page' }).count(), 0);
  await mkdir('test-results/artist-pages', { recursive: true });
  for (const width of [375, 1440]) {
    await publicPage.setViewportSize({ width, height: 1000 });
    assert(await publicPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await publicPage.screenshot({ path: `test-results/artist-pages/${width}.png`, fullPage: true, animations: 'disabled' });
  }
  await page.getByRole('button', { name: 'Edit artist page', exact: true }).click();
  await page.getByRole('combobox', { name: 'Featured release', exact: true }).selectOption('');
  await page.getByRole('button', { name: 'Save artist page', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Artist page saved.' }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Updated artist', level: 1 }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Featured release', exact: true }).count(), 0);
  await page.getByRole('heading', { name: 'First song', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Artist browser checks passed: cancel, validation, editing, feature/clear, reload, public ownership and responsive layouts.');
} finally { await browser.close(); }
