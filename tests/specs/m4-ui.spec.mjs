// M4 review loop UI (V1-V4, F1-F4, G1-G5, A2-A4, X1-X3, T2, T3) and Review Focus 2-5.
// Deterministic cases drive the app with an INJECTED ANALYSER (window.schachpfad.review.setAnalyser): a table of
// scripted evaluations for the positions of a scripted game plus a tiny material-counting "toy engine" for every
// other position (practice games). One test at the end runs the real engine end to end. Nothing uses the network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { Chess } from '../../app/vendor/chess.js';
import { classifyGame, firstMistake } from '../../app/review.js';
import { routeCdn, blockLocalEngine, play, isTouch } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '..', 'shots');
const START = new Chess().fen();
const key = (f) => f.split(' ').slice(0, 4).join(' ');

/** FENs of every position of a scripted game. */
function fensOf(startFen, moves) {
  const c = new Chess(startFen);
  const out = [c.fen()];
  for (const u of moves) { c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); out.push(c.fen()); }
  return out;
}
const fenAfter = (startFen, moves) => fensOf(startFen, moves).at(-1);

/**
 * Scripted evaluations. `white[i]` = White's centipawns in position i; `bests[i]` = the engine's best move there
 * (uci, or undefined). Converted to the side-to-move view the engine uses. Returns {fenKey: {cp, best}}.
 */
function table(startFen, moves, white, bests = {}) {
  const fens = fensOf(startFen, moves);
  const out = {};
  fens.forEach((f, i) => {
    if (white[i] === undefined) return;
    const stm = f.split(' ')[1] === 'w' ? 1 : -1;
    out[key(f)] = { cp: white[i] * stm, best: bests[i] };
  });
  return out;
}

// ---- scripted games ----
// G2: White (the user): inaccuracy at ply 3, BLUNDER at ply 5 (the first mistake), mistake at ply 7. The bot's moves are never labelled.
const G2 = { moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6', 'f3g5', 'd7d5'], color: 'w', level: 2 };
const G2_WHITE = [0, 0, 0, -165, 300, -100, 300, 50, 50];
const G2_BESTS = { 0: 'e2e4', 2: 'd2d4', 4: 'd2d4', 5: 'g8f6', 6: 'd2d3' };
const G2_TABLE = table(START, G2.moves, G2_WHITE, G2_BESTS);
const G2_FENS = fensOf(START, G2.moves);
const P4 = G2_FENS[4]; // before the blunder (White to move)
const P5 = G2_FENS[5]; // after the blunder (Black to move)
// tries in the fix step
const AFTER_BB5 = fenAfter(P4, ['f1b5']);
const AFTER_A3 = fenAfter(P4, ['a2a3']);
const AFTER_H3 = fenAfter(P4, ['h2h3']);
const FIX_TABLE = {
  ...G2_TABLE,
  [key(AFTER_BB5)]: { cp: -290, best: 'g8f6' }, // Black is as badly off as before: a good move
  [key(AFTER_A3)]: { cp: -134, best: 'g8f6' }, // loses ~13 points: an inaccuracy, not good enough
  [key(AFTER_H3)]: { cp: 100, best: 'g8f6' }, // loses ~34 points
};

// G3: Black is the user; Black's ply 4 is a blunder, White's (the bot's) ply 5 is not labelled.
const G3 = { moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6'], color: 'b', level: 1 };
const G3_TABLE = table(START, G3.moves, [0, 0, 0, 0, 400, -300, -300], { 3: 'g8f6', 4: 'd2d3' });

// G4: a clean game (no labels at all)
const G4 = { moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6'], color: 'w', level: 1 };
const G4_TABLE = table(START, G4.moves, [20, 20, 20, 20, 20]);

// practice positions (user = White, to move)
const PFEN = '3r2k1/8/8/8/8/8/PPP5/3Q2K1 w - - 0 1'; // the queen is attacked; Qxd8+ wins a rook; Kh1?? loses the queen
const WINFEN = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1'; // Rd8#
const AFTER_QC1 = fenAfter(PFEN, ['d1c1']);

const gameRecord = ({ moves = [], color = 'w', level = 2, startFen = START, resigned = 'w', practice, date = '2026-12-01' }) => ({
  v: 1, mode: 'bot', userColor: color, level, startFen, moves, resigned, orientation: color === 'b' ? 'black' : 'white', date, ...(practice ? { practice } : {}),
});
const entry = (id, over = {}) => ({ id, startFen: PFEN, level: 1, color: 'w', sourceGameDate: '2026-12-01', mistakeSan: 'Bc4', moves: [], status: 'unfinished', ...over });
const practiceGame = (over = {}) => {
  const { fen = PFEN, moves = [], cleared, id = 'pA', ...rest } = over;
  return gameRecord({ startFen: fen, moves, level: 1, resigned: null, practice: { id, mistakeSan: 'Bc4', cleared: cleared ?? moves.length, marks: {}, outcome: null }, ...rest });
};

/** The injected analyser: scripted rows win, everything else comes from a depth-2 material search. */
async function installToy(page, { overrides = {}, flat = false, delay = 0 } = {}) {
  await page.evaluate(async ({ overrides, flat, delay }) => {
    const { Chess } = await import('./vendor/chess.js');
    const V = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    const mat = (c) => { let t = 0; for (const row of c.board()) for (const p of row) if (p) t += (p.color === 'w' ? 1 : -1) * V[p.type]; return t; };
    const k4 = (fen) => fen.split(' ').slice(0, 4).join(' ');
    const api = { calls: [], delay, overrides, flat, gate: null, release: null, fail: false };
    api.hold = () => { api.gate = new Promise((r) => { api.release = () => { api.gate = null; r(); }; }); };
    const search = (fen) => {
      const c = new Chess(fen);
      const me = c.turn() === 'w' ? 1 : -1;
      let best = null; let bestScore = -Infinity;
      for (const m of c.moves({ verbose: true })) {
        c.move(m);
        let s;
        if (c.isCheckmate()) s = 1000;
        else {
          const replies = c.moves({ verbose: true });
          if (!replies.length) s = 0;
          else { s = Infinity; for (const r of replies) { c.move(r); s = Math.min(s, me * mat(c)); c.undo(); } }
        }
        c.undo();
        if (s > bestScore) { bestScore = s; best = m; }
      }
      return { score: { scoreCp: Math.round(bestScore * 100) }, best: best ? { uci: best.from + best.to + (best.promotion || ''), san: best.san } : null };
    };
    api.analyser = async (fen) => {
      api.calls.push(fen);
      if (api.gate) await api.gate;
      if (api.delay) await new Promise((r) => setTimeout(r, api.delay));
      if (api.fail) throw new Error('scripted failure');
      const o = api.overrides[k4(fen)];
      if (o) return { score: o.mate !== undefined ? { mate: o.mate } : { scoreCp: o.cp }, best: o.best ? { uci: o.best } : null };
      if (api.flat) return { score: { scoreCp: 0 }, best: null };
      return search(fen);
    };
    window.__an = api;
    window.schachpfad.review.setAnalyser(api.analyser);
  }, { overrides, flat, delay });
}

const test = base.extend({
  open: async ({ page }, use) => {
    const errors = [];
    let allow = [];
    page.on('console', (m) => { if (m.type() === 'error' && !allow.some((re) => re.test(m.text()))) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
    await use(async (opts = {}) => {
      const { game, list, seeds = {}, toy = null, blockEngine = false, allowErrors = [], hash = '' } = opts;
      allow = allowErrors;
      await routeCdn(page);
      if (blockEngine) {
        await blockLocalEngine(page);
        await page.route('https://unpkg.com/**', (r) => r.abort());
      }
      const all = { ...seeds };
      if (game) all['schachpfad.game'] = game;
      if (list !== undefined) all['schachpfad.practice.v1'] = list;
      await page.addInitScript((kv) => {
        try { for (const [k, v] of Object.entries(kv)) if (localStorage.getItem(k) === null) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } catch (_) { /* ignore */ }
      }, all);
      await page.goto(`index.html${hash}`);
      await page.waitForFunction(() => !!window.schachpfad);
      if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      if (toy) await installToy(page, toy);
      await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
      return page;
    });
    expect(errors, 'console / page errors').toEqual([]);
  },
});

// ---------------------------------------------------------------- helpers
const rstate = (page) => page.evaluate(() => window.schachpfad.review.state());
const screenIs = (page, s, timeout = 8000) => expect.poll(async () => (await rstate(page)).screen, { timeout }).toBe(s);
const calls = (page) => page.evaluate(() => window.__an.calls.length);
const gstate = (page) => page.evaluate(() => ({ fen: window.schachpfad.game.fen(), history: window.schachpfad.game.uciHistory(), startFen: window.schachpfad.game.startFen, session: window.schachpfad.session, thinking: window.schachpfad.thinking }));
const arrowsOf = (page) => page.evaluate(() => [...document.querySelectorAll('.cb-arrow')].map((a) => a.dataset.from + a.dataset.to));
const hintSquares = (page) => page.evaluate(() => [...document.querySelectorAll('.cb-sq.hl-hint')].map((s) => s.dataset.square));
const storedList = (page) => page.evaluate(() => { try { return JSON.parse(localStorage.getItem('schachpfad.practice.v1')); } catch (_) { return 'corrupt'; } });
const placement = (page) => page.evaluate(() => {
  const out = [];
  for (let r = 8; r >= 1; r--) {
    let row = ''; let gap = 0;
    for (const f of 'abcdefgh') {
      const p = window.schachpfad.board.pieces[f + r];
      if (!p) { gap += 1; continue; }
      if (gap) { row += gap; gap = 0; }
      row += p.color === 'w' ? p.type.toUpperCase() : p.type;
    }
    out.push(row + (gap || ''));
  }
  return out.join('/');
});
const placementOf = (fen) => fen.split(' ')[0];
const tap = async (page, sel, opts) => (isTouch(test.info()) ? page.locator(sel).tap(opts) : page.locator(sel).click(opts));
const mv = (page, uci) => play(page, uci.slice(0, 2), uci.slice(2, 4));
const sleep = (page, ms) => page.waitForTimeout(ms);

/** Seeded finished bot game -> review screen (analysis finishes through the analyser). */
async function toReview(page) {
  await expect(page.locator('#result')).toBeVisible();
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
}
async function toFix(page) {
  await toReview(page);
  await tap(page, '#rv-fix');
  await screenIs(page, 'fix');
}
/** From a fix step: play a known good move, wait for the practice game. */
async function toPractice(page) {
  await toFix(page);
  await mv(page, 'f1b5');
  await screenIs(page, 'practice', 10000);
}
const fixOpts = (extra = {}) => ({ game: gameRecord(G2), toy: { overrides: FIX_TABLE }, ...extra });

// ---------------------------------------------------------------- V1 / A4 result card
test('V1 bot game result card offers "Review game", also after a resignation; two-player games never do (X2)', async ({ open }) => {
  const page = await open({ game: gameRecord({ ...G4, resigned: 'w' }), toy: { overrides: G4_TABLE } });
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#btn-review')).toBeVisible();
  expect((await page.locator('#btn-review').boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  // a two-player game: no review button
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  await page.evaluate(() => window.schachpfad.game.resign('w'));
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#btn-review')).toBeHidden();
  await expect(page.locator('#btn-review-panel')).toBeHidden();
});

test('V1 after "View board" the review is still reachable from the panel', async ({ open }) => {
  const page = await open({ game: gameRecord({ ...G4, resigned: 'w' }), toy: { overrides: G4_TABLE } });
  await tap(page, '#result-close');
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#btn-review')).toBeHidden();
  await tap(page, '#btn-review-panel');
  await screenIs(page, 'review');
});

test('A4 engine failed: "Review game" is disabled with a reason; the app still works', async ({ open }) => {
  const page = await open({ game: gameRecord({ ...G4, resigned: 'w' }), blockEngine: true, allowErrors: [/Failed to load|net::|CSP|Content Security|Refused/] });
  await page.waitForFunction(() => window.schachpfad.engineState === 'failed', null, { timeout: 40000 });
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#btn-review')).toBeVisible();
  await expect(page.locator('#btn-review')).toBeDisabled();
  await expect(page.locator('#review-note')).toContainText(/engine/i);
  await page.locator('#result-new').click(); // the rest of the app works
  await expect(page.locator('#setup')).toBeVisible();
});

// ---------------------------------------------------------------- A2 / A3 analysis
test('A2/A3 progress "Analysing move X of N", Cancel returns to the result card, reopening restarts; a complete analysis is cached', async ({ open }) => {
  const page = await open({ game: gameRecord(G2), toy: { overrides: G2_TABLE } });
  await page.evaluate(() => window.__an.hold());
  await tap(page, '#btn-review');
  await screenIs(page, 'analysing');
  await expect(page.locator('#rv-progress')).toHaveText(/Analysing move \d+ of 8/);
  await expect(page.locator('#result')).toBeHidden();
  const cancel = page.locator('#rv-cancel');
  expect((await cancel.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '#rv-cancel');
  await screenIs(page, 'none');
  await expect(page.locator('#result')).toBeVisible();
  await page.evaluate(() => window.__an.release());
  await sleep(page, 300);
  expect((await rstate(page)).screen).toBe('none'); // the late answer did not open a review
  expect(await page.evaluate(() => localStorage.getItem('schachpfad.analysis.v1'))).toBeNull(); // nothing half-cached
  // reopen: starts again and finishes
  const before = await calls(page);
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
  expect(await calls(page)).toBeGreaterThanOrEqual(before + 9);
  // reopen again: cached, no analyser calls
  await tap(page, '#rv-back');
  await screenIs(page, 'none');
  const n = await calls(page);
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
  expect(await calls(page)).toBe(n);
  // and after a reload
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await installToy(page, { overrides: G2_TABLE });
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
  expect(await calls(page)).toBe(0);
});

test('A3 a corrupt or foreign analysis cache is ignored (re-analysed, no crash)', async ({ open }) => {
  const page = await open({ game: gameRecord(G2), toy: { overrides: G2_TABLE }, seeds: { 'schachpfad.analysis.v1': [{ key: START + '|' + G2.moves.join(' '), complete: true, plies: [{ score: 5 }] }] } });
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
  expect(await calls(page)).toBeGreaterThanOrEqual(9);
});

test('A1 an analyser failure returns to the result card with a message and can be retried', async ({ open }) => {
  const page = await open({ game: gameRecord(G2), toy: { overrides: G2_TABLE } });
  await page.evaluate(() => { window.__an.fail = true; });
  await tap(page, '#btn-review');
  await screenIs(page, 'none');
  await expect(page.locator('#review-note')).toContainText(/try again/i);
  await page.evaluate(() => { window.__an.fail = false; });
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
});

// ---------------------------------------------------------------- V2-V4 review screen
test('V2 review screen: labelled move list, counts, graph, step buttons, better-move arrow, read-only board', async ({ open }) => {
  const page = await open({ game: gameRecord(G2), toy: { overrides: G2_TABLE } });
  await toReview(page);
  const st = (await rstate(page)).review;
  expect(st.labels).toEqual([null, null, 'inaccuracy', null, 'blunder', null, 'mistake', null]);
  expect(st.counts).toEqual({ inaccuracy: 1, mistake: 1, blunder: 1 });
  expect(st.first).toEqual({ ply: 5, san: 'Bc4', label: 'blunder' });
  expect(st.index).toBe(5); // opens at the first mistake
  await expect(page.locator('#rv-counts')).toHaveText('Inaccuracies 1 · Mistakes 1 · Blunders 1');
  await expect(page.locator('.rv-ply[data-ply="3"]')).toHaveText('Nf3?!');
  await expect(page.locator('.rv-ply[data-ply="5"]')).toHaveText('Bc4??');
  await expect(page.locator('.rv-ply[data-ply="7"]')).toHaveText('Ng5?');
  await expect(page.locator('.rv-ply[data-ply="5"]')).toHaveClass(/lbl-blunder/);
  await expect(page.locator('.rv-ply[data-ply="6"]')).toHaveText('Nf6'); // bot moves are never labelled
  await expect(page.locator('#rv-status')).toContainText('Bc4??');
  await expect(page.locator('#rv-status')).toContainText('Better: d4');
  // the position after Bc4, the move highlighted, the better move (d2-d4) drawn
  expect(await placement(page)).toBe(placementOf(P5));
  expect(await arrowsOf(page)).toEqual(['d2d4']);
  expect(await page.evaluate(() => [...document.querySelectorAll('.cb-sq.last-move')].map((s) => s.dataset.square).sort())).toEqual(['c4', 'f1']);
  // read-only: tapping a piece does nothing
  await mv(page, 'e1e2').catch(() => {});
  expect(await page.evaluate(() => window.schachpfad.board.interactive)).toBe('none');
  expect(await placement(page)).toBe(placementOf(P5));
  // step buttons
  for (const b of ['#rv-prev', '#rv-next']) expect((await page.locator(b).boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '#rv-prev');
  expect((await rstate(page)).review.index).toBe(4);
  expect(await placement(page)).toBe(placementOf(P4));
  expect(await arrowsOf(page)).toEqual([]); // unlabelled move: no arrow
  await tap(page, '#rv-next');
  await tap(page, '#rv-next');
  expect((await rstate(page)).review.index).toBe(6);
  // tapping a move
  await tap(page, '.rv-ply[data-ply="3"]');
  expect((await rstate(page)).review.index).toBe(3);
  expect(await arrowsOf(page)).toEqual(['d2d4']);
  // ends: previous disabled at 0, next disabled at the end
  await tap(page, '.rv-ply[data-ply="8"]');
  await expect(page.locator('#rv-next')).toBeDisabled();
  for (let i = 0; i < 8; i++) await tap(page, '#rv-prev');
  await expect(page.locator('#rv-prev')).toBeDisabled();
  expect(await placement(page)).toBe(placementOf(START));
});

test('V2 the win-chance graph is an inline SVG; tapping a point jumps to that position', async ({ open }) => {
  const page = await open({ game: gameRecord(G2), toy: { overrides: G2_TABLE } });
  await toReview(page);
  const g = page.locator('#rv-graph');
  expect(await g.evaluate((e) => e.tagName.toLowerCase())).toBe('svg');
  expect((await g.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  expect(await g.locator('.g-line').count()).toBe(1);
  expect(await g.locator('.g-dot').count()).toBe(3); // one per labelled move
  const box = await g.boundingBox();
  for (const idx of [2, 7, 0, 8]) {
    const x = 5 + (idx / 8) * (box.width - 10);
    await (isTouch(test.info()) ? g.tap({ position: { x, y: 20 } }) : g.click({ position: { x, y: 20 } }));
    expect((await rstate(page)).review.index).toBe(idx);
  }
});

test('V2 keyboard: left / right arrows step through the game', async ({ open }) => {
  const page = await open({ game: gameRecord(G2), toy: { overrides: G2_TABLE } });
  await toReview(page);
  await page.keyboard.press('ArrowLeft');
  expect((await rstate(page)).review.index).toBe(4);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  expect((await rstate(page)).review.index).toBe(6);
});

test('V3 no big mistakes: "No big mistakes — well played!" and only New game is offered', async ({ open }) => {
  const page = await open({ game: gameRecord(G4), toy: { overrides: G4_TABLE } });
  await toReview(page);
  await expect(page.locator('#rv-ok')).toHaveText('No big mistakes — well played!');
  await expect(page.locator('#rv-fix')).toBeHidden();
  await expect(page.locator('#rv-new')).toBeVisible();
  expect((await rstate(page)).review.first).toBeNull();
  await tap(page, '#rv-new');
  await expect(page.locator('#setup')).toBeVisible();
});

test('V3 inaccuracies alone are not a "first mistake"', async ({ open }) => {
  const white = [0, 0, 0, -165, -165, -165, -165];
  const page = await open({ game: gameRecord({ ...G3, color: 'w' }), toy: { overrides: table(START, G3.moves, white) } });
  await toReview(page);
  expect((await rstate(page)).review.counts.inaccuracy).toBe(1);
  await expect(page.locator('#rv-fix')).toBeHidden();
  await expect(page.locator('#rv-ok')).toBeVisible();
});

test('V4 / Review Focus 1: a Black user sees the board from Black\'s side and Black\'s blunder (no sign errors)', async ({ open }) => {
  const page = await open({ game: gameRecord(G3), toy: { overrides: G3_TABLE } });
  await toReview(page);
  const st = (await rstate(page)).review;
  expect(st.first).toEqual({ ply: 4, san: 'Nc6', label: 'blunder' });
  expect(st.labels).toEqual([null, null, null, 'blunder', null, null]); // White's (the bot's) big drop is not labelled
  expect(await page.evaluate(() => window.schachpfad.board.getOrientation())).toBe('black');
  // the same data judged from the other colour finds nothing at ply 4 (guards against a swapped perspective)
  const plies = fensOf(START, G3.moves).map((f, i) => {
    const w = [0, 0, 0, 0, 400, -300, -300][i];
    return { fen: f, score: { scoreCp: w * (f.split(' ')[1] === 'w' ? 1 : -1) }, best: null, uci: G3.moves[i] || null };
  });
  expect(firstMistake(classifyGame(plies, 'b')).ply).toBe(4);
  expect(firstMistake(classifyGame(plies, 'w'))?.ply).toBe(5);
});

// ---------------------------------------------------------------- Review Focus 4: terminal / empty games
test('Review Focus 4: a game that ends in checkmate renders (the mated position is scored without the analyser)', async ({ open }) => {
  const moves = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];
  const page = await open({ game: gameRecord({ moves, color: 'b', resigned: null, level: 1 }), toy: { flat: true } });
  await expect(page.locator('#result-title')).toContainText(/won/);
  await toReview(page);
  expect(await calls(page)).toBe(4); // 5 positions, the last one is checkmate
  const st = (await rstate(page)).review;
  expect(st.moves).toBe(4);
  expect(st.first).toBeNull();
  await expect(page.locator('.rv-ply[data-ply="4"]')).toHaveText('Qh4#');
  await tap(page, '.rv-ply[data-ply="4"]');
  expect(await page.evaluate(() => document.querySelectorAll('.cb-sq.check').length)).toBe(1);
});

test('Review Focus 4: resigning at move 1 (zero moves) still renders a review', async ({ open }) => {
  const page = await open({ game: gameRecord({ moves: [], resigned: 'w' }), toy: { flat: true } });
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
  expect(await calls(page)).toBe(1);
  await expect(page.locator('#rv-moves')).toContainText('No moves were played');
  await expect(page.locator('#rv-prev')).toBeDisabled();
  await expect(page.locator('#rv-next')).toBeDisabled();
  await expect(page.locator('#rv-ok')).toBeVisible();
  expect(await placement(page)).toBe(placementOf(START));
});

// ---------------------------------------------------------------- F1-F4 fix the mistake
test('F1 "Fix my first mistake" shows the position before the move, user to move, nothing moves by itself', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  await expect(page.locator('#rv-status')).toHaveText('You played Bc4 here (blunder). Find a better move.');
  expect(await placement(page)).toBe(placementOf(P4));
  expect(await page.evaluate(() => window.schachpfad.board.getOrientation())).toBe('white');
  expect(await page.evaluate(() => window.schachpfad.board.interactive)).toBe('white');
  await sleep(page, 1200);
  expect(await placement(page)).toBe(placementOf(P4)); // the bot never moves here
  expect((await gstate(page)).session.mode).toBe('bot');
});

test('F2 a bad try (labelled) is taken back after about 600 ms, unlimited tries; the first try can be the original move', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  for (const [uci, text] of [['f1c4', /Not quite — try again/], ['h2h3', /Not quite — try again \(h3\?\? is a blunder\)/], ['a2a3', /Not quite — try again \(a3\?! is an inaccuracy\)/]]) {
    await mv(page, uci);
    await expect(page.locator('#rv-status')).toHaveText(text);
    expect(await placement(page)).not.toBe(placementOf(P4)); // the tried move is visible for a moment
    await expect.poll(() => placement(page), { timeout: 3000 }).toBe(placementOf(P4));
    expect((await rstate(page)).fix.solved).toBe(false);
  }
});

test('F3 hint: three steps - the opponent\'s reply to the original move, the piece, the move; the user still has to play it', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  expect((await page.locator('#rv-hint').boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '#rv-hint');
  // 1: the position after the original move with the opponent's best reply (g8-f6) as an arrow
  expect(await arrowsOf(page)).toEqual(['g8f6']);
  expect(await placement(page)).toBe(placementOf(P5));
  await expect(page.locator('#rv-status')).toContainText('what did Bc4 allow');
  await expect(page.locator('#rv-return')).toBeVisible();
  // 2: back to the position to play, the from-square of the best move highlighted
  await tap(page, '#rv-hint');
  expect(await arrowsOf(page)).toEqual([]);
  expect(await hintSquares(page)).toEqual(['d2']);
  expect(await placement(page)).toBe(placementOf(P4));
  // 3: the best move as an arrow
  await tap(page, '#rv-hint');
  expect(await arrowsOf(page)).toEqual(['d2d4']);
  expect((await rstate(page)).fix.hintStep).toBe(3);
  expect((await rstate(page)).fix.solved).toBe(false); // nothing was played for him
  expect(await placement(page)).toBe(placementOf(P4));
  await tap(page, '#rv-hint'); // a 4th press changes nothing
  expect(await arrowsOf(page)).toEqual(['d2d4']);
  await mv(page, 'd2d4');
  await expect(page.locator('#rv-status')).toHaveText('Good move! Now win the game from here!');
});

test('F3 "Back to my move" leaves the position peek without using another hint step', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  await tap(page, '#rv-hint');
  await tap(page, '#rv-return');
  expect(await placement(page)).toBe(placementOf(P4));
  expect((await rstate(page)).fix.hintStep).toBe(1);
  await mv(page, 'f1b5');
  await expect(page.locator('#rv-status')).toContainText('Good move!');
});

test('F2/F4 a good move (not even an inaccuracy) starts a practice game from the position after it, same level and colour', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  await mv(page, 'f1b5'); // judged by the analyser: as good as the best move
  await expect(page.locator('#rv-status')).toHaveText('Good move! Now win the game from here!');
  await screenIs(page, 'practice', 10000);
  const g = await gstate(page);
  expect(g.startFen).toBe(AFTER_BB5);
  expect(g.session).toEqual({ mode: 'bot', userColor: 'w', level: 2 });
  await expect(page.locator('#practice-label')).toHaveText('Practice vs Archer — from your mistake in move 3');
  await expect(page.locator('#opponent')).toContainText('Practice vs Archer');
  await expect(page.locator('#moves')).not.toContainText('Bb5'); // the move list starts at that position
  // bot to move at the start: it answers by itself
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBe(1);
  const list = await storedList(page);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ startFen: AFTER_BB5, level: 2, color: 'w', mistakeSan: 'Bc4', status: 'unfinished', sourceGameDate: '2026-12-01' });
  expect(list[0].id).toBeTruthy();
});

test('F4 "Start now" does not wait for the pause', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  await mv(page, 'd2d4'); // the engine's own best move: accepted without a second analysis
  await expect(page.locator('#rv-start')).toBeVisible();
  await tap(page, '#rv-start');
  await screenIs(page, 'practice', 3000);
});

test('F1/F4 a Black user: the fix board is seen from Black\'s side and the practice keeps Black', async ({ open }) => {
  const P3 = fensOf(START, G3.moves)[3]; // before Black's blunder Nc6
  const good = fenAfter(P3, ['g8f6']);
  const page = await open({ game: gameRecord(G3), toy: { overrides: { ...G3_TABLE, [key(good)]: { cp: 5, best: 'f3e5' } } } });
  await toFix(page);
  expect(await page.evaluate(() => window.schachpfad.board.getOrientation())).toBe('black');
  await expect(page.locator('#rv-status')).toHaveText('You played Nc6 here (blunder). Find a better move.');
  await mv(page, 'g8f6');
  await screenIs(page, 'practice', 10000);
  const g = await gstate(page);
  expect(g.session).toEqual({ mode: 'bot', userColor: 'b', level: 1 });
  await expect(page.locator('#practice-label')).toHaveText('Practice vs Squire — from your mistake in move 2');
});

test('F2 a good move cannot be undone away: Back from the fix step returns to the review', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  await expect(page.locator('#rv-back')).toHaveAttribute('aria-label', 'Back to the review');
  await tap(page, '#rv-back');
  await screenIs(page, 'review');
});

// ---------------------------------------------------------------- G1-G5 practice game
const practiceOpen = (extra = {}) => ({ game: practiceGame(extra.game), list: [entry('pA')], toy: { overrides: { [key(PFEN)]: { cp: 500, best: 'd1d8' }, [key(AFTER_QC1)]: { cp: -250, best: 'd8d1' } } }, ...extra.open });

test('G1 a saved practice resumes: labelled, the bot plays like in a normal game', async ({ open }) => {
  const page = await open(practiceOpen());
  expect((await rstate(page)).screen).toBe('practice');
  await expect(page.locator('#practice-label')).toHaveText('Practice vs Squire — from your mistake in move 1');
  await expect(page.locator('#rv-hint')).toBeVisible();
  await expect(page.locator('#rv-quit')).toBeVisible();
  expect(await placement(page)).toBe(placementOf(PFEN));
});

test('G2 a blunder pauses the game: the bot waits, "Take back" returns to the position, "Play on" lets the bot reply', async ({ open }) => {
  const page = await open(practiceOpen());
  await mv(page, 'g1h1');
  await expect(page.locator('#mistake-card')).toBeVisible();
  await expect(page.locator('#mc-title')).toHaveText('That\'s a blunder (??)');
  expect((await rstate(page)).practice.check).toBe('card');
  for (const b of ['#mc-takeback', '#mc-playon']) expect((await page.locator(b).boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await sleep(page, 1500); // the bot must NOT move while the card is up
  let g = await gstate(page);
  expect(g.history).toEqual(['g1h1']);
  expect(g.thinking).toBe(false);
  await expect(page.locator('#mistake-card')).toHaveCount(1);
  // take back
  await tap(page, '#mc-takeback');
  await expect(page.locator('#mistake-card')).toBeHidden();
  g = await gstate(page);
  expect(g.fen).toBe(PFEN);
  expect(g.history).toEqual([]);
  await sleep(page, 1000);
  expect((await gstate(page)).history).toEqual([]); // still my move, no stray bot move
  // again, then play on
  await mv(page, 'g1h1');
  await expect(page.locator('#mistake-card')).toBeVisible();
  await tap(page, '#mc-playon');
  await expect(page.locator('#mistake-card')).toBeHidden();
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBe(2);
  await expect(page.locator('#moves .ply').first()).toHaveText('Kh1??');
  expect((await rstate(page)).practice.marks).toEqual({ 1: 'blunder' });
});

test('G2 a mistake (?) uses its own wording; inaccuracies only mark the move list and never pause the game', async ({ open }) => {
  // Qc1: White's chance drops by about 15 points = an inaccuracy (see the override table)
  const page = await open(practiceOpen());
  await mv(page, 'd1c1');
  await expect(page.locator('#mistake-card')).toBeHidden();
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBe(2);
  await expect(page.locator('#moves .ply').first()).toHaveText('Qc1?!');
  expect((await rstate(page)).practice.marks[1]).toBe('inaccuracy');
});

test('G2 a "mistake" (20-30 points) shows "That\'s a mistake (?)"', async ({ open }) => {
  const pMistake = fenAfter(PFEN, ['a2a3']);
  // White's chance drops from 86 % to about 63 %: a mistake, not a blunder
  const page = await open(practiceOpen({ open: { toy: { overrides: { [key(PFEN)]: { cp: 500, best: 'd1d8' }, [key(pMistake)]: { cp: -140, best: 'd8d1' } } } } }));
  await mv(page, 'a2a3');
  await expect(page.locator('#mc-title')).toHaveText('That\'s a mistake (?)');
});

test('G2 Review Focus 2: undo while the check runs - no stray bot move, no card afterwards', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => window.__an.hold());
  await mv(page, 'g1h1');
  await expect.poll(async () => (await rstate(page)).practice.check).toBe('running');
  await expect(page.locator('#status-text')).toHaveText(/Checking your move/);
  await tap(page, '#btn-undo');
  expect((await gstate(page)).fen).toBe(PFEN);
  await page.evaluate(() => window.__an.release());
  await sleep(page, 1500);
  const g = await gstate(page);
  expect(g.history).toEqual([]);
  expect(g.thinking).toBe(false);
  await expect(page.locator('#mistake-card')).toBeHidden();
  expect((await rstate(page)).practice.check).toBeNull();
  // and the next move is judged normally (exactly one card)
  await mv(page, 'g1h1');
  await expect(page.locator('#mistake-card')).toBeVisible();
  await expect(page.locator('#mistake-card')).toHaveCount(1);
});

test('G2 Review Focus 2: undo, then a different move, while the first check is still running', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => window.__an.hold());
  await mv(page, 'g1h1');
  await expect.poll(async () => (await rstate(page)).practice.check).toBe('running');
  await tap(page, '#btn-undo');
  await mv(page, 'd1d8'); // Qxd8+ : a good move (check running again)
  await page.evaluate(() => window.__an.release());
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
  await sleep(page, 800);
  await expect(page.locator('#mistake-card')).toBeHidden(); // the stale Kh1 verdict never shows
  expect((await gstate(page)).history[0]).toBe('d1d8');
});

test('G2 Review Focus 2: switching to Puzzles during the check, then back - one card, bot has not moved', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => window.__an.hold());
  await mv(page, 'g1h1');
  await expect.poll(async () => (await rstate(page)).practice.check).toBe('running');
  await page.locator('#mode-puzzles').click();
  await expect(page.locator('#puzzle-panel')).toBeVisible();
  expect((await rstate(page)).practice.check).toBeNull();
  await page.evaluate(() => window.__an.release());
  await sleep(page, 1200);
  expect((await gstate(page)).history).toEqual(['g1h1']); // nothing moved while away
  await page.locator('#mode-play').click();
  await expect(page.locator('#mistake-card')).toBeVisible(); // resumed: the check ran again
  await expect(page.locator('#mistake-card')).toHaveCount(1);
  await sleep(page, 1200);
  expect((await gstate(page)).history).toEqual(['g1h1']);
  expect((await gstate(page)).thinking).toBe(false);
});

test('G2 Review Focus 2: reload while the mistake card shows - the card comes back, the bot waits', async ({ open }) => {
  const page = await open(practiceOpen());
  await mv(page, 'g1h1');
  await expect(page.locator('#mistake-card')).toBeVisible();
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
  // the real engine judges the position now (no analyser installed after a reload): Kh1?? hangs the queen
  await expect(page.locator('#mistake-card')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('#mistake-card')).toHaveCount(1);
  await sleep(page, 1500);
  expect((await gstate(page)).history).toEqual(['g1h1']);
  expect((await gstate(page)).thinking).toBe(false);
});

test('G2 resigning while the check runs ends the practice without a late card', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => window.__an.hold());
  await mv(page, 'g1h1');
  await expect.poll(async () => (await rstate(page)).practice.check).toBe('running');
  await tap(page, '#btn-resign');
  await tap(page, '#confirm-yes');
  await expect(page.locator('#result')).toBeVisible();
  await page.evaluate(() => window.__an.release());
  await sleep(page, 800);
  await expect(page.locator('#mistake-card')).toBeHidden();
  expect((await rstate(page)).practice.check).toBeNull();
});

test('G2 an analyser error never leaves the game stuck: the move is accepted and the bot replies', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => { window.__an.fail = true; });
  await mv(page, 'd1d8');
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
});

test('G3 hint in a practice game: the opponent\'s threat, the piece, the move', async ({ open }) => {
  const page = await open(practiceOpen());
  await tap(page, '#rv-hint');
  await expect.poll(() => arrowsOf(page)).toEqual(['d8d1']); // Black threatens Rxd1+
  await expect(page.locator('#status-text')).toContainText('opponent');
  await tap(page, '#rv-hint');
  expect(await arrowsOf(page)).toEqual([]);
  expect(await hintSquares(page)).toEqual(['d1']);
  await tap(page, '#rv-hint');
  expect(await arrowsOf(page)).toEqual(['d1d8']);
  expect(await placement(page)).toBe(placementOf(PFEN)); // never played for him
  await mv(page, 'd1d8'); // the hint clears with the move
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
  expect(await arrowsOf(page)).toEqual([]);
});

test('G3 hint skips the "threat" step when there is none to show (in check)', async ({ open }) => {
  // White is in check from Re1+ ... the opponent cannot "move again" in a flipped position, so the first step is the piece
  const fenInCheck = '4r1k1/8/8/8/8/8/PPP5/4K3 w - - 0 1';
  const page = await open(practiceOpen({ game: { fen: fenInCheck, id: 'pA' }, open: { list: [entry('pA', { startFen: fenInCheck })] } }));
  await tap(page, '#rv-hint');
  await expect.poll(async () => (await rstate(page)).practice.hintStep).toBe(1);
  expect(await arrowsOf(page)).toEqual([]);
  expect((await hintSquares(page)).length).toBe(1);
  await tap(page, '#rv-hint');
  expect((await arrowsOf(page)).length).toBe(1);
});

test('G4 checkmating the bot: "You won from your mistake!", the practice leaves the unfinished list, also after a reload', async ({ open }) => {
  const page = await open({ game: practiceGame({ fen: WINFEN }), list: [entry('pA', { startFen: WINFEN })], toy: { flat: true } });
  await mv(page, 'd1d8');
  await expect(page.locator('#result-title')).toHaveText('You won from your mistake!');
  expect(await storedList(page)).toEqual([]);
  expect((await rstate(page)).practice.outcome).toBe('won');
  await expect(page.locator('#result-retry')).toBeHidden();
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#result-title')).toHaveText('You won from your mistake!');
  expect(await storedList(page)).toEqual([]);
  await expect(page.locator('#btn-practice-list')).toBeHidden();
});

test('G4 resigning counts as a loss: "Try again from the mistake" restarts at the start position, "Quit" keeps it unfinished', async ({ open }) => {
  const page = await open(practiceOpen());
  await mv(page, 'd1d8');
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
  await tap(page, '#btn-resign');
  await tap(page, '#confirm-yes');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-retry')).toBeVisible();
  await expect(page.locator('#result-quit')).toBeVisible();
  await expect(page.locator('#btn-review')).toBeVisible();
  expect((await page.locator('#result-retry').boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  expect((await rstate(page)).practice.outcome).toBe('lost');
  await tap(page, '#result-retry');
  await expect(page.locator('#result')).toBeHidden();
  const g = await gstate(page);
  expect(g.startFen).toBe(PFEN);
  expect(g.fen).toBe(PFEN);
  expect((await rstate(page)).practice.outcome).toBeNull();
  expect(await storedList(page)).toHaveLength(1);
  // lose again and quit
  await tap(page, '#btn-resign');
  await tap(page, '#confirm-yes');
  await tap(page, '#result-quit');
  await expect(page.locator('#setup')).toBeVisible();
  expect(await storedList(page)).toHaveLength(1);
});

test('G5 quit -> unfinished list -> resume after a reload -> remove (rows >= 44 px)', async ({ open }) => {
  const page = await open(practiceOpen());
  await tap(page, '#rv-quit');
  await expect(page.locator('#setup')).toBeVisible();
  await page.locator('#setup-cancel').click();
  await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)');
  expect((await rstate(page)).screen).toBe('none');
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
  await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)');
  expect((await page.locator('#btn-practice-list').boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '#btn-practice-list');
  await expect(page.locator('#practice-sheet')).toBeVisible();
  const row = page.locator('.pr-row');
  await expect(row).toHaveCount(1);
  for (const b of ['.pr-resume', '.pr-remove']) expect((await page.locator(b).boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  expect((await row.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '.pr-resume');
  await expect(page.locator('#practice-sheet')).toBeHidden();
  await screenIs(page, 'practice');
  expect((await gstate(page)).fen).toBe(PFEN);
  await expect(page.locator('#practice-label')).toContainText('Practice vs Squire');
  // the resumed game survives another reload
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await screenIs(page, 'practice');
  // quit and remove
  await tap(page, '#rv-quit');
  await page.locator('#setup-cancel').click();
  await tap(page, '#btn-practice-list');
  await tap(page, '.pr-remove');
  await expect(page.locator('.pr-row')).toHaveCount(0);
  await expect(page.locator('#practice-empty')).toBeVisible();
  await tap(page, '#practice-close');
  await expect(page.locator('#btn-practice-list')).toBeHidden();
  expect(await storedList(page)).toEqual([]);
});

test('G5 resuming restores the moves played so far and keeps the unchecked last move honest', async ({ open }) => {
  // the saved practice ends with the user's move g1h1 (bot to move): resuming checks it again before the bot answers
  const list = [entry('pA', { moves: ['g1h1'] })];
  const page = await open({ list, toy: { overrides: {} } });
  await page.evaluate(() => { window.schachpfad.startGame({ mode: 'human' }); });
  await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (1)');
  await tap(page, '#btn-practice-list');
  await tap(page, '.pr-resume');
  await screenIs(page, 'practice');
  await expect(page.locator('#mistake-card')).toBeVisible();
  expect((await gstate(page)).history).toEqual(['g1h1']);
});

test('G5 Review Focus 5: corrupt or old-shape storage gives an empty list and no crash', async ({ open }) => {
  for (const bad of ['{"nope"', '"just a string"', '{"a":1}', JSON.stringify([{ id: 1 }, null, 7, { id: 'x', startFen: 'nonsense', level: 2, color: 'w', moves: [] }, entry('ok', { moves: ['a2a9'] })])]) {
    const page = await open({ list: bad });
    await expect(page.locator('#btn-practice-list')).toBeHidden();
    await tap(page, '#btn-new');
    await expect(page.locator('#setup')).toBeVisible();
    await page.locator('#setup-cancel').click();
    await page.context().clearCookies();
    await page.evaluate(() => localStorage.clear());
  }
});

test('G5 Review Focus 5: the 6th unfinished practice drops the oldest (cap 5, newest first)', async ({ open }) => {
  const list = ['e', 'd', 'c', 'b', 'a'].map((id) => entry(id));
  const page = await open({ ...fixOpts(), list });
  await toPractice(page);
  const after = await storedList(page);
  expect(after).toHaveLength(5);
  expect(after[0].startFen).toBe(AFTER_BB5);
  expect(after.map((e) => e.id).slice(1)).toEqual(['e', 'd', 'c', 'b']); // 'a' (the oldest) is gone
  await expect(page.locator('#btn-practice-list')).toHaveText('Unfinished practice (5)');
});

test('X2 a New game while practising asks nothing and keeps the practice as unfinished', async ({ open }) => {
  const page = await open(practiceOpen());
  await tap(page, '#btn-new');
  await expect(page.locator('#setup')).toBeVisible();
  await page.locator('#setup input[name="opponent"][value="human"] + span').click();
  await page.locator('#setup-start').click();
  await expect(page.locator('#setup')).toBeHidden();
  expect((await rstate(page)).screen).toBe('none');
  expect(await storedList(page)).toHaveLength(1);
  await expect(page.locator('#btn-practice-list')).toBeVisible();
  await expect(page.locator('#practice-bar')).toBeHidden();
});

test('G1 undo in a practice game takes back the move pair and never past the start position', async ({ open }) => {
  const page = await open(practiceOpen());
  await mv(page, 'd1d8');
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBe(2);
  await tap(page, '#btn-undo');
  expect((await gstate(page)).fen).toBe(PFEN);
  await expect(page.locator('#btn-undo')).toBeDisabled();
});

// ---------------------------------------------------------------- X1 mode switch
test('X1 switching to Puzzles during the analysis cancels it; back in Play the result card is there and the analysis can be started again', async ({ open }) => {
  const page = await open({ game: gameRecord(G2), toy: { overrides: G2_TABLE } });
  await page.evaluate(() => window.__an.hold());
  await tap(page, '#btn-review');
  await screenIs(page, 'analysing');
  await page.locator('#mode-puzzles').click();
  await expect(page.locator('#puzzle-panel')).toBeVisible();
  expect((await rstate(page)).screen).toBe('none');
  const n = await calls(page);
  await page.evaluate(() => window.__an.release());
  await sleep(page, 600);
  expect(await calls(page)).toBe(n); // the cancelled analysis asked for nothing more
  await page.locator('#mode-play').click();
  await expect(page.locator('#result')).toBeVisible();
  expect((await rstate(page)).screen).toBe('none');
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
});

test('X1 the review and the fix step keep their state across a trip to Puzzles', async ({ open }) => {
  const page = await open(fixOpts());
  await toReview(page);
  await tap(page, '.rv-ply[data-ply="3"]');
  await page.locator('#mode-puzzles').click();
  await expect(page.locator('#puzzle-panel')).toBeVisible();
  await page.locator('#mode-play').click();
  await expect(page.locator('#rv-panel')).toBeVisible();
  expect((await rstate(page)).review.index).toBe(3);
  expect(await placement(page)).toBe(placementOf(G2_FENS[3]));
  await tap(page, '#rv-fix');
  await tap(page, '#rv-hint');
  await page.locator('#mode-puzzles').click();
  await page.locator('#mode-play').click();
  expect((await rstate(page)).screen).toBe('fix');
  expect((await rstate(page)).fix.hintStep).toBe(1);
  expect(await arrowsOf(page)).toEqual(['g8f6']);
});

test('X1 a fix try that is being judged when leaving Play is taken back cleanly', async ({ open }) => {
  const page = await open(fixOpts());
  await toFix(page);
  await page.evaluate(() => window.__an.hold());
  await mv(page, 'f1b5');
  await expect.poll(async () => (await rstate(page)).fix.busy).toBe(true);
  await page.locator('#mode-puzzles').click();
  await page.evaluate(() => window.__an.release());
  await page.locator('#mode-play').click();
  await sleep(page, 400);
  expect(await placement(page)).toBe(placementOf(P4));
  expect((await rstate(page)).fix.busy).toBe(false);
  await mv(page, 'f1b5');
  await expect(page.locator('#rv-status')).toContainText('Good move!');
});

// ---------------------------------------------------------------- real engine, end to end
test('T2 real engine: a scripted game where the user hangs the queen is found as the first mistake', async ({ open }) => {
  test.setTimeout(120000);
  const moves = ['e2e4', 'e7e5', 'd1h5', 'b8c6', 'h5f7', 'e8f7']; // 3.Qxf7+?? Kxf7 loses the queen for a pawn
  const page = await open({ game: gameRecord({ moves, color: 'w', level: 3, resigned: 'w' }) });
  await page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 40000 });
  await expect(page.locator('#btn-review')).toBeEnabled();
  await tap(page, '#btn-review');
  await screenIs(page, 'analysing');
  await expect(page.locator('#rv-progress')).toHaveText(/Analysing move \d+ of 6/);
  await screenIs(page, 'review', 60000);
  const st = (await rstate(page)).review;
  expect(st.first).toMatchObject({ ply: 5, san: 'Qxf7+', label: 'blunder' });
  await expect(page.locator('#rv-fix')).toBeVisible();
  // the engine's better move is shown as an arrow and in the status
  const better = await arrowsOf(page);
  expect(better.length).toBe(1);
  await expect(page.locator('#rv-status')).toContainText('Better:');
  // and it can be fixed: the engine's own better move is accepted
  await tap(page, '#rv-fix');
  await screenIs(page, 'fix');
  await mv(page, better[0]);
  await expect(page.locator('#rv-status')).toContainText('Good move!', { timeout: 15000 });
});

// ---------------------------------------------------------------- layout, colours, screenshots
async function layout(page, label, sels) {
  const m = await page.evaluate((sels) => {
    const r = (sel) => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { s: sel, x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom, vis: !!(b.width || b.height) }; };
    return { vw: window.innerWidth, vh: window.innerHeight, scrollW: document.documentElement.scrollWidth, board: r('.board-wrap'), targets: sels.map(r) };
  }, sels);
  expect(m.scrollW, `${label}: no horizontal scroll`).toBeLessThanOrEqual(m.vw);
  expect(m.board.w).toBeGreaterThan(200);
  for (const t of m.targets) {
    expect(t, `${label}: ${t} exists`).not.toBeNull();
    expect(t.h, `${label}: ${t.s} height`).toBeGreaterThanOrEqual(43.5);
    expect(t.w, `${label}: ${t.s} width`).toBeGreaterThanOrEqual(43.5);
    expect(t.r, `${label}: ${t.s} inside viewport`).toBeLessThanOrEqual(m.vw + 0.5);
  }
  return m;
}

const SIZES = [['phone-portrait', { width: 360, height: 740 }], ['phone-landscape', { width: 740, height: 360 }], ['desktop', { width: 1280, height: 800 }]];
for (const [name, size] of SIZES) {
  for (const theme of ['light', 'dark']) {
    test(`X3 layout ${name} ${theme}: review, fix, mistake card and the lists fit with 44 px targets and readable labels`, async ({ open }) => {
      const page = await open({ ...fixOpts(), list: [entry('x1'), entry('x2')] });
      await page.setViewportSize(size);
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await toReview(page);
      const m = await layout(page, `${name}/${theme}/review`, ['#rv-prev', '#rv-next', '#rv-fix', '#rv-back', '.rv-ply[data-ply="5"]']);
      const fix = m.targets.find((t) => t.s === '#rv-fix');
      expect(fix.b, `${name}: the primary button is on screen without scrolling`).toBeLessThanOrEqual(m.vh + 0.5);
      // label colours are readable on the row background (>= 4.5:1)
      const ratios = await page.evaluate(() => {
        const parse = (c) => c.match(/[\d.]+/g).slice(0, 4).map(Number);
        const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const bgOf = (e) => { for (let n = e; n; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor); if (c[3] === undefined || c[3] > 0.5) return c.slice(0, 3); } return [255, 255, 255]; };
        return ['.rv-ply[data-ply="3"]', '.rv-ply[data-ply="5"]', '.rv-ply[data-ply="7"]', '.rv-ply[data-ply="6"]', '#rv-counts', '#rv-status', '#rv-fix', '#rv-back'].map((s) => {
          const e = document.querySelector(s);
          const a = lum(parse(getComputedStyle(e).color).slice(0, 3)); const b = lum(bgOf(e));
          return { s, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
        });
      });
      for (const r of ratios) expect(r.ratio, `${name}/${theme}: ${r.s} contrast`).toBeGreaterThanOrEqual(4.5);
      // fix step with a hint
      await tap(page, '#rv-fix');
      await screenIs(page, 'fix');
      await tap(page, '#rv-hint');
      await tap(page, '#rv-hint');
      await layout(page, `${name}/${theme}/fix`, ['#rv-hint', '#rv-back']);
      // practice + mistake card
      await mv(page, 'f1b5');
      await screenIs(page, 'practice', 10000);
      await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
      await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBe(1);
      await layout(page, `${name}/${theme}/practice`, ['#rv-hint', '#rv-quit', '#btn-practice-list']);
    });
  }
}

test('X3 layout: the mistake card and the unfinished sheet fit on a phone and sideways', async ({ open }) => {
  for (const size of [{ width: 360, height: 740 }, { width: 740, height: 360 }]) {
    const page = await open({ ...practiceOpen(), list: [entry('pA'), entry('x2'), entry('x3'), entry('x4'), entry('x5')] });
    await page.setViewportSize(size);
    await mv(page, 'g1h1');
    await expect(page.locator('#mistake-card')).toBeVisible();
    const m = await layout(page, `card ${size.width}`, ['#mc-takeback', '#mc-playon']);
    const take = m.targets.find((t) => t.s === '#mc-takeback');
    expect(take.b, 'Take back is visible without scrolling').toBeLessThanOrEqual(m.vh + 0.5);
    await tap(page, '#mc-takeback');
    await tap(page, '#btn-practice-list');
    await expect(page.locator('#practice-sheet')).toBeVisible();
    await layout(page, `sheet ${size.width}`, ['.pr-resume', '#practice-close']);
    const sheetBox = await page.locator('#practice-sheet .sheet').boundingBox();
    expect(sheetBox.y + sheetBox.height).toBeLessThanOrEqual(size.height + 1);
    await tap(page, '#practice-close');
    await page.context().clearCookies();
    await page.evaluate(() => localStorage.clear());
  }
});

for (const theme of ['light', 'dark']) {
  const shotter = (page, info, name, fullPage = false) => page.screenshot({ path: path.join(SHOTS, `m4-${info.project.name}-${theme}-${name}.png`), fullPage });
  const landscape = async (page, info, name) => {
    if (info.project.name !== 'phone') return;
    const size = page.viewportSize();
    await page.setViewportSize({ width: 740, height: 360 });
    await sleep(page, 250);
    await page.screenshot({ path: path.join(SHOTS, `m4-landscape-${theme}-${name}.png`) });
    await page.setViewportSize(size);
    await sleep(page, 150);
  };

  test(`T3 screenshots ${theme}: review screen and fix step with a hint`, async ({ open }, info) => {
    fs.mkdirSync(SHOTS, { recursive: true });
    const page = await open({ ...fixOpts(), list: [entry('x1')] });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await toReview(page);
    await sleep(page, 250);
    await shotter(page, info, 'review', info.project.name === 'phone'); // the whole page: on a phone the move list is below the fold
    await landscape(page, info, 'review');
    await tap(page, '#rv-fix');
    await screenIs(page, 'fix');
    await tap(page, '#rv-hint');
    await tap(page, '#rv-hint');
    await tap(page, '#rv-hint');
    await sleep(page, 250);
    await shotter(page, info, 'fix-hint');
    await landscape(page, info, 'fix-hint');
  });

  test(`T3 screenshots ${theme}: mistake card`, async ({ open }, info) => {
    fs.mkdirSync(SHOTS, { recursive: true });
    const page = await open(practiceOpen());
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await mv(page, 'g1h1');
    await expect(page.locator('#mistake-card')).toBeVisible();
    await sleep(page, 250);
    await shotter(page, info, 'mistake-card');
    await landscape(page, info, 'mistake-card');
  });
}

// ---------------------------------------------------------------- QA defects D1-D3 and the check timeout
test('D1 V1: after "View board" the panel Review button is there at once (engine already ready)', async ({ open }) => {
  const page = await open({ game: gameRecord({ ...G4, resigned: 'w' }), toy: { overrides: G4_TABLE } });
  await page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 40000 });
  await expect(page.locator('#btn-review')).toBeEnabled();
  await tap(page, '#result-close');
  await expect(page.locator('#btn-review-panel')).toBeVisible();
  await expect(page.locator('#btn-review-panel')).toBeEnabled();
});

test('D2 G5: blunder, Play on, Quit while the bot thinks, Resume - no second card for the move already decided', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => window.schachpfad.setBotDelayScale(30)); // the bot stays "thinking" long enough
  await mv(page, 'g1h1');
  await expect(page.locator('#mistake-card')).toBeVisible();
  await tap(page, '#mc-playon');
  await expect(page.locator('#mistake-card')).toBeHidden();
  await tap(page, '#rv-quit');
  await page.locator('#setup-cancel').click();
  const saved = await storedList(page);
  expect(saved[0].moves).toEqual(['g1h1']);
  expect(Object.keys(saved[0]).sort()).toEqual(['color', 'id', 'level', 'mistakeSan', 'moves', 'sourceGameDate', 'startFen', 'status']);
  await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
  await tap(page, '#btn-practice-list');
  await tap(page, '.pr-resume');
  await screenIs(page, 'practice');
  await sleep(page, 1500);
  await expect(page.locator('#mistake-card')).toBeHidden();
  expect((await rstate(page)).practice.check).toBeNull();
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBe(2); // the bot answers
});

test('D3 marks from storage with inherited names ("constructor", "toString") are ignored', async ({ open }) => {
  const rec = gameRecord({ fen: PFEN, startFen: PFEN, moves: ['g1h1'], level: 1, resigned: null, practice: { id: 'pA', mistakeSan: 'Bc4', cleared: 1, marks: { 1: 'constructor', 2: 'toString' }, outcome: null } });
  const page = await open({ game: rec, list: [entry('pA', { moves: ['g1h1'], cleared: 1 })], toy: { flat: true } });
  expect((await rstate(page)).practice.marks).toEqual({});
  await expect(page.locator('#moves .ply').first()).toHaveText('Kh1');
});

test('G2 a mistake check that never answers is given up after a while: the bot replies', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => { window.schachpfad.review.setCheckTimeout(1500); window.__an.hold(); });
  await mv(page, 'g1h1');
  await expect.poll(async () => (await rstate(page)).practice.check).toBe('running');
  await expect.poll(async () => (await gstate(page)).history.length, { timeout: 15000 }).toBe(2);
  await expect(page.locator('#mistake-card')).toBeHidden();
});
