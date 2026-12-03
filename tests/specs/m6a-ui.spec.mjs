// M6a — progress sync, UI level (T3). The app runs in TWO browser contexts (a "phone" and a "laptop": separate
// localStorage) that share ONE fake db living in this Node process; every page gets a fake `window.claude`
// (`use("db")` / `use("user")`) whose calls go through exposed bindings. Nothing touches the real db or network.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { routeCdn, play } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '..', 'shots');
const REAL = JSON.parse(fs.readFileSync(path.resolve(HERE, '..', '..', 'app', 'puzzles', 'puzzles.json'), 'utf8'));
const MATE1 = '3pG7Q'; // white, mate in 1
const PUZ_ROW = REAL.find((p) => p[0] === MATE1);
const FIX = [[PUZ_ROW[0], PUZ_ROW[1], PUZ_ROW[2], 800, PUZ_ROW[4]]];
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// ---------------------------------------------------------------- the shared fake db
function makeBackend() {
  const b = {
    docs: new Map(), pages: new Set(), failSet: false, sets: [],
    list: () => [...b.docs].map(([id, data]) => ({ id, data })),
    async broadcast() {
      for (const p of [...b.pages]) await p.evaluate((docs) => window.__dbDeliver && window.__dbDeliver(docs), b.list()).catch(() => {});
    },
    put(key, data) { b.docs.set(`sync_${key}`, data); },
    get(key) { return b.docs.get(`sync_${key}`); },
  };
  return b;
}

const INIT = `(() => {
  const subs = new Set();
  const snap = (docs) => ({ docs: docs.map((d) => ({ id: d.id, exists: true, data: () => d.data, metadata: { fromCache: false } })), metadata: { fromCache: false, hasPendingWrites: false } });
  window.__dbDeliver = (docs) => { for (const s of [...subs]) s(snap(docs)); };
  window.__dbPaths = [];
  const db = { collection(path) {
    window.__dbPaths.push(path);
    return {
      doc(id) { return { async set(d) { const r = await window.__dbSet(id, JSON.parse(JSON.stringify(d))); if (r && r.err) throw r.err; } }; },
      onSnapshot(next) { subs.add(next); window.__dbGet().then((docs) => next(snap(docs))); return () => subs.delete(next); },
    };
  } };
  window.claude = { use: async (n) => (n === 'db' ? db : n === 'user' ? { id: async () => 'U1' } : null) };
})();`;

async function attach(page, backend) {
  await page.exposeFunction('__dbSet', async (id, data) => {
    if (backend.failSet) return { err: { code: 'resource_exhausted', message: 'test: offline' } };
    backend.docs.set(id, data);
    backend.sets.push(id);
    backend.broadcast();
    return {};
  });
  await page.exposeFunction('__dbGet', async () => backend.list());
  await page.addInitScript(INIT);
  backend.pages.add(page);
}

const test = base.extend({
  /** device(backend, {claude, hash, puzzles}) -> page (a new context = a new device). Console errors fail the test. */
  device: async ({ browser }, use, testInfo) => {
    const errors = [];
    const contexts = [];
    await use(async (backend, { claude = true, hash = '', puzzles = FIX, cancelSetup = true, seeds = null } = {}) => {
      const u = testInfo.project.use;
      const context = await browser.newContext({ baseURL: u.baseURL, viewport: u.viewport, hasTouch: u.hasTouch, isMobile: u.isMobile, deviceScaleFactor: u.deviceScaleFactor });
      contexts.push(context);
      const page = await context.newPage();
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
      await routeCdn(page);
      await page.route('**/puzzles/puzzles.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(puzzles) }));
      if (seeds) await page.addInitScript((kv) => { try { for (const [k, v] of Object.entries(kv)) if (localStorage.getItem(k) === null) localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* ignore */ } }, seeds);
      if (claude) await attach(page, backend);
      await page.goto(`index.html${hash}`);
      await page.waitForFunction(() => !!window.schachpfad);
      if (claude) await expect.poll(() => page.evaluate(() => window.schachpfad.sync.state().ready), { timeout: 8000 }).toBe(true);
      if (cancelSetup && await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      return page;
    });
    for (const c of contexts) await c.close();
    expect(errors, 'console / page errors').toEqual([]);
  },
});

const flush = (page) => page.evaluate(() => window.schachpfad.sync.flush());
const fenOf = (page) => page.evaluate(() => window.schachpfad.game.fen());
const movesOf = (page) => page.evaluate(() => window.schachpfad.game.uciHistory());
const syncState = (page) => page.evaluate(() => window.schachpfad.sync.state());
const openSettings = async (page) => { await page.locator('#btn-settings').click(); await expect(page.locator('#settings-sheet')).toBeVisible(); };
const syncText = (page) => page.locator('#set-sync').innerText();
const poll = (fn, timeout = 15000) => expect.poll(fn, { timeout, intervals: [200, 300, 500] });
const mv = (page, uci) => play(page, uci.slice(0, 2), uci.slice(2, 4));

const cur = (page) => page.evaluate(() => window.schachpfad.puzzles.current());
const progress = (page) => page.evaluate(() => window.schachpfad.puzzles.progress());
async function solveMate1(page) {
  const moves = PUZ_ROW[2].split(' ');
  await poll(async () => (await cur(page))?.state, 8000).toBe('user');
  await mv(page, moves[1]);
  await poll(async () => (await cur(page))?.state, 8000).toBe('solved');
}

// ---------------------------------------------------------------- D3 / S4: no window.claude
test('no window.claude: "not available here", everything works, nothing breaks', async ({ device }) => {
  const page = await device(makeBackend(), { claude: false });
  expect(await page.evaluate(() => typeof window.claude)).toBe('undefined');
  expect((await syncState(page)).status).toBe('unavailable');
  await openSettings(page);
  await expect(page.locator('#set-sync')).toHaveText('Sync: not available here (on this device only)');
  await page.locator('#settings-close').click();
  await mv(page, 'e2e4');
  await mv(page, 'e7e5');
  expect(await movesOf(page)).toEqual(['e2e4', 'e7e5']);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  expect(await movesOf(page)).toEqual(['e2e4', 'e7e5']); // still saved on the device
});

for (const [name, claude] of [['null', 'window.claude = { use: async () => null };'], ['rejects', "window.claude = { use: async () => { throw Object.assign(new Error('x'), { code: 'not_granted' }); } };"], ['no use()', 'window.claude = {};']]) {
  test(`window.claude that cannot give db (${name}): local only, no errors`, async ({ device }) => {
    const backend = makeBackend();
    const page = await device(backend, { claude: false });
    await page.addInitScript(claude);
    await page.reload();
    await page.waitForFunction(() => !!window.schachpfad);
    await expect.poll(async () => (await syncState(page)).status).toBe('unavailable');
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await mv(page, 'd2d4');
    expect(await movesOf(page)).toEqual(['d2d4']);
    expect(backend.sets).toEqual([]);
  });
}

// ---------------------------------------------------------------- S3 / S5: phone -> laptop
test('solve a puzzle on A -> the rating and attempt appear on B without a reload', async ({ device }) => {
  const backend = makeBackend();
  const a = await device(backend, { hash: '#puzzles' });
  const b = await device(backend, { hash: '#puzzles' });
  const before = (await progress(b)).rating;
  await solveMate1(a);
  await flush(a);
  const pa = await progress(a);
  expect(pa.attempts.map((x) => x.id)).toContain(MATE1);
  expect(pa.rating).not.toBe(before);
  await poll(async () => (await progress(b)).attempts.map((x) => x.id)).toContain(MATE1);
  const pb = await progress(b);
  expect(pb.rating).toBe(pa.rating);
  await expect(b.locator('#pz-rating')).toHaveText(await a.locator('#pz-rating').innerText());
  expect(Object.keys(backend.get('puzzles.v1'))).toEqual(expect.arrayContaining(['v', 'value', 'updatedAt', 'device']));
  expect(await a.evaluate(() => window.__dbPaths)).toEqual(['data/users/U1']);
  // the sync status says so (S4)
  await openSettings(b);
  await expect(b.locator('#set-sync')).toHaveText(/^Sync: on — last synced \d\d:\d\d$/);
});

test('moves on A -> B shows the game once it is idle; B continues and A follows', async ({ device }) => {
  const backend = makeBackend();
  const a = await device(backend);
  await mv(a, 'e2e4'); await mv(a, 'e7e5'); await mv(a, 'g1f3');
  await flush(a);
  const b = await device(backend, { cancelSetup: false }); // a new device: first visit
  await poll(() => movesOf(b)).toEqual(['e2e4', 'e7e5', 'g1f3']); // adopted without doing anything (S5)
  await expect(b.locator('#setup')).toBeHidden(); // the first-visit sheet gave way to the adopted game
  expect(await fenOf(b)).toBe(await fenOf(a));
  await mv(b, 'b8c6');
  await flush(b);
  await poll(() => movesOf(a)).toEqual(['e2e4', 'e7e5', 'g1f3', 'b8c6']);
});

test('a remote game waits while a finger is on the board, then appears (a local move is never lost)', async ({ device }) => {
  const backend = makeBackend();
  const a = await device(backend);
  const b = await device(backend);
  await mv(a, 'e2e4'); await flush(a);
  await poll(() => movesOf(b)).toEqual(['e2e4']);
  await b.waitForTimeout(1700); // quiet on B
  // B presses a black piece and holds
  const box = await b.locator('.cb-sq[data-square="g8"]').boundingBox();
  await b.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await b.mouse.down();
  await mv(a, 'e7e5'); await flush(a);
  await b.waitForTimeout(3500);
  expect(await movesOf(b)).toEqual(['e2e4']); // held back
  await b.mouse.up();
  await poll(() => movesOf(b)).toEqual(['e2e4', 'e7e5']);
});

test('simultaneous edits on A and B resolve by last-writer-wins: both end on the same game, no errors', async ({ device }) => {
  const backend = makeBackend();
  const a = await device(backend);
  const b = await device(backend);
  await mv(a, 'e2e4'); await flush(a);
  await poll(() => movesOf(b)).toEqual(['e2e4']);
  await mv(a, 'e7e5');
  await mv(b, 'c7c5'); // black to move on both: two different replies, before either has synced
  await Promise.all([flush(a), flush(b)]);
  await poll(async () => (await fenOf(a)) === (await fenOf(b)), 20000).toBe(true);
  const m = await movesOf(a);
  expect(m).toHaveLength(2);
  expect(['e7e5', 'c7c5']).toContain(m[1]);
  expect(await movesOf(b)).toEqual(m);
  // and they stay settled
  const n = backend.sets.length;
  await a.waitForTimeout(3500);
  expect(backend.sets.length).toBeLessThanOrEqual(n + 1);
});

// ---------------------------------------------------------------- S4: offline and catching up
test('offline (db writes fail): status says so, playing continues, it catches up later', async ({ device }) => {
  const backend = makeBackend();
  const a = await device(backend);
  const b = await device(backend);
  backend.failSet = true;
  await mv(b, 'e2e4'); await mv(b, 'e7e5');
  await flush(b);
  expect((await syncState(b)).status).toBe('offline');
  await openSettings(b);
  await expect(b.locator('#set-sync')).toHaveText('Sync: offline, changes saved on this device');
  await b.locator('#settings-close').click();
  await mv(b, 'g1f3'); // playing still works
  expect(await movesOf(b)).toEqual(['e2e4', 'e7e5', 'g1f3']);
  expect(await movesOf(a)).toEqual([]);
  backend.failSet = false;
  await b.evaluate(() => window.schachpfad.sync.retry());
  await flush(b);
  await poll(() => movesOf(a)).toEqual(['e2e4', 'e7e5', 'g1f3']);
  expect((await syncState(b)).status).toBe('on');
});

test('coming back to the page (visibilitychange) retries a failed sync', async ({ device }) => {
  const backend = makeBackend();
  const a = await device(backend);
  backend.failSet = true;
  await mv(a, 'd2d4');
  await flush(a);
  expect((await syncState(a)).status).toBe('offline');
  backend.failSet = false;
  await a.waitForTimeout(5200); // retries are rate limited
  await a.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await poll(async () => (await syncState(a)).status, 8000).toBe('on');
  await poll(() => backend.get('game')?.value?.moves).toEqual(['d2d4']);
});

// ---------------------------------------------------------------- S6: untrusted remote data
test('malformed remote docs are ignored: the app starts, plays and keeps its own data', async ({ device }) => {
  const backend = makeBackend();
  const far = Date.now() + 1e9;
  backend.put('game', { v: 1, value: { v: 1, startFen: 'garbage', moves: ['e2e4'] }, updatedAt: far, device: 'x' });
  backend.put('puzzles.v1', { v: 1, value: 'rating=9999', updatedAt: far, device: 'x' });
  backend.put('practice.v1', { v: 1, value: [{ id: 'p1', startFen: '8/8/8/8/8/8/8/8 w - - 0 1', level: 2, color: 'w', moves: [] }], updatedAt: far, device: 'x' });
  backend.put('setup', { v: 1, value: { opponent: '<b>', color: 'z', level: 1000 }, updatedAt: far, device: 'x' });
  backend.put('coach.v1', { v: 1, value: { day: 'x', calls: 'many' }, updatedAt: far, device: 'x' });
  backend.put('analysis.v1', 'junk');
  const a = await device(backend, { hash: '#puzzles' });
  expect((await syncState(a)).status).toBe('on');
  expect((await progress(a)).rating).toBe(800);
  await a.locator('#mode-play').click();
  if (await a.locator('#setup').isVisible()) await a.locator('#setup-cancel').click(); // first visit in Play
  await mv(a, 'e2e4');
  expect(await movesOf(a)).toEqual(['e2e4']);
  await expect(a.locator('#btn-practice-list')).toBeHidden();
  await flush(a);
});

// ---------------------------------------------------------------- practice list, live
test('the practice list follows the other device (button and open sheet), immediately', async ({ device }) => {
  const backend = makeBackend();
  const entry = (id) => ({ id, startFen: START, level: 2, color: 'w', sourceGameDate: '2026-12-01', mistakeSan: 'e4', moves: [], status: 'unfinished' });
  backend.put('practice.v1', { v: 1, value: [entry('p1')], updatedAt: Date.now() - 5000, device: 'x' });
  const a = await device(backend);
  await expect(a.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)'); // adopted on first run
  await a.locator('#btn-practice-list').click();
  await expect(a.locator('#practice-list .pr-row')).toHaveCount(1);
  backend.put('practice.v1', { v: 1, value: [entry('p2'), entry('p1')], updatedAt: Date.now() + 1000, device: 'x' });
  await backend.broadcast();
  await expect(a.locator('#practice-list .pr-row')).toHaveCount(2);
  await a.locator('#practice-close').click();
  await expect(a.locator('#btn-practice-list')).toHaveText('Unfinished practice (2)');
});

// ---------------------------------------------------------------- layout of the status line
test('Settings sync line: readable and inside the sheet at 360x740, 740x360 and 1280x800, light and dark', async ({ device }, testInfo) => {
  const backend = makeBackend();
  const a = await device(backend);
  await openSettings(a);
  for (const [w, h] of [[360, 740], [740, 360], [1280, 800]]) {
    for (const scheme of ['light', 'dark']) {
      await a.setViewportSize({ width: w, height: h });
      await a.emulateMedia({ colorScheme: scheme });
      const r = await a.evaluate(() => {
        const line = document.querySelector('#set-sync').getBoundingClientRect();
        const sheet = document.querySelector('#settings-sheet .sheet').getBoundingClientRect();
        const done = document.querySelector('#settings-close').getBoundingClientRect();
        const cs = getComputedStyle(document.querySelector('#set-sync'));
        const bg = getComputedStyle(document.querySelector('#settings-sheet .sheet')).backgroundColor;
        return { line: { l: line.left, r: line.right, h: line.height }, sheet: { l: sheet.left, r: sheet.right }, done: { h: done.height, w: done.width }, color: cs.color, bg, hscroll: document.documentElement.scrollWidth > document.documentElement.clientWidth };
      });
      const label = `${w}x${h} ${scheme}`;
      expect(r.hscroll, label).toBe(false);
      expect(r.line.l, label).toBeGreaterThanOrEqual(r.sheet.l - 0.5);
      expect(r.line.r, label).toBeLessThanOrEqual(r.sheet.r + 0.5);
      expect(r.done.h, label).toBeGreaterThanOrEqual(44);
      expect(r.color, `${label}: text must differ from the sheet background`).not.toBe(r.bg);
      await expect(a.locator('#set-sync')).toBeInViewport();
    }
  }
  await a.screenshot({ path: path.join(SHOTS, `m6a-settings-${testInfo.project.name}.png`) });
});

// ---------------------------------------------------------------- regression: the practice mistake card is part of the idle gate
test('a remote game waits while the practice mistake card is shown, then is applied (QA: S3 gate)', async ({ device }) => {
  const backend = makeBackend();
  const PFEN = '3r2k1/8/8/8/8/8/PPP5/3Q2K1 w - - 0 1';
  const game = { v: 1, mode: 'bot', userColor: 'w', level: 1, startFen: PFEN, moves: [], resigned: null, orientation: 'white', date: '2026-12-01', practice: { id: 'pA', mistakeSan: 'Bc4', cleared: 0, marks: {}, outcome: null } };
  const entry = { id: 'pA', startFen: PFEN, level: 1, color: 'w', sourceGameDate: '2026-12-01', mistakeSan: 'Bc4', moves: [], status: 'unfinished' };
  const a = await device(backend, { seeds: { 'schachpfad.game': game, 'schachpfad.practice.v1': [entry] } });
  await a.evaluate(() => window.schachpfad.setBotDelayScale(0));
  await a.evaluate((pf) => window.schachpfad.review.setAnalyser(async (fen) => (fen.startsWith(pf.split(' ')[0]) && fen === pf ? { score: { scoreCp: 500 }, best: null } : { score: { scoreCp: 250 }, best: null })), PFEN);
  await mv(a, 'g1h1');
  await expect(a.locator('#mistake-card')).toBeVisible();
  await flush(a);
  // the other device's newer game arrives while the card is up
  backend.put('game', { v: 1, value: { v: 1, mode: 'human', userColor: 'w', level: 2, startFen: START, moves: ['e2e4', 'e7e5'], resigned: null, orientation: 'white', date: '2026-12-03' }, updatedAt: Date.now() + 5000, device: 'other' });
  await backend.broadcast();
  await a.waitForTimeout(3500);
  expect(await movesOf(a)).toEqual(['g1h1']); // held back (before the fix: replaced under the card)
  expect((await syncState(a)).deferred).toContain('game');
  await a.locator('#mc-playon').click();
  await poll(() => movesOf(a)).toEqual(['e2e4', 'e7e5']); // applied once idle, not dropped
});
