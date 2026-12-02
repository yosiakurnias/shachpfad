// Regression tests for the four QA defects found after the host hotfix (see HANDOFF.md, open issue #2).
import { test as base, expect } from '@playwright/test';
import { routeCdn, blockLocalEngine } from './helpers.mjs';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const MIDGAME = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9';
const ILLEGAL = '8/8/8/8/8/1k6/p7/1K6 b - - 0 1'; // makes Stockfish exit (validation switched off below)

const test = base.extend({
  open: async ({ page }, use) => {
    await routeCdn(page);
    const errors = [];
    let ignore = [];
    page.on('console', (m) => { if (m.type() === 'error' && !ignore.some((r) => r.test(m.text()))) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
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
const settled = (page, timeout = 30000) => page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout });
const NOISE = [/Failed to load resource/, /Refused to/, /MIME type/, /Failed to fetch/, /importScripts/, /unpkg/];

test('H1 a tier-C fetch that never answers cannot hang start-up: settles within the 20 s budget', async ({ open, page }) => {
  test.setTimeout(60000);
  // engine-worker.js with a wrong MIME type + nosniff: tiers A and B fail at once; tier C's fetch hangs
  await page.route('**/engine-worker.js*', async (route) => {
    if (route.request().resourceType() === 'fetch') return; // never answered
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), 'content-type': 'text/plain', 'x-content-type-options': 'nosniff' } });
  });
  const t0 = Date.now();
  await open('index.html', { ignoreErrors: NOISE });
  await settled(page, 40000);
  const ms = Date.now() - t0;
  expect(ms).toBeLessThan(25000);
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('failed');
  const d = await page.evaluate(() => window.schachpfad.engine.diagnostics());
  const c = d.attempts.filter((a) => a.tier === 'C');
  expect(c.length).toBeGreaterThan(0);
  expect(c[0].error).toContain('got no answer');
  await expect(page.locator('#engine-msg')).toBeVisible();
});

test('H2 WASM is only given up after two crashes IN A ROW; crash + good search + crash stays on WASM', async ({ open }) => {
  test.setTimeout(60000);
  const page = await open();
  await settled(page);
  const r = await page.evaluate(async ({ MIDGAME, ILLEGAL, START }) => {
    const { engine } = window.schachpfad;
    const killDuringSearch = async (level) => {
      const p = engine.bestMove(MIDGAME, { level });
      while (!(engine.current && engine.current.searching)) await new Promise((res) => setTimeout(res, 10));
      await new Promise((res) => setTimeout(res, 100));
      engine.worker.terminate();
      return p;
    };
    engine.silenceMs = 1500; // fast liveness for the test (600 ms was flaky under parallel load, also before the heartbeat change)
    const out = {};
    // crash -> restart -> retried search succeeds (resets the streak), twice
    await killDuringSearch(10);
    await killDuringSearch(10);
    out.afterSeparateCrashes = { mode: engine.mode, crashes: engine.crashes, streak: engine.wasmCrashStreak };
    // two crashes in a row (the retry crashes too)
    engine.validate = false;
    try { await engine.bestMove(ILLEGAL, { level: 3 }); out.rejected = false; } catch (e) { out.rejected = true; }
    engine.validate = true;
    out.streakAfterDouble = engine.wasmCrashStreak;
    const m = await engine.bestMove(START, { level: 3 });
    out.afterDouble = { mode: engine.mode, move: !!m, streak: engine.wasmCrashStreak };
    // the JS build ran a good search: the streak is reset, so the next restart tries WASM again
    await killDuringSearch(10);
    out.afterRecovery = { mode: engine.mode, streak: engine.wasmCrashStreak };
    engine.silenceMs = 0;
    return out;
  }, { MIDGAME, ILLEGAL, START });
  expect(r.afterSeparateCrashes).toEqual({ mode: 'wasm', crashes: 2, streak: 0 });
  expect(r.rejected).toBe(true);
  expect(r.streakAfterDouble).toBe(2);
  expect(r.afterDouble).toEqual({ mode: 'asm', move: true, streak: 0 });
  expect(r.afterRecovery).toEqual({ mode: 'wasm', streak: 0 });
});

test('H3 liveness: a worker that dies silently mid-search is noticed in ~2.5 s, not after the full watchdog', async ({ open }) => {
  const page = await open();
  await settled(page);
  const r = await page.evaluate(async (fen) => {
    const { engine } = window.schachpfad;
    const t0 = performance.now();
    const p = engine.bestMove(fen, { level: 10 }); // 1.6 s search; watchdog would be 6.6 s
    while (!(engine.current && engine.current.searching)) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 300));
    engine.worker.terminate();
    const m = await p;
    return { m, ms: performance.now() - t0, last: engine.lastCrash, crashes: engine.crashes };
  }, MIDGAME);
  expect(r.m.from).toMatch(/^[a-h][1-8]$/);
  expect(r.crashes).toBe(1);
  expect(r.last).toContain('silent for 2.5 s');
  expect(r.ms).toBeLessThan(7000); // detect ~2.8 s + restart + 1.6 s search (the watchdog path needs >= 8 s)
});

test('H3 liveness does not fire on healthy searches (levels 1-10 and a 4 s analysis)', async ({ open }) => {
  test.setTimeout(60000);
  const page = await open();
  await settled(page);
  const r = await page.evaluate(async (fen) => {
    const { engine } = window.schachpfad;
    for (let lv = 1; lv <= 10; lv++) await engine.bestMove(fen, { level: lv });
    const lines = await engine.analyse(fen, { movetime: 4000, multipv: 3 });
    const deep = await engine.analyse(fen, { depth: 18, multipv: 1 });
    return { crashes: engine.crashes, lines: lines.length, deep: deep.length };
  }, MIDGAME);
  expect(r).toEqual({ crashes: 0, lines: 3, deep: 1 });
});

test('H4 diagnostics never show "auto": every attempt names the path and source it tried', async ({ open, page }) => {
  await blockLocalEngine(page);
  await page.route('https://unpkg.com/**', (r) => r.abort());
  await page.route('**/engine-worker.js*', async (route) => {
    if (route.request().resourceType() === 'fetch') return route.fulfill({ status: 404, body: 'nope' });
    return route.fulfill({ status: 404, body: 'nope' }); // the worker never starts, so it never reports
  });
  await open('index.html', { ignoreErrors: NOISE });
  await settled(page);
  const d = await page.evaluate(() => window.schachpfad.engine.diagnostics());
  expect(d.attempts.length).toBeGreaterThan(0);
  for (const a of d.attempts) {
    expect(['wasm', 'asm']).toContain(a.path);
    expect(['local', 'cdn']).toContain(a.source);
  }
  await page.locator('#engine-details summary').click();
  const text = await page.locator('#engine-diag').textContent();
  expect(text).not.toContain('auto');
  expect(text).toMatch(/tier A · own-file worker · wasm \(local\) · FAILED/);
  expect(text).toContain('[worker never reported]');
});
