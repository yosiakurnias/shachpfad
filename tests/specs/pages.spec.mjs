// GitHub Pages-like hosting: app/ served as plain static files under a subpath (tests/serve.mjs --base).
import { test, expect } from '@playwright/test';
import { routeCdn } from './helpers.mjs';

const PAGES = 'http://127.0.0.1:4174/shachpfad/';

async function openPages(page, { ignore = [] } = {}) {
  const errors = [];
  const foreign = [];
  page.on('console', (m) => { if (m.type() === 'error' && !ignore.some((r) => r.test(m.text()))) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => { if (!r.url().startsWith('http://127.0.0.1:4174/') && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) foreign.push(r.url()); });
  await page.goto(PAGES); // directory URL, like https://<user>.github.io/shachpfad/
  await page.waitForFunction(() => !!window.schachpfad);
  if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
  await page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 30000 });
  return { errors, foreign };
}

test('static hosting under /shachpfad/: bot starts on the LOCAL WASM, no request leaves the site', async ({ page }) => {
  const { errors, foreign } = await openPages(page);
  await expect(page.locator('#engine-info')).toContainText('WASM (local)');
  const d = await page.evaluate(() => window.schachpfad.engine.diagnostics());
  expect(d).toMatchObject({ mode: 'wasm', kind: 'own', source: 'WASM (local)' });
  expect(d.attempts.length).toBe(1);
  await expect(page.locator('#engine-details')).toBeHidden();
  // and it plays
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'b', level: 3 }));
  await page.waitForFunction(() => window.schachpfad.game.history().length >= 1, null, { timeout: 15000 });
  expect(foreign).toEqual([]);
  expect(errors).toEqual([]);
});

test('static hosting: local .wasm 404 -> the CDN WASM takes over', async ({ page }) => {
  await routeCdn(page);
  await page.route('**/shachpfad/vendor/stockfish/stockfish-19-lite-single.wasm', (r) => r.fulfill({ status: 404, body: 'not found' }));
  const { errors, foreign } = await openPages(page, { ignore: [/Failed to load resource/, /404/] });
  await expect(page.locator('#engine-info')).toContainText('WASM (CDN)');
  const d = await page.evaluate(() => window.schachpfad.engine.diagnostics());
  expect(d.attempts[0]).toMatchObject({ tier: 'A', path: 'wasm', source: 'local', ok: false });
  expect(d.attempts[0].ms).toBeLessThan(3000);
  expect(d.attempts[1]).toMatchObject({ tier: 'A', path: 'wasm', source: 'cdn', ok: true });
  expect(foreign).toEqual(['https://unpkg.com/stockfish@19.0.1/bin/stockfish-19-lite-single.wasm']);
  expect(errors).toEqual([]);
  const m = await page.evaluate(() => window.schachpfad.engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { level: 2 }));
  expect(m.from).toMatch(/^[a-h][1-8]$/);
});
