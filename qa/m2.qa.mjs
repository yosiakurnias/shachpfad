// Independent QA checks for Milestone 2 (bot games). Not written by the builder.
import { test as base, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { routeCdn, isAllowed } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(HERE, 'shots');
const REPORT = path.join(HERE, 'm2-report');
fs.mkdirSync(REPORT, { recursive: true });
const note = (name, obj) => fs.writeFileSync(path.join(REPORT, `${name}-${test.info().project.name}.json`), JSON.stringify(obj, null, 1));

const test = base.extend({
  errors: async ({ page }, use) => {
    const errors = [];
    const reqs = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    page.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));
    page.on('dialog', (d) => { errors.push('dialog ' + d.type()); d.dismiss(); });
    page.context().on('request', (r) => reqs.push(r.url()));
    await routeCdn(page.context());
    await use(errors);
    const foreign = reqs.filter((u) => !isAllowed(u));
    expect(foreign, 'requests to other hosts').toEqual([]);
    expect(errors, 'console/page errors').toEqual([]);
  },
});

const desktopOnly = () => test.skip(test.info().project.name !== 'desktop', 'engine-heavy: desktop only');
const S = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);
const tap = async (page, s) => { if (test.info().project.use.hasTouch) await S(page, s).tap(); else await S(page, s).click(); };
const tapMove = async (page, a, b) => { await tap(page, a); await tap(page, b); };
const hist = (page) => page.evaluate(() => window.schachpfad.game.history());
const fen = (page) => page.evaluate(() => window.schachpfad.game.fen());
const ready = (page) => page.waitForFunction(() => window.schachpfad && window.schachpfad.engineState !== 'loading', null, { timeout: 40000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yourMove = (page, timeout = 20000) => page.waitForFunction(() => {
  const s = window.schachpfad; return !s.thinking && (s.game.result() || s.game.turn() === s.session.userColor);
}, null, { timeout });

async function open(page, url = 'index.html') {
  await page.goto(url);
  await page.waitForFunction(() => !!window.schachpfad);
  await ready(page);
  if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
}
const startBot = (page, o) => page.evaluate((x) => { window.schachpfad.startGame({ mode: 'bot', ...x }); }, o);
const stats = (page) => page.evaluate(() => ({ ...window.schachpfad.stats, botTimes: [...window.schachpfad.stats.botTimes] }));

/** Hard legality check: replay the whole game from startFen with a fresh chess.js. */
const replayOk = (page) => page.evaluate(async () => {
  const { Chess } = await import('./vendor/chess.js');
  const g = window.schachpfad.game;
  const c = new Chess(g.startFen);
  for (const u of g.uciHistory()) { try { c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); } catch (e) { return 'illegal ' + u; } }
  return c.fen() === g.fen() ? 'ok' : 'fen mismatch';
});

// =====================================================================================
// Engine request queue under abuse
// =====================================================================================
test('abuse: undo while level-10 bot thinks -> no stray move, board usable', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 10 });
  await tapMove(page, 'e2', 'e4');
  await sleep(150);
  expect(await page.evaluate(() => window.schachpfad.thinking)).toBe(true);
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'thinking');
  await page.locator('#btn-undo').click();
  expect(await hist(page)).toEqual([]);
  await sleep(4000);
  expect(await hist(page)).toEqual([]);
  await expect(S(page, 'e2')).toHaveClass(/movable/);
  await tapMove(page, 'd2', 'd4');
  await yourMove(page);
  const h = await hist(page);
  expect(h.length).toBe(2);
  expect(h[0]).toBe('d4');
  expect(await replayOk(page)).toBe('ok');
});

test('abuse: 8x play+instant undo, then a real move gets exactly one correct reply', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 6 });
  for (let i = 0; i < 8; i++) {
    await tapMove(page, 'e2', 'e4');
    await page.locator('#btn-undo').click();
  }
  expect(await hist(page)).toEqual([]);
  await tapMove(page, 'g1', 'f3');
  await yourMove(page);
  await sleep(2500);
  const h = await hist(page);
  expect(h.length).toBe(2);
  expect(h[0]).toBe('Nf3');
  expect(await replayOk(page)).toBe('ok');
  expect((await stats(page)).botIllegal).toBe(0);
});

test('abuse: resign while bot thinks -> no move afterwards, result names bot + level', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 10 });
  await tapMove(page, 'e2', 'e4');
  await page.locator('#btn-resign').click();
  await expect(page.locator('#confirm')).toBeVisible();
  await page.locator('#confirm-yes').click();
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('The bot won');
  await expect(page.locator('#result-detail')).toContainText('10');
  await sleep(4000);
  expect(await hist(page)).toEqual(['e4']);
  await expect(page.locator('#btn-undo')).toBeDisabled();
});

test('abuse: resign confirm open while bot replies -> state stays consistent', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 1 });
  await tapMove(page, 'e2', 'e4');
  await page.locator('#btn-resign').click(); // confirm sheet open while bot is still thinking
  await sleep(2500); // bot replies under the confirm card
  const h = await hist(page);
  note('resign-confirm-open', { plies: h, confirmVisible: await page.locator('#confirm').isVisible() });
  await page.locator('#confirm-no').click();
  expect(h.length).toBe(2);
  await tapMove(page, 'd2', 'd3');
  await yourMove(page);
  expect((await hist(page)).length).toBe(4);
});

test('abuse: New game (as Black, level 1) while level-10 bot thinks', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 10 });
  await tapMove(page, 'e2', 'e4');
  await sleep(200);
  await page.locator('#btn-new').click();
  await page.locator('#setup input[name="opponent"][value="bot"] + span').click();
  await page.locator('#setup input[name="color"][value="b"] + span').click();
  await page.locator('#level').fill('1');
  await page.locator('#setup-start').click();
  await page.waitForFunction(() => window.schachpfad.game.history().length >= 1, null, { timeout: 15000 });
  await sleep(3500);
  const h = await hist(page);
  expect(h.length).toBe(1);
  expect(await page.evaluate(() => window.schachpfad.board.getOrientation())).toBe('black');
  expect(await page.evaluate(() => window.schachpfad.session)).toMatchObject({ mode: 'bot', userColor: 'b', level: 1 });
  await expect(page.locator('#opponent')).toContainText('Squire');
  expect(await replayOk(page)).toBe('ok');
});

test('abuse: level switch mid-think — new level-1 game replies fast (queue not blocked)', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 10 });
  await tapMove(page, 'e2', 'e4');
  await sleep(100);
  await startBot(page, { color: 'w', level: 1 });
  const t0 = Date.now();
  await tapMove(page, 'd2', 'd4');
  await yourMove(page);
  const dt = Date.now() - t0;
  note('level-switch', { replyMs: dt, hist: await hist(page) });
  expect((await hist(page))[0]).toBe('d4');
  expect(dt).toBeLessThan(2000);
});

test('engine API: rapid bestMove/stop never crosses responses (20 rounds)', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  const r = await page.evaluate(async () => {
    const { Chess } = await import('./vendor/chess.js');
    const e = window.schachpfad.engine;
    const A = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'; // black to move
    const B = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';
    const W = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2'; // white to move
    const out = [];
    for (let i = 0; i < 20; i++) {
      const p1 = e.bestMove(A, { level: 10 });
      const p2 = e.analyse(B, { depth: 14, multipv: 3 });
      await new Promise((res) => setTimeout(res, i * 7 % 60));
      e.stop();
      const p3 = e.bestMove(W, { level: (i % 10) + 1 });
      const [a, b, w] = await Promise.all([p1, p2, p3]);
      let legal = false;
      try { legal = !!new Chess(W).move({ from: w.from, to: w.to, promotion: w.promotion }); } catch (_) {}
      out.push({ a: a && a.uci, b: b && b.length, w: w && w.uci, legal });
    }
    const t0 = performance.now();
    const an = await e.analyse(W, { depth: 10, multipv: 3 });
    return { out, analyse: an, ms: performance.now() - t0 };
  });
  note('engine-crossing', r);
  for (const x of r.out) expect(x.legal, JSON.stringify(x)).toBe(true);
  expect(r.analyse.length).toBe(3);
  for (const l of r.analyse) { expect(l.san).toBeTruthy(); expect(Array.isArray(l.pv)).toBe(true); }
});

test('reload during bot think: bot replies exactly once after resume', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 10 });
  await tapMove(page, 'e2', 'e4');
  await sleep(300);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await ready(page);
  await expect(page.locator('#setup')).toBeHidden();
  await yourMove(page);
  await sleep(3000);
  const h = await hist(page);
  expect(h.length).toBe(2);
  expect(h[0]).toBe('e4');
  expect(await page.evaluate(() => window.schachpfad.session)).toMatchObject({ mode: 'bot', level: 10, userColor: 'w' });
  expect(await replayOk(page)).toBe('ok');
});

// =====================================================================================
// Undo semantics
// =====================================================================================
test('undo right after a bot promotion restores the exact start FEN', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  const F = '4k3/8/8/8/8/8/p6P/7K w - - 0 1';
  await startBot(page, { color: 'w', level: 10, fen: F });
  await tapMove(page, 'h2', 'h3');
  await yourMove(page);
  const h = await hist(page);
  note('bot-promo', h);
  expect(h[1]).toMatch(/^a1=[QR]/);
  await page.locator('#btn-undo').click();
  expect(await fen(page)).toBe(F);
  await expect(page.locator('#btn-undo')).toBeDisabled();
  await sleep(2000);
  expect(await hist(page)).toEqual([]);
});

test('undo right after the bot mates you', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  const F = '1r4k1/5ppp/8/8/P7/8/5PPP/6K1 w - - 0 1';
  await startBot(page, { color: 'w', level: 10, fen: F });
  await tapMove(page, 'a4', 'a5');
  await yourMove(page);
  expect((await hist(page))[1]).toBe('Rb1#');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('The bot won');
  await expect(page.locator('#result-detail')).toContainText('King');
  await page.locator('#result-close').click();
  await page.locator('#btn-undo').click();
  expect(await fen(page)).toBe(F);
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#status-text')).toHaveText('Your move');
  await sleep(2000);
  expect(await hist(page)).toEqual([]);
});

test('undo right after you mate the bot takes back only your move', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  const F = '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1';
  await startBot(page, { color: 'w', level: 5, fen: F });
  await tapMove(page, 'a1', 'a8');
  await expect(page.locator('#result-title')).toHaveText('You won!');
  await page.locator('#result-close').click();
  await page.locator('#btn-undo').click();
  expect(await fen(page)).toBe(F);
  await sleep(2500);
  expect(await hist(page)).toEqual([]);
  await expect(S(page, 'a1')).toHaveClass(/movable/);
});

test('playing Black: repeated undos stop at the bot opening; no extra bot move', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'b', level: 1 });
  await yourMove(page);
  expect((await hist(page)).length).toBe(1);
  await expect(page.locator('#btn-undo')).toBeDisabled();
  for (let i = 0; i < 3; i++) {
    const m = await page.evaluate(() => { const ms = window.schachpfad.game.chess.moves({ verbose: true }).filter((x) => !x.promotion); const x = ms[0]; return [x.from, x.to]; });
    await tapMove(page, m[0], m[1]);
    await yourMove(page);
  }
  expect((await hist(page)).length).toBe(7);
  let clicks = 0;
  while (await page.locator('#btn-undo').isEnabled() && clicks < 10) { await page.locator('#btn-undo').click(); clicks++; }
  expect(clicks).toBe(3);
  expect((await hist(page)).length).toBe(1);
  await sleep(2500);
  expect((await hist(page)).length).toBe(1);
  expect(await page.evaluate(() => window.schachpfad.game.turn())).toBe('b');
  // undo while bot thinks as Black takes back one ply
  const m = await page.evaluate(() => { const x = window.schachpfad.game.chess.moves({ verbose: true })[0]; return [x.from, x.to]; });
  await tapMove(page, m[0], m[1]);
  await page.locator('#btn-undo').click();
  await sleep(2500);
  expect((await hist(page)).length).toBe(1);
});

test('playing White: undo back to the start; bot stays quiet', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 2 });
  for (const [a, b] of [['e2', 'e4'], ['g1', 'f3'], ['f1', 'c4']]) {
    const ok = await page.evaluate(([x, y]) => window.schachpfad.game.isLegal(x, y), [a, b]);
    if (!ok) break;
    await tapMove(page, a, b); await yourMove(page);
  }
  while (await page.locator('#btn-undo').isEnabled()) await page.locator('#btn-undo').click();
  expect(await hist(page)).toEqual([]);
  await sleep(2500);
  expect(await hist(page)).toEqual([]);
});

// =====================================================================================
// Bot behaviour at game end / forced positions
// =====================================================================================
test('engine on terminal and forced positions, every level', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  const r = await page.evaluate(async () => {
    const { Chess } = await import('./vendor/chess.js');
    const e = window.schachpfad.engine;
    const P = {
      mated: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3',
      stalemate: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1',
      oneMove: '7k/5Q2/7p/8/8/8/8/K7 b - - 0 1', // only h6-h5
      onlyKingMove: 'k7/8/2K5/8/8/8/8/R7 b - - 0 1',
      promoOnly: '8/8/8/8/8/1k6/p7/2K5 b - - 0 1',
    };
    const out = {};
    for (const [k, f] of Object.entries(P)) {
      const legal = new Chess(f).moves();
      out[k] = { legal, levels: [] };
      for (let lv = 1; lv <= 10; lv++) {
        const t0 = performance.now();
        const m = await Promise.race([e.bestMove(f, { level: lv }), new Promise((r) => setTimeout(() => r('TIMEOUT'), 8000))]);
        let ok = null;
        if (m && m !== 'TIMEOUT') { try { ok = !!new Chess(f).move({ from: m.from, to: m.to, promotion: m.promotion }); } catch (_) { ok = false; } }
        out[k].levels.push({ lv, m: m === 'TIMEOUT' ? 'TIMEOUT' : m && m.san, ok, ms: Math.round(performance.now() - t0) });
      }
    }
    out.analyseMated = await Promise.race([e.analyse(P.mated, { depth: 8 }), new Promise((r) => setTimeout(() => r('TIMEOUT'), 8000))]);
    return out;
  });
  note('terminal-positions', r);
  for (const k of ['mated', 'stalemate']) for (const x of r[k].levels) { expect(x.m, `${k} L${x.lv}`).not.toBe('TIMEOUT'); expect(x.m ?? null).toBeNull(); }
  for (const k of ['oneMove', 'onlyKingMove', 'promoOnly']) for (const x of r[k].levels) {
    expect(x.m, `${k} L${x.lv}`).not.toBe('TIMEOUT');
    expect(x.ok, `${k} L${x.lv} ${x.m}`).toBe(true);
  }
  expect(r.analyseMated).not.toBe('TIMEOUT');
});

test('app: bot to move in a finished position -> no engine call, result shown', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'b', level: 3, fen: 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3' });
  await expect(page.locator('#result')).toBeVisible();
  expect(await page.evaluate(() => window.schachpfad.thinking)).toBe(false);
  await startBot(page, { color: 'w', level: 3, fen: '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1' });
  await expect(page.locator('#result-title')).toContainText(/stalemate/i);
  await startBot(page, { color: 'w', level: 3, fen: '7k/8/8/8/8/8/8/K7 b - - 0 1' });
  await expect(page.locator('#result-title')).toContainText(/insufficient/i);
});

test('app: full games vs levels 1 and 10 with random user moves end cleanly', async ({ page, errors }) => {
  desktopOnly();
  test.setTimeout(240000);
  await open(page);
  await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
  const summary = [];
  for (const [level, color] of [[1, 'w'], [10, 'b'], [3, 'b']]) {
    await startBot(page, { color, level });
    for (let ply = 0; ply < 160; ply++) {
      await yourMove(page, 20000);
      const done = await page.evaluate(() => !!window.schachpfad.game.result());
      if (done) break;
      await page.evaluate(() => {
        const g = window.schachpfad.game; const ms = g.chess.moves({ verbose: true });
        const m = ms[Math.floor(Math.random() * ms.length)]; g.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
      });
    }
    await yourMove(page, 20000);
    const res = await page.evaluate(() => { const r = window.schachpfad.game.result(); return r && r.reason; });
    summary.push({ level, color, plies: (await hist(page)).length, res, replay: await replayOk(page), stuck: await page.evaluate(() => window.schachpfad.thinking) });
  }
  const st = await stats(page);
  note('full-games', { summary, botIllegal: st.botIllegal, botMoves: st.botMoves });
  expect(st.botIllegal).toBe(0);
  for (const s of summary) { expect(s.replay).toBe('ok'); expect(s.stuck).toBe(false); }
});

test('engine crash mid-game: app should not freeze', async ({ page, errors }) => {
  desktopOnly();
  test.setTimeout(90000);
  await open(page);
  // (a) the illegal FEN is now rejected before Stockfish
  const rej = await page.evaluate(() => window.schachpfad.engine.bestMove('8/8/8/8/8/1k6/p7/1K6 b - - 0 1', { level: 3 }).then(() => 'resolved', (e) => 'rejected: ' + e.message));
  expect(rej).toMatch(/rejected: Invalid position/);
  // (b) force a real Stockfish exit with validation off
  const crash = await page.evaluate(async () => {
    const e = window.schachpfad.engine; e.validate = false;
    const t0 = performance.now();
    const r = await e.bestMove('8/8/8/8/8/1k6/p7/1K6 b - - 0 1', { level: 3 }).then(() => 'resolved', (x) => 'rejected: ' + x.message);
    e.validate = true;
    return { r, ms: Math.round(performance.now() - t0), d: e.diagnostics() };
  });
  // (c) then a normal bot game must work
  await startBot(page, { color: 'w', level: 3 });
  await tapMove(page, 'e2', 'e4');
  await yourMove(page);
  const h1 = await hist(page);
  // (d) silent worker death mid-search (no error event): watchdog must recover
  await startBot(page, { color: 'w', level: 10 });
  await tapMove(page, 'd2', 'd4');
  await sleep(200);
  await page.evaluate(() => window.schachpfad.engine.worker.terminate());
  const t0 = Date.now();
  await yourMove(page, 30000);
  const st = await page.evaluate(() => ({
    h: window.schachpfad.game.history(), mode: window.schachpfad.session.mode, status: document.getElementById('status-text').textContent,
    msg: document.getElementById('engine-msg').hidden ? null : document.getElementById('engine-msg').textContent,
    movable: document.querySelectorAll('.cb-sq.movable').length, d: window.schachpfad.engine.diagnostics(),
  }));
  note('engine-crash', { crash, afterCrashHist: h1, silentDeathRecoverMs: Date.now() - t0, st });
  expect(h1.length).toBe(2);
  expect(st.h.length + st.movable).toBeGreaterThan(1);
});

// =====================================================================================
// Strength sampling
// =====================================================================================
test('level 1: sample ~30 moves, classify by centipawn loss', async ({ page, errors }) => {
  desktopOnly();
  test.setTimeout(300000);
  await open(page);
  const r = await page.evaluate(async () => {
    const { Engine } = await import('./engine.js');
    const { Chess } = await import('./vendor/chess.js');
    const bot = window.schachpfad.engine;
    const judge = new Engine({ mode: 'wasm' }); await judge.init();
    const val = (l) => (l.mate !== undefined ? (l.mate > 0 ? 10000 - l.mate : -10000 - l.mate) : l.scoreCp);
    const samples = [];
    let games = 0;
    while (samples.length < 32 && games < 4) {
      games++;
      const c = new Chess();
      const l1 = games % 2 ? 'w' : 'b';
      for (let ply = 0; ply < 80 && !c.isGameOver() && samples.length < 32; ply++) {
        if (c.turn() === l1) {
          const f = c.fen();
          const [best] = await judge.analyse(f, { depth: 12 });
          const m = await bot.bestMove(f, { level: 1 });
          const before = val(best);
          c.move({ from: m.from, to: m.to, promotion: m.promotion });
          let after;
          if (c.isCheckmate()) after = 10000; else if (c.isGameOver()) after = 0;
          else { const [rep] = await judge.analyse(c.fen(), { depth: 12 }); after = -val(rep); }
          samples.push({ ply, fen: f, san: m.san, best: best.san, loss: Math.max(0, before - after), before, after });
        } else {
          const m = await bot.bestMove(c.fen(), { level: 4 });
          c.move({ from: m.from, to: m.to, promotion: m.promotion });
        }
      }
    }
    judge.terminate();
    return samples;
  });
  const cls = { best: 0, ok_lt50: 0, inacc_50_150: 0, mistake_150_300: 0, blunder_ge300: 0 };
  for (const s of r) {
    if (s.san === s.best) cls.best++;
    else if (s.loss < 50) cls.ok_lt50++;
    else if (s.loss < 150) cls.inacc_50_150++;
    else if (s.loss < 300) cls.mistake_150_300++;
    else cls.blunder_ge300++;
  }
  note('level1-sample', { n: r.length, cls, blunders: r.filter((s) => s.loss >= 150).map((s) => `${s.ply}: ${s.san} (best ${s.best}) -${s.loss}`), all: r });
  expect(r.length).toBeGreaterThanOrEqual(28);
  expect(cls.mistake_150_300 + cls.blunder_ge300, 'level 1 should make real mistakes').toBeGreaterThan(0);
});

test('level 10 finds a mate in 2 and plays it out', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  const r = await page.evaluate(async () => {
    const { Chess } = await import('./vendor/chess.js');
    const e = window.schachpfad.engine;
    const out = [];
    // FENs: Legal-style Nf6+/Bxf7#-type, and a queen+rook ladder mate in 2
    for (const F of ['r2qkb1r/pp2nppp/3p4/2pNN1B1/2BnP3/3P4/PPP2PPP/R2bK2R w KQkq - 1 1', '6k1/8/6K1/8/8/8/8/1R5R w - - 0 1', '7k/8/8/8/8/8/R7/1R4K1 w - - 0 1']) {
      const [a] = await e.analyse(F, { depth: 16 });
      const c = new Chess(F);
      const played = [];
      for (let i = 0; i < 3 && !c.isGameOver(); i++) {
        if (c.turn() === 'w') {
          const t0 = performance.now();
          const m = await e.bestMove(c.fen(), { level: 10 });
          played.push(`${m.san} (${Math.round(performance.now() - t0)}ms)`);
          c.move({ from: m.from, to: m.to, promotion: m.promotion });
        } else {
          const [d] = await e.analyse(c.fen(), { depth: 12 });
          played.push(d.san); c.move(d.san);
        }
      }
      out.push({ F, analysedMate: a.mate, played, mate: c.isCheckmate(), plies: played.length });
    }
    return out;
  });
  note('level10-mate2', r);
  for (const x of r) {
    if (x.analysedMate === 2) { expect(x.mate, x.F).toBe(true); expect(x.plies).toBe(3); }
  }
  expect(r.some((x) => x.analysedMate === 2)).toBe(true);
});

// =====================================================================================
// asm.js fallback
// =====================================================================================
test('#engine-asm: full short game + timings', async ({ page, errors }) => {
  desktopOnly();
  test.setTimeout(300000);
  const t0 = Date.now();
  await page.goto('index.html#engine-asm');
  await page.waitForFunction(() => !!window.schachpfad);
  await ready(page);
  const initMs = Date.now() - t0;
  if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
  await expect(page.locator('#engine-info')).toHaveAttribute('data-mode', 'asm');
  await expect(page.locator('#engine-info')).toContainText('JS');
  await startBot(page, { color: 'w', level: 3 });
  for (let i = 0; i < 40; i++) {
    await yourMove(page, 30000);
    if (await page.evaluate(() => !!window.schachpfad.game.result())) break;
    await page.evaluate(() => { const g = window.schachpfad.game; const ms = g.chess.moves({ verbose: true }); const m = ms[Math.floor(Math.random() * ms.length)]; g.move({ from: m.from, to: m.to, promotion: 'q' }); });
  }
  await yourMove(page, 30000);
  const st = await stats(page);
  const lv = await page.evaluate(async () => {
    const e = window.schachpfad.engine; const out = {};
    for (const l of [1, 6, 7, 10]) { const t = performance.now(); await e.bestMove('r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3', { level: l }); out[l] = Math.round(performance.now() - t); }
    return out;
  });
  note('asm', { initMs, botMoves: st.botMoves, botIllegal: st.botIllegal, times: st.botTimes, levelTimes: lv, replay: await replayOk(page), hist: (await hist(page)).length });
  expect(st.botIllegal).toBe(0);
  expect(st.botMoves).toBeGreaterThanOrEqual(8);
  expect(Math.max(...st.botTimes)).toBeLessThan(3000);
  expect(lv[10]).toBeLessThan(4000);
});

// =====================================================================================
// Corrupted / old localStorage
// =====================================================================================
const BAD = {
  malformed: '{"v":1,"mode":"bot",',
  array: '[1,2,3]',
  nullish: 'null',
  oldVersion: '{"v":0,"fen":"8/8/8/8/8/8/8/8 w - - 0 1"}',
  garbageFen: '{"v":1,"mode":"bot","userColor":"w","level":3,"startFen":"not a fen","moves":[]}',
  noKings: '{"v":1,"mode":"bot","userColor":"w","level":3,"startFen":"8/8/8/8/8/8/8/8 w - - 0 1","moves":[]}',
  illegalMove: '{"v":1,"mode":"bot","userColor":"w","level":3,"startFen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1","moves":["e2e5"]}',
  nonStringMoves: '{"v":1,"mode":"bot","userColor":"w","level":3,"startFen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1","moves":[1,{"a":2}]}',
  oppInCheckBotToMove: '{"v":1,"mode":"bot","userColor":"b","level":5,"startFen":"4k3/8/8/8/8/8/8/4R1K1 w - - 0 1","moves":[]}',
  oppInCheckUserToMove: '{"v":1,"mode":"bot","userColor":"w","level":5,"startFen":"4k3/8/8/8/8/8/8/4R1K1 w - - 0 1","moves":[]}',
  weirdFields: '{"v":1,"mode":"bot","userColor":"purple","level":"99","startFen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1","moves":[],"resigned":"x","orientation":5}',
};
for (const [name, payload] of Object.entries(BAD)) {
  test(`corrupt storage: ${name}`, async ({ page, errors }) => {
    desktopOnly();
    await page.addInitScript(([p]) => {
      if (!sessionStorage.getItem('qa-seeded')) {
        localStorage.setItem('schachpfad.game', p);
        localStorage.setItem('schachpfad.setup', '{"level":"abc","color":"purple","opponent":7}');
        sessionStorage.setItem('qa-seeded', '1');
      }
    }, [payload]);
    await page.goto('index.html');
    await page.waitForFunction(() => !!window.schachpfad);
    await ready(page);
    await sleep(3000);
    const s = await page.evaluate(() => ({
      session: window.schachpfad.session, fen: window.schachpfad.game.fen(), hist: window.schachpfad.game.history(),
      setup: !document.getElementById('setup').hidden, thinking: window.schachpfad.thinking,
      status: document.getElementById('status-text').textContent, levelOut: document.getElementById('level-out').textContent,
      stats: window.schachpfad.stats,
    }));
    note(`corrupt-${name}`, s);
    // must be usable: either the setup sheet is offered or a game is playable / waiting sensibly
    if (s.setup) {
      await expect(page.locator('#level-out')).toHaveText(/^\d+ · /);
      await page.locator('#setup input[name="opponent"][value="human"] + span').click();
      await page.locator('#setup-start').click();
      await tapMove(page, 'e2', 'e4');
      expect(await hist(page)).toEqual(['e4']);
    } else {
      expect(s.thinking, 'not stuck thinking').toBe(false);
      expect(await replayOk(page)).toBe('ok');
      // New game must always work
      await page.locator('#btn-new').click();
      await expect(page.locator('#setup')).toBeVisible();
      await expect(page.locator('#level-out')).toHaveText(/^\d+ · /);
    }
  });
}

// =====================================================================================
// Setup sheet, layouts, themes
// =====================================================================================
for (const vp of [{ width: 360, height: 740 }, { width: 740, height: 360 }, { width: 1280, height: 800 }]) {
  for (const theme of ['light', 'dark']) {
    test(`setup sheet ${vp.width}x${vp.height} ${theme}`, async ({ page, errors }) => {
      test.skip(test.info().project.name === 'desktop' && vp.width !== 1280, 'phone sizes run in phone project');
      test.skip(test.info().project.name === 'phone' && vp.width === 1280, 'desktop size in desktop project');
      await page.setViewportSize(vp);
      await page.goto('index.html');
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.waitForFunction(() => !!window.schachpfad);
      await ready(page);
      await expect(page.locator('#setup')).toBeVisible();
      await page.screenshot({ path: path.join(SHOTS, `m2-setup-${vp.width}x${vp.height}-${theme}.png`) });
      const sheet = await page.locator('#setup-form').boundingBox();
      const problems = [];
      if (sheet.x < 0 || sheet.x + sheet.width > vp.width + 0.5) problems.push('sheet overflows horizontally');
      const sw = await page.evaluate(() => document.documentElement.scrollWidth);
      if (sw > vp.width) problems.push('page h-scroll ' + sw);
      for (const sel of ['#setup-start', '#setup-cancel', '#level-down', '#level-up', '#setup .seg label']) {
        for (const el of await page.locator(sel).all()) {
          if (!(await el.isVisible())) continue;
          await el.scrollIntoViewIfNeeded();
          const b = await el.boundingBox();
          if (b.height < 44 || b.width < 44) problems.push(`${sel} small ${Math.round(b.width)}x${Math.round(b.height)}`);
          if (b.y < 0 || b.y + b.height > vp.height + 0.5) problems.push(`${sel} not reachable on screen (y=${Math.round(b.y)})`);
        }
      }
      const slider = await page.locator('#level').boundingBox();
      if (slider.height < 24) problems.push('slider thin ' + slider.height);
      // all level labels
      const labels = [];
      for (let i = 1; i <= 10; i++) { await page.locator('#level').fill(String(i)); labels.push(await page.locator('#level-out').textContent()); }
      note(`setup-${vp.width}x${vp.height}-${theme}`, { sheet, problems, labels });
      expect(problems).toEqual([]);
      expect(labels[0]).toMatch(/1 · \S+ ~\d+/);
      expect(labels[9]).toMatch(/10 · /);
      // start a bot game, take a mid-game shot
      await page.locator('#level').fill('2');
      await page.locator('#setup input[name="color"][value="b"] + span').click();
      await page.locator('#setup-start').click();
      await yourMove(page);
      await page.screenshot({ path: path.join(SHOTS, `m2-game-${vp.width}x${vp.height}-${theme}.png`) });
      await expect(page.locator('#opponent')).toBeVisible();
      for (const id of ['#btn-new', '#btn-undo', '#btn-flip', '#btn-resign']) {
        const b = await page.locator(id).boundingBox();
        expect(b.height).toBeGreaterThanOrEqual(44); expect(b.width).toBeGreaterThanOrEqual(44);
      }
    });
  }
}

test('setup remembers choices across reload; Random colour works', async ({ page, errors }) => {
  desktopOnly();
  await page.goto('index.html');
  await page.waitForFunction(() => !!window.schachpfad);
  await page.locator('#setup input[name="color"][value="random"] + span').click();
  await page.locator('#level').fill('7');
  await page.locator('#setup-start').click();
  const c1 = await page.evaluate(() => window.schachpfad.session.userColor);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await page.locator('#btn-new').click();
  await expect(page.locator('#setup input[name="color"][value="random"]')).toBeChecked();
  await expect(page.locator('#level')).toHaveValue('7');
  await expect(page.locator('#level-out')).toContainText('Earl');
  expect(['w', 'b']).toContain(c1);
  await page.locator('#setup-cancel').click();
});

test('thinking indicator + natural delay at low level; header shows opponent', async ({ page, errors }) => {
  desktopOnly();
  await open(page);
  await startBot(page, { color: 'w', level: 1 });
  await expect(page.locator('#opponent')).toContainText('Squire');
  await expect(page.locator('#opponent')).toContainText('Level 1');
  const t0 = Date.now();
  await tapMove(page, 'e2', 'e4');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'thinking');
  await expect(page.locator('#status-text')).toContainText('thinking');
  await yourMove(page);
  const dt = Date.now() - t0;
  expect(dt).toBeGreaterThanOrEqual(400);
  expect(dt).toBeLessThan(2000);
});
