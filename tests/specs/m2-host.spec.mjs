// M2 host hardening: worker tiers A/B/C under strict CSPs, and the "Engine details" diagnostics.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { play, routeCdn, blockLocalEngine } from './helpers.mjs';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'shots');
const ORIGIN = 'http://127.0.0.1:4173';
const HOST_PAGE_CSP = "script-src 'self' 'unsafe-inline' https://unpkg.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; connect-src 'self'; worker-src 'self' blob:";
const STRICT_FILE_CSP = "script-src 'self'; connect-src 'self'";
const MODULES = ['app.js', 'board.js', 'game.js', 'engine.js', 'levels.js', 'storage.js', 'sync.js', 'fen.js', 'puzzles.js', 'puzzle-ui.js', 'review.js', 'review-ui.js', 'coach.js', 'coach-ui.js', 'vendor/chess.js'];

const test = base.extend({
  open: async ({ page }, use) => {
    await routeCdn(page);
    const errors = [];
    let ignore = [];
    page.on('console', (m) => { if (m.type() === 'error' && !ignore.some((r) => r.test(m.text()))) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
    await use(async (url = 'index.html', { ignoreErrors = [] } = {}) => {
      ignore = ignoreErrors;
      await page.goto(url);
      await page.waitForFunction(() => !!window.schachpfad);
      if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      return page;
    });
    expect(errors, 'console / page errors').toEqual([]);
  },
});

const CSP_NOISE = [/Content Security Policy/, /Refused to/, /Failed to load resource/, /Failed to fetch/];

async function withHeader(page, pattern, csp) {
  await page.route(pattern, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': csp } });
  });
}
const engineSettled = (page) => page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 30000 });
const diag = (page) => page.evaluate(() => window.schachpfad.engine.diagnostics());

test('strict CSP on own .js files, bundled engine present: tier A runs the local JS build', async ({ open, page }) => {
  await withHeader(page, `${ORIGIN}/**/*.js`, STRICT_FILE_CSP);
  await open('index.html', { ignoreErrors: CSP_NOISE });
  await engineSettled(page);
  const d = await diag(page);
  expect(d).toMatchObject({ mode: 'asm', kind: 'own', source: 'JS (local)' });
  expect(d.attempts[0]).toMatchObject({ tier: 'A', path: 'wasm', source: 'local', ok: false });
  expect(d.attempts[0].ms).toBeLessThan(3000);
  expect(d.attempts.at(-1)).toMatchObject({ tier: 'A', path: 'asm', source: 'local', ok: true });
  await expect(page.locator('#engine-info')).toContainText('JS (local)');
});

test('host simulation (no bundled files, like the artifact host): strict CSP on own .js files + host page CSP -> tier A fails fast, tier B (blob) runs the JS build', async ({ open, page }) => {
  await withHeader(page, `${ORIGIN}/**/*.js`, STRICT_FILE_CSP);
  await withHeader(page, `${ORIGIN}/index.html`, HOST_PAGE_CSP);
  await blockLocalEngine(page); // after withHeader: later routes win
  const t0 = Date.now();
  await open('index.html', { ignoreErrors: CSP_NOISE });
  await engineSettled(page);
  const ms = Date.now() - t0;
  const d = await diag(page);
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
  expect(d.mode).toBe('asm'); // page CSP has no 'wasm-unsafe-eval'
  expect(d.kind).toBe('blob-import');
  expect(d.attempts[0]).toMatchObject({ tier: 'A', worker: 'own-file', ok: false });
  expect(d.attempts[0].ms).toBeLessThan(3000); // failed fast, not by a timeout
  expect(d.attempts.at(-1)).toMatchObject({ tier: 'B', worker: 'blob-import', path: 'asm', source: 'cdn', ok: true });
  expect(ms).toBeLessThan(20000);
  // the worker reported the CSP block of the CDN script in tier A
  expect(d.cspViolations.some((v) => /unpkg\.com/.test(v.blockedURI) && /script-src/.test(v.effectiveDirective))).toBe(true);
  await expect(page.locator('#engine-info')).toContainText('JS (CDN)');
  // fallback -> details visible with every attempt
  await expect(page.locator('#engine-details')).toBeVisible();
  await page.locator('#engine-details summary').click();
  const text = await page.locator('#engine-diag').textContent();
  expect(text).toContain('tier A · own-file worker');
  expect(text).toContain('FAILED');
  expect(text).toContain('tier B · blob-import worker · asm (cdn) · OK');
  expect(text).toContain('typeof WebAssembly=');
  expect(text).toContain('User agent:');
  expect(text).toMatch(/effective script-src/);
  test.info().annotations.push({ type: 'report', description: text });
  // and the bot actually plays
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 2 }));
  await play(page, 'e2', 'e4');
  await page.waitForFunction(() => window.schachpfad.game.history().length >= 2, null, { timeout: 15000 });
});

test('host page CSP alone (own files without CSP headers): engine starts', async ({ open, page }) => {
  await withHeader(page, `${ORIGIN}/index.html`, HOST_PAGE_CSP);
  await open('index.html', { ignoreErrors: CSP_NOISE });
  await engineSettled(page);
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
  const d = await diag(page);
  test.info().annotations.push({ type: 'path', description: `${d.source} via ${d.kind}` });
});

test('tier C: blob worker cannot importScripts own files -> blob built from fetched text runs the JS build', async ({ open, page }) => {
  // Page may only run its module files (path-specific sources); engine-worker.js is not allowed as a script,
  // but same-origin fetch is (connect-src 'self').
  await blockLocalEngine(page);
  const scriptSrc = MODULES.map((m) => `${ORIGIN}/${m}`).join(' ');
  await withHeader(page, `${ORIGIN}/index.html`, `script-src ${scriptSrc} https://unpkg.com; connect-src 'self'; worker-src 'self' blob:`);
  await withHeader(page, `${ORIGIN}/engine-worker.js*`, STRICT_FILE_CSP);
  await open('index.html', { ignoreErrors: CSP_NOISE });
  await engineSettled(page);
  const d = await diag(page);
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
  expect(d.kind).toBe('blob-inline');
  expect(d.mode).toBe('asm');
  expect(d.attempts.map((a) => `${a.tier}:${a.ok}`)).toEqual(expect.arrayContaining(['A:false', 'B:false', 'C:true']));
  for (const a of d.attempts.filter((x) => !x.ok)) expect(a.ms, `${a.tier}/${a.path}`).toBeLessThan(3000);
  const m = await page.evaluate(() => window.schachpfad.engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { level: 1 }));
  expect(m.from).toMatch(/^[a-h][1-8]$/);
});

test('everything blocked: unavailable within 20 s, details explain each tier, Copy details works', async ({ open, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
  await page.route('https://unpkg.com/**', (r) => r.abort());
  await withHeader(page, `${ORIGIN}/**/*.js`, STRICT_FILE_CSP);
  await withHeader(page, `${ORIGIN}/index.html`, HOST_PAGE_CSP);
  await blockLocalEngine(page); // after withHeader: later routes win
  const t0 = Date.now();
  await open('index.html', { ignoreErrors: [...CSP_NOISE, /unpkg/] });
  await engineSettled(page);
  expect(Date.now() - t0).toBeLessThan(20000);
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('failed');
  await expect(page.locator('#engine-msg')).toBeVisible();
  await expect(page.locator('#engine-details')).toBeVisible();
  const d = await diag(page);
  expect(d.attempts.length).toBeGreaterThanOrEqual(3);
  expect(d.attempts.every((a) => !a.ok && a.error)).toBe(true);
  expect(new Set(d.attempts.map((a) => a.tier))).toEqual(new Set(['A', 'B', 'C']));
  await page.locator('#engine-details summary').click();
  const copy = page.locator('#engine-copy');
  expect((await copy.boundingBox()).height).toBeGreaterThanOrEqual(44);
  expect((await page.locator('#engine-details summary').boundingBox()).height).toBeGreaterThanOrEqual(44);
  await copy.click();
  await expect(page.locator('#engine-copy-status')).toHaveText('Copied.');
  await page.locator('#engine-details').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-engine-details.png`), fullPage: true });
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain('Result: unavailable');
  expect(clip).toContain('tier C');
  // two players still work
  await play(page, 'e2', 'e4');
  expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['e4']);
});

test('Copy details falls back to selecting the text when the clipboard is blocked', async ({ open, page }) => {
  await page.route('https://unpkg.com/**', (r) => r.abort());
  await page.route(`${ORIGIN}/vendor/stockfish/**`, (r) => r.abort());
  await open('index.html', { ignoreErrors: [...CSP_NOISE, /unpkg/, /stockfish/] });
  await engineSettled(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('blocked')) }, configurable: true });
  });
  await page.locator('#engine-details summary').click();
  await page.locator('#engine-copy').click();
  await expect(page.locator('#engine-copy-status')).toContainText('selected');
  const sel = await page.evaluate(() => String(window.getSelection()));
  expect(sel).toContain('Schachpfad engine report');
});

test('sandboxed page with an opaque origin (sandbox allow-scripts): own-file worker refused, blob worker works', async ({ open, page }) => {
  // Every own file gets CORS (an opaque-origin page needs it for module scripts); the page is sandboxed.
  await page.route(`${ORIGIN}/**`, async (route) => {
    const res = await route.fetch();
    const headers = { ...res.headers(), 'access-control-allow-origin': '*' };
    if (route.request().url().endsWith('/index.html')) headers['content-security-policy'] = `sandbox allow-scripts; ${HOST_PAGE_CSP}`;
    await route.fulfill({ response: res, headers });
  });
  await open('index.html', { ignoreErrors: CSP_NOISE });
  await engineSettled(page);
  const d = await diag(page);
  test.info().annotations.push({ type: 'opaque', description: JSON.stringify(d.attempts) });
  expect(await page.evaluate(() => self.origin)).toBe('null');
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
  expect(d.attempts[0]).toMatchObject({ tier: 'A', ok: false });
  expect(d.attempts[0].ms).toBeLessThan(3000);
  expect(d.kind).not.toBe('own');
  const m = await page.evaluate(() => window.schachpfad.engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { level: 1 }));
  expect(m.from).toMatch(/^[a-h][1-8]$/);
});

test('normal start: details stay hidden, engine on tier A WASM', async ({ open }) => {
  const page = await open();
  await engineSettled(page);
  const d = await diag(page);
  expect(d).toMatchObject({ mode: 'wasm', kind: 'own' });
  expect(d.attempts.length).toBe(1);
  await expect(page.locator('#engine-details')).toBeHidden();
});
