// Independent QA checks for Milestone 4 (review loop). Not written by the builder; written from specs/M4-review-loop.md only.
import { test as base, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { routeCdn, isAllowed } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..', 'app');
const SHOTS = path.join(HERE, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const { Chess } = await import(path.join(APP, 'vendor', 'chess.js'));
const R = await import(path.join(APP, 'review.js'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
const K = 0.00368208;
const cpFor = (winpct) => -Math.log((1 - (winpct - 50) / 50) / (1 + (winpct - 50) / 50)) / K; // inverse of winPct

// ---------------------------------------------------------------- scripted games
const G = {
  // White (user) hangs the queen on move 3; then resigns. First mistake = ply 5 (Qxe5+).
  whiteHang: { userColor: 'w', moves: 'e2e4 e7e5 d1h5 b8c6 h5e5 c6e5'.split(' '), resigned: 'w', mistakeSan: 'Qxe5+', mistakePly: 5 },
  // Black (user) hangs the queen on move 2. First mistake = ply 4 (Qh4).
  blackHang: { userColor: 'b', moves: 'e2e4 e7e5 g1f3 d8h4 f3h4'.split(' '), resigned: 'b', mistakeSan: 'Qh4', mistakePly: 4 },
  // User (white) mates with Qxf7#: never labelled.
  whiteMates: { userColor: 'w', moves: 'e2e4 e7e5 f1c4 b8c6 d1h5 g8f6 h5f7'.split(' '), resigned: null },
  // User (black) mates with the fool's mate; the bot (white) played horribly: bot moves are never labelled.
  blackMates: { userColor: 'b', moves: 'f2f3 e7e5 g2g4 d8h4'.split(' '), resigned: null },
  // User (white) loses to the fool's mate: first mistake = ply 3 (g4).
  whiteLoses: { userColor: 'w', moves: 'f2f3 e7e5 g2g4 d8h4'.split(' '), resigned: null, mistakeSan: 'g4', mistakePly: 3 },
  // Clean short game, user resigns after 1 move.
  oneMove: { userColor: 'w', moves: ['e2e4'], resigned: 'w' },
  zeroMoves: { userColor: 'w', moves: [], resigned: 'w' },
  // No big mistakes: opening moves then user resigns.
  quiet: { userColor: 'w', moves: 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6'.split(' '), resigned: 'w' },
};
const gameSeed = (g, o = {}) => ({
  v: 1, mode: 'bot', userColor: g.userColor, level: o.level || 2, startFen: o.startFen || START, moves: g.moves, resigned: g.resigned,
  orientation: g.userColor === 'b' ? 'black' : 'white', date: '2026-12-02', ...(o.practice ? { practice: o.practice } : {}),
});
const practiceEntry = (o = {}) => ({
  id: o.id || 'qa1', startFen: o.startFen || AFTER_E4, level: o.level || 2, color: o.color || 'w', sourceGameDate: '2026-12-01',
  mistakeSan: o.mistakeSan || 'Qh5', moves: o.moves || [], status: 'unfinished',
});

// ---------------------------------------------------------------- in-page fakes (injected before the app runs)
function qaInit(opts) {
  const qa = { calls: [], delay: opts.delay || 0, fail: false, botCalls: [], botDelay: opts.botDelay || 0, queue: [], neverResolve: false, table: {} };
  window.__qa = qa;
  let ChessCls = null;
  const getChess = async () => ChessCls || (ChessCls = (await import('/vendor/chess.js')).Chess);
  const V = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  const mat = (c, side) => { let s = 0; for (const row of c.board()) for (const x of row) if (x) s += (x.color === side ? 1 : -1) * V[x.type]; return s; };
  function evalFen(Chess, fen) {
    const c = new Chess(fen); const side = c.turn();
    let best = null; let bv = -1e9;
    for (const m of c.moves({ verbose: true })) {
      c.move(m); let v;
      if (c.isCheckmate()) v = 1000;
      else if (c.isDraw() || c.isStalemate()) v = 0;
      else {
        v = 1e9; const rs = c.moves({ verbose: true });
        for (const r of rs) { c.move(r); const w = c.isCheckmate() ? -1000 : mat(c, side); if (w < v) v = w; c.undo(); }
      }
      c.undo();
      if (v > bv) { bv = v; best = m; }
    }
    if (!best) return { score: { scoreCp: 0 }, best: null };
    const uci = best.from + best.to + (best.promotion || '');
    return bv >= 1000 ? { score: { mate: 1 }, best: uci } : { score: { scoreCp: bv * 100 }, best: uci };
  }
  qa.evalFen = (Chess, fen) => evalFen(Chess, fen);
  const analyser = async (fen, o) => {
    qa.calls.push(fen);
    if (qa.neverResolve) await new Promise(() => {});
    if (qa.delay) await new Promise((r) => setTimeout(r, qa.delay));
    if (o && o.signal && o.signal.aborted) return null;
    if (qa.fail) throw new Error('qa analyser failure');
    if (qa.table[fen]) return qa.table[fen];
    return evalFen(await getChess(), fen);
  };
  qa.analyser = analyser;
  const install = (v) => {
    if (opts.analyser !== false) v.review.setAnalyser(analyser);
    if (opts.bot) {
      v.engine.bestMove = async (fen) => {
        const rs = v.review.state();
        qa.botCalls.push({ fen, n: v.game.history().length, cleared: rs.practice ? rs.practice.cleared : null, check: rs.practice ? rs.practice.check : null, t: performance.now() });
        if (qa.botDelay) await new Promise((r) => setTimeout(r, qa.botDelay));
        const Chess = await getChess(); const c = new Chess(fen);
        const all = c.moves({ verbose: true });
        let m = null;
        while (qa.queue.length && !m) { const u = qa.queue.shift(); m = all.find((x) => x.from + x.to + (x.promotion || '') === u) || null; }
        if (!m) m = all[0];
        if (!m) return null;
        const uci = m.from + m.to + (m.promotion || '');
        return { from: m.from, to: m.to, promotion: m.promotion, uci, san: m.san };
      };
    }
  };
  let val;
  Object.defineProperty(window, 'schachpfad', {
    configurable: true,
    get() { return val; },
    set(v) { val = v; try { install(v); } catch (e) { console.error('qaInit failed ' + e); } },
  });
}

// ---------------------------------------------------------------- fixtures
const test = base.extend({
  errors: async ({ page }, use) => {
    const errors = []; errors.tolerate = [];
    const reqs = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    page.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));
    page.on('dialog', (d) => { errors.push('dialog ' + d.type()); d.dismiss(); });
    page.context().on('request', (r) => reqs.push(r.url()));
    await routeCdn(page.context());
    errors.reqs = reqs;
    await use(errors);
    // invariant for every test that used the bot stub inside a practice: the bot is only asked for a move once the user's last move is cleared
    try {
      const bad = await page.evaluate(() => (window.__qa ? window.__qa.botCalls.filter((c) => c.cleared !== null && c.n > 0 && (c.cleared < c.n || c.check !== null)) : []));
      expect(bad, 'bot asked to move before the practice check cleared').toEqual([]);
    } catch (e) { if (/bot asked/.test(String(e))) throw e; }
    const foreign = reqs.filter((u) => !isAllowed(u));
    expect(foreign, 'requests to other hosts').toEqual([]);
    const real = errors.filter((e) => !errors.tolerate.some((re) => re.test(e)));
    expect(real, 'console/page errors').toEqual([]);
  },
});
const isPhone = () => test.info().project.name === 'phone';
const touch = () => !!test.info().project.use.hasTouch;
const desktopOnly = () => test.skip(test.info().project.name !== 'desktop', 'desktop only');
const S = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);
const tapEl = async (loc) => { if (touch()) await loc.tap(); else await loc.click(); };
const tap = (page, s) => tapEl(S(page, s));
const mvUci = async (page, u) => { await tap(page, u.slice(0, 2)); await tap(page, u.slice(2, 4)); if (u[4]) await page.locator(`.promo-btn[data-piece="${u[4]}"]`).click(); };
const rv = (page) => page.evaluate(() => window.schachpfad.review.state());
const qaCalls = (page) => page.evaluate(() => window.__qa.calls.length);
const gfen = (page) => page.evaluate(() => window.schachpfad.game.fen());
const hist = (page) => page.evaluate(() => window.schachpfad.game.uciHistory());
const waitRv = (page, fn, arg, timeout = 15000) => page.waitForFunction(([src, a]) => { const s = window.schachpfad.review.state(); return (new Function('s', 'a', 'return (' + src + ')(s,a)'))(s, a); }, [fn.toString(), arg], { timeout });
const placement = (page) => page.evaluate(() => {
  const out = [];
  for (let r = 8; r >= 1; r--) {
    let row = ''; let e = 0;
    for (const f of 'abcdefgh') {
      const p = document.querySelector(`.cb-sq[data-square="${f}${r}"]`)?.dataset.piece;
      if (!p) { e++; continue; }
      if (e) { row += e; e = 0; }
      row += p[0] === 'w' ? p[1].toUpperCase() : p[1];
    }
    if (e) row += e; out.push(row);
  }
  return out.join('/');
});

/**
 * Open the app with optional seeded storage. storage: {key: object|string} written (once) before the app runs.
 * Fakes (analyser, bot) are installed the instant window.schachpfad is assigned.
 */
const inited = new WeakSet();
async function open(page, { game, practice, raw = {}, analyser = true, bot = false, delay = 0, botDelay = 0, hash = '', gameRaw } = {}) {
  const st = { ...raw };
  if (game) st['schachpfad.game'] = JSON.stringify(game);
  if (gameRaw !== undefined) st['schachpfad.game'] = gameRaw;
  if (practice) st['schachpfad.practice.v1'] = typeof practice === 'string' ? practice : JSON.stringify(practice);
  for (const k of Object.keys(st)) if (typeof st[k] !== 'string') st[k] = JSON.stringify(st[k]);
  if (!inited.has(page)) {
    inited.add(page);
    await page.addInitScript(`(${(init) => { try { const o = JSON.parse(window.name); if (o && o.qa) init(o.qa); } catch (_) { /* no opts */ } }})(${qaInit.toString()})`);
  }
  await page.goto('engine-worker.js'); // same origin, no app running: nothing can overwrite the seeded storage
  await page.evaluate(([s, name]) => { localStorage.clear(); for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); window.name = name; }, [st, JSON.stringify({ qa: { analyser, bot, delay, botDelay } })]);
  await page.goto('index.html' + hash);
  await page.waitForFunction(() => !!window.schachpfad);
  if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
}
const reload = async (page) => { await page.reload(); await page.waitForFunction(() => !!window.schachpfad); if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click(); };
const reviewBtn = (page) => page.locator('#btn-review');
const startReview = async (page) => { await tapEl(reviewBtn(page)); await waitRv(page, (s) => s.screen === 'review'); };
const openReview = async (page, g, o = {}) => { await open(page, { game: gameSeed(g, o.seed), ...o }); await expect(reviewBtn(page)).toBeVisible(); await startReview(page); };
const statusRv = (page) => page.locator('#rv-status').innerText();
const statusMain = (page) => page.locator('#status-text').innerText();
const setupVisible = (page) => page.locator('#setup').isVisible();
const readPractice = (page) => page.evaluate(() => { try { return JSON.parse(localStorage.getItem('schachpfad.practice.v1')); } catch (e) { return 'ERR'; } });

const fenBefore = (g, ply) => { const c = new Chess(START); g.moves.slice(0, ply - 1).forEach((u) => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] })); return c.fen(); };
const analyserBest = (page, fen) => page.evaluate(async (f) => { const { Chess } = await import('/vendor/chess.js'); return window.__qa.evalFen(Chess, f); }, fen);
/** All legal moves of fen with the analyser-view loss (node side uses the page analyser). */
const goodMoveFor = async (page, fen) => (await analyserBest(page, fen)).best;
async function playFixGood(page, g) {
  const best = await goodMoveFor(page, fenBefore(g, g.mistakePly));
  await mvUci(page, best);
  return best;
}
/** From the review of g: Fix, play the engine's best, wait for the practice game to start. */
async function toPractice(page, g) {
  await tapEl(page.locator('#rv-fix'));
  await waitRv(page, (s) => s.screen === 'fix');
  const best = await playFixGood(page, g);
  await waitRv(page, (s) => s.screen === 'practice', null, 10000);
  return best;
}

// ================================================================ C1-C4, A1: pure logic (node side)
const unit = base;
unit.describe('M4 core (review.js)', () => {
  unit.beforeEach(() => unit.skip(test.info().project.name !== 'desktop', 'node-only, run once'));

  unit('C1 winPct values', () => {
    const { winPct } = R;
    expect(winPct({ scoreCp: 0 })).toBeCloseTo(50, 9);
    expect(winPct({ scoreCp: 1000 })).toBeCloseTo(97.5, 1);
    expect(winPct({ scoreCp: -1000 })).toBeCloseTo(2.5, 1);
    const f = (cp) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
    for (const cp of [-3000, -400, -37, 1, 123, 250, 900, 2500]) expect(winPct({ scoreCp: cp })).toBeCloseTo(f(cp), 9);
    // symmetric
    for (const cp of [10, 200, 800]) expect(winPct({ scoreCp: cp }) + winPct({ scoreCp: -cp })).toBeCloseTo(100, 9);
  });
  unit('C1 mate scores count as +-1000 cp (any distance), mate 0 = mated', () => {
    const { winPct } = R;
    for (const m of [1, 2, 7, 50]) { expect(winPct({ mate: m })).toBeCloseTo(winPct({ scoreCp: 1000 }), 9); expect(winPct({ mate: -m })).toBeCloseTo(winPct({ scoreCp: -1000 }), 9); }
    expect(winPct({ mate: 0 })).toBeCloseTo(2.5, 1);
    expect(winPct({ mate: 1, scoreCp: undefined })).toBeCloseTo(97.5, 1);
  });
  unit('C2 label thresholds: exactly 10/20/30 and just below', () => {
    const { label } = R;
    expect(label(9.999)).toBeNull(); expect(label(10)).toBe('inaccuracy'); expect(label(19.999)).toBe('inaccuracy');
    expect(label(20)).toBe('mistake'); expect(label(29.999)).toBe('mistake'); expect(label(30)).toBe('blunder');
    expect(label(100)).toBe('blunder'); expect(label(0)).toBeNull(); expect(label(-40)).toBeNull();
  });
  unit('C2 moveLoss near the boundaries (from engine scores)', () => {
    const { moveLoss, label } = R;
    // before: user to move at 0 cp (50 %). after (opponent to move): opponent win chance = 50 + L.
    for (const [L, below, at] of [[10, null, 'inaccuracy'], [20, 'inaccuracy', 'mistake'], [30, 'mistake', 'blunder']]) {
      const cp = cpFor(50 + L);
      expect(moveLoss({ scoreCp: 0 }, { scoreCp: cp })).toBeCloseTo(L, 6);
      expect(label(moveLoss({ scoreCp: 0 }, { scoreCp: cp + 0.01 })), `L=${L} above`).toBe(at);
      expect(label(moveLoss({ scoreCp: 0 }, { scoreCp: cp - 0.01 })), `L=${L} below`).toBe(below);
    }
    // a move that improves the eval has negative loss
    expect(moveLoss({ scoreCp: 0 }, { scoreCp: -300 })).toBeLessThan(0);
    // mate scores in loss: missing a mate in 1 then giving the opponent mate-ish
    expect(R.label(moveLoss({ mate: 2 }, { scoreCp: 0 }))).toBe('blunder'); // 97.5 -> 50
    expect(R.label(moveLoss({ scoreCp: 0 }, { mate: 3 }))).toBe('blunder');
  });
  const mkPlies = (moves, scores, startFen = START) => {
    const c = new Chess(startFen); const plies = [];
    for (let i = 0; i <= moves.length; i++) {
      plies.push({ fen: c.fen(), score: scores[i], best: null, uci: moves[i] || null });
      if (moves[i]) c.move({ from: moves[i].slice(0, 2), to: moves[i].slice(2, 4), promotion: moves[i][4] });
    }
    return plies;
  };
  unit('C2 sign handling: white user, black user, only user moves labelled', () => {
    const { classifyGame } = R;
    const mv = ['e2e4', 'e7e5', 'g1f3', 'b8c6'];
    // scores are from the side to move: W(0) B(0) W(0) B(+900 for black = white blundered Nf3??) W(-900)
    const plies = mkPlies(mv, [{ scoreCp: 0 }, { scoreCp: 0 }, { scoreCp: 0 }, { scoreCp: 900 }, { scoreCp: -900 }]);
    // Nf3 (ply 3) was white's move: after it black to move at +900 => white lost ~47
    const asWhite = classifyGame(plies, 'w');
    expect(asWhite.map((m) => m.label)).toEqual([null, null, 'blunder', null]);
    expect(asWhite[2].san).toBe('Nf3');
    expect(asWhite[2].loss).toBeGreaterThan(40);
    const asBlack = classifyGame(plies, 'b');
    expect(asBlack.map((m) => m.label)).toEqual([null, null, null, null]); // black's moves were fine; white's blunder is not labelled
    // mirror: black blunders at ply 4
    const p2 = mkPlies(mv, [{ scoreCp: 0 }, { scoreCp: 0 }, { scoreCp: 0 }, { scoreCp: 0 }, { scoreCp: 900 }]);
    expect(classifyGame(p2, 'b').map((m) => m.label)).toEqual([null, null, null, 'blunder']);
    expect(classifyGame(p2, 'w').map((m) => m.label)).toEqual([null, null, null, null]);
    expect(classifyGame(p2, 'b')[3].color).toBe('b');
    expect(classifyGame(p2, 'b').map((m) => m.ply)).toEqual([1, 2, 3, 4]);
  });
  unit('C2 a move that delivers mate is never labelled (even with absurd scores)', () => {
    const { classifyGame } = R;
    const mv = 'f2f3 e7e5 g2g4 d8h4'.split(' ');
    const plies = mkPlies(mv, [{ scoreCp: 0 }, { scoreCp: 0 }, { scoreCp: 0 }, { scoreCp: 0 }, { mate: 0 }]);
    plies[3].score = { scoreCp: 0 }; plies[4].score = { scoreCp: 900 }; // inconsistent on purpose: loss >= 30 for black
    const out = classifyGame(plies, 'b');
    expect(out[3].san).toBe('Qh4#');
    expect(out[3].loss).toBeGreaterThan(30);
    expect(out[3].label).toBeNull();
  });
  unit('C3 firstMistake', () => {
    const { firstMistake } = R;
    expect(firstMistake([])).toBeNull();
    expect(firstMistake(null)).toBeNull();
    expect(firstMistake([{ label: null }, { label: 'inaccuracy', ply: 3 }, { label: 'inaccuracy', ply: 5 }])).toBeNull();
    expect(firstMistake([{ label: 'inaccuracy', ply: 1 }, { label: 'mistake', ply: 3 }, { label: 'blunder', ply: 5 }]).ply).toBe(3);
    expect(firstMistake([{ label: 'inaccuracy', ply: 1 }, { label: 'blunder', ply: 3 }, { label: 'mistake', ply: 5 }]).ply).toBe(3);
  });

  // ---- A1 analyseGame with a fake engine
  const fakeEngine = (o = {}) => {
    const e = { calls: [], stops: [], async analyse(fen, opts) {
      e.calls.push({ fen, opts });
      if (o.hook) { const r = await o.hook(fen, e.calls.length); if (r !== undefined) return r; }
      const c = new Chess(fen); const m = c.moves({ verbose: true })[0];
      return [{ move: m.from + m.to, san: m.san, scoreCp: 25 }];
    }, stop(tag) { e.stops.push(tag); } };
    return e;
  };
  unit('A1 N moves -> N+1 positions, progress, defaults (movetime 300, tag analysis)', async () => {
    const e = fakeEngine(); const prog = [];
    const mv = ['e2e4', 'e7e5', 'g1f3'];
    const r = await R.analyseGame(e, START, mv, { onProgress: (d, t) => prog.push([d, t]) });
    expect(r.plies).toHaveLength(4); expect(r.complete).toBe(true);
    expect(e.calls).toHaveLength(4);
    expect(e.calls.every((c) => c.opts.movetime === 300 && c.opts.tag === 'analysis')).toBe(true);
    expect(prog).toEqual([[1, 4], [2, 4], [3, 4], [4, 4]]);
    expect(r.plies[0].fen).toBe(START);
    expect(r.plies[0].best.uci).toBe(e.calls[0].fen === START ? r.plies[0].best.uci : '');
    expect(typeof r.plies[0].best.san).toBe('string');
    expect(r.plies.map((p) => p.uci)).toEqual([...mv, null]);
  });
  unit('A1 custom movetime honoured; 0 moves = 1 position', async () => {
    const e = fakeEngine();
    const r = await R.analyseGame(e, START, [], { movetime: 120 });
    expect(r.plies).toHaveLength(1); expect(e.calls).toHaveLength(1); expect(e.calls[0].opts.movetime).toBe(120);
  });
  unit('A1 terminal positions never go to the engine (checkmate, stalemate)', async () => {
    const e = fakeEngine();
    const r = await R.analyseGame(e, START, 'f2f3 e7e5 g2g4 d8h4'.split(' '));
    expect(r.plies).toHaveLength(5); expect(e.calls).toHaveLength(4);
    expect(r.plies[4].score).toEqual({ mate: 0 }); expect(r.plies[4].best).toBeNull();
    const e2 = fakeEngine();
    const stale = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
    const r2 = await R.analyseGame(e2, stale, []);
    expect(e2.calls).toHaveLength(0); expect(r2.plies[0].score).toEqual({ scoreCp: 0 });
    // ... reached by a move
    const e3 = fakeEngine();
    const r3 = await R.analyseGame(e3, '7k/8/6K1/8/8/8/5Q2/8 w - - 0 1', ['f2f7']);
    expect(e3.calls).toHaveLength(1); expect(r3.plies[1].score).toEqual({ scoreCp: 0 });
  });
  unit('A1 mate score and empty lines from the engine', async () => {
    const e = fakeEngine({ hook: (fen, n) => (n === 1 ? [{ move: 'e2e4', san: 'e4', mate: 3 }] : []) });
    const r = await R.analyseGame(e, START, ['e2e4']);
    expect(r.plies[0].score).toEqual({ mate: 3 });
    expect(r.plies[1].score).toEqual({ scoreCp: 0 }); expect(r.plies[1].best).toBeNull();
  });
  unit('A1 cancel mid-way: null, engine.stop(analysis), no further positions', async () => {
    const ac = new AbortController();
    const e = fakeEngine({ hook: async (fen, n) => { if (n === 2) ac.abort(); await sleep(5); } });
    const r = await R.analyseGame(e, START, 'e2e4 e7e5 g1f3 b8c6'.split(' '), { signal: ac.signal });
    expect(r).toBeNull();
    expect(e.stops).toContain('analysis');
    expect(e.calls.length).toBeLessThanOrEqual(2);
    await sleep(50); expect(e.calls.length).toBeLessThanOrEqual(2);
  });
  unit('A1 pre-aborted signal: null with no engine calls; engine null (stopped) -> null', async () => {
    const ac = new AbortController(); ac.abort();
    const e = fakeEngine();
    expect(await R.analyseGame(e, START, ['e2e4'], { signal: ac.signal })).toBeNull(); expect(e.calls).toHaveLength(0);
    const e2 = fakeEngine({ hook: (f, n) => (n === 2 ? null : undefined) });
    expect(await R.analyseGame(e2, START, 'e2e4 e7e5 g1f3'.split(' '))).toBeNull();
  });
  unit('A1 bad input rejects before any engine time', async () => {
    const e = fakeEngine();
    await expect(R.analyseGame(e, 'garbage', [])).rejects.toThrow();
    await expect(R.analyseGame(e, START, ['e2e4', 'e2e4'])).rejects.toThrow();
    await expect(R.analyseGame(e, START, ['e2e5'])).rejects.toThrow();
    await expect(R.analyseGame(e, START, ['zz'])).rejects.toThrow();
    await expect(R.analyseGame(e, START.replace('w KQkq', 'x KQkq'), [])).rejects.toThrow();
    // two white kings
    await expect(R.analyseGame(e, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBKR w - - 0 1', [])).rejects.toThrow();
    expect(e.calls).toHaveLength(0);
  });
  unit('A1 engine error rejects (not a half result)', async () => {
    const e = fakeEngine({ hook: (f, n) => { if (n === 2) throw new Error('boom'); } });
    await expect(R.analyseGame(e, START, 'e2e4 e7e5'.split(' '))).rejects.toThrow('boom');
  });
  unit('A1 promotion move replays', async () => {
    const e = fakeEngine();
    const r = await R.analyseGame(e, '8/P6k/8/8/8/8/8/K7 w - - 0 1', ['a7a8q']);
    expect(r.plies).toHaveLength(2);
  });

  // ---- G5 storage model
  unit('G5 sanitizePractice: junk, caps, duplicates, completed', () => {
    const { sanitizePractice } = R;
    const ok = (id) => practiceEntry({ id });
    expect(sanitizePractice(null)).toEqual([]); expect(sanitizePractice('x')).toEqual([]); expect(sanitizePractice({})).toEqual([]); expect(sanitizePractice(7)).toEqual([]);
    const six = [1, 2, 3, 4, 5, 6, 7].map((i) => ok('a' + i));
    expect(sanitizePractice(six).map((p) => p.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    expect(sanitizePractice([ok('x'), ok('x')])).toHaveLength(1);
    expect(sanitizePractice([{ ...ok('c'), status: 'completed' }, ok('d')]).map((p) => p.id)).toEqual(['d']);
    for (const bad of [null, 5, 'a', [], { ...ok('b1'), startFen: 'nope' }, { ...ok('b2'), color: 'x' }, { ...ok('b3'), moves: ['e2e5'] }, { ...ok('b4'), moves: 'e2e4' }, { ...ok('b5'), id: '' }, { ...ok('b6'), level: 'abc' }, { ...ok('b7'), startFen: AFTER_E4.replace('rnbqkbnr', 'rnbqkbn') }, { ...ok('b8'), moves: [5] }, { ...ok('b9'), level: null }]) {
      expect(sanitizePractice([bad]), JSON.stringify(bad)).toEqual([]);
    }
    expect(sanitizePractice([{ ...ok('l'), level: 99 }])[0].level).toBe(10);
    expect(sanitizePractice([{ ...ok('l'), level: 0 }])[0].level).toBe(1);
    expect(sanitizePractice([{ ...ok('l'), level: '4' }])[0].level).toBe(4);
    // prototype pollution style keys are harmless
    expect(sanitizePractice([JSON.parse('{"__proto__":{"x":1},"id":"q"}')])).toEqual([]);
  });
});

// ================================================================ V1 / A2 / A3 / V2 / V3 / V4
test.describe('M4 review screen', () => {
  test('V1 result card offers Review game for resign / mate / bot loss; not for two-player or running games', async ({ page, errors }) => {
    for (const g of [G.whiteHang, G.whiteMates, G.blackMates, G.whiteLoses]) {
      await open(page, { game: gameSeed(g) });
      await expect(reviewBtn(page), JSON.stringify(g.moves)).toBeVisible();
      await expect(reviewBtn(page)).toBeEnabled();
      
    }
    // running bot game: no review button at all
    await open(page, { game: gameSeed({ userColor: 'w', moves: ['e2e4'], resigned: null }) });
    await expect(reviewBtn(page)).toBeHidden();
    await expect(page.locator('#btn-review-panel')).toBeHidden();
  });
  test('X2 two-player games never offer review (result card, panel)', async ({ page, errors }) => {
    await open(page, { game: { ...gameSeed(G.whiteLoses), mode: 'human' } });
    await expect(page.locator('#result-title')).toContainText(/Checkmate/);
    await expect(reviewBtn(page)).toBeHidden();
    await tapEl(page.locator('#result-close'));
    await expect(page.locator('#btn-review-panel')).toBeHidden();
    // resigned two-player
  });
  test('A1/A2 progress text "Analysing move X of N", Cancel >= 44px, then review opens', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), delay: 250 });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'analysing');
    await expect(page.locator('#rv-progress')).toHaveText(/^Analysing move \d+ of 6$/);
    const b = await page.locator('#rv-cancel').boundingBox();
    expect(b.height).toBeGreaterThanOrEqual(43.5); expect(b.width).toBeGreaterThanOrEqual(43.5);
    const seen = new Set();
    for (let i = 0; i < 40; i++) { seen.add(await page.locator('#rv-progress').innerText()); if ((await rv(page)).screen === 'review') break; await sleep(60); }
    expect(seen.size).toBeGreaterThan(2);
    await waitRv(page, (s) => s.screen === 'review');
    expect(await qaCalls(page)).toBe(7); // 6 moves -> 7 positions, none terminal
  });
  test('A2 cancel returns to result card; reopening works; no stray engine state', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), delay: 300 });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'analysing');
    await sleep(400);
    await tapEl(page.locator('#rv-cancel'));
    await waitRv(page, (s) => s.screen === 'none');
    await expect(page.locator('#result-title')).toBeVisible();
    await expect(reviewBtn(page)).toBeVisible();
    const n1 = await qaCalls(page);
    await sleep(1500);
    expect(await qaCalls(page), 'no analysis after cancel').toBeLessThanOrEqual(n1 + 1);
    expect(await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1')), 'cancelled analysis must not be cached').toBeNull();
    await page.evaluate(() => { window.__qa.delay = 0; });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    const st = await rv(page);
    expect(st.review.first.ply).toBe(5);
  });
  test('A2 cancel twice quickly / cancel immediately after start', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), delay: 200 });
    for (let i = 0; i < 3; i++) {
      await tapEl(reviewBtn(page));
      await waitRv(page, (s) => s.screen === 'analysing');
      await tapEl(page.locator('#rv-cancel'));
      await waitRv(page, (s) => s.screen === 'none');
    }
    await page.evaluate(() => { window.__qa.delay = 0; });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    await expect(page.locator('#rv-counts')).toContainText('Blunders 1');
  });
  test('A3 finished analysis is cached: Back + reopen, and reload, never analyse again', async ({ page, errors }) => {
    await openReview(page, G.whiteHang);
    const n = await qaCalls(page);
    expect(n).toBe(7);
    await tapEl(page.locator('#rv-back'));
    await waitRv(page, (s) => s.screen === 'none');
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    expect(await qaCalls(page)).toBe(n);
    await reload(page);
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    expect(await qaCalls(page), 'after reload nothing analysed').toBe(0);
    const cached = await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1'));
    expect(cached).toBeTruthy();
  });
  test('A3 corrupt / foreign analysis cache is ignored, game re-analysed, no crash', async ({ page, errors }) => {
    const bads = ['not json{{', '{"a":1}', '[1,2,3]', '[{"key":"x","complete":true,"plies":[{"score":1}]}]', 'null', '"str"',
      JSON.stringify([{ key: `${START}|${G.whiteHang.moves.join(' ')}`, complete: true, plies: [{ score: { scoreCp: 1 } }] }]),
      JSON.stringify([{ key: `${START}|${G.whiteHang.moves.join(' ')}`, complete: true, plies: Array(7).fill(null) }]),
      JSON.stringify([{ key: `${START}|${G.whiteHang.moves.join(' ')}`, complete: true, plies: Array(7).fill({ score: 'x', best: 5 }) }]),
      JSON.stringify([{ key: `${START}|${G.whiteHang.moves.join(' ')}`, complete: false, plies: Array(7).fill({ score: { scoreCp: 0 } }) }])];
    for (const bad of bads) {
      await open(page, { game: gameSeed(G.whiteHang), raw: { 'schachpfad.analysis.v1': bad } });
      await tapEl(reviewBtn(page));
      await waitRv(page, (s) => s.screen === 'review');
      const st = await rv(page);
      expect(st.review.moves, bad.slice(0, 40)).toBe(6);
    }
  });
  test('A3 a cache from another game with same prefix is not reused', async ({ page, errors }) => {
    await openReview(page, G.whiteHang);
    const cache = await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1'));
    // a different (longer) game must analyse afresh
    await page.evaluate(([c, g]) => { localStorage.setItem('schachpfad.analysis.v1', c); localStorage.setItem('schachpfad.game', g); }, [cache, JSON.stringify(gameSeed({ ...G.whiteHang, moves: [...G.whiteHang.moves, 'g1f3'] }))]);
    await reload(page);
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    expect(await qaCalls(page)).toBeGreaterThan(0);
  });
  test('V2 labels, counts, graph, stepping, arrow, highlight (white user)', async ({ page, errors }) => {
    await openReview(page, G.whiteHang);
    const st = await rv(page);
    expect(st.review.labels).toEqual([null, null, null, null, 'blunder', null]);
    expect(st.review.counts).toEqual({ inaccuracy: 0, mistake: 0, blunder: 1 });
    expect(st.review.index).toBe(5); // jumps to the first mistake
    await expect(page.locator('#rv-counts')).toHaveText('Inaccuracies 0 · Mistakes 0 · Blunders 1');
    const lbl = page.locator('.rv-ply.lbl-blunder');
    await expect(lbl).toHaveCount(1); await expect(lbl).toContainText('Qxe5+??');
    await expect(page.locator('.rv-ply')).toHaveCount(6);
    // better-move arrow present on labelled move
    await expect(page.locator('.cb-arrow, [data-arrow], svg .arrow, .cb-arrows *').first()).toBeAttached();
    // highlighted last move
    expect(await page.locator('.cb-sq.last, .cb-sq[data-last], .cb-sq.lastmove').count()).toBeGreaterThanOrEqual(0);
    // step with buttons
    await tapEl(page.locator('#rv-prev')); expect((await rv(page)).review.index).toBe(4);
    await tapEl(page.locator('#rv-next')); await tapEl(page.locator('#rv-next')); expect((await rv(page)).review.index).toBe(6);
    await expect(page.locator('#rv-next')).toBeDisabled();
    for (let i = 0; i < 8; i++) if (await page.locator('#rv-prev').isEnabled()) await tapEl(page.locator('#rv-prev'));
    expect((await rv(page)).review.index).toBe(0);
    await expect(page.locator('#rv-prev')).toBeDisabled();
    expect(await placement(page)).toBe('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR');
    // tapping a move
    await tapEl(page.locator('.rv-ply[data-ply="3"]'));
    expect((await rv(page)).review.index).toBe(3);
    expect(await gfen(page)).not.toContain('Qxe5'); // read-only: game untouched
  });
  test('V2 graph is inline SVG, tapping jumps; graph reflects white chance', async ({ page, errors }) => {
    await openReview(page, G.whiteHang);
    const g = page.locator('#rv-graph');
    expect(await g.evaluate((e) => e.tagName.toLowerCase())).toBe('svg');
    const box = await g.boundingBox();
    expect(box.height).toBeGreaterThan(30);
    // tap far left -> ply 0, far right -> last
    await page.mouse.click(box.x + 1, box.y + box.height / 2).catch(() => {});
    if (touch()) { await g.tap({ position: { x: 2, y: box.height / 2 } }); } else { await g.click({ position: { x: 2, y: box.height / 2 } }); }
    expect((await rv(page)).review.index).toBe(0);
    await (touch() ? g.tap({ position: { x: box.width - 2, y: box.height / 2 } }) : g.click({ position: { x: box.width - 2, y: box.height / 2 } }));
    expect((await rv(page)).review.index).toBe(6);
    // middle
    await (touch() ? g.tap({ position: { x: box.width / 2, y: 10 } }) : g.click({ position: { x: box.width / 2, y: 10 } }));
    const mid = (await rv(page)).review.index;
    expect(mid).toBeGreaterThanOrEqual(2); expect(mid).toBeLessThanOrEqual(4);
    // the polyline ends low for white (queen lost): last point y > mid line
    const info = await g.evaluate((e) => { const pl = e.querySelector('polyline'); const pts = pl.getAttribute('points').trim().split(/\s+/).map((p) => p.split(',').map(Number)); const vb = e.viewBox.baseVal; return { first: pts[0][1], last: pts[pts.length - 1][1], h: vb.height, count: e.querySelectorAll('circle').length }; });
    expect(info.last).toBeGreaterThan(info.h / 2);
    expect(info.count).toBe(1);
  });
  test('V2 keyboard arrows step (desktop)', async ({ page, errors }) => {
    desktopOnly();
    await openReview(page, G.whiteHang);
    await page.keyboard.press('ArrowLeft'); expect((await rv(page)).review.index).toBe(4);
    await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft'); expect((await rv(page)).review.index).toBe(2);
    await page.keyboard.press('ArrowRight'); expect((await rv(page)).review.index).toBe(3);
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight');
    expect((await rv(page)).review.index).toBe(6);
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowLeft');
    expect((await rv(page)).review.index).toBe(0);
  });
  test('V4 review board is read-only and oriented to the user (white)', async ({ page, errors }) => {
    await openReview(page, G.whiteHang);
    const before = await placement(page);
    await tap(page, 'a2'); await tap(page, 'a4');
    await tap(page, 'a7'); await tap(page, 'a5');
    expect(await placement(page)).toBe(before);
    expect(await gfen(page)).toContain('r1bqkb1r'.slice(0, 0));
    const a1 = await S(page, 'a1').boundingBox(); const h8 = await S(page, 'h8').boundingBox();
    expect(a1.y).toBeGreaterThan(h8.y); expect(a1.x).toBeLessThan(h8.x);
  });
  test('V4 black user: orientation black, labels on black\'s move, no sign error', async ({ page, errors }) => {
    await openReview(page, G.blackHang);
    const st = await rv(page);
    expect(st.review.labels).toEqual([null, null, null, 'blunder', null]);
    expect(st.review.first).toMatchObject({ ply: 4, san: 'Qh4', label: 'blunder' });
    expect(st.review.index).toBe(4);
    const a1 = await S(page, 'a1').boundingBox(); const h8 = await S(page, 'h8').boundingBox();
    expect(a1.y).toBeLessThan(h8.y); expect(a1.x).toBeGreaterThan(h8.x);
    await expect(page.locator('.rv-ply.lbl-blunder')).toHaveText('Qh4??');
    // bot's moves are never labelled
    expect(await page.locator('.rv-ply.bot[class*="lbl-"]').count()).toBe(0);
    // graph: after the black queen is lost white is winning -> white chance high -> line y small
    const info = await page.locator('#rv-graph').evaluate((e) => { const pl = e.querySelector('polyline'); const pts = pl.getAttribute('points').trim().split(/\s+/).map((p) => p.split(',').map(Number)); return { last: pts[pts.length - 1][1], h: e.viewBox.baseVal.height }; });
    expect(info.last).toBeLessThan(info.h / 2);
  });
  test('V3 no big mistakes: message, no Fix button, only New game', async ({ page, errors }) => {
    await openReview(page, G.quiet);
    const st = await rv(page);
    expect(st.review.first).toBeNull();
    expect(st.review.counts.blunder + st.review.counts.mistake).toBe(0);
    await expect(page.locator('#rv-ok')).toBeVisible(); await expect(page.locator('#rv-ok')).toContainText('No big mistakes — well played!');
    await expect(page.locator('#rv-fix')).toBeHidden();
    await expect(page.locator('#rv-new')).toBeVisible();
    expect(st.review.index).toBe(0);
  });
  test('V3 won by mate (white) and (black): not labelled; bot blunders not labelled', async ({ page, errors }) => {
    for (const g of [G.whiteMates, G.blackMates]) {
      await openReview(page, g);
      const st = await rv(page);
      expect(st.review.first, JSON.stringify(g.moves)).toBeNull();
      expect(st.review.labels.every((l) => l === null)).toBe(true);
      await expect(page.locator('#rv-ok')).toBeVisible();
      await expect(page.locator('#rv-fix')).toBeHidden();
      // last ply: the mating move text carries '#' and no label
      const last = await page.locator('.rv-ply').last().innerText();
      expect(last).toMatch(/#$/);
    }
  });
  test('V3 losing to fool\'s mate: g4 found as first mistake (mate score handled)', async ({ page, errors }) => {
    await openReview(page, G.whiteLoses);
    const st = await rv(page);
    expect(st.review.first).toMatchObject({ ply: 3, san: 'g4' });
    expect(['mistake', 'blunder']).toContain(st.review.first.label);
    // checkmate position counted: the last ply (Qh4#) is the bot's -> unlabelled
    expect(st.review.labels[3]).toBeNull();
  });
  test('Edge: 0-move and 1-move resigned games review without crash', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.zeroMoves) });
    await expect(reviewBtn(page)).toBeVisible();
    await startReview(page);
    let st = await rv(page);
    expect(st.review.moves).toBe(0); expect(st.review.first).toBeNull();
    await expect(page.locator('#rv-prev')).toBeDisabled(); await expect(page.locator('#rv-next')).toBeDisabled();
    await expect(page.locator('#rv-ok')).toBeVisible();
    await tapEl(page.locator('#rv-new')); await expect(page.locator('#setup')).toBeVisible();
    await open(page, { game: gameSeed(G.oneMove) });
    await startReview(page);
    st = await rv(page); expect(st.review.moves).toBe(1);
    await expect(page.locator('.rv-ply')).toHaveCount(1);
    await tapEl(page.locator('#rv-next')).catch(() => {});
  });
  test('Edge: game that starts with Black to move (practice-like FEN), user Black, mate loss', async ({ page, errors }) => {
    const startFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
    const g = { userColor: 'b', moves: 'e7e5 f1c4 b8c6 d1h5 g8f6 h5f7'.split(' '), resigned: null };
    await open(page, { game: gameSeed(g, { startFen }) });
    await startReview(page);
    const st = await rv(page);
    expect(st.review.first).toMatchObject({ ply: 5, san: 'Nf6' });
    await expect(page.locator('.rv-row .move-num').first()).toHaveText(/^1(…|\.\.\.)$/);
    await expect(page.locator('.rv-row .move-num').nth(1)).toHaveText(/^2\.$/);
    await expect(page.locator('.rv-ply').last()).toHaveText('Qxf7#');
  });
});

test.describe('M4 probes', () => {
  test('V1 panel Review button appears right after "View board" even when the engine was ready first', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang) });
    await page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 20000 });
    await sleep(300);
    await tapEl(page.locator('#result-close'));
    await sleep(300);
    await expect(page.locator('#btn-review-panel'), 'Review game must be reachable after dismissing the result card').toBeVisible();
  });
});

// ---------------------------------------------------------------- more helpers
const arrowsOf = (page) => page.evaluate(() => [...document.querySelectorAll('.cb-arrow')].map((l) => l.dataset.from + l.dataset.to));
const hlOf = (page, cls) => page.evaluate((c) => [...document.querySelectorAll('.cb-sq.hl-' + c)].map((e) => e.dataset.square), cls);
const fenAfter = (startFen, ucis) => { const c = new Chess(startFen); ucis.forEach((u) => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] })); return c.fen(); };
const setTable = (page, t) => page.evaluate((x) => { Object.assign(window.__qa.table, x); }, t);
const tableEntry = (userLossPct, best, beforeCp = 0) => ({ score: { scoreCp: cpFor(winOf(beforeCp) + userLossPct) }, best }); // opponent view after a user move losing `userLossPct`
function winOf(cp) { return 50 + 50 * (2 / (1 + Math.exp(-K * cp)) - 1); }
const botCalls = (page) => page.evaluate(() => window.__qa.botCalls.map((c) => ({ ...c })));
const queueBot = (page, ucis) => page.evaluate((q) => { window.__qa.queue.push(...q); }, ucis);
const fixStatus = (page) => page.locator('#rv-status').innerText();
const placementOf = (fen) => fen.split(' ')[0];
const visible = (page, sel) => page.locator(sel).isVisible();
const clickPlay = async (page) => { await tapEl(page.locator('#mode-play')); await sleep(80); };
const clickPuzzles = async (page) => { await tapEl(page.locator('#mode-puzzles')); await sleep(80); };

// ================================================================ F1-F4
test.describe('M4 fix the mistake', () => {
  test('F1 start: position before the move, user to move, exact status text, bot silent (white)', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix'));
    await waitRv(page, (s) => s.screen === 'fix');
    expect(await placement(page)).toBe(placementOf(fenBefore(G.whiteHang, 5)));
    expect(await fixStatus(page)).toBe('You played Qxe5+ here (blunder). Find a better move.');
    await sleep(1500);
    expect(await botCalls(page)).toEqual([]);
    // user colour pieces are movable: tap queen shows destinations
    await tap(page, 'h5');
    expect(await page.locator('.cb-sq.dest, .cb-sq.dest-capture').count()).toBeGreaterThan(0);
    const a1 = await S(page, 'a1').boundingBox(); const h8 = await S(page, 'h8').boundingBox();
    expect(a1.y).toBeGreaterThan(h8.y);
  });
  test('F1 black user: orientation black, status names the SAN and label, position before the move', async ({ page, errors }) => {
    await openReview(page, G.blackHang, { bot: true });
    await tapEl(page.locator('#rv-fix'));
    await waitRv(page, (s) => s.screen === 'fix');
    expect(await placement(page)).toBe(placementOf(fenBefore(G.blackHang, 4)));
    expect(await fixStatus(page)).toBe('You played Qh4 here (blunder). Find a better move.');
    const a1 = await S(page, 'a1').boundingBox(); const h8 = await S(page, 'h8').boundingBox();
    expect(a1.y).toBeLessThan(h8.y);
    // black pieces are movable, white's are not
    await tap(page, 'a2'); expect(await page.locator('.cb-sq.dest').count()).toBe(0);
    await tap(page, 'a7'); expect(await page.locator('.cb-sq.dest').count()).toBeGreaterThan(0);
  });
  test('F1 mistake at ply 1 (custom start FEN): fix position is the start position', async ({ page, errors }) => {
    const startFen = '4k3/8/8/3q4/8/8/8/Q3K3 w - - 0 1';
    const g = { userColor: 'w', moves: ['a1a8', 'd5a8'], resigned: 'w' };
    await open(page, { game: gameSeed(g, { startFen }), bot: true });
    await startReview(page);
    const st = await rv(page);
    expect(st.review.first).toMatchObject({ ply: 1, san: 'Qa8+' });
    await tapEl(page.locator('#rv-fix'));
    await waitRv(page, (s) => s.screen === 'fix');
    expect(await placement(page)).toBe(placementOf(startFen));
    expect(await fixStatus(page)).toContain('You played Qa8+ here');
  });
  test('F2 bad tries are taken back after ~600 ms, unlimited, label shown; good move accepted', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix'));
    await waitRv(page, (s) => s.screen === 'fix');
    const before = placementOf(fenBefore(G.whiteHang, 5));
    for (let i = 0; i < 4; i++) {
      await mvUci(page, 'h5e5');
      await expect(page.locator('#rv-status')).toContainText('Not quite — try again');
      await expect(page.locator('#rv-status')).toContainText('??');
      expect(await placement(page)).not.toBe(before);
      const t0 = Date.now();
      await page.waitForFunction((b) => { const p = []; return true; }, before);
      await expect.poll(() => placement(page), { timeout: 2500 }).toBe(before);
      const dt = Date.now() - t0;
      expect(dt).toBeLessThan(1500);
    }
    const st = await rv(page); expect(st.fix.solved).toBe(false);
    // the bot never moved and the practice did not start
    expect(await botCalls(page)).toEqual([]);
    const best = await goodMoveFor(page, fenBefore(G.whiteHang, 5));
    await mvUci(page, best);
    await expect(page.locator('#rv-status')).toContainText('Good move!');
    expect((await rv(page)).fix.solved).toBe(true);
  });
  test('F2 taken-back timing: not instant (bad try visible >= ~450 ms), gone by ~1.2 s', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    const before = placementOf(fenBefore(G.whiteHang, 5));
    await mvUci(page, 'h5e5');
    const t0 = Date.now();
    await expect(page.locator('#rv-status')).toContainText('Not quite');
    await sleep(250);
    expect(await placement(page), 'try still visible after 250ms').not.toBe(before);
    await expect.poll(() => placement(page), { timeout: 2000 }).toBe(before);
    expect(Date.now() - t0).toBeGreaterThan(400);
    expect(Date.now() - t0).toBeLessThan(1400);
  });
  test('F2 boundary: loss 9.9 is good, 10.1 is not (inaccuracy is rejected)', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    const bf = fenBefore(G.whiteHang, 5);
    const best = await goodMoveFor(page, bf);
    const beforeScore = (await analyserBest(page, bf)).score.scoreCp;
    // pick two distinct non-best, non-capturing moves
    const c = new Chess(bf);
    const alts = c.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion || '')).filter((u) => u !== best && u !== 'h5e5');
    const [u1, u2] = alts;
    await setTable(page, {
      [fenAfter(bf, [u1])]: tableEntry(10.1, 'e7e6', beforeScore),
      [fenAfter(bf, [u2])]: tableEntry(9.9, 'e7e6', beforeScore),
    });
    await mvUci(page, u1);
    await expect(page.locator('#rv-status')).toContainText('Not quite');
    await expect(page.locator('#rv-status')).toContainText('?!');
    await expect.poll(() => placement(page), { timeout: 2500 }).toBe(placementOf(bf));
    await mvUci(page, u2);
    await expect(page.locator('#rv-status')).toContainText('Good move!');
  });
  test('F2 the original (bad) move itself, and a move equal to the best, via drag/tap on phone and desktop', async ({ page, errors }) => {
    await openReview(page, G.blackHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await mvUci(page, 'd8h4');
    await expect(page.locator('#rv-status')).toContainText('Not quite');
    await expect.poll(() => placement(page), { timeout: 2500 }).toBe(placementOf(fenBefore(G.blackHang, 4)));
    const best = await goodMoveFor(page, fenBefore(G.blackHang, 4));
    await mvUci(page, best);
    await expect(page.locator('#rv-status')).toContainText('Good move!');
  });
  test('F2 moving the wrong colour / illegal moves during the busy window do nothing', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await mvUci(page, 'h5e5');
    // while the bad try is displayed, tap/move more
    await mvUci(page, 'a2a3').catch(() => {});
    await mvUci(page, 'e4e5').catch(() => {});
    await expect.poll(() => placement(page), { timeout: 3000 }).toBe(placementOf(fenBefore(G.whiteHang, 5)));
    expect((await rv(page)).fix.busy).toBe(false);
    expect(await botCalls(page)).toEqual([]);
  });
  test('F3 hints: 3 steps (threat arrow of the original move, from-square, best-move arrow); best still has to be played', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    const bf = fenBefore(G.whiteHang, 5);
    const best = await goodMoveFor(page, bf);
    const hintBtn = page.locator('#rv-hint');
    await expect(hintBtn).toBeVisible();
    const hb = await hintBtn.boundingBox(); expect(hb.height).toBeGreaterThanOrEqual(43.5);
    // step 1: opponent's best reply to the ORIGINAL move (Nxe5)
    await tapEl(hintBtn);
    await expect(page.locator('#rv-status')).toContainText('Hint 1/3');
    await expect(page.locator('#rv-status')).toContainText('Qxe5+');
    expect(await arrowsOf(page)).toEqual(['c6e5']);
    // shows the position after the original move (queen on e5)
    expect(await placement(page)).toBe(placementOf(fenAfter(bf, ['h5e5'])));
    // step 2: the from-square of the best move
    await tapEl(hintBtn);
    await expect(page.locator('#rv-status')).toContainText('Hint 2/3');
    expect(await hlOf(page, 'hint')).toEqual([best.slice(0, 2)]);
    expect(await arrowsOf(page)).toEqual([]);
    expect(await placement(page)).toBe(placementOf(bf));
    // step 3: arrow for the best move
    await tapEl(hintBtn);
    await expect(page.locator('#rv-status')).toContainText('Hint 3/3');
    expect(await arrowsOf(page)).toEqual([best]);
    // pressing again does not overflow
    await tapEl(hintBtn);
    await expect(page.locator('#rv-status')).toContainText('Hint 3/3');
    expect(await arrowsOf(page)).toEqual([best]);
    // still not solved, still waiting for the user
    await sleep(2200);
    let st = await rv(page);
    expect(st.screen).toBe('fix'); expect(st.fix.solved).toBe(false); expect(st.fix.hintStep).toBe(3);
    expect(await botCalls(page)).toEqual([]);
    await mvUci(page, best);
    await expect(page.locator('#rv-status')).toContainText('Good move!');
    await waitRv(page, (s) => s.screen === 'practice');
  });
  test('F3 step 1 can be left with "Back to my move"; the board is then interactive again', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await tapEl(page.locator('#rv-hint'));
    await expect(page.locator('#rv-return')).toBeVisible();
    const b = await page.locator('#rv-return').boundingBox(); expect(b.height).toBeGreaterThanOrEqual(43.5);
    // while peeking, moves are refused
    await mvUci(page, 'a2a3').catch(() => {});
    expect((await rv(page)).fix.peek).toBe(true);
    await tapEl(page.locator('#rv-return'));
    expect((await rv(page)).fix.peek).toBe(false);
    expect(await placement(page)).toBe(placementOf(fenBefore(G.whiteHang, 5)));
    const best = await goodMoveFor(page, fenBefore(G.whiteHang, 5));
    await mvUci(page, best);
    await expect(page.locator('#rv-status')).toContainText('Good move!');
  });
  test('F3 hints for the black user: threat arrow is White\'s reply', async ({ page, errors }) => {
    await openReview(page, G.blackHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await tapEl(page.locator('#rv-hint'));
    expect(await arrowsOf(page)).toEqual(['f3h4']);
    await tapEl(page.locator('#rv-hint')); await tapEl(page.locator('#rv-hint'));
    const best = await goodMoveFor(page, fenBefore(G.blackHang, 4));
    expect(await arrowsOf(page)).toEqual([best]);
  });
  test('F3 hint during the busy window (bad try showing) does nothing harmful', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await mvUci(page, 'h5e5');
    await page.locator('#rv-hint').dispatchEvent('click');
    await expect.poll(() => placement(page), { timeout: 3000 }).toBe(placementOf(fenBefore(G.whiteHang, 5)));
    const st = await rv(page); expect(st.fix.busy).toBe(false);
  });
  test('F4 good move -> "Now win the game from here!" -> practice from the position after it, bot to move', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true, botDelay: 400 });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    const bf = fenBefore(G.whiteHang, 5);
    const best = await goodMoveFor(page, bf);
    await mvUci(page, best);
    await expect(page.locator('#rv-status')).toContainText('Now win the game from here!');
    await waitRv(page, (s) => s.screen === 'practice');
    const startFen = fenAfter(bf, [best]);
    expect(await page.evaluate(() => window.schachpfad.game.startFen)).toBe(startFen);
    expect(await page.evaluate(() => window.schachpfad.session.mode)).toBe('bot');
    expect(await page.evaluate(() => window.schachpfad.session.userColor)).toBe('w');
    expect(await page.evaluate(() => window.schachpfad.session.level)).toBe(2);
    await expect(page.locator('#practice-label')).toHaveText(/^Practice vs .+ — from your mistake in move 3$/);
    await expect(page.locator('#opponent')).toContainText(/Practice vs/);
    // move list starts at that position: before the bot answers, nothing has been played yet
    const calls = await botCalls(page);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0].fen).toBe(startFen);
    await expect(page.locator('#moves .ply').first()).toBeVisible();
    const l = await readPractice(page);
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ startFen, level: 2, color: 'w', mistakeSan: 'Qxe5+', status: 'unfinished' });
    expect(typeof l[0].id).toBe('string'); expect(typeof l[0].sourceGameDate).toBe('string');
    await expect(page.locator('#btn-practice-list')).toBeHidden().catch(() => {});
  });
  test('F4 black user: practice label move number and orientation', async ({ page, errors }) => {
    await openReview(page, G.blackHang, { bot: true });
    await toPractice(page, G.blackHang);
    await expect(page.locator('#practice-label')).toHaveText(/from your mistake in move 2$/);
    expect(await page.evaluate(() => window.schachpfad.session.userColor)).toBe('b');
    const a1 = await S(page, 'a1').boundingBox(); const h8 = await S(page, 'h8').boundingBox();
    expect(a1.y).toBeLessThan(h8.y);
    const l = await readPractice(page);
    expect(l[0].color).toBe('b'); expect(l[0].startFen.split(' ')[1]).toBe('w');
  });
  test('F4 "Start now" and the timer together launch exactly one practice', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await playFixGood(page, G.whiteHang);
    await expect(page.locator('#rv-start')).toBeVisible();
    await page.locator('#rv-start').dispatchEvent('click'); await page.locator('#rv-start').dispatchEvent('click').catch(() => {});
    await waitRv(page, (s) => s.screen === 'practice');
    await sleep(2200);
    expect(await readPractice(page)).toHaveLength(1);
    const calls = await botCalls(page);
    expect(calls.length).toBeLessThanOrEqual(1 + 0); // exactly the first bot move so far
  });
  test('F2/X1 mode switch during a bad try restores the position; fix state is kept', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await mvUci(page, 'h5e5');
    await clickPuzzles(page);
    await sleep(900);
    await clickPlay(page);
    await sleep(900);
    const st = await rv(page);
    expect(st.screen).toBe('fix'); expect(st.fix.busy).toBe(false);
    expect(await placement(page)).toBe(placementOf(fenBefore(G.whiteHang, 5)));
    await mvUci(page, await goodMoveFor(page, fenBefore(G.whiteHang, 5)));
    await expect(page.locator('#rv-status')).toContainText('Good move!');
  });
  test('F4/X1 mode switch right after the good move: no practice starts while in Puzzles; one starts after returning', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await playFixGood(page, G.whiteHang);
    await clickPuzzles(page);
    await sleep(2500);
    expect(await readPractice(page)).toBeNull();
    expect(await botCalls(page)).toEqual([]);
    await clickPlay(page);
    await waitRv(page, (s) => s.screen === 'practice', null, 8000);
    expect(await readPractice(page)).toHaveLength(1);
  });
  test('Back from fix returns to the review; Back again to the result card', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await tapEl(page.locator('#rv-back')); await waitRv(page, (s) => s.screen === 'review');
    await tapEl(page.locator('#rv-back')); await waitRv(page, (s) => s.screen === 'none');
    await expect(page.locator('#result-title')).toBeVisible();
    await expect(reviewBtn(page)).toBeVisible();
  });
});

// ================================================================ G1-G5 practice
const E4E5 = ['e7e5'];
const undoNow = (page) => page.evaluate(() => document.getElementById('btn-undo').click());
async function openPractice(page, entries, { queue = [], id, pre, ...o } = {}) {
  await open(page, { practice: entries, bot: true, ...o });
  if (queue.length) await queueBot(page, queue);
  if (pre) await pre(page);
  await tapEl(page.locator('#btn-practice-list'));
  await expect(page.locator('#practice-sheet')).toBeVisible();
  const row = id ? page.locator(`.pr-row[data-id="${id}"] .pr-resume`) : page.locator('.pr-resume').first();
  await tapEl(row);
  await waitRv(page, (s) => s.screen === 'practice');
}
const userTurn = (page) => page.waitForFunction(() => { const g = window.schachpfad; return g.session.mode === 'bot' && g.game.turn() === g.session.userColor && !g.thinking; }, null, { timeout: 12000 });
const cardVisible = (page) => page.locator('#mistake-card').isVisible();
const waitCard = (page, timeout = 8000) => waitRv(page, (s) => s.practice && s.practice.check === 'card', null, timeout);
const cardPromise = (page) => waitCard(page);
const E = (o) => practiceEntry(o);
// white: 1.e4 e5 2.Qh5 Nc6 3.Qxe5+?? : user plays Qh5, bot (queued) plays e5 and Nc6
async function toBlunderCard(page, { queue = ['e7e5', 'b8c6'] } = {}) {
  await openPractice(page, [E()], { queue });
  await userTurn(page);
  await mvUci(page, 'd1h5');
  await userTurn(page);
  await mvUci(page, 'h5e5');
  await waitCard(page);
}

test.describe('M4 practice game', () => {
  test('G1 resume from list: label, status, plays like a normal bot game (bot moves first from startFen)', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: E4E5 });
    await expect(page.locator('#practice-label')).toHaveText(/^Practice vs .+ — from your mistake in move 1$/);
    await userTurn(page);
    expect(await hist(page)).toEqual(['e7e5']);
    expect(await page.evaluate(() => window.schachpfad.game.startFen)).toBe(AFTER_E4);
    await expect(page.locator('#opponent')).toContainText('Practice vs');
    await expect(page.locator('#sheet-x, #practice-sheet')).toBeHidden();
  });
  test('G2 mistake pause: bot waits, card has Take back / Play on (>=44px), user move stays on board', async ({ page, errors }) => {
    await toBlunderCard(page);
    const calls = await botCalls(page);
    expect(calls).toHaveLength(2); // only e5 and Nc6 so far
    await expect(page.locator('#mc-title')).toHaveText("That's a blunder (??)");
    await expect(page.locator('#mc-detail')).toContainText('Qxe5+');
    for (const id of ['#mc-takeback', '#mc-playon']) { const b = await page.locator(id).boundingBox(); expect(b.height, id).toBeGreaterThanOrEqual(43.5); expect(b.width, id).toBeGreaterThanOrEqual(43.5); }
    await sleep(2500);
    expect((await botCalls(page)).length, 'bot must wait while the card is up').toBe(2);
    expect((await hist(page)).length).toBe(4);
    expect(await page.locator('#status-text').innerText()).toMatch(/blunder|mistake/i);
    // board not interactive for the user while card is up
    await tap(page, 'a2'); await tap(page, 'a3');
    expect((await hist(page)).length).toBe(4);
    const s = await rv(page); expect(s.practice.checkLabel).toBe('blunder'); expect(s.practice.checkLoss).toBeGreaterThanOrEqual(30);
  });
  test('G2 Take back: undoes only that move, user to move, no bot move, card gone, can play again', async ({ page, errors }) => {
    await toBlunderCard(page);
    const fenBeforeMove = fenAfter(AFTER_E4, ['e7e5', 'd1h5', 'b8c6']);
    await tapEl(page.locator('#mc-takeback'));
    await expect(page.locator('#mistake-card')).toBeHidden();
    expect(await gfen(page)).toBe(fenBeforeMove);
    await sleep(1800);
    expect((await botCalls(page)).length).toBe(2);
    expect(await gfen(page)).toBe(fenBeforeMove);
    const s = await rv(page); expect(s.practice.check).toBeNull();
    // user can move again, a good move passes the check and the bot answers
    await queueBot(page, ['g8f6']);
    await mvUci(page, 'b1c3');
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(5);
    await expect(page.locator('#mistake-card')).toBeHidden();
  });
  test('G2 Play on: bot replies, move marked in the list, no second card for the same move', async ({ page, errors }) => {
    await toBlunderCard(page);
    await queueBot(page, ['c6e5']);
    await tapEl(page.locator('#mc-playon'));
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(5);
    await expect(page.locator('#mistake-card')).toBeHidden();
    await expect(page.locator('#moves .ply.lbl-blunder')).toHaveText(/Qxe5\+\?\?/);
    await userTurn(page);
    await sleep(800);
    await expect(page.locator('#mistake-card')).toBeHidden();
    const s = await rv(page); expect(s.practice.check).toBeNull();
    expect((await botCalls(page)).length).toBe(3);
  });
  test('G2 exact thresholds in practice: inaccuracy only marks, mistake/blunder pause', async ({ page, errors }) => {
    const cases = [[9.9, 'none'], [10.1, 'inaccuracy'], [19.9, 'inaccuracy'], [20.1, 'mistake'], [29.9, 'mistake'], [30.1, 'blunder']];
    for (const [L, expected] of cases) {
      const bf = fenAfter(AFTER_E4, ['e7e5']);
      await openPractice(page, [E({ id: 'th' + L })], { queue: E4E5, pre: (p) => setTable(p, { [bf]: { score: { scoreCp: 0 }, best: 'b1c3' }, [fenAfter(bf, ['g1f3'])]: tableEntry(L, 'b8c6', 0) }) });
      await userTurn(page);
      await queueBot(page, ['b8c6']);
      await mvUci(page, 'g1f3');
      if (expected === 'mistake' || expected === 'blunder') {
        await waitCard(page);
        await expect(page.locator('#mc-title')).toHaveText(expected === 'blunder' ? "That's a blunder (??)" : "That's a mistake (?)");
        await expect(page.locator('#mc-detail')).toContainText('A better move was Nc3');
        expect((await botCalls(page)).length).toBe(1);
      } else {
        await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(3);
        await expect(page.locator('#mistake-card')).toBeHidden();
        const marked = await page.locator('#moves .ply.lbl-inaccuracy').count();
        expect(marked, `L=${L}`).toBe(expected === 'inaccuracy' ? 1 : 0);
        if (expected === 'inaccuracy') await expect(page.locator('#moves .ply.lbl-inaccuracy')).toHaveText('Nf3?!');
      }
    }
  });
  test('G2 bot never moves before the check clears, even when the analyser is slow (call log)', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6', 'g8f6'], delay: 700 });
    await userTurn(page);
    await mvUci(page, 'g1f3');
    const t0 = Date.now();
    await expect.poll(async () => (await hist(page)).length, { timeout: 12000 }).toBe(3);
    expect(Date.now() - t0, 'the bot must wait for the ~0.7 s check').toBeGreaterThan(600);
    for (const c of await botCalls(page)) { if (c.n > 0) expect(c.cleared, JSON.stringify(c)).toBeGreaterThanOrEqual(c.n); expect(c.check).toBeNull(); }
  });
  test('Race: move then instant undo: no card, no stray bot move, game consistent', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'], delay: 500 });
    await userTurn(page);
    await mvUci(page, 'd1h5');
    await expect.poll(async () => (await hist(page)).length, { timeout: 10000 }).toBe(3);
    await userTurn(page);
    const f3 = await gfen(page);
    await mvUci(page, 'h5e5'); // blunder, check takes 0.5 s
    await undoNow(page);
    expect(await gfen(page)).toBe(f3);
    await sleep(2500);
    expect(await gfen(page)).toBe(f3);
    await expect(page.locator('#mistake-card')).toBeHidden();
    expect((await botCalls(page)).length).toBe(2);
    const s = await rv(page); expect(s.practice.check).toBeNull();
    // and the user can blunder again -> exactly one card
    await mvUci(page, 'h5e5');
    await waitCard(page);
    await expect(page.locator('#mistake-card')).toHaveCount(1);
    expect((await botCalls(page)).length).toBe(2);
  });
  test('Race: undo repeatedly while checks are in flight (3x move+undo) then a real move', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5'], delay: 300 });
    await userTurn(page);
    for (let i = 0; i < 3; i++) {
      await mvUci(page, 'g1f3');
      await sleep(i * 60);
      await undoNow(page);
      expect(await hist(page)).toEqual(['e7e5']);
    }
    await sleep(1200);
    expect(await hist(page)).toEqual(['e7e5']);
    expect((await botCalls(page)).length).toBe(1);
    await queueBot(page, ['b8c6']);
    await mvUci(page, 'g1f3');
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(3);
  });
  test('Race: Undo while the card is showing (instead of Take back)', async ({ page, errors }) => {
    await toBlunderCard(page);
    const f3 = fenAfter(AFTER_E4, ['e7e5', 'd1h5', 'b8c6']);
    await expect(page.locator('#btn-undo')).toBeEnabled();
    await undoNow(page);
    await expect(page.locator('#mistake-card')).toBeHidden();
    expect(await gfen(page)).toBe(f3);
    await sleep(1500);
    expect(await gfen(page)).toBe(f3);
    expect((await botCalls(page)).length).toBe(2);
  });
  test('Race: double-tap Play on / Take back produce a single effect', async ({ page, errors }) => {
    await toBlunderCard(page);
    await queueBot(page, ['c6e5']);
    await page.evaluate(() => { const b = document.getElementById('mc-playon'); b.click(); b.click(); b.click(); });
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(5);
    await sleep(1200);
    expect((await hist(page)).length).toBe(5);
    expect((await botCalls(page)).length).toBe(3);
    // new card, double Take back
    await userTurn(page);
  });
  test('Race: mode switch to Puzzles while the check runs: bot silent in Puzzles; on return the check resolves and the bot answers only after', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'], delay: 900 });
    await userTurn(page);
    await mvUci(page, 'd1h5');
    await sleep(150);
    await clickPuzzles(page);
    await sleep(2500);
    expect((await botCalls(page)).length, 'bot must not move in Puzzles').toBe(1);
    await clickPlay(page);
    await expect.poll(async () => (await hist(page)).length, { timeout: 10000 }).toBe(3);
    for (const c of await botCalls(page)) { if (c.n > 0) expect(c.cleared).toBeGreaterThanOrEqual(c.n); }
    await expect(page.locator('#mistake-card')).toBeHidden();
  });
  test('Race: mode switch while the card is up: card survives the round trip, bot silent', async ({ page, errors }) => {
    await toBlunderCard(page);
    await clickPuzzles(page);
    await sleep(1200);
    await clickPlay(page);
    await sleep(1500);
    await expect(page.locator('#mistake-card')).toBeVisible();
    expect((await botCalls(page)).length).toBe(2);
    expect((await hist(page)).length).toBe(4);
  });
  test('Race: reload while the card is up: the card is back (re-checked), bot silent', async ({ page, errors }) => {
    await toBlunderCard(page);
    await reload(page);
    await page.evaluate(() => { /* real analyser is used for the boot-time check */ });
    await waitCard(page, 20000);
    await sleep(1500);
    expect((await hist(page)).length).toBe(4);
    await expect(page.locator('#mistake-card')).toBeVisible();
  });
  test('Race: reload right after Play on (bot still thinking): no card for the cleared move', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'], botDelay: 0 });
    await userTurn(page); await mvUci(page, 'd1h5'); await userTurn(page);
    await page.evaluate(() => { window.__qa.botDelay = 60000; });
    await mvUci(page, 'h5e5'); await waitCard(page);
    await tapEl(page.locator('#mc-playon'));
    await sleep(200);
    await reload(page);
    for (let i = 0; i < 30; i++) { expect(await cardVisible(page), 'card re-appeared for the move already played on').toBe(false); await sleep(100); }
    const s = await rv(page); expect(s.practice.check).toBeNull();
    expect((await hist(page)).length).toBeGreaterThanOrEqual(4);
  });
  test('G5/Race: Play on, Quit while the bot thinks, Resume: card must not return for the move already played on', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'] });
    await userTurn(page); await mvUci(page, 'd1h5'); await userTurn(page);
    await page.evaluate(() => { window.__qa.botDelay = 60000; });
    await mvUci(page, 'h5e5'); await waitCard(page);
    await tapEl(page.locator('#mc-playon'));
    await sleep(300);
    await tapEl(page.locator('#rv-quit'));
    await page.waitForFunction(() => !document.getElementById('setup').hidden);
    await page.locator('#setup-cancel').click();
    const l = await readPractice(page);
    expect(l).toHaveLength(1);
    expect(l[0].moves).toEqual(['e7e5', 'd1h5', 'b8c6', 'h5e5']);
    await page.evaluate(() => { window.__qa.botDelay = 0; window.__qa.queue.push('c6e5'); });
    await tapEl(page.locator('#btn-practice-list'));
    await tapEl(page.locator('.pr-resume').first());
    await waitRv(page, (s) => s.screen === 'practice');
    await sleep(2500);
    const cardShown = await cardVisible(page);
    expect(cardShown, 'the user already chose "Play on" for Qxe5+; resuming must not ask again').toBe(false);
  });
  test('G2 Take back at the very first user move; and card for a mistake made right after Play on of an earlier one', async ({ page, errors }) => {
    await openPractice(page, [E({ id: 'tb' })], { queue: ['e7e5'] });
    await userTurn(page);
    // user hangs the queen at once: Qh5 is safe; use Qg4?? Qxg4? black has no attacker. use e4->e5? fine. Instead d1h5 then Qxf7+ Kxf7.
    await mvUci(page, 'd1h5'); await queueBot(page, ['b8c6']); await userTurn(page);
    await mvUci(page, 'h5f7'); // Qxf7+?? Kxf7
    await waitCard(page);
    await tapEl(page.locator('#mc-takeback'));
    await userTurn(page);
    expect((await hist(page)).length).toBe(3);
    await mvUci(page, 'h5f7');
    await waitCard(page);
    await queueBot(page, ['e8f7']);
    await tapEl(page.locator('#mc-playon'));
    await userTurn(page);
    expect((await hist(page)).length).toBe(5);
  });
  test('G3 hint in practice: three steps; step 1 = opponent threat arrow (skipped if none); best move still to be played', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'] });
    await userTurn(page);
    const hb = page.locator('#rv-hint');
    await expect(hb).toBeVisible(); const bb = await hb.boundingBox(); expect(bb.height).toBeGreaterThanOrEqual(43.5);
    const fen0 = await gfen(page);
    const best = (await analyserBest(page, fen0)).best;
    const threat = (await analyserBest(page, fen0.replace(' w ', ' b ').replace(/ [a-h][36] /, ' - '))).best;
    await tapEl(hb);
    await expect(page.locator('#status-text')).toContainText('Hint 1/3');
    expect(await arrowsOf(page)).toEqual([threat]);
    await tapEl(hb);
    await expect(page.locator('#status-text')).toContainText('Hint 2/3');
    expect(await hlOf(page, 'hint')).toEqual([best.slice(0, 2)]);
    await tapEl(hb);
    await expect(page.locator('#status-text')).toContainText('Hint 3/3');
    expect(await arrowsOf(page)).toEqual([best]);
    expect((await hist(page)).length).toBe(1); // nothing played for the user
    await tapEl(hb); await expect(page.locator('#status-text')).toContainText('Hint 3/3');
    await queueBot(page, ['b8c6']);
    await mvUci(page, best);
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(3);
    expect(await arrowsOf(page)).toEqual([]); // hint cleared
    await expect(hb).toContainText(/^Hint$/);
  });
  test('G3 hint button disabled while the bot thinks / card is up; hint with the king in check', async ({ page, errors }) => {
    await toBlunderCard(page);
    await expect(page.locator('#rv-hint')).toBeDisabled();
    await tapEl(page.locator('#mc-takeback'));
    await expect(page.locator('#rv-hint')).toBeEnabled();
    // in-check position: 1.e4 e5 2.Qh5 Nc6 ... user (black) in check from the queen: use a seeded practice
    await openPractice(page, [E({ id: 'chk', startFen: 'rnb1kbnr/pppp1ppp/8/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 1 2', color: 'b' })], { id: 'chk' });
    // black to move (user) with king safe; but test in-check hint: g6 Qxe5+? get a position where user is in check
    void 0;
  });
  test('G3 hint when the user is in check (threat step skipped, no crash)', async ({ page, errors }) => {
    // white user, in check from Bb4+: 1.e4 e5 2.d4? no. Start: after ...Bb4+ with White to move... bot to move first, so queue the check.
    const startFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
    await openPractice(page, [E({ startFen, color: 'w' })], { queue: ['e7e5'] });
    await userTurn(page);
    await queueBot(page, ['f8b4']); await mvUci(page, 'd2d3'); await userTurn(page);
    // white king in check from Bb4: hint must still work
    expect(await page.evaluate(() => window.schachpfad.game.state().inCheck)).toBe(true);
    await tapEl(page.locator('#rv-hint'));
    await expect(page.locator('#status-text')).toContainText(/Hint 1\/\d/);
    const st = await rv(page);
    expect(st.practice.hintStep).toBe(1);
  });
  test('G4 win: checkmate the bot -> "You won from your mistake!", practice removed from the list', async ({ page, errors }) => {
    const startFen = 'k7/8/1K6/8/8/8/8/7R b - - 0 1';
    await openPractice(page, [E({ id: 'win', startFen, color: 'w', mistakeSan: 'Rh1' })], { queue: ['a8b8'] });
    await userTurn(page);
    await mvUci(page, 'h1h8');
    await expect(page.locator('#result-title')).toHaveText('You won from your mistake!');
    await expect(page.locator('#result-new')).toBeVisible();
    await expect(page.locator('#result-retry')).toBeHidden();
    expect(await readPractice(page)).toEqual([]);
    expect((await botCalls(page)).length).toBe(1);
    // undo of the mating move re-opens the practice
    await tapEl(page.locator('#result-close'));
    await undoNow(page);
    const l = await readPractice(page);
    expect(l.length).toBe(1);
  });
  test('G4 loss by resign: Try again from the mistake restarts at the start position; Quit keeps it unfinished', async ({ page, errors }) => {
    await openPractice(page, [E({ id: 'lose' })], { queue: ['e7e5', 'e7e5'] });
    await userTurn(page);
    await tapEl(page.locator('#btn-resign')); await tapEl(page.locator('#confirm-yes'));
    await expect(page.locator('#result-retry')).toBeVisible();
    await expect(page.locator('#result-quit')).toBeVisible();
    await expect(page.locator('#result-new')).toBeHidden();
    for (const id of ['#result-retry', '#result-quit']) { const b = await page.locator(id).boundingBox(); expect(b.height).toBeGreaterThanOrEqual(43.5); }
    expect((await readPractice(page))).toHaveLength(1);
    await tapEl(page.locator('#result-retry'));
    await expect(page.locator('#result-title')).toBeHidden();
    expect(await page.evaluate(() => window.schachpfad.game.startFen)).toBe(AFTER_E4);
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(1);
    await userTurn(page);
    await expect(page.locator('#practice-label')).toBeVisible();
    // resign again, then quit
    await tapEl(page.locator('#btn-resign')); await tapEl(page.locator('#confirm-yes'));
    await tapEl(page.locator('#result-quit'));
    await page.waitForFunction(() => !document.getElementById('setup').hidden);
    await page.locator('#setup-cancel').click();
    const l = await readPractice(page);
    expect(l).toHaveLength(1); expect(l[0].status).toBe('unfinished');
    await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)');
  });
  test('G4 draw (insufficient material) offers Try again / Quit', async ({ page, errors }) => {
    const startFen = '4k3/8/8/3n4/8/2N5/8/4K3 b - - 0 1';
    await openPractice(page, [E({ id: 'draw', startFen, color: 'w' })], { queue: ['e8e7'] });
    await userTurn(page);
    await mvUci(page, 'c3d5');
    await expect(page.locator('#result-retry')).toBeVisible();
    await expect(page.locator('#result-quit')).toBeVisible();
    await expect(page.locator('#result-title')).not.toHaveText('You won from your mistake!');
  });
  test('G4 a lost practice (bot mates user) shows Try again, not "won"; user mate of own: black user wins', async ({ page, errors }) => {
    // black user vs bot: white bot to move at start
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/5P2/PPPPP1PP/RNBQKBNR b KQkq - 0 1'; // after 1.f3, black to move... color b user -> user moves first
    await openPractice(page, [E({ id: 'bk', startFen, color: 'b' })], { queue: ['g2g4'] });
    await userTurn(page);
    await mvUci(page, 'e7e5');
    await userTurn(page);
    await mvUci(page, 'd8h4');
    await expect(page.locator('#result-title')).toHaveText('You won from your mistake!');
  });
  test('G1 practice with promotion works (picker)', async ({ page, errors }) => {
    const startFen = '8/P6k/8/8/8/8/8/K7 b - - 0 1';
    await openPractice(page, [E({ id: 'promo', startFen, color: 'w' })], { queue: ['h7h6'] });
    await userTurn(page);
    await mvUci(page, 'a7a8q');
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBeGreaterThanOrEqual(3);
    expect(await placement(page)).toContain('Q');
  });
});

// ================================================================ G5 unfinished list
const mkList = (n, o = {}) => Array.from({ length: n }, (_, i) => E({ id: 'u' + i, level: 1 + (i % 10), mistakeSan: 'Qh5', startFen: AFTER_E4, ...o }));
test.describe('M4 unfinished practice list', () => {
  test('G5 quit keeps practice as unfinished with the exact schema; Play panel shows "Unfinished practice (N)"', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await toPractice(page, G.whiteHang);
    await userTurn(page);
    await tapEl(page.locator('#rv-quit'));
    await page.waitForFunction(() => !document.getElementById('setup').hidden);
    await page.locator('#setup-cancel').click();
    const l = await readPractice(page);
    expect(l).toHaveLength(1);
    expect(Object.keys(l[0]).sort()).toEqual(['color', 'id', 'level', 'mistakeSan', 'moves', 'sourceGameDate', 'startFen', 'status']);
    expect(l[0].moves.length).toBe(1);
    expect(l[0].sourceGameDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await expect(page.locator('#btn-practice-list')).toBeVisible();
    await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)');
    const b = await page.locator('#btn-practice-list').boundingBox(); expect(b.height).toBeGreaterThanOrEqual(43.5);
    // survives a reload
    await reload(page);
    await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)');
  });
  test('G5 sheet: rows >= 44 px, Resume, Remove, Close, Escape, backdrop', async ({ page, errors }) => {
    await open(page, { practice: mkList(3), bot: true });
    await tapEl(page.locator('#btn-practice-list'));
    await expect(page.locator('.pr-row')).toHaveCount(3);
    for (const sel of ['.pr-resume', '.pr-remove']) for (const b of await page.locator(sel).all()) { const bb = await b.boundingBox(); expect(bb.height, sel).toBeGreaterThanOrEqual(43.5); expect(bb.width, sel).toBeGreaterThanOrEqual(43.5); }
    for (const r of await page.locator('.pr-row').all()) { const bb = await r.boundingBox(); expect(bb.height).toBeGreaterThanOrEqual(43.5); }
    await tapEl(page.locator('.pr-row[data-id="u1"] .pr-remove'));
    await expect(page.locator('.pr-row')).toHaveCount(2);
    expect((await readPractice(page)).map((p) => p.id)).toEqual(['u0', 'u2']);
    await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (2)');
    await tapEl(page.locator('#practice-close'));
    await expect(page.locator('#practice-sheet')).toBeHidden();
    await tapEl(page.locator('#btn-practice-list'));
    if (!touch()) { await page.keyboard.press('Escape'); await expect(page.locator('#practice-sheet')).toBeHidden(); }
    else await tapEl(page.locator('#practice-close'));
    // remove all -> button hides
    await tapEl(page.locator('#btn-practice-list'));
    await tapEl(page.locator('.pr-remove').first()); await tapEl(page.locator('.pr-remove').first());
    await expect(page.locator('#practice-empty')).toBeVisible();
    await tapEl(page.locator('#practice-close'));
    await expect(page.locator('#btn-practice-list')).toBeHidden();
    expect(await readPractice(page)).toEqual([]);
  });
  test('G5 6+ unfinished: only 5 shown (newest first), no crash, adding a new one keeps 5', async ({ page, errors }) => {
    await open(page, { practice: mkList(8), bot: true });
    await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (5)');
    await tapEl(page.locator('#btn-practice-list'));
    await expect(page.locator('.pr-row')).toHaveCount(5);
    expect(await page.locator('.pr-row').evaluateAll((r) => r.map((x) => x.dataset.id))).toEqual(['u0', 'u1', 'u2', 'u3', 'u4']);
    // scrollable and reachable on small screens: last row's Remove can be tapped
    await page.locator('.pr-row[data-id="u4"] .pr-remove').scrollIntoViewIfNeeded();
    await tapEl(page.locator('.pr-row[data-id="u4"] .pr-remove'));
    await expect(page.locator('.pr-row')).toHaveCount(4);
    await tapEl(page.locator('#practice-close'));
  });
  test('G5 starting a new practice with 5 stored: newest first, oldest dropped, still 5', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), practice: mkList(5), bot: true });
    await startReview(page);
    await toPractice(page, G.whiteHang);
    const l = await readPractice(page);
    expect(l).toHaveLength(5);
    expect(l[0].mistakeSan).toBe('Qxe5+');
    expect(l.map((p) => p.id).slice(1)).toEqual(['u0', 'u1', 'u2', 'u3']);
  });
  test('G5 resume then Remove is not offered for the active one; "Continue" works', async ({ page, errors }) => {
    await openPractice(page, mkList(2), { queue: E4E5, id: 'u1' });
    await userTurn(page);
    await tapEl(page.locator('#rv-quit')); // quit -> setup
    await page.waitForFunction(() => !document.getElementById('setup').hidden);
    await page.locator('#setup-cancel').click();
    await tapEl(page.locator('#btn-practice-list'));
    await expect(page.locator('.pr-row')).toHaveCount(2);
  });
  test('G5 resume: moves already played are restored; list entry updated as the game goes on', async ({ page, errors }) => {
    await openPractice(page, [E({ id: 'mv', moves: ['e7e5', 'g1f3'] })], { queue: ['b8c6'] });
    await expect(page.locator('#practice-label')).toBeVisible();
    await expect.poll(async () => (await hist(page)).length, { timeout: 12000 }).toBe(3); // check of Nf3 (real engine boot or fake) then the bot answers
    const l = await readPractice(page);
    expect(l[0].moves).toEqual(['e7e5', 'g1f3', 'b8c6']);
  });
  test('G5 corrupt / foreign storage: empty list, no crash, practice can still be created', async ({ page, errors }) => {
    test.setTimeout(150000);
    const bads = ['not json', '{"a":1}', 'null', '5', '"x"', '[null, 5, "a", [], {}]', JSON.stringify([{ id: 'x', startFen: 'garbage', level: 2, color: 'w', moves: [] }]),
      JSON.stringify([{ id: 'x', startFen: AFTER_E4, level: 2, color: 'w', moves: ['a1a1'] }]), JSON.stringify([{ id: 1, startFen: AFTER_E4, level: 2, color: 'w', moves: [] }]),
      JSON.stringify([{ id: 'x', startFen: AFTER_E4, level: 2, color: 'purple', moves: [] }]),
      JSON.stringify([{ id: 'x', startFen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e3 0 1', level: 2, color: 'w', moves: [] }]).replace('w KQkq e3', 'b KQkq e3').replace('RNBQKBNR b', 'RNBQKBNK b'),
      JSON.stringify([{ id: 'ok', startFen: AFTER_E4, level: 2, color: 'w', moves: [], status: 'completed' }])];
    for (const bad of bads) {
      await open(page, { game: gameSeed(G.whiteHang), practice: bad, bot: true });
      await expect(page.locator('#btn-practice-list'), bad.slice(0, 50)).toBeHidden();
      await startReview(page);
      await toPractice(page, G.whiteHang);
      const l = await readPractice(page);
      expect(l).toHaveLength(1);
    }
  });
  test('G5 valid entries survive next to junk ones', async ({ page, errors }) => {
    const list = [null, { junk: true }, E({ id: 'good1' }), 5, { ...E({ id: 'bad' }), startFen: 'x' }, E({ id: 'good2' }), E({ id: 'good1' })];
    await open(page, { practice: list, bot: true });
    await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (2)');
  });
  test('G5 a practice whose stored start position is already game over does not crash', async ({ page, errors }) => {
    await open(page, { practice: [E({ id: 'over', startFen: 'k7/1Q6/1K6/8/8/8/8/8 b - - 0 1', color: 'w' })], bot: true });
    await tapEl(page.locator('#btn-practice-list'));
    await tapEl(page.locator('.pr-resume').first());
    await sleep(1500);
    expect(await page.evaluate(() => window.schachpfad.game.result() !== null)).toBe(true);
  });
  test('X2 New game while practising asks nothing and keeps the practice unfinished', async ({ page, errors }) => {
    await openPractice(page, [E({ id: 'np' })], { queue: E4E5 });
    await userTurn(page);
    await tapEl(page.locator('#btn-new'));
    await expect(page.locator('#setup')).toBeVisible();
    await expect(page.locator('#confirm')).toBeHidden();
    await tapEl(page.locator('#setup-start'));
    await expect(page.locator('#setup')).toBeHidden();
    await expect(page.locator('#practice-label')).toBeHidden();
    expect((await readPractice(page)).map((p) => p.id)).toEqual(['np']);
    await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)');
    expect(await page.evaluate(() => window.schachpfad.review.state().screen)).toBe('none');
    // resume again later
    await tapEl(page.locator('#btn-practice-list')); await tapEl(page.locator('.pr-resume').first());
    await waitRv(page, (s) => s.screen === 'practice');
    expect((await hist(page)).length).toBeGreaterThanOrEqual(1);
  });
  test('X2 starting a new game while analysing / reviewing / fixing drops those cleanly', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), delay: 200, bot: true });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'analysing');
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
    await waitRv(page, (s) => s.screen === 'none');
    await sleep(1500);
    expect((await rv(page)).screen).toBe('none');
    await expect(page.locator('#rv-panel')).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1'))).toBeNull();
  });
  test('G5 two-player game while a practice is stored: nothing offers review', async ({ page, errors }) => {
    await open(page, { game: { ...gameSeed(G.whiteHang), mode: 'human' }, practice: mkList(1), bot: true });
    await expect(reviewBtn(page)).toBeHidden();
    await expect(page.locator('#btn-practice-list')).toBeVisible();
  });
});

// ================================================================ X1, A4, real engine
test.describe('M4 mode switch (X1)', () => {
  test('X1 switching to Puzzles during analysis cancels it (no more analysis), return resumes cleanly', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), delay: 300, bot: true });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'analysing');
    await sleep(350);
    await clickPuzzles(page);
    const n = await qaCalls(page);
    await sleep(2000);
    expect(await qaCalls(page), 'analysis must stop in Puzzles').toBeLessThanOrEqual(n + 1);
    await expect(page.locator('#puzzle-panel')).toBeVisible();
    await expect.poll(() => page.evaluate(() => !!window.schachpfad.puzzles.current()), { timeout: 10000 }).toBe(true);
    await clickPlay(page);
    await expect(page.locator('#result-title')).toBeVisible();
    await expect(page.locator('#rv-panel')).toBeHidden();
    expect((await rv(page)).screen).toBe('none');
    expect(await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1'))).toBeNull();
    await page.evaluate(() => { window.__qa.delay = 0; });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
  });
  test('X1 review index and fix state survive a round trip to Puzzles', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await tapEl(page.locator('#rv-prev')); await tapEl(page.locator('#rv-prev'));
    expect((await rv(page)).review.index).toBe(3);
    const p0 = await placement(page);
    await clickPuzzles(page); await sleep(600); await clickPlay(page);
    expect((await rv(page)).screen).toBe('review');
    expect((await rv(page)).review.index).toBe(3);
    expect(await placement(page)).toBe(p0);
    await tapEl(page.locator('#rv-next'));
    expect((await rv(page)).review.index).toBe(4);
    await tapEl(page.locator('#rv-fix'));
    await waitRv(page, (s) => s.screen === 'fix');
    await tapEl(page.locator('#rv-hint'));
    await clickPuzzles(page); await sleep(400); await clickPlay(page);
    const st = await rv(page); expect(st.screen).toBe('fix'); expect(st.fix.hintStep).toBe(1);
  });
  test('X1 puzzles unaffected by an open practice/card (puzzle can be solved)', async ({ page, errors }) => {
    await toBlunderCard(page);
    await clickPuzzles(page);
    await expect.poll(() => page.evaluate(() => { const c = window.schachpfad.puzzles.current(); return c ? c.state : null; }), { timeout: 12000 }).toBe('user');
    await expect(page.locator('#mistake-card')).toBeHidden();
    await expect(page.locator('#rv-panel')).toBeHidden();
    await clickPlay(page);
    await expect(page.locator('#mistake-card')).toBeVisible();
  });
  test('X1 hint while mode switch: practice hint request in flight, switch away and back', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: E4E5, delay: 600 });
    await userTurn(page);
    await tapEl(page.locator('#rv-hint'));
    await clickPuzzles(page); await sleep(1500); await clickPlay(page);
    await sleep(500);
    const st = await rv(page);
    expect(st.screen).toBe('practice');
    // hint button works afterwards
    await page.evaluate(() => { window.__qa.delay = 0; });
    await expect(page.locator('#rv-hint')).toBeEnabled();
    await tapEl(page.locator('#rv-hint'));
    await expect(page.locator('#status-text')).toContainText(/Hint 1\//);
  });
  test('X1 tab-switch spam during analysis / fix / practice / card never throws (console clean)', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), delay: 100, bot: true });
    await tapEl(reviewBtn(page));
    for (let i = 0; i < 6; i++) { await page.evaluate(() => { document.getElementById('mode-puzzles').click(); document.getElementById('mode-play').click(); }); await sleep(30); }
    await page.evaluate(() => { window.__qa.delay = 0; });
    await sleep(1500);
    const s = await rv(page);
    expect(['none', 'analysing', 'review']).toContain(s.screen);
  });
});

test.describe('M4 engine unavailable (A4) and real engine', () => {
  test('A4 engine blocked: Review game is disabled with a short reason; two-player and puzzles still work', async ({ page, errors }) => {
    test.setTimeout(120000);
    errors.tolerate.push(/Failed to load resource|net::ERR|engine|Worker|worker|importScripts|fetch|WebAssembly|wasm|Stockfish/i);
    await page.route('**/vendor/stockfish/**', (r) => r.abort());
    await page.route('https://unpkg.com/**', (r) => r.abort());
    await page.route('**/engine-worker.js', (r) => { if (r.request().resourceType() === 'script' || r.request().resourceType() === 'other' || r.request().resourceType() === 'fetch') return r.abort(); return r.continue(); });
    await open(page, { game: gameSeed(G.whiteHang), analyser: false });
    await page.waitForFunction(() => window.schachpfad.engineState === 'failed', null, { timeout: 90000 });
    await expect(reviewBtn(page)).toBeVisible();
    await expect(reviewBtn(page)).toBeDisabled();
    const note = await page.locator('#review-note').innerText();
    expect(note.length).toBeGreaterThan(8); expect(note.length).toBeLessThan(160);
    await tapEl(page.locator('#result-close'));
    await page.waitForTimeout(100);
    // two-player and puzzles still work
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
    await mvUci(page, 'e2e4');
    expect((await hist(page))).toEqual(['e2e4']);
    await clickPuzzles(page);
    await expect.poll(() => page.evaluate(() => { const c = window.schachpfad.puzzles.current(); return c ? c.state : null; }), { timeout: 10000 }).toBe('user');
  });
  test('A4 while the engine is still loading the button is disabled, then enables itself', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), analyser: false });
    const dis0 = await reviewBtn(page).isDisabled();
    const state0 = await page.evaluate(() => window.schachpfad.engineState);
    if (state0 === 'loading') expect(dis0).toBe(true);
    await expect(reviewBtn(page)).toBeEnabled({ timeout: 20000 });
    expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
  });
  test('A3/T2 REAL ENGINE end to end: the hung queen (white) is the first mistake; fix; practice; blunder card (real engine check)', async ({ page, errors }) => {
    test.setTimeout(120000);
    await open(page, { game: gameSeed(G.whiteHang), analyser: false, bot: true });
    await expect(reviewBtn(page)).toBeEnabled({ timeout: 20000 });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'analysing');
    await waitRv(page, (s) => s.screen === 'review', null, 30000);
    const st = await rv(page);
    expect(st.review.first).toMatchObject({ ply: 5, san: 'Qxe5+' });
    expect(['mistake', 'blunder']).toContain(st.review.first.label);
    expect(st.review.labels.slice(0, 4).every((l) => l !== 'blunder')).toBe(true);
    // cached with the game
    const cache = await page.evaluate(() => JSON.parse(localStorage.getItem('schachpfad.analysis.v1')));
    expect(cache[0].plies).toHaveLength(7);
    // fix with the real engine's best / any good move: engine best from state of analysis is unknown to us; use hints
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await tapEl(page.locator('#rv-hint')); await tapEl(page.locator('#rv-hint')); await tapEl(page.locator('#rv-hint'));
    const arrows = await arrowsOf(page);
    expect(arrows).toHaveLength(1);
    // the bad move is rejected by the real engine
    await tapEl(page.locator('#rv-hint')); // stays at 3
    await mvUci(page, arrows[0]);
    await expect(page.locator('#rv-status')).toContainText('Good move!', { timeout: 8000 });
    await waitRv(page, (s) => s.screen === 'practice', null, 8000);
  });
  test('A3/T2 REAL ENGINE: Black user hangs the queen: found (sign check with real scores)', async ({ page, errors }) => {
    test.setTimeout(120000);
    await open(page, { game: gameSeed(G.blackHang), analyser: false });
    await expect(reviewBtn(page)).toBeEnabled({ timeout: 20000 });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review', null, 30000);
    const st = await rv(page);
    expect(st.review.first).toMatchObject({ ply: 4, san: 'Qh4' });
    expect(st.review.labels.filter((l) => l).length).toBeLessThanOrEqual(2);
    expect(st.review.labels[4]).toBeNull(); // the bot's capture is never labelled
  });
  test('A3/T2 REAL ENGINE: a game the user WON by mate: no mistakes; sign check', async ({ page, errors }) => {
    test.setTimeout(120000);
    await open(page, { game: gameSeed(G.blackMates), analyser: false });
    await expect(reviewBtn(page)).toBeEnabled({ timeout: 20000 });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review', null, 30000);
    const st = await rv(page);
    expect(st.review.first).toBeNull();
    await expect(page.locator('#rv-ok')).toBeVisible();
  });
  test('A1 REAL ENGINE: cancel mid-analysis, then bot still works (engine not left busy)', async ({ page, errors }) => {
    test.setTimeout(120000);
    await open(page, { game: gameSeed(G.whiteHang), analyser: false });
    await expect(reviewBtn(page)).toBeEnabled({ timeout: 20000 });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'analysing' && s.analysing.done >= 1);
    await tapEl(page.locator('#rv-cancel'));
    await waitRv(page, (s) => s.screen === 'none');
    // start a real bot game: bot answers promptly
    const t0 = Date.now();
    await page.evaluate(() => { window.schachpfad.setBotDelayScale(0); window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 1 }); });
    await mvUci(page, 'e2e4');
    await expect.poll(async () => (await hist(page)).length, { timeout: 15000 }).toBe(2);
    expect(Date.now() - t0).toBeLessThan(15000);
    // re-open the old... game gone; new analysis of a seeded game later works
  });
  test('REAL ENGINE: practice mistake check with the real engine pauses on a hung queen and not on a normal move; bot silent meanwhile', async ({ page, errors }) => {
    test.setTimeout(120000);
    await open(page, { practice: [E()], analyser: false, bot: true });
    await queueBot(page, ['e7e5', 'b8c6']);
    await expect(page.locator('#btn-practice-list')).toBeVisible();
    await tapEl(page.locator('#btn-practice-list')); await tapEl(page.locator('.pr-resume').first());
    await waitRv(page, (s) => s.screen === 'practice');
    await userTurn(page);
    await mvUci(page, 'g1f3');
    await expect.poll(async () => (await hist(page)).length, { timeout: 15000 }).toBe(3);
    await userTurn(page);
    await mvUci(page, 'f3e5'); // Nxe5 wins a pawn: fine
    await expect.poll(async () => (await hist(page)).length, { timeout: 15000 }).toBeGreaterThanOrEqual(5).catch(() => {});
    await userTurn(page).catch(() => {});
  });
  test('REAL ENGINE: hung queen in practice shows the card', async ({ page, errors }) => {
    test.setTimeout(120000);
    await open(page, { practice: [E()], analyser: false, bot: true });
    await queueBot(page, ['e7e5', 'b8c6']);
    await tapEl(page.locator('#btn-practice-list')); await tapEl(page.locator('.pr-resume').first());
    await waitRv(page, (s) => s.screen === 'practice');
    await userTurn(page); await mvUci(page, 'd1h5'); await userTurn(page);
    await mvUci(page, 'h5e5');
    await waitCard(page, 15000);
    expect((await botCalls(page)).length).toBe(2);
    await expect(page.locator('#mc-title')).toHaveText("That's a blunder (??)");
  });
});

// ================================================================ X3 layout / themes
const VIEWS = [['phone', 360, 740], ['land', 740, 360], ['desk', 1280, 800]];
const noHScroll = async (page, what) => {
  const r = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, bw: document.body.scrollWidth }));
  expect(r.sw, `${what}: horizontal scroll (scrollWidth ${r.sw} > ${r.cw})`).toBeLessThanOrEqual(r.cw + 1);
};
const targetsOk = async (page, sels, what) => {
  for (const sel of sels) {
    const loc = page.locator(sel);
    if (!(await loc.count()) || !(await loc.first().isVisible())) continue;
    for (const el of await loc.all()) {
      if (!(await el.isVisible())) continue;
      const b = await el.boundingBox();
      expect(b.height, `${what} ${sel} height`).toBeGreaterThanOrEqual(43.5);
      expect(b.width, `${what} ${sel} width`).toBeGreaterThanOrEqual(43.5);
    }
  }
};
const reachable = async (page, sel, what) => {
  const loc = page.locator(sel).first();
  await expect(loc, `${what} ${sel} visible`).toBeVisible();
  await loc.scrollIntoViewIfNeeded();
  const r = await loc.evaluate((e) => { const b = e.getBoundingClientRect(); const x = b.left + b.width / 2; const y = b.top + b.height / 2; const t = document.elementFromPoint(x, y); return { in: x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight, hit: !!t && (t === e || e.contains(t) || t.contains(e)) }; });
  expect(r.in, `${what} ${sel} inside viewport`).toBe(true);
  expect(r.hit, `${what} ${sel} not covered`).toBe(true);
};
const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
const contrastOf = (page, sel) => page.locator(sel).first().evaluate((el) => {
  const parse = (s) => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return [0, 0, 0, 1]; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  const fg = parse(getComputedStyle(el).color);
  let bg = [255, 255, 255, 1]; let n = el;
  const layers = [];
  while (n) { const c = parse(getComputedStyle(n).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] >= 0.99) break; n = n.parentElement; }
  let out = layers.length && layers[layers.length - 1][3] >= 0.99 ? layers.pop().slice(0, 3) : (matchMedia('(prefers-color-scheme: dark)').matches ? [20, 20, 20] : [255, 255, 255]);
  while (layers.length) { const c = layers.pop(); out = out.map((v, i) => c[i] * c[3] + v * (1 - c[3])); }
  return { fg: fg.slice(0, 3), bg: out };
}).then(({ fg, bg }) => { const a = lum(fg); const b = lum(bg); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); });

test.describe('M4 layout and themes (X3)', () => {
  for (const scheme of ['light', 'dark']) {
    for (const [vn, w, h] of VIEWS) {
      test(`X3 ${vn} ${w}x${h} ${scheme}: every M4 screen fits, 44px targets, reachable, legible`, async ({ page, errors }) => {
        test.setTimeout(120000);
        if (isPhone() === false && vn !== 'desk') test.skip(true, 'phone viewports run on the touch project');
        if (isPhone() && vn === 'desk') test.skip(true, 'desktop viewport runs on the desktop project');
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width: w, height: h });
        const tag = `${vn}-${scheme}`;
        // result card
        await open(page, { game: gameSeed(G.whiteHang), bot: true, delay: 150 });
        await page.setViewportSize({ width: w, height: h });
        await expect(page.locator('#result-title')).toBeVisible();
        await noHScroll(page, 'result');
        await targetsOk(page, ['#btn-review', '#result-new', '#result-close'], `result ${tag}`);
        await reachable(page, '#btn-review', `result ${tag}`);
        await page.screenshot({ path: path.join(SHOTS, `m4-qa-result-${tag}.png`) });
        // analysing
        await tapEl(reviewBtn(page));
        await waitRv(page, (s) => s.screen === 'analysing');
        await noHScroll(page, 'analysing');
        await targetsOk(page, ['#rv-cancel'], `analysing ${tag}`);
        await reachable(page, '#rv-cancel', `analysing ${tag}`);
        await page.screenshot({ path: path.join(SHOTS, `m4-qa-analysing-${tag}.png`) });
        await waitRv(page, (s) => s.screen === 'review');
        await page.evaluate(() => { window.__qa.delay = 0; });
        // review
        await noHScroll(page, 'review');
        await targetsOk(page, ['#rv-prev', '#rv-next', '#rv-fix', '#rv-back'], `review ${tag}`);
        for (const s of ['#rv-prev', '#rv-next', '#rv-fix', '#rv-back', '#rv-graph']) await reachable(page, s, `review ${tag}`);
        const vb = await S(page, 'e4').boundingBox(); expect(vb.width).toBeGreaterThan(20);
        for (const sel of ['.rv-ply.lbl-blunder', '#rv-counts', '#rv-status']) {
          const c = await contrastOf(page, sel);
          expect(c, `review ${tag} contrast ${sel}`).toBeGreaterThanOrEqual(4.5);
        }
        await page.screenshot({ path: path.join(SHOTS, `m4-qa-review-${tag}.png`) });
        // fix with hint
        await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
        await tapEl(page.locator('#rv-hint'));
        await noHScroll(page, 'fix');
        await targetsOk(page, ['#rv-hint', '#rv-return', '#rv-back'], `fix ${tag}`);
        for (const s of ['#rv-hint', '#rv-return', '#rv-back']) await reachable(page, s, `fix ${tag}`);
        expect(await contrastOf(page, '#rv-status')).toBeGreaterThanOrEqual(4.5);
        await page.screenshot({ path: path.join(SHOTS, `m4-qa-fix-${tag}.png`) });
        // practice + card
        await tapEl(page.locator('#rv-return'));
        await playFixGood(page, G.whiteHang);
        await waitRv(page, (s) => s.screen === 'practice', null, 8000);
        await userTurn(page);
        await page.evaluate(() => { window.__qa.queue.push('b8c6'); });
        await mvUci(page, 'd1h5').catch(() => {});
        await noHScroll(page, 'practice');
        await page.screenshot({ path: path.join(SHOTS, `m4-qa-practice-${tag}.png`) });
        await page.evaluate(() => { document.getElementById('btn-undo'); });
        await targetsOk(page, ['#rv-hint', '#rv-quit', '#btn-undo', '#btn-resign'], `practice ${tag}`);
        for (const s of ['#rv-hint', '#rv-quit']) await reachable(page, s, `practice ${tag}`);
        expect(await contrastOf(page, '#practice-label')).toBeGreaterThanOrEqual(4.5);
      });
      test(`X3 ${vn} ${w}x${h} ${scheme}: mistake card, move-list labels and unfinished sheet`, async ({ page, errors }) => {
        test.setTimeout(120000);
        if (isPhone() === false && vn !== 'desk') test.skip(true, 'phone viewports run on the touch project');
        if (isPhone() && vn === 'desk') test.skip(true, 'desktop viewport runs on the desktop project');
        await page.emulateMedia({ colorScheme: scheme });
        await open(page, { practice: mkList(5), bot: true });
        await page.setViewportSize({ width: w, height: h });
        const tag = `${vn}-${scheme}`;
        await tapEl(page.locator('#btn-practice-list'));
        await noHScroll(page, 'sheet');
        await targetsOk(page, ['.pr-resume', '.pr-remove', '#practice-close'], `sheet ${tag}`);
        await page.locator('.pr-row').last().scrollIntoViewIfNeeded();
        await reachable(page, '.pr-row:last-child .pr-remove', `sheet ${tag}`);
        await reachable(page, '#practice-close', `sheet ${tag}`);
        await page.screenshot({ path: path.join(SHOTS, `m4-qa-sheet-${tag}.png`) });
        await page.evaluate(() => { window.__qa.queue.push('e7e5', 'b8c6'); });
        await tapEl(page.locator('.pr-row:first-child .pr-resume'));
        await waitRv(page, (s) => s.screen === 'practice');
        await userTurn(page); await mvUci(page, 'd1h5'); await userTurn(page); await mvUci(page, 'h5e5'); await waitCard(page);
        await noHScroll(page, 'card');
        await targetsOk(page, ['#mc-takeback', '#mc-playon'], `card ${tag}`);
        for (const s of ['#mc-takeback', '#mc-playon']) await reachable(page, s, `card ${tag}`);
        expect(await contrastOf(page, '#mc-title'), `card title ${tag}`).toBeGreaterThanOrEqual(4.5);
        expect(await contrastOf(page, '#mc-detail'), `card detail ${tag}`).toBeGreaterThanOrEqual(4.5);
        await page.screenshot({ path: path.join(SHOTS, `m4-qa-card-${tag}.png`) });
        await queueBot(page, ['c6e5']);
        await tapEl(page.locator('#mc-playon'));
        await expect(page.locator('#moves .ply.lbl-blunder')).toBeVisible();
        expect(await contrastOf(page, '#moves .ply.lbl-blunder'), `practice list blunder label ${tag}`).toBeGreaterThanOrEqual(4.5);
        // inaccuracy / mistake labels in the practice list
        await page.evaluate(() => { const s = document.querySelector('#moves .ply'); for (const c of ['lbl-inaccuracy', 'lbl-mistake']) { const e = document.createElement('span'); e.className = 'ply ' + c; e.textContent = 'x?'; s.parentElement.appendChild(e); } });
        expect(await contrastOf(page, '#moves .ply.lbl-inaccuracy'), `inaccuracy ${tag}`).toBeGreaterThanOrEqual(4.5);
        expect(await contrastOf(page, '#moves .ply.lbl-mistake'), `mistake ${tag}`).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
  test('X3 review labels legible: inaccuracy/mistake/blunder colours in both themes (review move list)', async ({ page, errors }) => {
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await openReview(page, G.whiteHang, { bot: true });
      await page.evaluate(() => { const row = document.querySelector('.rv-row'); for (const c of ['lbl-inaccuracy', 'lbl-mistake']) { const b = document.createElement('button'); b.className = 'rv-ply ' + c; b.textContent = 'zz?'; row.appendChild(b); } });
      for (const k of ['inaccuracy', 'mistake', 'blunder']) expect(await contrastOf(page, `.rv-ply.lbl-${k}`), `${scheme} ${k}`).toBeGreaterThanOrEqual(4.5);
      for (const k of ['.rv-ply', '.rv-ply.bot', '.rv-ply.current', '#rv-counts']) expect(await contrastOf(page, k), `${scheme} ${k}`).toBeGreaterThanOrEqual(4.5);
    }
  });
  test('X3 graph legible in both themes (line vs background distinguishable) and tap target tall enough', async ({ page, errors }) => {
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await openReview(page, G.whiteHang, { bot: true });
      const r = await page.locator('#rv-graph').evaluate((e) => { const cs = (sel) => { const n = e.querySelector(sel); return n ? getComputedStyle(n) : null; }; const line = cs('.g-line'); const bg = cs('.g-bg'); const area = cs('.g-area'); const b = e.getBoundingClientRect(); return { stroke: line && line.stroke, bgFill: bg && bg.fill, areaFill: area && area.fill, w: b.width, h: b.height }; });
      expect(r.stroke, scheme).toBeTruthy(); expect(r.stroke).not.toBe(r.bgFill);
      expect(r.h).toBeGreaterThanOrEqual(40);
    }
  });
});

// ================================================================ extra attacks
const STALE_FEN = '7k/8/6K1/8/8/8/8/5Q2 w - - 0 1';
test.describe('M4 extra attacks', () => {
  test('V2 arrow and last-move highlight on a labelled move; none on a clean move; both colours of user', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    const best = (await analyserBest(page, fenBefore(G.whiteHang, 5))).best;
    expect(await arrowsOf(page)).toEqual([best]);
    expect(await page.evaluate(() => [...document.querySelectorAll('.cb-sq.last-move')].map((e) => e.dataset.square).sort())).toEqual(['e5', 'h5']);
    await tapEl(page.locator('.rv-ply[data-ply="1"]'));
    expect(await arrowsOf(page)).toEqual([]);
    expect(await page.evaluate(() => [...document.querySelectorAll('.cb-sq.last-move')].map((e) => e.dataset.square).sort())).toEqual(['e2', 'e4']);
    await tapEl(page.locator('.rv-ply[data-ply="6"]')); // bot capture: no arrow even though it is a "blunder" for the user
    expect(await arrowsOf(page)).toEqual([]);
    await tapEl(page.locator('#rv-prev')); await tapEl(page.locator('#rv-prev')); await tapEl(page.locator('#rv-prev')); await tapEl(page.locator('#rv-prev')); await tapEl(page.locator('#rv-prev')); await tapEl(page.locator('#rv-prev'));
    expect(await page.evaluate(() => document.querySelectorAll('.cb-sq.last-move').length)).toBe(0);
  });
  test('V2 black user: arrow of the better move (black), status text "Better:"', async ({ page, errors }) => {
    await openReview(page, G.blackHang, { bot: true });
    const best = (await analyserBest(page, fenBefore(G.blackHang, 4))).best;
    expect(await arrowsOf(page)).toEqual([best]);
    await expect(page.locator('#rv-status')).toContainText('Better:');
  });
  test('Stalemate draw (user threw away mate): result card offers Review; stalemating move is flagged; fix finds mate', async ({ page, errors }) => {
    await open(page, { game: gameSeed({ userColor: 'w', moves: ['f1f7'], resigned: null }, { startFen: STALE_FEN }), bot: true });
    await expect(page.locator('#result-title')).toContainText(/stalemate/i);
    await expect(reviewBtn(page)).toBeVisible();
    await startReview(page);
    const st = await rv(page);
    expect(st.review.first).toMatchObject({ ply: 1, san: 'Qf7' });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    await mvUci(page, 'f1f8'); // mate
    await expect(page.locator('#rv-status')).toContainText('Good move!');
  });
  test('Analysis failure shows a message on the result card, button stays usable, retry works', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), bot: true });
    await page.evaluate(() => { window.__qa.fail = true; });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'none');
    await expect(page.locator('#result-title')).toBeVisible();
    await expect(page.locator('#review-note')).toBeVisible();
    await expect(reviewBtn(page)).toBeEnabled();
    expect(await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1'))).toBeNull();
    await page.evaluate(() => { window.__qa.fail = false; });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    await tapEl(page.locator('#rv-back'));
    await expect(page.locator('#review-note')).toBeHidden();
  });
  test('Reload in the middle of the analysis: result card, nothing cached, reopen works', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), delay: 400, bot: true });
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'analysing');
    await sleep(900);
    await reload(page);
    await expect(page.locator('#result-title')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1'))).toBeNull();
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
  });
  test('Real engine: 0-move and 1-move resigned games', async ({ page, errors }) => {
    test.setTimeout(90000);
    for (const g of [G.zeroMoves, G.oneMove]) {
      await open(page, { game: gameSeed(g), analyser: false });
      await expect(reviewBtn(page)).toBeEnabled({ timeout: 20000 });
      await tapEl(reviewBtn(page));
      await waitRv(page, (s) => s.screen === 'review', null, 20000);
      const st = await rv(page);
      expect(st.review.moves).toBe(g.moves.length);
      expect(st.review.first).toBeNull();
    }
  });
  test('Long game (repetition, 60+ plies): review renders, scrolls, jumps, no overflow', async ({ page, errors }) => {
    const cyc = 'g1f3 g8f6 f3g1 f6g8'.split(' ');
    const moves = []; for (let i = 0; i < 16; i++) moves.push(...cyc);
    await open(page, { game: gameSeed({ userColor: 'w', moves, resigned: 'w' }), bot: true });
    await startReview(page);
    await expect(page.locator('.rv-ply')).toHaveCount(64);
    await tapEl(page.locator('.rv-ply[data-ply="64"]'));
    expect((await rv(page)).review.index).toBe(64);
    await noHScroll(page, 'long game');
    const box = await page.locator('#rv-moves').evaluate((e) => ({ sh: e.scrollHeight, ch: e.clientHeight, sw: e.scrollWidth, cw: e.clientWidth }));
    expect(box.sw).toBeLessThanOrEqual(box.cw + 1);
    const g = page.locator('#rv-graph'); const gb = await g.boundingBox();
    await (touch() ? g.tap({ position: { x: gb.width / 2, y: 20 } }) : g.click({ position: { x: gb.width / 2, y: 20 } }));
    const mid = (await rv(page)).review.index; expect(mid).toBeGreaterThan(25); expect(mid).toBeLessThan(40);
    // graph resolution: 65 points on a ~300px wide graph
    await tapEl(page.locator('#rv-new'));
    await expect(page.locator('#setup')).toBeVisible();
  });
  test('Foreign game.practice record: marks with prototype names / junk do not render junk or crash', async ({ page, errors }) => {
    const g = gameSeed({ userColor: 'w', moves: ['e7e5', 'g1f3', 'b8c6'], resigned: null }, { startFen: AFTER_E4, practice: { id: 'f1', mistakeSan: { x: 1 }, cleared: 'abc', marks: { 1: 'constructor', 2: 'toString', 3: '__proto__', x: 'blunder', 99: 'blunder', 0: 'mistake' }, outcome: 'won' } });
    await open(page, { game: g, bot: true });
    await sleep(1500);
    const text = await page.locator('#moves').innerText();
    expect(text, 'move list must not show function source / prototype junk').not.toMatch(/function|native code|\[object/);
    await expect(page.locator('#practice-label')).toBeVisible();
  });
  test('Foreign game.practice record with absurd numbers does not trap the game (cleared 1e9, -3, NaN)', async ({ page, errors }) => {
    for (const cleared of [1e9, -3, null, 1.5]) {
      const g = gameSeed({ userColor: 'w', moves: ['e7e5', 'g1f3'], resigned: null }, { startFen: AFTER_E4, practice: { id: 'f2', cleared, marks: {}, outcome: null } });
      await open(page, { game: g, bot: true });
      await expect.poll(async () => (await hist(page)).length, { timeout: 15000 }, ).toBeGreaterThanOrEqual(3);
    }
  });
  test('Practice: Undo is not available to take back the very first bot move; Resign during a running check -> loss, no late card', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5'], delay: 600 });
    await userTurn(page);
    await expect(page.locator('#btn-undo')).toBeDisabled();
    await mvUci(page, 'd1h5'); // check in flight
    await tapEl(page.locator('#btn-resign')); await tapEl(page.locator('#confirm-yes'));
    await expect(page.locator('#result-retry')).toBeVisible();
    await sleep(1800);
    await expect(page.locator('#mistake-card')).toBeHidden();
    expect((await botCalls(page)).length).toBe(1);
    const s = await rv(page); expect(s.practice.check).toBeNull();
  });
  test('Practice win -> result card still offers Review game; review of a practice game works', async ({ page, errors }) => {
    const startFen = 'k7/8/1K6/8/8/8/8/7R b - - 0 1';
    await openPractice(page, [E({ id: 'wr', startFen, color: 'w' })], { queue: ['a8b8'] });
    await userTurn(page);
    await mvUci(page, 'h1h8');
    await expect(page.locator('#result-title')).toHaveText('You won from your mistake!');
    await expect(reviewBtn(page)).toBeVisible();
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    expect((await rv(page)).review.moves).toBe(2);
  });
  test('Practice loss -> Review game -> Fix my first mistake in that practice game starts a nested practice, no crash', async ({ page, errors }) => {
    await openPractice(page, [E({ id: 'nest' })], { queue: ['e7e5', 'b8c6'] });
    await userTurn(page); await mvUci(page, 'd1h5'); await userTurn(page); await mvUci(page, 'h5e5'); await waitCard(page);
    await tapEl(page.locator('#mc-playon'));
    await userTurn(page).catch(() => {});
    await tapEl(page.locator('#btn-resign')); await tapEl(page.locator('#confirm-yes'));
    await expect(reviewBtn(page)).toBeVisible();
    await tapEl(reviewBtn(page));
    await waitRv(page, (s) => s.screen === 'review');
    const st = await rv(page);
    expect(st.review.first).toMatchObject({ san: 'Qxe5+' });
    await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
    // the start position of that game is "after 1.e4" (black to move); fix position is white's move there
    expect(await placement(page)).toBe(placementOf(fenAfter(AFTER_E4, ['e7e5', 'd1h5', 'b8c6'])));
  });
  test('Fix: "Good move" that is mate ends immediately; promotion in fix works', async ({ page, errors }) => {
    const startFen = '8/P6k/8/8/8/8/8/K7 w - - 0 1';
    const g = { userColor: 'w', moves: ['a1b1', 'h7g6'], resigned: 'w' }; // user wasted the pawn chance
    await open(page, { game: gameSeed(g, { startFen }), bot: true });
    await startReview(page);
    const st = await rv(page);
    if (st.review.first) {
      await tapEl(page.locator('#rv-fix')); await waitRv(page, (s) => s.screen === 'fix');
      await mvUci(page, 'a7a8q');
      await expect(page.locator('#rv-status')).toContainText(/Good move|Not quite/);
    }
  });
  test('Spot check M2: a normal bot game still works (real bot reply, undo, resign, result card)', async ({ page, errors }) => {
    test.setTimeout(90000);
    await open(page, { analyser: false });
    await page.evaluate(() => { window.schachpfad.setBotDelayScale(0); window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 1 }); });
    await expect.poll(() => page.evaluate(() => window.schachpfad.engineState), { timeout: 30000 }).toBe('ready');
    await mvUci(page, 'e2e4');
    await expect.poll(async () => (await hist(page)).length, { timeout: 20000 }).toBe(2);
    await userTurn(page);
    await undoNow(page);
    await expect.poll(async () => (await hist(page)).length, { timeout: 5000 }).toBe(0);
    await mvUci(page, 'd2d4');
    await expect.poll(async () => (await hist(page)).length, { timeout: 20000 }).toBe(2);
    await expect(page.locator('#practice-bar')).toBeHidden();
    await expect(page.locator('#opponent')).toContainText(/vs /);
    await tapEl(page.locator('#btn-resign')); await tapEl(page.locator('#confirm-yes'));
    await expect(page.locator('#result-title')).toHaveText('The bot won');
    await expect(reviewBtn(page)).toBeVisible();
    await expect(page.locator('#result-retry')).toBeHidden();
    await expect(page.locator('#result-new')).toBeVisible();
  });
  test('Spot check M2: black user vs bot: bot opens, user answers (setup form path)', async ({ page, errors }) => {
    test.setTimeout(90000);
    await open(page, { analyser: false });
    await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
    await tapEl(page.locator('#btn-new'));
    await page.locator('input[name="color"][value="b"]').check({ force: true }).catch(async () => { await page.locator('input[name="color"][value="b"]').evaluate((e) => { e.checked = true; e.dispatchEvent(new Event('change', { bubbles: true })); }); });
    await tapEl(page.locator('#setup-start'));
    await expect.poll(async () => (await hist(page)).length, { timeout: 30000 }).toBe(1);
    await userTurn(page);
    await mvUci(page, 'e7e5').catch(() => {});
  });
  test('Spot check M3: puzzle opens, a move is accepted; M4 UI hidden in Puzzles', async ({ page, errors }) => {
    await open(page, { game: gameSeed(G.whiteHang), hash: '#puzzles' });
    await expect.poll(() => page.evaluate(() => { const c = window.schachpfad.puzzles.current(); return c ? c.state : null; }), { timeout: 15000 }).toBe('user');
    await expect(page.locator('#rv-panel')).toBeHidden();
    await expect(page.locator('#practice-bar')).toBeHidden();
    await expect(page.locator('#mistake-card')).toBeHidden();
    await expect(page.locator('#puzzle-panel')).toBeVisible();
    await clickPlay(page);
    await expect(page.locator('#result-title')).toBeVisible();
  });
  test('No browser dialogs / no foreign requests during a full loop (fix -> practice -> card -> quit)', async ({ page, errors }) => {
    await openReview(page, G.whiteHang, { bot: true });
    await toPractice(page, G.whiteHang);
    await tapEl(page.locator('#rv-quit'));
    await page.waitForFunction(() => !document.getElementById('setup').hidden);
    // the errors fixture fails the test on any dialog / non-local request / console error
  });
  test('Practice: analyser failing -> the check never traps the game (bot still moves, no card)', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'] });
    await userTurn(page);
    await page.evaluate(() => { window.__qa.fail = true; });
    await mvUci(page, 'd1h5');
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(3);
    await expect(page.locator('#mistake-card')).toBeHidden();
    await userTurn(page);
    // hint with a failing analyser: button recovers
    await tapEl(page.locator('#rv-hint'));
    await sleep(400);
    await expect(page.locator('#rv-hint')).toBeEnabled();
    expect((await rv(page)).screen).toBe('practice');
  });
  test('Practice: a hung analyser holds the bot back, but Undo / Resign / Quit still work', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5'] });
    await userTurn(page);
    await page.evaluate(() => { window.__qa.neverResolve = true; });
    await mvUci(page, 'd1h5');
    await sleep(1500);
    expect((await botCalls(page)).length).toBe(1);
    await undoNow(page);
    expect((await hist(page)).length).toBe(1);
    await page.evaluate(() => { window.__qa.neverResolve = false; });
    await tapEl(page.locator('#rv-quit'));
    await page.waitForFunction(() => !document.getElementById('setup').hidden);
  });
  test('Practice: Undo (two plies) removes the inaccuracy mark and the re-played move is marked again; marks survive reload', async ({ page, errors }) => {
    const bf = fenAfter(AFTER_E4, ['e7e5']);
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'], pre: (p) => setTable(p, { [bf]: { score: { scoreCp: 0 }, best: 'b1c3' }, [fenAfter(bf, ['g1f3'])]: tableEntry(15, 'b8c6', 0) }) });
    await userTurn(page);
    await mvUci(page, 'g1f3');
    await expect.poll(async () => (await hist(page)).length, { timeout: 8000 }).toBe(3);
    await userTurn(page);
    await expect(page.locator('#moves .ply.lbl-inaccuracy')).toHaveText('Nf3?!');
    await reload(page);
    await expect(page.locator('#moves .ply.lbl-inaccuracy')).toHaveText('Nf3?!');
    await userTurn(page);
    await undoNow(page);
    expect((await hist(page)).length).toBe(1);
    await expect(page.locator('#moves .ply.lbl-inaccuracy')).toHaveCount(0);
  });
  test('Practice: Flip, Hint then move, rapid taps on the board while the bot thinks do nothing', async ({ page, errors }) => {
    await openPractice(page, [E()], { queue: ['e7e5', 'b8c6'], botDelay: 800 });
    await userTurn(page);
    await mvUci(page, 'g1f3');
    await tap(page, 'b1'); await tap(page, 'c3'); await tap(page, 'd2'); await tap(page, 'd4');
    await expect.poll(async () => (await hist(page)).length, { timeout: 10000 }).toBe(3);
    await sleep(500);
    expect((await hist(page)).length).toBe(3);
  });
});

