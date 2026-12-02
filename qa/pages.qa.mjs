// GitHub Pages simulation (own server: qa/pages-serve.mjs, app/ under /shachpfad/, plain headers). Desktop only.
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeCdn, CDN_URLS } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'm2-report');
const PORT = 4198;
const SITE = `http://127.0.0.1:${PORT}/shachpfad/`;
let server;
test.beforeAll(async () => {
  server = spawn(process.execPath, [path.join(HERE, 'pages-serve.mjs'), String(PORT)], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { const r = await fetch(SITE); if (r.ok) break; } catch (_) { /* wait */ } await new Promise((r) => setTimeout(r, 100)); }
});
test.afterAll(() => server && server.kill());
test.beforeEach(() => test.skip(test.info().project.name !== 'desktop', 'desktop only'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function open(page, { block404 = [], noWasm = false, cdnDown = false, url = SITE } = {}) {
  const ctx = page.context();
  const log = { foreign: [], bad: [], errors: [], all: [] };
  ctx.on('request', (r) => { log.all.push(r.url()); if (!r.url().startsWith(SITE) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) log.foreign.push(r.url()); });
  ctx.on('response', (r) => { if (r.status() >= 400) log.bad.push(`${r.status()} ${r.url()}`); });
  page.on('pageerror', (e) => log.errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') log.errors.push('console: ' + m.text()); });
  page.on('dialog', (d) => { log.errors.push('dialog'); d.dismiss(); });
  await routeCdn(ctx);
  if (cdnDown) await ctx.route('https://unpkg.com/**', (r) => r.abort('connectionrefused'));
  for (const f of block404) await ctx.route(SITE + f, (r) => r.fulfill({ status: 404, contentType: 'text/html', body: '<h1>404</h1>' }));
  if (noWasm) {
    await ctx.route(new RegExp(`^${SITE.replace(/[.]/g, '\\.')}.*`), async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': "script-src 'self' https://unpkg.com" } });
    });
  }
  const t0 = Date.now();
  await page.goto(url);
  await page.waitForFunction(() => window.schachpfad && window.schachpfad.engineState !== 'loading', null, { timeout: 30000 });
  log.readyMs = Date.now() - t0;
  if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
  log.label = await page.locator('#engine-info').textContent();
  log.diag = await page.evaluate(() => window.schachpfad.engine.diagnostics().attempts.map((a) => `${a.tier}/${a.path}/${a.source} ${a.ok ? 'OK' : 'FAIL'} ${a.ms}ms ${a.error ? a.error.slice(0, 70) : ''}`));
  return log;
}
const save = (n, o) => fs.writeFileSync(path.join(OUT, `pages-${n}.json`), JSON.stringify(o, null, 1));
const yourMove = (page, t = 30000) => page.waitForFunction(() => { const s = window.schachpfad; return !s.thinking && (s.game.result() || s.game.turn() === s.session.userColor); }, null, { timeout: t });

test('pages: baseline -> WASM (local), zero foreign requests, no 4xx, subpath assets', async ({ page }) => {
  const log = await open(page);
  const pieces = await page.evaluate(() => [...document.querySelectorAll('img.cb-piece')].filter((i) => i.complete && i.naturalWidth > 0).length);
  const css = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  save('baseline', { ...log, pieces, css, all: undefined, own: log.all.filter((u) => u.startsWith(SITE)).map((u) => u.slice(SITE.length)) });
  expect(log.label).toContain('WASM (local)');
  expect(log.foreign).toEqual([]);
  expect(log.bad).toEqual([]);
  expect(log.errors).toEqual([]);
  expect(pieces).toBe(32);
  expect(css).not.toBe('rgba(0, 0, 0, 0)');
  // also: /shachpfad without slash redirects
  const r = await page.request.get(`http://127.0.0.1:${PORT}/shachpfad`, { maxRedirects: 0 });
  expect(r.status()).toBe(301);
});

test('pages: local .wasm 404 -> CDN WASM fallback', async ({ page }) => {
  const log = await open(page, { block404: ['vendor/stockfish/stockfish-19-lite-single.wasm'] });
  save('wasm404', { ...log, all: undefined });
  expect(log.label).toMatch(/WASM \(CDN\)/);
  expect(log.foreign.every((u) => CDN_URLS.includes(u))).toBe(true);
  expect(log.errors).toEqual([]);
  const m = await page.evaluate(() => window.schachpfad.engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { level: 5 }));
  expect(m.from).toMatch(/^[a-h][1-8]$/);
});

test('pages: WebAssembly blocked -> JS (local), no CDN request', async ({ page }) => {
  const log = await open(page, { noWasm: true });
  save('nowasm', { ...log, all: undefined });
  expect(log.label).toContain('JS (local)');
  expect(log.foreign).toEqual([]);
  const t = Date.now();
  const m = await page.evaluate(() => window.schachpfad.engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { level: 10 }));
  expect(m.from).toMatch(/^[a-h][1-8]$/);
  expect(Date.now() - t).toBeLessThan(4000);
});

test('pages: local wasm AND asm 404 + no CDN -> friendly failure, two-player still works', async ({ page }) => {
  const log = await open(page, { cdnDown: true, block404: ['vendor/stockfish/stockfish-19-lite-single.wasm', 'vendor/stockfish/stockfish-19-asm.js'] });
  save('allgone', { ...log, all: undefined });
  expect(log.readyMs).toBeLessThan(21000);
  await expect(page.locator('#engine-msg')).toBeVisible();
  await expect(page.locator('#engine-details')).toBeVisible();
  await page.locator('#btn-new').click();
  await expect(page.locator('#setup input[name="opponent"][value="bot"]')).toBeDisabled();
  await page.locator('#setup-start').click();
  await page.locator('.cb-sq[data-square="e2"]').click(); await page.locator('.cb-sq[data-square="e4"]').click();
  expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['e4']);
  expect(log.errors.filter((e) => !/Failed to load resource|ERR_CONNECTION_REFUSED/.test(e))).toEqual([]);
});

test('pages: full level-1 game, level-10 move, reload mid-think', async ({ page }) => {
  test.setTimeout(240000);
  const log = await open(page);
  await page.evaluate(() => { window.schachpfad.setBotDelayScale(0); window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 1 }); });
  for (let i = 0; i < 200; i++) {
    await yourMove(page);
    if (await page.evaluate(() => !!window.schachpfad.game.result())) break;
    await page.evaluate(() => { const g = window.schachpfad.game; const ms = g.chess.moves({ verbose: true }); const m = ms[Math.floor(Math.random() * ms.length)]; g.move({ from: m.from, to: m.to, promotion: 'q' }); });
  }
  const g1 = await page.evaluate(() => ({ r: window.schachpfad.game.result(), n: window.schachpfad.game.history().length, st: { ...window.schachpfad.stats } }));
  // level 10
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'b', level: 10 }));
  const t = Date.now();
  await yourMove(page);
  const l10 = { ms: Date.now() - t, h: await page.evaluate(() => window.schachpfad.game.history()) };
  // reload mid-think
  const m = await page.evaluate(() => { const x = window.schachpfad.game.chess.moves({ verbose: true })[0]; return [x.from, x.to]; });
  await page.evaluate(([a, b]) => window.schachpfad.game.move({ from: a, to: b }), m);
  await sleep(300);
  expect(await page.evaluate(() => window.schachpfad.thinking)).toBe(true);
  await page.reload();
  await page.waitForFunction(() => window.schachpfad && window.schachpfad.engineState !== 'loading', null, { timeout: 30000 });
  await yourMove(page);
  await sleep(3000);
  const after = await page.evaluate(() => ({ h: window.schachpfad.game.history(), s: window.schachpfad.session, setup: !document.getElementById('setup').hidden, orient: window.schachpfad.board.getOrientation() }));
  save('game', { g1: { reason: g1.r && g1.r.reason, plies: g1.n, botIllegal: g1.st.botIllegal, botFailures: g1.st.botFailures }, l10, after, foreign: log.foreign, errors: log.errors });
  expect(g1.r).toBeTruthy();
  expect(g1.st.botIllegal).toBe(0);
  expect(l10.h.length).toBe(1);
  expect(l10.ms).toBeLessThan(4000);
  expect(after.h.length).toBe(3);
  expect(after.s).toMatchObject({ mode: 'bot', level: 10, userColor: 'b' });
  expect(after.orient).toBe('black');
  expect(log.foreign).toEqual([]);
  expect(log.errors).toEqual([]);
});
