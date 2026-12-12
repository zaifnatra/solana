// Mock-only regressions: no accounts or trades are sent to the backing service.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
const url = process.env.MTL_TEST_URL || 'http://127.0.0.1:8080';
const browser = await chromium.launch({ headless: true, ...(process.env.MTL_BROWSER_EXECUTABLE ? { executablePath: process.env.MTL_BROWSER_EXECUTABLE } : {}) });
const artist = { symbol: 'KINJI', name: 'Kinji', username: '@kinji', genre: 'Rap', description: 'Regression fixture', image_url: '', supply: 0, reserve_lamports: 0, next_token_lamports: 500000, follower_count: 0, following: false, is_demo: true };
async function mockApi(page, orders = []) {
  let signups = 0;
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    let data;
    if (path.endsWith('/artists')) data = { artists: [artist], mode: 'paper' };
    else if (path.endsWith('/sessions')) { signups++; data = { token: 'a'.repeat(64), cash_lamports: 100000000000 }; }
    else if (path.endsWith('/profile')) data = { profile: { display_name: 'Tester', bio: '' }, artist: null };
    else if (path.endsWith('/account')) data = { cash_lamports: 100000000000, holdings: [], mode: 'paper' };
    else if (path.endsWith('/quotes')) {
      const body = route.request().postDataJSON();
      data = { ...body, gross_lamports: 50000000, fee_lamports: 2500000, total_lamports: 52500000, expires_at: Math.floor(Date.now() / 1000) + 30 };
    } else if (path.endsWith('/orders') && method === 'POST') {
      const body = route.request().postDataJSON();
      orders.push(body);
      if (orders.length === 1) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":' });
      data = { id: 'receipt', symbol: body.symbol, side: body.side, quantity: body.quantity, gross_lamports: 50000000, fee_lamports: 2500000, total_lamports: 52500000, created_at: Math.floor(Date.now() / 1000) };
    } else if (path.endsWith('/orders')) data = { orders: [] };
    else throw new Error(`Unexpected mocked API request: ${method} ${path}`);
    await route.fulfill({ json: data });
  });
  return () => signups;
}
try {
  for (const denied of ['getItem', 'setItem']) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.stack));
    await page.addInitScript(method => {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function(key, ...args) {
        if (key.startsWith('mtl.paper.token.v1')) throw new DOMException('Storage denied', 'SecurityError');
        return original.call(this, key, ...args);
      };
    }, denied);
    const signups = await mockApi(page);
    await page.goto(url);
    await page.getByRole('article', { name: 'Kinji', exact: true }).waitFor({ timeout: 10000 }).catch(async error => {
      console.error({ denied, errors, body: (await page.locator('body').innerText()).slice(0,500) });
      throw error;
    });
    await page.getByRole('link', { name: 'Me', exact: true }).click();
    await page.getByRole('button', { name: 'Start paper account', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'Browser storage is unavailable' }).waitFor();
    assert.equal(signups(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
  const page = await browser.newPage();
  const orders = [];
  await mockApi(page, orders);
  await page.goto(url);
  await page.getByRole('article', { name: 'Kinji', exact: true }).getByRole('button', { name: 'Buy', exact: true }).click();
  await page.getByRole('button', { name: 'Start paper account', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm buy', exact: true }).click();
  await page.getByText('Order status is unknown. Check the same order to retrieve its receipt safely.', { exact: true }).waitFor();
  assert.equal(orders.length, 1);
  await page.reload();
  await page.getByRole('button', { name: /Check.*order|Check.*result|Resolve/i }).first().click();
  // Recovery opens the original saved intent rather than requesting another quote.
  await page.getByRole('dialog').getByRole('button', { name: /Check/i }).click();
  await page.getByRole('status').filter({ hasText: 'Bought 10 KINJI tokens.' }).waitFor();
  assert.equal(orders.length, 2);
  assert.deepEqual(orders[0], orders[1]);
  await page.close();
  console.log('Recovery browser regressions passed: storage-denied browsing, signup admission, malformed-receipt retry across reload.');
} finally { await browser.close(); }
