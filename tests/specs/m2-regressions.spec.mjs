// Regression tests for the M2 QA review (defects 1-7).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { play, routeCdn } from './helpers.mjs';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'shots');
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const QA_CRASH_FEN = '8/8/8/8/8/1k6/p7/1K6 b - - 0 1'; // white (not to move) is in check

const test = base.extend({
  open: async ({ page }, use) => {
    await routeCdn(page); // tests may add routes later; later routes take precedence
    const errors = [];
    let ignore = [];
    page.on('console', (m) => { if (m.type() === 'error' && !ignore.some((r) => r.test(m.text()))) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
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
const waitPlies = (page, n, timeout = 20000) => page.waitForFunction((k) => window.schachpfad.game.history().length >= k, n, { timeout });

// ---------- 1. crashes ----------
test('QA1 engine: a real Stockfish crash rejects, restarts, and the next request works', async ({ open }) => {
  const page = await open();
  await engineReady(page);
  const r = await page.evaluate(async ({ bad, start }) => {
    const { engine } = window.schachpfad;
    engine.validate = false; // let the illegal position reach Stockfish (it exits)
    let err = null;
    try { await engine.bestMove(bad, { level: 3 }); } catch (e) { err = e.message; }
    engine.validate = true;
    const next = await engine.bestMove(start, { level: 3 });
    return { err, crashes: engine.crashes, restarts: engine.restarts, next };
  }, { bad: QA_CRASH_FEN, start: START });
  expect(r.err).toBeTruthy(); // rejected instead of hanging
  expect(r.crashes).toBeGreaterThanOrEqual(1);
  expect(r.restarts).toBe(1); // restarted once, retried once, then gave up on this request
  expect(r.next.from).toMatch(/^[a-h][1-8]$/);
});

test('QA1 engine watchdog: a worker that goes silent is restarted and the move retried', async ({ open }) => {
  const page = await open();
  await engineReady(page);
  const r = await page.evaluate(async () => {
    const { engine } = window.schachpfad;
    engine.watchdogGrace = 800;
    engine.silenceMs = 60000; // test the overall watchdog here (the liveness check has its own test)
    const t0 = performance.now();
    // level 10 searches for 1.6 s, so the kill below always lands in the middle of the search
    const p = engine.bestMove('r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9', { level: 10 });
    while (!(engine.current && engine.current.searching)) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 300));
    engine.worker.terminate(); // dies without a word: only the watchdog can notice
    const m = await p;
    engine.silenceMs = 0;
    return { m, crashes: engine.crashes, restarts: engine.restarts, ms: performance.now() - t0, last: engine.lastCrash };
  });
  expect(r.m && r.m.from).toMatch(/^[a-h][1-8]$/);
  expect(r.crashes).toBe(1);
  expect(r.restarts).toBe(1);
  expect(r.last).toContain('no answer from the engine within');
  expect(r.ms).toBeLessThan(8000);
});

test('QA1 app: if the restart fails too, the game continues as two players with a retry button', async ({ open }) => {
  const page = await open('index.html', { ignoreErrors: [/Failed to load resource/, /404/] });
  await engineReady(page);
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 1 }));
  await page.evaluate(() => {
    const { engine } = window.schachpfad;
    engine.watchdogGrace = 600;
    engine.workerUrl = 'missing-engine-worker.js'; // the restart will fail
  });
  await play(page, 'e2', 'e4');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'thinking');
  await page.evaluate(() => window.schachpfad.engine.worker.terminate()); // crash mid-think
  await expect(page.locator('#engine-msg')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#engine-msg')).toContainText('continues as two players');
  await expect(page.locator('#engine-retry')).toBeVisible();
  await expect(page.locator('#status')).not.toHaveAttribute('data-state', 'thinking');
  await expect(page.locator('#status-text')).toHaveText('Black to move');
  expect(await page.evaluate(() => window.schachpfad.session.mode)).toBe('human');
  // the board is NOT locked: black can be moved by hand
  await play(page, 'e7', 'e5');
  expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['e4', 'e5']);
  const b = await page.locator('#engine-retry').boundingBox();
  expect(b.height).toBeGreaterThanOrEqual(44);

  // engine comes back -> "Try the bot again" resumes the bot game
  await page.evaluate(() => { window.schachpfad.engine.workerUrl = 'engine-worker.js#vendor/stockfish/stockfish-19-lite-single.wasm'; });
  await play(page, 'g1', 'f3');
  await page.locator('#engine-retry').click();
  await expect(page.locator('#engine-msg')).toBeHidden();
  await waitPlies(page, 4);
  expect(await page.evaluate(() => window.schachpfad.session.mode)).toBe('bot');
  await expect(page.locator('#status-text')).toHaveText('Your move');

  // and a brand-new bot game is not stuck either
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'b', level: 2 }));
  await waitPlies(page, 1);
  await expect(page.locator('#status-text')).toHaveText('Your move');
});

// ---------- 2. illegal positions ----------
const BAD = [
  [QA_CRASH_FEN, 'not their move'],
  ['8/8/8/8/8/1k6/8/8 w - - 0 1', 'one king'],
  ['kk6/8/8/8/8/8/8/K7 w - - 0 1', 'one king'],
  ['k7/8/8/8/8/8/8/KK6 w - - 0 1', 'one king'],
  ['P6k/8/8/8/8/8/8/K7 w - - 0 1', 'rank'],
  ['7k/8/8/8/8/8/8/K5p1 w - - 0 1', 'rank'],
  ['7k/8/8/8/8/8/PPPPPPPP/KP6 w - - 0 1', 'rank'],
  ['not a fen', ''],
];

test('QA2 illegal positions are refused by loadFen, startGame, the engine and saved-game restore', async ({ open }) => {
  const page = await open();
  await engineReady(page);
  const res = await page.evaluate(async (list) => {
    const { checkFen } = await import('./fen.js');
    const s = window.schachpfad;
    const out = [];
    for (const [fen] of list) {
      const v = checkFen(fen);
      const before = s.game.fen();
      const lf = s.loadFen(fen);
      const sg = s.startGame({ mode: 'bot', color: 'w', level: 1, fen });
      let eng = 'accepted';
      try { await s.engine.bestMove(fen, { level: 1 }); } catch (e) { eng = e.message; }
      out.push({ fen, v, lf, sg, eng, unchanged: s.game.fen() === before });
    }
    return out;
  }, BAD);
  for (const r of res) {
    expect(r.v.ok, r.fen).toBe(false);
    expect(r.lf, r.fen).toBe(false);
    expect(r.sg.ok, r.fen).toBe(false);
    expect(r.eng, r.fen).toContain('Invalid position');
    expect(r.unchanged, r.fen).toBe(true);
  }
  expect(res[0].v.error).toContain('not their move');
  // controls: legal positions are accepted
  for (const f of ['k7/8/8/8/8/1Q6/8/K7 w - - 0 1', '8/P6k/8/8/8/8/2q5/K7 w - - 0 1', START]) {
    expect(await page.evaluate(async (x) => (await import('./fen.js')).checkFen(x).ok, f), f).toBe(true);
  }
  // legal positions still load
  expect(await page.evaluate((f) => window.schachpfad.loadFen(f), '8/P6k/8/8/8/8/8/K7 w - - 0 1')).toBe(true);
  expect(await page.evaluate(() => window.schachpfad.thinking)).toBe(false);
});

test('QA2 a saved game with an illegal start position falls back to the setup sheet', async ({ open, page }) => {
  await open('index.html');
  await page.evaluate((fen) => localStorage.setItem('schachpfad.game', JSON.stringify({
    v: 1, mode: 'bot', userColor: 'w', level: 3, startFen: fen, moves: [], resigned: null, orientation: 'white',
  })), QA_CRASH_FEN);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#setup')).toBeVisible();
  const st = await page.evaluate(() => ({ fen: window.schachpfad.game.fen(), mode: window.schachpfad.session.mode, thinking: window.schachpfad.thinking }));
  expect(st).toEqual({ fen: START, mode: 'human', thinking: false });
});

// ---------- 3. landscape setup sheet ----------
for (const vp of [{ width: 740, height: 360 }, { width: 640, height: 360 }, { width: 360, height: 740 }, { width: 1280, height: 800 }]) {
  test(`QA3 setup sheet fits at ${vp.width}x${vp.height}: Start and Cancel visible`, async ({ open, page }) => {
    await page.setViewportSize(vp);
    await open('index.html', { keepSheet: true });
    await expect(page.locator('#setup')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-setup-${vp.width}x${vp.height}.png`) });
    for (const id of ['#setup-start', '#setup-cancel', '#level', '#level-up', '#level-down']) {
      const b = await page.locator(id).boundingBox();
      expect(b.y, id).toBeGreaterThanOrEqual(0);
      expect(b.y + b.height, id).toBeLessThanOrEqual(vp.height);
      expect(b.x + b.width, id).toBeLessThanOrEqual(vp.width);
      expect(b.height, id).toBeGreaterThanOrEqual(44);
      const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button, input')?.id, { x: b.x + b.width / 2, y: b.y + b.height / 2 });
      expect(hit, `${id} is on top`).toBe(id.slice(1));
    }
    const fits = await page.locator('#setup .seg span, #setup .btn').evaluateAll((els) => els.every((e) => e.scrollWidth <= e.clientWidth));
    expect(fits).toBe(true);
    await page.locator('#setup-start').click();
    await expect(page.locator('#setup')).toBeHidden();
    
  });
}

// ---------- 4. natural openings at low levels ----------
test('QA4 levels 1-4 play normal-looking opening moves (top engine choices, no flank pawn pushes)', async ({ open }) => {
  test.setTimeout(90000);
  const page = await open();
  await engineReady(page);
  const res = await page.evaluate(async () => {
    const { engine } = window.schachpfad;
    const { lineScore } = await import('./levels.js');
    const positions = [
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1',
      'rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 2',
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
    ];
    const judge = [];
    for (const f of positions) {
      const lines = await engine.analyse(f, { depth: 12, multipv: 30 });
      judge.push(new Map(lines.map((l) => [l.move, { s: lineScore(l), san: l.san }])));
    }
    const picks = [];
    for (let lv = 1; lv <= 4; lv++) {
      for (let rep = 0; rep < 6; rep++) {
        for (let i = 0; i < positions.length; i++) {
          const m = await engine.bestMove(positions[i], { level: lv });
          const j = judge[i];
          const best = Math.max(...[...j.values()].map((x) => x.s));
          picks.push({ lv, i, san: m.san, loss: j.has(m.uci) ? best - j.get(m.uci).s : 999 });
        }
      }
    }
    return picks;
  });
  const flank = /^(g4|g5|a4|a5|h4|h5|Nh3|Nh6|Na3|Na6|f3|f6|Kf2|Ke2|Ke7|Kf7)/;
  for (const p of res) {
    expect(p.loss, `level ${p.lv} played ${p.san}`).toBeLessThanOrEqual(80);
    expect(p.san, `level ${p.lv}`).not.toMatch(flank);
  }
  test.info().annotations.push({ type: 'opening picks', description: [...new Set(res.map((p) => p.san))].join(' ') });
});

// ---------- 5. stop(tag) ----------
test('QA5 stop(tag) cancels only that caller: bot vs analysis share one engine', async ({ open }) => {
  const page = await open();
  await engineReady(page);
  const r = await page.evaluate(async () => {
    const { engine } = window.schachpfad;
    const fen = 'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9';
    // A) analysis running, bot queued -> stop('bot'): analysis completes, bot cancelled
    const a1 = engine.analyse(fen, { movetime: 600, multipv: 3, tag: 'analysis' });
    const b1 = engine.bestMove(fen, { level: 3, tag: 'bot' });
    engine.stop('bot');
    const A = { analysis: await a1, bot: await b1 };
    // B) bot running (level 10, long), analysis queued -> stop('analysis'): bot completes, analysis cancelled
    const b2 = engine.bestMove(fen, { level: 10, tag: 'bot' });
    const a2 = engine.analyse(fen, { depth: 8, multipv: 2, tag: 'analysis' });
    await new Promise((res) => setTimeout(res, 100));
    engine.stop('analysis');
    const B = { bot: await b2, analysis: await a2 };
    // C) bot running, stop('bot') ends it early with null; the queued analysis still runs
    const b3 = engine.bestMove(fen, { level: 10, tag: 'bot' });
    const a3 = engine.analyse(fen, { depth: 6, multipv: 1, tag: 'analysis' });
    await new Promise((res) => setTimeout(res, 100));
    const t = performance.now();
    engine.stop('bot');
    const C = { bot: await b3, analysis: await a3, ms: performance.now() - t };
    return { A, B, C };
  });
  expect(r.A.analysis.length).toBe(3);
  expect(r.A.bot).toBeNull();
  expect(r.B.bot.from).toMatch(/^[a-h][1-8]$/);
  expect(r.B.analysis).toBeNull();
  expect(r.C.bot).toBeNull();
  expect(r.C.analysis.length).toBe(1);
  expect(r.C.ms).toBeLessThan(1000); // the bot search was stopped, not waited out
});

test('QA5 the app cancels only its own bot requests (undo does not kill analysis)', async ({ open }) => {
  const page = await open();
  await engineReady(page);
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 10 }));
  await play(page, 'e2', 'e4');
  const pending = page.evaluate(() => window.schachpfad.engine.analyse('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', { depth: 8, multipv: 2 }));
  await page.waitForTimeout(150);
  await page.locator('#btn-undo').click();
  const lines = await pending;
  expect(lines.length).toBe(2);
  await page.waitForTimeout(2200);
  expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual([]);
});

// ---------- 6. corrupted saved settings ----------
test('QA6 corrupted saved settings and game fields are validated and clamped', async ({ open, page }) => {
  await open('index.html');
  await page.evaluate(() => {
    localStorage.setItem('schachpfad.setup', JSON.stringify({ opponent: 42, color: 'purple', level: 'abc' }));
    localStorage.setItem('schachpfad.game', JSON.stringify({
      v: 1, mode: 'bot', userColor: 'x', level: 'abc', orientation: 'sideways', resigned: 'q',
      startFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', moves: ['e2e4', 'e7e5'],
    }));
  });
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  const s = await page.evaluate(() => ({ session: window.schachpfad.session, o: window.schachpfad.board.getOrientation(), h: window.schachpfad.game.history(), r: window.schachpfad.game.resigned }));
  expect(s.session).toEqual({ mode: 'bot', userColor: 'w', level: 2 });
  expect(typeof s.session.level).toBe('number');
  expect(s.o).toBe('white');
  expect(s.h).toEqual(['e4', 'e5']);
  expect(s.r).toBeNull();
  await expect(page.locator('#opponent')).toHaveAttribute('aria-label', 'vs 2 · Archer ~600');
  // the sheet shows sane values too
  await page.locator('#btn-new').click();
  await expect(page.locator('#level')).toHaveValue('2');
  await expect(page.locator('#level-out')).toHaveText('2 · Archer ~600');
  await expect(page.locator('#setup input[name="color"][value="w"]')).toBeChecked();
  await expect(page.locator('#setup input[name="opponent"][value="bot"]')).toBeChecked();

  // out-of-range / bad move list
  await page.evaluate(() => {
    localStorage.setItem('schachpfad.setup', JSON.stringify({ level: 99 }));
    localStorage.setItem('schachpfad.game', JSON.stringify({ v: 1, mode: 'bot', level: -5, startFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', moves: ['e2e4', 'zz'] }));
  });
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#setup')).toBeVisible(); // bad move list -> setup sheet
  await expect(page.locator('#level')).toHaveValue('10');
  expect(await page.evaluate(() => window.schachpfad.session.level)).toBe(10);
});

// ---------- 7. fast top levels ----------
test('QA7 levels 9-10 reply within ~2 s in the app (desktop)', async ({ open }, info) => {
  test.skip(info.project.name !== 'desktop', 'timing measured on the desktop project');
  test.setTimeout(60000);
  const page = await open();
  await engineReady(page);
  for (const lv of [9, 10]) {
    await page.evaluate((l) => window.schachpfad.startGame({ mode: 'bot', color: 'w', level: l }), lv);
    for (const [f, t] of [['e2', 'e4'], ['d2', 'd4'], ['g1', 'f3']]) {
      await page.waitForFunction(() => !window.schachpfad.thinking && window.schachpfad.game.turn() === 'w');
      const ok = await page.evaluate(([a, b]) => window.schachpfad.game.isLegal(a, b), [f, t]);
      if (!ok) continue;
      const t0 = Date.now();
      const n = (await page.evaluate(() => window.schachpfad.game.history().length)) + 2;
      await play(page, f, t);
      await waitPlies(page, n);
      const dt = Date.now() - t0;
      expect(dt, `level ${lv} reply incl. tap + animation`).toBeLessThanOrEqual(2100);
    }
  }
  const times = await page.evaluate(() => window.schachpfad.stats.botTimes);
  expect(Math.max(...times)).toBeLessThanOrEqual(2000);
});
