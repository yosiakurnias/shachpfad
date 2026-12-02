// M2 — bot games with Stockfish.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { sq, play, press, drag, pieceOn, movesText, routeCdn, CDN_PREFIX, blockLocalEngine } from './helpers.mjs';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'shots');
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// Fixture: `open(url, opts)` loads the app and records console / page errors; checked after the test.
const test = base.extend({
  open: async ({ page }, use) => {
    await routeCdn(page); // tests may add routes later; later routes take precedence
    const errors = [];
    let ignore = [];
    page.on('console', (m) => { if (m.type() === 'error' && !ignore.some((r) => r.test(m.text()))) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
    page.on('requestfailed', (r) => { if (!ignore.some((x) => x.test(r.url()))) errors.push(`request failed: ${r.url()}`); });
    await use(async (url = 'index.html', { ignoreErrors = [], keepSheet = false } = {}) => {
      ignore = ignoreErrors;
      await page.goto(url);
      await page.waitForFunction(() => !!window.schachpfad);
      if (!keepSheet && await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      return page;
    });
    expect(errors, 'console / page errors').toEqual([]);
  },
});

const engineReady = (page) => page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 30000 });
const hist = (page) => page.evaluate(() => window.schachpfad.game.history());
const startBot = (page, opts) => page.evaluate((o) => { window.schachpfad.startGame({ mode: 'bot', ...o }); }, opts);
const waitPlies = (page, n, timeout = 15000) => page.waitForFunction((k) => window.schachpfad.game.history().length >= k, n, { timeout });
const waitYourMove = (page, timeout = 15000) => page.waitForFunction(() => {
  const s = window.schachpfad;
  return !s.thinking && (s.game.result() || s.game.turn() === s.session.userColor);
}, null, { timeout });

/** Start a bot game through the real setup sheet. */
async function setupViaSheet(page, { opponent = 'bot', color = 'w', level = 1 } = {}) {
  if (!(await page.locator('#setup').isVisible())) await page.locator('#btn-new').click();
  await page.locator(`#setup input[name="opponent"][value="${opponent}"] + span`).click();
  if (opponent === 'bot') {
    await page.locator(`#setup input[name="color"][value="${color}"] + span`).click();
    await page.locator('#level').fill(String(level));
  }
  await page.locator('#setup-start').click();
  await expect(page.locator('#setup')).toBeHidden();
}

// ---------- E1–E3 engine ----------
for (const [hash, mode] of [['#engine-wasm', 'wasm'], ['#engine-asm', 'asm']]) {
  test(`E3 engine starts on the ${mode} path and answers UCI requests`, async ({ open }) => {
    const page = await open(`index.html${hash}`);
    await engineReady(page);
    expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
    await expect(page.locator('#engine-info')).toHaveAttribute('data-mode', mode);
    await expect(page.locator('#engine-info')).toContainText(mode === 'wasm' ? 'WASM' : 'JS');
    const r2 = await page.evaluate(async (START_FEN) => {
      const { engine } = window.schachpfad;
      const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 2 3';
      const best = await engine.bestMove(fen, { level: 8 });
      const lines = await engine.analyse(fen, { depth: 6, multipv: 3 });
      const a = engine.bestMove(START_FEN, { level: 1 });
      const b = engine.bestMove(fen, { level: 1 });
      engine.stop();
      const c = await engine.bestMove(fen, { level: 10 });
      const d = await engine.analyse(START_FEN, { movetime: 200, multipv: 2 });
      return { best, lines, a: await a, b: await b, c, d };
    }, START);
    expect(r2.best).toMatchObject({ from: 'f3', to: 'f7', san: 'Qxf7#' });
    expect(r2.lines.length).toBe(3);
    expect(r2.lines[0]).toMatchObject({ move: 'f3f7', san: 'Qxf7#', mate: 1 });
    expect(r2.lines[1].scoreCp).toEqual(expect.any(Number));
    expect(r2.lines[1].pv.length).toBeGreaterThan(0);
    expect(r2.a).toBeNull(); // cancelled by stop()
    expect(r2.b).toBeNull();
    expect(r2.c.san).toBe('Qxf7#'); // the answer belongs to this request, not a stale one
    expect(r2.d.length).toBe(2);
    expect(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].includes(r2.d[0].move[0])).toBe(true);
  });
}

test('E3 auto mode picks WASM; a CSP that forbids WebAssembly falls back to the JS build', async ({ open, page }) => {
  // Serve the worker script with a CSP lacking 'wasm-unsafe-eval' (like a strict host might).
  await page.route('**/engine-worker.js*', async (route) => {
    const res = await route.fetch();
    // CDN scripts allowed (like the host), but no 'wasm-unsafe-eval'
    await route.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': "script-src 'self' https://unpkg.com/ https://cdn.jsdelivr.net/npm/" } });
  });
  await open('index.html');
  await engineReady(page);
  await expect(page.locator('#engine-info')).toHaveAttribute('data-mode', 'asm');
  const m = await page.evaluate(() => window.schachpfad.engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { level: 3 }));
  expect(m.from).toMatch(/^[a-h][1-8]$/);
});

test('E3 auto mode without restrictions uses the bundled (local) WASM', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  await expect(page.locator('#engine-info')).toHaveAttribute('data-mode', 'wasm');
  await expect(page.locator('#engine-info')).toContainText('WASM (local)');
});

test('E3 CSP connect-src blocks the CDN: the local WASM is unaffected', async ({ open, page }) => {
  await page.route('**/engine-worker.js*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': "script-src 'self' 'wasm-unsafe-eval' https://unpkg.com/; connect-src 'self'" } });
  });
  await open('index.html', { ignoreErrors: [/Content Security Policy/, /Refused to connect/, /Failed to fetch/] });
  await engineReady(page);
  await expect(page.locator('#engine-info')).toContainText('WASM (local)');
});

test('E3 no local files + CSP connect-src blocks the CDN .wasm download -> JS build from the CDN, quickly', async ({ open, page }) => {
  await blockLocalEngine(page);
  // WebAssembly is allowed and CDN scripts are allowed, but fetch() to the CDN is not (connect-src 'self').
  await page.route('**/engine-worker.js*', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': "script-src 'self' 'wasm-unsafe-eval' https://unpkg.com/; connect-src 'self'" } });
  });
  const t0 = Date.now();
  await open('index.html', { ignoreErrors: [/Content Security Policy/, /Refused to connect/, /Failed to fetch/] });
  await engineReady(page);
  const ms = Date.now() - t0;
  await expect(page.locator('#engine-info')).toHaveAttribute('data-mode', 'asm');
  await expect(page.locator('#engine-info')).toContainText('JS (CDN)');
  expect(ms).toBeLessThan(10000);
  const m = await page.evaluate(() => window.schachpfad.engine.bestMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { level: 2 }));
  expect(m.from).toMatch(/^[a-h][1-8]$/);
});

test('E3 no local files + CDN .wasm fetch fails -> JS build from the CDN takes over, quickly', async ({ open, page }) => {
  await blockLocalEngine(page);
  await page.route(`${CDN_PREFIX}*.wasm`, (r) => r.abort());
  const t0 = Date.now();
  await open('index.html', { ignoreErrors: [/\.wasm/, /Failed to load resource/, /Failed to fetch/] });
  await engineReady(page);
  expect(Date.now() - t0).toBeLessThan(10000);
  await expect(page.locator('#engine-info')).toHaveAttribute('data-mode', 'asm');
  await expect(page.locator('#engine-info')).toContainText('JS (CDN)');
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
});

test('E4 local files missing AND CDN unreachable: friendly message within 10 s, two-player mode works', async ({ open, page }) => {
  await blockLocalEngine(page);
  await page.route(`${CDN_PREFIX}**`, (r) => r.abort());
  const t0 = Date.now();
  await open('index.html', { keepSheet: true, ignoreErrors: [/stockfish/, /unpkg/, /Failed to load resource/, /Failed to fetch/] });
  await engineReady(page);
  expect(Date.now() - t0).toBeLessThan(10000);
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('failed');
  await expect(page.locator('#engine-msg')).toBeVisible();
  await expect(page.locator('#engine-msg')).toContainText('two-player');
  await expect(page.locator('#engine-info')).toContainText('unavailable');
  // setup sheet: Bot disabled, two players chosen, explanation shown
  await expect(page.locator('#setup')).toBeVisible();
  await expect(page.locator('#setup input[name="opponent"][value="bot"]')).toBeDisabled();
  await expect(page.locator('#setup input[name="opponent"][value="human"]')).toBeChecked();
  await expect(page.locator('#setup-engine-msg')).toBeVisible();
  await page.locator('#setup-start').click();
  await play(page, 'e2', 'e4');
  await play(page, 'e7', 'e5');
  expect(await movesText(page)).toBe('1. e4 e5');
  await expect(page.locator('#opponent')).toHaveText('Two players');
});

test('E4 own engine files missing too: same friendly fallback', async ({ open, page }) => {
  await page.route('**/vendor/stockfish/**', (r) => r.abort());
  await page.route(`${CDN_PREFIX}**`, (r) => r.abort());
  await open('index.html', { ignoreErrors: [/stockfish/, /unpkg/, /Failed to load resource/, /Failed to fetch/] });
  await engineReady(page);
  expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('failed');
  await expect(page.locator('#engine-msg')).toBeVisible();
  await play(page, 'e2', 'e4');
  expect(await movesText(page)).toBe('1. e4');
});

// ---------- G1 setup sheet ----------
test('G1 setup sheet: options, level names, controls >= 44px, remembers choices', async ({ open, page }) => {
  await open('index.html', { keepSheet: true });
  const sheet = page.locator('#setup');
  await expect(sheet).toBeVisible(); // first visit
  const vp = page.viewportSize();
  const box = await page.locator('#setup-form').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
  for (const el of await page.locator('#setup .seg span, #setup .btn, #setup input[type=range]').all()) {
    const b = await el.boundingBox();
    expect(b.height, await el.evaluate((e) => e.outerHTML.slice(0, 60))).toBeGreaterThanOrEqual(44);
    expect(b.width).toBeGreaterThanOrEqual(44);
  }
  // level names + ratings
  await page.locator('#level').fill('1');
  await expect(page.locator('#level-out')).toHaveText('1 · Squire ~400');
  await page.locator('#level-up').click();
  await expect(page.locator('#level-out')).toHaveText('2 · Archer ~600');
  await page.locator('#level').fill('10');
  await expect(page.locator('#level-out')).toHaveText('10 · King ~2700+');
  await page.locator('#level-down').click();
  await page.locator('#level-down').click();
  await page.locator('#level-down').click();
  await page.locator('#level-down').click();
  await page.locator('#level-down').click();
  await page.locator('#level-down').click();
  await expect(page.locator('#level-out')).toHaveText('4 · Knight ~1000');
  // two players hides colour + level
  await page.locator('#setup input[name="opponent"][value="human"] + span').click();
  await expect(page.locator('#level-field')).toBeHidden();
  await page.locator('#setup input[name="opponent"][value="bot"] + span').click();
  await expect(page.locator('#level-field')).toBeVisible();
  await page.locator('#setup input[name="color"][value="b"] + span').click();
  await page.locator('#setup-start').click();
  await expect(sheet).toBeHidden();
  await expect(page.locator('#opponent')).toHaveAttribute('aria-label', 'vs 4 · Knight ~1000');
  await expect(page.locator('#opponent')).toContainText('vs Knight');
  await expect(page.locator('#opponent')).toContainText('Level 4'); // G7

  // remembered after reload
  await page.evaluate(() => localStorage.removeItem('schachpfad.game'));
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(sheet).toBeVisible();
  await expect(page.locator('#setup input[name="color"][value="b"]')).toBeChecked();
  await expect(page.locator('#setup input[name="opponent"][value="bot"]')).toBeChecked();
  await expect(page.locator('#level')).toHaveValue('4');
  await page.locator('#setup-cancel').click();
  await expect(sheet).toBeHidden();
});

test('G1 storage blocked: app still works (localStorage throws)', async ({ open, page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });
  });
  await open('index.html', { keepSheet: true });
  await setupViaSheet(page, { opponent: 'human' });
  await play(page, 'e2', 'e4');
  expect(await movesText(page)).toBe('1. e4');
});

// ---------- G2 / G3 / L4 ----------
test('G2 playing Black: board flips, bot opens, only your pieces move on your turn', async ({ open }) => {
  const page = await open('index.html', { keepSheet: true });
  await setupViaSheet(page, { color: 'b', level: 1 });
  expect(await page.evaluate(() => window.schachpfad.board.getOrientation())).toBe('black');
  const grid = await page.locator('.cb-grid').boundingBox();
  const bl = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y).closest('.cb-sq').dataset.square,
    { x: grid.x + 5, y: grid.y + grid.height - 5 });
  expect(bl).toBe('h8');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'thinking');
  await expect(page.locator('#status-text')).toContainText('Squire is thinking');
  await waitPlies(page, 1);
  await waitYourMove(page);
  await expect(page.locator('#status-text')).toHaveText('Your move');
  const h = await hist(page);
  expect(h.length).toBe(1);
  // cannot move the bot's (white) pieces
  const before = await page.evaluate(() => window.schachpfad.game.fen());
  await drag(page, 'b1', 'c3');
  await drag(page, 'g1', 'f3');
  expect(await page.evaluate(() => window.schachpfad.game.fen())).toBe(before);
  // your move -> bot answers automatically
  await play(page, 'e7', 'e5');
  // while the bot thinks your pieces are locked
  await drag(page, 'd7', 'd5');
  await waitPlies(page, 3);
  expect((await hist(page))[1]).toBe('e5');
  expect((await hist(page)).length).toBe(3);
});

test('G3 bot move slides (~200 ms) with last-move highlight; L4 natural delay >= 400 ms', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  await startBot(page, { color: 'w', level: 1 });
  // watch for an animation on a piece image
  await page.evaluate(() => {
    window.__anim = [];
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const a = orig.apply(this, args);
      if (this.classList && this.classList.contains('cb-piece')) window.__anim.push({ sq: this.parentElement.dataset.square, dur: args[1].duration });
      return a;
    };
  });
  const t0 = Date.now();
  await play(page, 'e2', 'e4');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'thinking');
  await waitPlies(page, 2);
  const dt = Date.now() - t0;
  expect(dt).toBeGreaterThanOrEqual(400);
  expect(dt).toBeLessThan(3000);
  const last = await page.evaluate(() => window.schachpfad.game.lastMove());
  const anim = await page.evaluate(() => window.__anim);
  expect(anim).toContainEqual({ sq: last[1], dur: 200 });
  await expect(sq(page, last[0])).toHaveClass(/last-move/);
  await expect(sq(page, last[1])).toHaveClass(/last-move/);
  const times = await page.evaluate(() => window.schachpfad.stats.botTimes);
  expect(Math.max(...times)).toBeLessThan(1500);
});

test('G3 bot promotes', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  // White's king is boxed in by the queen on c2: the pawn must promote
  await startBot(page, { color: 'b', level: 8, fen: '8/P6k/8/8/8/8/2q5/K7 w - - 0 1' });
  await waitPlies(page, 1);
  const h = await hist(page);
  expect(h[0]).toMatch(/^a8=[QRBN]/);
  expect(await pieceOn(page, 'a8')).toBe('w' + h[0][3].toLowerCase());
  await expect(page.locator('#promo')).toBeHidden();
});

// ---------- G4 undo ----------
test('G4 undo while the bot is thinking cancels cleanly; undo after reply takes back two plies', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  await startBot(page, { color: 'w', level: 10 }); // slowest level -> long think
  await play(page, 'e2', 'e4');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'thinking');
  await page.waitForTimeout(300);
  await page.locator('#btn-undo').click();
  expect(await hist(page)).toEqual([]);
  expect(await page.evaluate(() => window.schachpfad.game.fen())).toBe(START);
  await expect(page.locator('#status-text')).toHaveText('Your move');
  // no stray bot move appears later
  await page.waitForTimeout(3500);
  expect(await hist(page)).toEqual([]);
  expect(await page.evaluate(() => window.schachpfad.stats.botMoves)).toBe(0);

  // normal play continues, and undo takes back your move + the reply
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 2 }));
  await play(page, 'd2', 'd4');
  await waitPlies(page, 2);
  await waitYourMove(page);
  await play(page, 'c2', 'c4');
  await waitPlies(page, 4);
  await waitYourMove(page);
  const h4 = await hist(page);
  await page.locator('#btn-undo').click();
  expect(await hist(page)).toEqual(h4.slice(0, 2));
  await expect(page.locator('#status-text')).toHaveText('Your move');
  await page.locator('#btn-undo').click();
  expect(await hist(page)).toEqual([]);
  await expect(page.locator('#btn-undo')).toBeDisabled();
  await page.waitForTimeout(1200);
  expect(await hist(page)).toEqual([]); // the bot does not "answer" an undo
});

test('G4 as Black, undo never removes the bot\'s opening move alone', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  await startBot(page, { color: 'b', level: 1 });
  await waitPlies(page, 1);
  await waitYourMove(page);
  await expect(page.locator('#btn-undo')).toBeDisabled();
  const first = await hist(page);
  const dests = await page.evaluate(() => window.schachpfad.game.dests());
  const from = Object.keys(dests)[0];
  await play(page, from, dests[from][0].to);
  await waitPlies(page, 3);
  await waitYourMove(page);
  await page.locator('#btn-undo').click();
  expect(await hist(page)).toEqual(first);
});

// ---------- G5 resign / result wording ----------
test('G5 resign with in-page confirm; result names the winner and level', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  await startBot(page, { color: 'w', level: 3 });
  await page.locator('#btn-resign').click();
  await expect(page.locator('#confirm')).toBeVisible();
  for (const id of ['#confirm-yes', '#confirm-no']) {
    const b = await page.locator(id).boundingBox();
    expect(b.height).toBeGreaterThanOrEqual(44);
  }
  await page.locator('#confirm-no').click();
  await expect(page.locator('#confirm')).toBeHidden();
  expect(await page.evaluate(() => window.schachpfad.game.result())).toBeNull();
  await page.locator('#btn-resign').click();
  await page.locator('#confirm-yes').click();
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('The bot won');
  await expect(page.locator('#result-detail')).toHaveText('You resigned · vs 3 · Man-at-Arms ~800');
  await expect(page.locator('#result-score')).toHaveText('0-1');
  await expect(page.locator('#btn-resign')).toBeDisabled();
  await expect(page.locator('#btn-undo')).toBeDisabled();
});

test('G5 "You won!" after checkmating the bot', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  // (the earlier FEN with the queen on h1 was illegal: Qh1 already attacked a8 — now refused by QA2 validation)
  await startBot(page, { color: 'w', level: 5, fen: 'k7/8/1K6/8/8/8/7Q/8 w - - 0 1' });
  await play(page, 'h2', 'h8');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('You won!');
  await expect(page.locator('#result-detail')).toHaveText('Checkmate · vs 5 · Captain ~1200');
  await expect(page.locator('#status-text')).toContainText('You won!');
});

// ---------- G6 reload ----------
test('G6 a bot game survives a reload (position, history, settings, orientation)', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  await startBot(page, { color: 'b', level: 2 });
  await waitPlies(page, 1);
  await waitYourMove(page);
  const dests = await page.evaluate(() => window.schachpfad.game.dests());
  const from = Object.keys(dests).sort()[0];
  await play(page, from, dests[from][0].to);
  await waitPlies(page, 3);
  await waitYourMove(page);
  const before = await page.evaluate(() => ({ fen: window.schachpfad.game.fen(), h: window.schachpfad.game.history() }));
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#setup')).toBeHidden(); // resumes, no sheet
  const after = await page.evaluate(() => ({ fen: window.schachpfad.game.fen(), h: window.schachpfad.game.history(), s: window.schachpfad.session, o: window.schachpfad.board.getOrientation() }));
  expect(after.fen).toBe(before.fen);
  expect(after.h).toEqual(before.h);
  expect(after.s).toEqual({ mode: 'bot', userColor: 'b', level: 2 });
  expect(after.o).toBe('black');
  await expect(page.locator('#opponent')).toHaveAttribute('aria-label', 'vs 2 · Archer ~600');
  await expect(page.locator('#opponent')).toContainText('vs Archer');
  await expect(page.locator('#opponent')).toContainText('Level 2');
  expect(await movesText(page)).toContain(before.h[0]);

  // reload while it is the bot's turn -> the bot moves after the reload
  const d2 = await page.evaluate(() => window.schachpfad.game.dests());
  const f2 = Object.keys(d2).sort()[0];
  await engineReady(page);
  await page.evaluate(() => window.schachpfad.setBotDelayScale(20)); // keep the bot "thinking" during reload
  await play(page, f2, d2[f2][0].to);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  expect((await hist(page)).length).toBe(4);
  await waitPlies(page, 5);
  await waitYourMove(page);
});

// ---------- full game ----------
test('T2 full game vs level 1 to completion, only legal moves', async ({ open }) => {
  test.setTimeout(240000);
  const page = await open('index.html');
  await engineReady(page);
  await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
  await startBot(page, { color: 'w', level: 1 });
  let plies = 0;
  for (let guard = 0; guard < 400; guard++) {
    await waitYourMove(page, 20000);
    if (await page.evaluate(() => !!window.schachpfad.game.result())) break;
    // "user" script: capture something if possible, else a pseudo-random legal move (deterministic)
    const mv = await page.evaluate((seed) => {
      const ms = window.schachpfad.game.chess.moves({ verbose: true });
      const caps = ms.filter((m) => m.captured);
      const pool = caps.length && seed % 3 ? caps : ms;
      return pool[(seed * 7919) % pool.length];
    }, guard + 1);
    await press(page, mv.from);
    await press(page, mv.to);
    if (mv.promotion) await page.locator(`.promo-btn[data-piece="${mv.promotion}"]`).click();
    plies += 1;
    await page.waitForFunction((n) => window.schachpfad.game.history().length >= n || !!window.schachpfad.game.result(), (await hist(page)).length);
  }
  const r = await page.evaluate(() => {
    const s = window.schachpfad;
    return { result: s.game.result(), h: s.game.uciHistory(), start: s.game.startFen, stats: s.stats };
  });
  expect(r.result, 'game finished').not.toBeNull();
  await expect(page.locator('#result')).toBeVisible();
  expect(r.stats.botIllegal).toBe(0);
  expect(r.stats.botMoves).toBeGreaterThan(3);
  // replay independently with chess.js: every move legal
  const legal = await page.evaluate(async ({ h, start }) => {
    const { Chess } = await import('./vendor/chess.js');
    const c = new Chess(start);
    for (const u of h) { try { c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); } catch (_) { return false; } }
    return true;
  }, r);
  expect(legal).toBe(true);
  test.info().annotations.push({ type: 'full-game', description: `${r.result.reason} ${r.result.score} after ${r.h.length} plies (${plies} by script)` });
});

// ---------- G8 layout + main thread ----------
for (const vp of [{ width: 360, height: 740 }, { width: 740, height: 360 }, { width: 1280, height: 800 }]) {
  test(`G8 bot game layout at ${vp.width}x${vp.height}`, async ({ open }) => {
    const page = await open('index.html');
    await page.setViewportSize(vp);
    await engineReady(page);
    await startBot(page, { color: 'w', level: 3 }); // longest level name
    await play(page, 'e2', 'e4');
    await waitPlies(page, 2);
    await waitYourMove(page);
    const m = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      sh: document.documentElement.scrollHeight,
      btns: [...document.querySelectorAll('.controls .btn')].map((b) => { const r = b.getBoundingClientRect(); return { id: b.id, h: r.height, w: r.width, bottom: r.bottom, fits: b.scrollWidth <= b.clientWidth }; }),
      opp: document.getElementById('opponent').getBoundingClientRect().toJSON(),
      oppFits: [...document.querySelectorAll('#opponent, #opponent span')].every((e) => e.scrollWidth <= e.clientWidth),
    }));
    expect(m.sw).toBeLessThanOrEqual(vp.width);
    expect(m.sh).toBeLessThanOrEqual(vp.height);
    for (const b of m.btns) {
      expect(b.h, b.id).toBeGreaterThanOrEqual(44);
      expect(b.w, b.id).toBeGreaterThanOrEqual(44);
      expect(b.bottom, b.id).toBeLessThanOrEqual(vp.height);
      expect(b.fits, `${b.id} label fits`).toBe(true);
    }
    expect(m.oppFits).toBe(true);
    await expect(page.locator('#opponent')).toHaveAttribute('aria-label', 'vs 3 · Man-at-Arms ~800');
    await expect(page.locator('#opponent .opp-name')).toBeVisible();
    await expect(page.locator('#opponent .opp-meta')).toBeVisible();
  });
}

test('G8 main thread stays responsive while the bot thinks (level 10)', async ({ open }) => {
  const page = await open('index.html');
  await engineReady(page);
  await startBot(page, { color: 'w', level: 10 });
  await page.evaluate(() => {
    window.__gaps = [];
    let last = performance.now();
    const tick = (t) => { window.__gaps.push(t - last); last = t; if (window.__gaps.length < 2000) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  await play(page, 'e2', 'e4');
  await waitPlies(page, 2, 10000);
  const worst = await page.evaluate(() => Math.max(...window.__gaps.slice(2)));
  expect(worst).toBeLessThan(150);
});

// ---------- L1 / L4 levels & timing ----------
test('L1 ten levels with names and ratings; L4 reply times per level (WASM)', async ({ open }, info) => {
  test.skip(info.project.name !== 'desktop', 'engine timing measured once, on the desktop project');
  test.setTimeout(120000);
  const page = await open('index.html');
  await engineReady(page);
  const res = await page.evaluate(async () => {
    const { levelLabel } = await import('./levels.js');
    const { engine } = window.schachpfad;
    const fens = [
      'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9',
      'r2q1rk1/1b2bppp/p2ppn2/1p6/3NP3/1BN1B3/PPP2PPP/R2Q1RK1 w - - 0 12',
    ];
    const out = [];
    for (let lv = 1; lv <= 10; lv++) {
      let worst = 0;
      for (const f of fens) {
        const t = performance.now();
        const m = await engine.bestMove(f, { level: lv });
        if (!m) throw new Error('no move');
        worst = Math.max(worst, performance.now() - t);
      }
      out.push({ lv, label: levelLabel(lv), worst: Math.round(worst) });
    }
    return out;
  });
  test.info().annotations.push({ type: 'timing', description: JSON.stringify(res) });
  expect(res[0].label).toBe('1 · Squire ~400');
  expect(res[9].label).toBe('10 · King ~2700+');
  for (const r of res) {
    // the reply is max(engine time, natural delay <= 800 ms at 1-6 / 250 ms at 7-10): L4 limit 1.5 s at 1-6,
    // and (manager requirement) about 2 s at 7-10
    const limit = r.lv <= 6 ? 1500 - 800 : 1750;
    expect(r.worst, `level ${r.lv}`).toBeLessThanOrEqual(limit);
  }
});

// ---------- T4 screenshots ----------
for (const theme of ['light', 'dark']) {
  test(`T4 screenshots: setup sheet + mid bot game (${theme})`, async ({ open }, info) => {
    const page = await open('index.html', { keepSheet: true });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.locator('#level').fill('3');
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-${theme}-setup.png`) });
    await page.locator('#setup-start').click();
    await engineReady(page);
    for (const [f, t] of [['e2', 'e4'], ['g1', 'f3'], ['f1', 'c4']]) {
      await waitYourMove(page);
      const ok = await page.evaluate(([a, b]) => window.schachpfad.game.isLegal(a, b), [f, t]);
      if (ok) await play(page, f, t);
      await page.waitForFunction(() => window.schachpfad.thinking || window.schachpfad.game.turn() === window.schachpfad.session.userColor);
    }
    // capture the thinking state
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'thinking');
    await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-${theme}-botgame.png`) });
    await waitYourMove(page);
    await page.setViewportSize({ width: 740, height: 360 });
    await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-${theme}-botgame-landscape.png`) });
  });
}
