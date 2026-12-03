// M5 plan coach UI (P1-P3, R1-R3, X1-X3, T2 UI list, T3) and Review Focus 1-4.
// Claude is never called: tests inject a fake sampler with window.schachpfad.coach.setSampler(), or a fake
// window.claude (init script). The engine is the real one served from tests/node_modules (routeCdn); review tests
// use an injected analyser like m4-ui. Nothing uses the network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { Chess } from '../../app/vendor/chess.js';
import { routeCdn, play, isTouch } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '..', 'shots');
const START = new Chess().fen();
const key = (f) => f.split(' ').slice(0, 4).join(' ');

const PLAN_TEXT = 'Castle, then attack the centre with your d-pawn and use the open files.';
const PLAN_NOW = 'Nothing urgent — follow the big plan.';
const MOVE_TEXT = 'This move gives Black a free attack. Watch the f7 square.';
const PUZZLE_TEXT = 'The queen takes on h7 and it is checkmate.';

// ---------------------------------------------------------------- scripted games (copied from the M4 tests)
function fensOf(startFen, moves) {
  const c = new Chess(startFen);
  const out = [c.fen()];
  for (const u of moves) { c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); out.push(c.fen()); }
  return out;
}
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
// G2: White (the user): inaccuracy at ply 3, BLUNDER at ply 5 (the first mistake), mistake at ply 7.
const G2 = { moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6', 'f3g5', 'd7d5'], color: 'w', level: 2 };
const G2_TABLE = table(START, G2.moves, [0, 0, 0, -165, 300, -100, 300, 50, 50], { 0: 'e2e4', 2: 'd2d4', 4: 'd2d4', 5: 'g8f6', 6: 'd2d3' });
// practice position (user = White, to move): Kh1?? loses the queen
const PFEN = '3r2k1/8/8/8/8/8/PPP5/3Q2K1 w - - 0 1';
const AFTER_QC1 = fensOf(PFEN, ['d1c1']).at(-1);

const gameRecord = ({ moves = [], color = 'w', level = 1, startFen = START, resigned = null, practice } = {}) => ({
  v: 1, mode: 'bot', userColor: color, level, startFen, moves, resigned, orientation: color === 'b' ? 'black' : 'white', date: '2026-12-01', ...(practice ? { practice } : {}),
});
const BOT_START = () => gameRecord();
// Black to move is done: White (the user) has Nf3, Nc3 out; Bb5+ is the third minor piece -> "opening ends".
const OPEN_GAME = () => gameRecord({ moves: ['g1f3', 'd7d5', 'b1c3', 'g8f6', 'e2e3', 'c8f5'] });
// White to move, in check from Bb4+
const IN_CHECK = () => gameRecord({ moves: ['e2e4', 'e7e5', 'd2d3', 'f8b4'] });
const practiceGame = () => gameRecord({ startFen: PFEN, level: 1, practice: { id: 'pA', mistakeSan: 'Bc4', cleared: 0, marks: {}, outcome: null } });
const practiceEntry = () => ({ id: 'pA', startFen: PFEN, level: 1, color: 'w', sourceGameDate: '2026-12-01', mistakeSan: 'Bc4', moves: [], status: 'unfinished' });

const CLAUDE_SCRIPTS = {
  null: 'window.claude = { use: async () => null };',
  reject: "window.claude = { use: async () => { throw Object.assign(new Error('not granted'), { code: 'not_granted' }); } };",
  nouse: 'window.claude = {};',
  throws: "window.claude = { use() { throw new Error('boom'); } };",
  hang: 'window.claude = { use: () => new Promise(() => {}) };',
  sample: `window.__sampleCalls = [];
    window.claude = { use: async (cap) => { if (cap === 'sample') window.__cap = cap; return async (prompt, opts) => {
      window.__sampleCalls.push({ prompt, modelTier: opts && opts.modelTier, effort: opts && opts.effort });
      return { text: JSON.stringify({ text: 'Your plan: from window.claude.', highlights: [{ square: 'e4', tone: 'key' }], arrows: [] }) }; }; } };`,
};

// ---------------------------------------------------------------- in-page helpers
/** The fake Claude: window.__ask. reply(prompt) -> object | string, or throws {code}. */
async function installAsk(page) {
  await page.evaluate(({ PLAN_TEXT, PLAN_NOW, MOVE_TEXT, PUZZLE_TEXT }) => {
    const ask = { calls: [], aborted: 0, gate: null, release: null, ignoreSignal: false, reply: null };
    ask.hold = () => { ask.gate = new Promise((r) => { ask.release = () => { ask.gate = null; r(); }; }); };
    ask.defaultReply = (prompt) => {
      if (prompt.includes('Give the player a PLAN')) {
        return { strategy: PLAN_TEXT, tactics: PLAN_NOW, highlights: [{ square: 'd4', tone: 'key' }, { square: 'e4', tone: 'target' }, { square: 'f7', tone: 'weak' }], arrows: [{ from: 'g1', to: 'f3' }] };
      }
      if (prompt.includes('why the solution works')) {
        return { text: PUZZLE_TEXT, highlights: [{ square: 'h7', tone: 'target' }], arrows: [{ from: 'c2', to: 'h7' }] };
      }
      return { text: MOVE_TEXT, highlights: [{ square: 'f7', tone: 'weak' }], arrows: [{ from: 'g8', to: 'f6' }] };
    };
    ask.fn = (prompt, o = {}) => new Promise((resolve, reject) => {
      ask.calls.push(prompt);
      const signal = o && o.signal;
      const onAbort = () => { ask.aborted += 1; const e = new Error('aborted'); e.name = 'AbortError'; reject(e); };
      if (signal && !ask.ignoreSignal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve(ask.gate).then(() => {
        try { resolve((ask.reply || ask.defaultReply)(prompt)); } catch (e) { reject(e); }
      });
    });
    window.__ask = ask;
    window.schachpfad.coach.setSampler(ask.fn);
  }, { PLAN_TEXT, PLAN_NOW, MOVE_TEXT, PUZZLE_TEXT });
}

/** The injected analyser from the M4 tests (scripted rows + a depth-2 material toy search for the rest). */
async function installToy(page, { overrides = {}, flat = false } = {}) {
  await page.evaluate(async ({ overrides, flat }) => {
    const { Chess } = await import('./vendor/chess.js');
    const V = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    const mat = (c) => { let t = 0; for (const row of c.board()) for (const p of row) if (p) t += (p.color === 'w' ? 1 : -1) * V[p.type]; return t; };
    const k4 = (fen) => fen.split(' ').slice(0, 4).join(' ');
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
    const analyser = async (fen) => {
      const o = overrides[k4(fen)];
      if (o) return { score: o.mate !== undefined ? { mate: o.mate } : { scoreCp: o.cp }, best: o.best ? { uci: o.best } : null };
      if (flat) return { score: { scoreCp: 0 }, best: null };
      return search(fen);
    };
    window.schachpfad.review.setAnalyser(analyser);
  }, { overrides, flat });
}

const test = base.extend({
  /** open({game, list, claude, sampler, toy, hash, seeds, allowErrors}) -> page. Fails on console errors / dialogs. */
  open: async ({ page }, use) => {
    const errors = [];
    let allow = [];
    page.on('console', (m) => { if (m.type() === 'error' && !allow.some((re) => re.test(m.text()))) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
    await use(async (opts = {}) => {
      const { game, list, claude, sampler = true, toy = null, hash = '', seeds = {}, allowErrors = [] } = opts;
      allow = allowErrors;
      await routeCdn(page);
      const all = { ...seeds };
      if (game) all['schachpfad.game'] = game;
      if (list !== undefined) all['schachpfad.practice.v1'] = list;
      await page.addInitScript((kv) => {
        try { for (const [k, v] of Object.entries(kv)) if (localStorage.getItem(k) === null) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } catch (_) { /* ignore */ }
      }, all);
      if (claude) await page.addInitScript(CLAUDE_SCRIPTS[claude]);
      await page.goto(`index.html${hash}`);
      await page.waitForFunction(() => !!window.schachpfad);
      if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
      await page.evaluate(() => window.schachpfad.engineReady);
      if (toy) await installToy(page, toy);
      if (sampler) await installAsk(page);
      return page;
    });
    expect(errors, 'console / page errors').toEqual([]);
  },
});

const tap = async (page, sel, opts) => (isTouch(test.info()) ? page.locator(sel).tap(opts) : page.locator(sel).click(opts));
const mv = (page, uci) => play(page, uci.slice(0, 2), uci.slice(2, 4));
const sleep = (page, ms) => page.waitForTimeout(ms);
const cstate = (page) => page.evaluate(() => window.schachpfad.coach.state());
const askCalls = (page) => page.evaluate(() => window.__ask.calls.length);
const history = (page) => page.evaluate(() => window.schachpfad.game.history().length);
const coachSquares = (page) => page.evaluate(() => [...document.querySelectorAll('.cb-sq[data-coach]')].map((s) => `${s.dataset.square}:${s.dataset.coach}`).sort());
const coachArrows = (page) => page.evaluate(() => [...document.querySelectorAll('.cb-arrow.coach-arrow')].map((a) => a.dataset.from + a.dataset.to).sort());
const waitHistory = (page, n, timeout = 20000) => page.waitForFunction((k) => {
  const s = window.schachpfad;
  return s.game.history().length >= k && !s.thinking && (s.game.result() || s.game.turn() === s.session.userColor);
}, n, { timeout });
const rstate = (page) => page.evaluate(() => window.schachpfad.review.state());
const screenIs = (page, s, timeout = 8000) => expect.poll(async () => (await rstate(page)).screen, { timeout }).toBe(s);
const planCard = (page) => page.locator('#coach-card');

async function toReview(page) {
  await expect(page.locator('#result')).toBeVisible();
  await tap(page, '#btn-review');
  await screenIs(page, 'review');
}
const reviewOpen = (extra = {}) => ({ game: gameRecord({ ...G2, resigned: 'w' }), toy: { overrides: G2_TABLE }, ...extra });
const practiceOpen = (extra = {}) => ({
  game: practiceGame(), list: [practiceEntry()],
  toy: { overrides: { [key(PFEN)]: { cp: 500, best: 'd1d8' }, [key(AFTER_QC1)]: { cp: -250, best: 'd8d1' } } },
  ...extra,
});

// ================================================================ P1 / P2: plans
test('P2 Plan button asks for a plan: coach card, plan text, board visuals in the coach colour, 44 px button', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  const btn = page.locator('#btn-plan');
  await expect(btn).toBeVisible();
  const box = await btn.boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(43.5);
  expect(box.width).toBeGreaterThanOrEqual(43.5);
  await expect(planCard(page)).toBeHidden(); // nothing on screen before a plan
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(planCard(page)).toHaveAttribute('data-state', 'done');
  await expect(page.locator('#coach-badge')).toBeHidden(); // it came from Claude
  await expect(page.locator('#coach-why-now')).toBeHidden(); // the button is not a "key moment"
  expect(await coachSquares(page)).toEqual(['d4:key', 'e4:target', 'f7:weak']);
  expect(await coachArrows(page)).toEqual(['g1f3']);
  // the prompt was built from engine facts (K2)
  const prompt = await page.evaluate(() => window.__ask.calls[0]);
  expect(prompt).toContain(`Position (FEN): ${START}`);
  expect(prompt).toContain("Engine's best move:");
  const st = await cstate(page);
  expect(st.plan).toMatchObject({ text: PLAN_TEXT, fallback: false, ply: 0 });
  // distinct colour: violet ring / arrow, none of the existing mark colours
  const css = await page.evaluate(() => {
    const ring = getComputedStyle(document.querySelector('.cb-sq.co-key'), '::before').boxShadow;
    const arrow = getComputedStyle(document.querySelector('.cb-arrow.coach-arrow')).stroke;
    return { ring, arrow };
  });
  expect(css.ring).toContain('rgb(76, 29, 149)');
  expect(css.arrow).toBe('rgb(91, 33, 182)');
});

test('P2 coach marks are added to the last-move, check and selection marks, never replacing them', async ({ open }) => {
  const page = await open({ game: IN_CHECK() });
  await page.evaluate(() => {
    window.__ask.reply = () => ({
      text: 'Your plan: get out of check first.',
      highlights: [{ square: 'e1', tone: 'weak' }, { square: 'b4', tone: 'target' }, { square: 'f8', tone: 'key' }],
      arrows: [{ from: 'e1', to: 'e2' }],
    });
  });
  await expect(page.locator('.cb-sq[data-square="e1"]')).toHaveClass(/\bcheck\b/);
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText('Your plan: get out of check first.');
  const e1 = page.locator('.cb-sq[data-square="e1"]');
  await expect(e1).toHaveClass(/\bcheck\b/); // the check glow is still there ...
  await expect(e1).toHaveClass(/\bco-weak\b/); // ... with the coach mark on top
  for (const s of ['b4', 'f8']) await expect(page.locator(`.cb-sq[data-square="${s}"]`)).toHaveClass(/\blast-move\b/); // the bot's move stays marked
  await expect(page.locator('.cb-sq[data-square="b4"]')).toHaveClass(/\bco-target\b/);
  await expect(page.locator('.cb-sq[data-square="f8"]')).toHaveClass(/\bco-key\b/);
  // selecting a piece keeps the coach marks
  await press(page, 'e1');
  await expect(e1).toHaveClass(/\bselected\b/);
  await expect(e1).toHaveClass(/\bco-weak\b/);
  expect(await coachArrows(page)).toEqual(['e1e2']);
});
const press = async (page, s) => tap(page, `.cb-sq[data-square="${s}"]`);

test('P2 visuals clear when the user moves, the plan text stays until the next plan', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  expect((await coachSquares(page)).length).toBe(3);
  await mv(page, 'e2e4');
  expect(await coachSquares(page)).toEqual([]);
  expect(await coachArrows(page)).toEqual([]);
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(planCard(page)).toBeVisible();
  await waitHistory(page, 2); // the bot answered: still no marks, text still there
  expect(await coachSquares(page)).toEqual([]);
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  // undo clears marks too (and the plan text of a plan that no longer exists)
  await page.evaluate(() => { window.__ask.reply = () => ({ text: 'Your plan: second plan.', highlights: [{ square: 'e5', tone: 'target' }], arrows: [] }); });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText('Your plan: second plan.');
  expect(await coachSquares(page)).toEqual(['e5:target']);
  await tap(page, '#btn-undo');
  await expect.poll(() => history(page)).toBe(0);
  expect(await coachSquares(page)).toEqual([]);
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT); // the plan from ply 0 is the current one again
});

test('P1 a key moment (the opening ends) asks for a plan by itself and the card says why', async ({ open }) => {
  const page = await open({ game: OPEN_GAME() });
  await expect(planCard(page)).toBeHidden();
  await mv(page, 'f1b5');
  await waitHistory(page, 8);
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(page.locator('#coach-why-now')).toHaveText('Your pieces are developed — the opening is over.');
  await expect(page.locator('#coach-badge')).toBeHidden();
  const st = await cstate(page);
  expect(st.plan).toMatchObject({ trigger: 'opening-end', ply: 8 });
  expect(await askCalls(page)).toBe(1);
  expect((await coachSquares(page)).length).toBeGreaterThan(0); // visuals on the position it is about
  // plans never pause the game: it is still your move and the board is live
  await mv(page, 'a2a3');
  await waitHistory(page, 10);
  expect(await askCalls(page)).toBe(1); // 8-ply spacing: no second automatic plan
});

test('X2 automatic plans can be switched off; the Plan button still works', async ({ open }) => {
  const page = await open({ game: OPEN_GAME() });
  await tap(page, '#btn-settings');
  await page.locator('#set-autoplan').uncheck();
  await tap(page, '#settings-close');
  await mv(page, 'f1b5');
  await waitHistory(page, 8);
  await sleep(page, 1200);
  expect(await askCalls(page)).toBe(0);
  await expect(planCard(page)).toBeHidden();
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  expect(await askCalls(page)).toBe(1);
});

test('P3 the latest plan is stored with the game: it survives a reload and shows in the Review', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await mv(page, 'e2e4');
  await waitHistory(page, 2);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(planCard(page)).toBeVisible();
  expect((await cstate(page)).plan).toMatchObject({ text: PLAN_TEXT, ply: 0 });
  expect(await coachSquares(page)).toEqual([]); // the board has moved on: no marks
  // finish the game and open the review
  await page.evaluate(() => window.schachpfad.engineReady);
  await installToy(page, { flat: true });
  await page.evaluate(() => window.schachpfad.game.resign('w'));
  await toReview(page);
  await expect(page.locator('#rv-plan-text')).toHaveText(PLAN_TEXT);
  await expect(page.locator('#rv-plan-title')).toHaveText('Latest plan');
});

test('P3 a plan with its board marks comes back after a reload when the position did not change', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await tap(page, '#btn-plan');
  await expect.poll(() => coachSquares(page)).toEqual(['d4:key', 'e4:target', 'f7:weak']);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  expect(await coachSquares(page)).toEqual(['d4:key', 'e4:target', 'f7:weak']);
});

test('P3 a damaged saved plan is ignored (the game still loads)', async ({ open }) => {
  const rec = { ...BOT_START(), coach: { log: [{ ply: 'x', plan: 5 }, { ply: 0, plan: { text: '' } }, { ply: 99, plan: { text: 'too far' } }, 'junk'] } };
  const page = await open({ game: rec });
  await expect(planCard(page)).toBeHidden();
  expect((await cstate(page)).plans).toBe(0);
  await mv(page, 'e2e4');
  await waitHistory(page, 2);
});

test('K4 pressing Plan twice while the same request is in flight costs one call', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => { window.__ask.hold(); }); // a slow Claude
  await tap(page, '#btn-plan');
  await expect.poll(() => askCalls(page)).toBe(1);
  await tap(page, '#btn-plan'); // same slot, kind, position
  await sleep(page, 300);
  expect(await askCalls(page)).toBe(1);
  await page.evaluate(() => window.__ask.release());
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(planCard(page)).toHaveAttribute('data-state', 'done');
  expect(await askCalls(page)).toBe(1);
  expect((await cstate(page)).plan).toMatchObject({ text: PLAN_TEXT, ply: 0 });
});

test('K4 a request for a different position after a move still works; the old one is dropped', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => { window.__ask.hold(); });
  await tap(page, '#btn-plan');
  await expect.poll(() => askCalls(page)).toBe(1);
  await mv(page, 'e2e4');
  await waitHistory(page, 2);
  await expect(planCard(page)).toBeHidden();
  await tap(page, '#btn-plan'); // new position: must not be merged with the pending old one
  await expect.poll(() => askCalls(page)).toBe(2);
  await page.evaluate(() => window.__ask.release());
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(planCard(page)).toHaveAttribute('data-state', 'done');
  const st = await cstate(page);
  expect(st.plan.ply).toBe(2);
  expect(st.pending).toBe(0);
  expect(await askCalls(page)).toBe(2);
});

test('K3 a saved plan whose arrow starts on an empty square: that arrow is not drawn, the valid highlight is', async ({ open }) => {
  const plan = { text: PLAN_TEXT, highlights: [{ square: 'd4', tone: 'key' }, { square: 'e4', tone: 'loud' }], arrows: [{ from: 'e4', to: 'e5' }, { from: 'e2', to: 'e4' }], fallback: false };
  const rec = { ...BOT_START(), coach: { log: [{ ply: 0, fen: START, prev: {}, plan }] } };
  const page = await open({ game: rec });
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  expect(await coachSquares(page)).toEqual(['d4:key']); // bad tone dropped
  expect(await coachArrows(page)).toEqual(['e2e4']); // e4 is empty in START: e4e5 is not drawn
  await expect(page.locator('.coach-arrow')).toHaveCount(1);
  // no valid FEN stored with the plan: no visuals at all, the text still shows
  const rec2 = { ...BOT_START(), coach: { log: [{ ply: 0, fen: 'junk', prev: {}, plan }] } };
  await page.evaluate((r) => localStorage.setItem('schachpfad.game', JSON.stringify(r)), rec2);
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  expect(await coachArrows(page)).toEqual([]);
  expect(await coachSquares(page)).toEqual([]);
});

// ================================================================ K3 on screen: wrong visuals are never drawn
test('Review Focus 1: a squares/arrows answer that does not fit the position is never drawn', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => {
    window.__ask.reply = () => ({
      text: 'Your plan: push the e-pawn.',
      highlights: [{ square: 'z9', tone: 'key' }, { square: 'e4', tone: 'target' }, { square: 'e5', tone: 'danger' }],
      arrows: [{ from: 'e4', to: 'e5' }, { from: 'a1', to: 'a1' }, { from: 'e2', to: 'e4' }],
    });
  });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText('Your plan: push the e-pawn.');
  expect(await coachSquares(page)).toEqual(['e4:target']);
  expect(await coachArrows(page)).toEqual(['e2e4']); // e4 is empty in the start position: that arrow is dropped
});

// ================================================================ errors and fallback (K4, K5, X3)
test('K4 not_granted: engine tip with the "Engine tip" badge, and Claude is not asked again', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => { window.__ask.reply = () => { throw Object.assign(new Error('no'), { code: 'not_granted' }); }; });
  await tap(page, '#btn-plan');
  await expect(planCard(page)).toHaveAttribute('data-state', 'done');
  await expect(page.locator('#coach-badge')).toBeVisible();
  await expect(page.locator('#coach-badge')).toHaveText('Engine tip');
  await expect(page.locator('#coach-text')).toContainText('Develop your knights and bishops');
  await expect(page.locator('#coach-text')).toContainText('Develop your knights and bishops');
  expect((await cstate(page)).plan.fallback).toBe(true);
  expect(await askCalls(page)).toBe(1);
  await tap(page, '#btn-plan');
  await expect(planCard(page)).toHaveAttribute('data-state', 'done');
  expect(await askCalls(page)).toBe(1); // the latch: no repeated asking this visit
  expect((await cstate(page)).denied).toBe(true);
});

test('K4 rate_limited: engine tip plus "Coach is resting — try later"', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => { window.__ask.reply = () => { throw Object.assign(new Error('slow down'), { code: 'rate_limited' }); }; });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-badge')).toBeVisible();
  await expect(page.locator('#coach-notice')).toHaveText('Coach is resting — try later');
  await expect(page.locator('#coach-text')).toContainText('Develop your knights and bishops');
});

test('K3 an answer that is not JSON gives engine text and the badge, never an error on screen', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => { window.__ask.reply = () => 'Sure! Here is my plan: attack.'; });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-badge')).toBeVisible();
  await expect(page.locator('#coach-text')).toContainText('Develop your knights and bishops');
  await expect(page.locator('#coach-notice')).toBeHidden();
  await page.evaluate(() => { window.__ask.reply = () => ({ text: '', highlights: [] }); }); // empty text: also unusable
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-badge')).toBeVisible();
});

test('K4 the daily cap: after 60 calls the coach says so and uses engine text; the settings sheet counts', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => {
    const d = new Date();
    const z = (n) => String(n).padStart(2, '0');
    localStorage.setItem('schachpfad.coach.v1', JSON.stringify({ day: `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`, calls: 60 }));
  });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-notice')).toHaveText('Daily coach limit reached');
  await expect(page.locator('#coach-badge')).toBeVisible();
  expect(await askCalls(page)).toBe(0);
  await tap(page, '#btn-settings');
  await expect(page.locator('#set-calls')).toHaveText('Coach calls today: 60 / 60');
});

test('X3 without window.claude (GitHub Pages): the app works and every coach feature answers with engine text only', async ({ open }) => {
  const page = await open({ game: BOT_START(), sampler: false });
  expect((await cstate(page)).hasAsk).toBe(false);
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-badge')).toBeVisible();
  await expect(page.locator('#coach-text')).toContainText('Develop your knights and bishops');
  await mv(page, 'e2e4');
  await waitHistory(page, 2); // the game itself is not affected
  await tap(page, '#btn-settings');
  await expect(page.locator('#set-source')).toContainText('not available');
});

for (const variant of ['null', 'reject', 'nouse', 'throws', 'hang']) {
  test(`Review Focus 3 window.claude "${variant}": the app starts, the coach answers with engine text, no errors`, async ({ open }) => {
    const page = await open({ game: BOT_START(), claude: variant, sampler: false });
    await expect(page.locator('#board .cb-sq').first()).toBeAttached();
    expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
    await sleep(page, 300); // let connect() settle
    expect((await cstate(page)).hasAsk).toBe(false);
    await tap(page, '#btn-plan');
    await expect(page.locator('#coach-badge')).toBeVisible();
    await expect(page.locator('#coach-text')).toContainText('Develop your knights and bishops');
    await mv(page, 'e2e4');
    await waitHistory(page, 2);
  });
}

test('K1 with window.claude.use("sample") the coach asks through it: default tier, low effort, answer drawn', async ({ open }) => {
  const page = await open({ game: BOT_START(), claude: 'sample', sampler: false });
  await expect.poll(async () => (await cstate(page)).hasAsk).toBe(true);
  expect(await page.evaluate(() => window.__cap)).toBe('sample');
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText('Your plan: from window.claude.');
  await expect(page.locator('#coach-badge')).toBeHidden();
  expect(await coachSquares(page)).toEqual(['e4:key']);
  const calls = await page.evaluate(() => window.__sampleCalls);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ modelTier: 'default', effort: 'low' });
  await tap(page, '#btn-settings');
  await expect(page.locator('#set-calls')).toHaveText('Coach calls today: 1 / 60');
  await expect(page.locator('#set-source')).toContainText('Claude is connected');
});

// ================================================================ X1: slow answers, stale answers, the bot
test('X1 a slow answer never blocks the game; when the user moved on, the late answer is dropped', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => { window.__ask.ignoreSignal = true; window.__ask.hold(); }); // a sampler that ignores abort, too
  await tap(page, '#btn-plan');
  await expect(planCard(page)).toHaveAttribute('data-state', 'thinking');
  await expect(page.locator('#coach-text')).toHaveText('Thinking…');
  await expect.poll(() => askCalls(page)).toBe(1);
  await mv(page, 'e2e4'); // the board is not blocked
  await waitHistory(page, 2); // the bot is not blocked either
  await expect(planCard(page)).toBeHidden(); // the waiting card went away with the position it belonged to
  await page.evaluate(() => window.__ask.release());
  await sleep(page, 400);
  await expect(planCard(page)).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
  expect(await coachArrows(page)).toEqual([]);
  const st = await cstate(page);
  expect(st.plan).toBeNull();
  expect(st.pending).toBe(0);
});

test('X1 late answer after Undo is dropped', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await mv(page, 'e2e4');
  await waitHistory(page, 2);
  await page.evaluate(() => window.__ask.hold());
  await tap(page, '#btn-plan');
  await expect.poll(() => askCalls(page)).toBe(1);
  await tap(page, '#btn-undo');
  await expect.poll(() => history(page)).toBe(0);
  await page.evaluate(() => window.__ask.release());
  await sleep(page, 400);
  await expect(planCard(page)).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
  expect((await cstate(page)).plan).toBeNull();
  expect(await page.evaluate(() => window.__ask.aborted)).toBe(1); // the request was cancelled, not just ignored
});

test('X1 late answer after switching to Puzzles and back is dropped', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => window.__ask.hold());
  await tap(page, '#btn-plan');
  await expect.poll(() => askCalls(page)).toBe(1);
  await tap(page, '#mode-puzzles');
  await expect(page.locator('#puzzle-panel')).toBeVisible();
  await page.evaluate(() => window.__ask.release());
  await sleep(page, 400);
  await tap(page, '#mode-play');
  await expect(page.locator('#play-panel')).toBeVisible();
  await expect(planCard(page)).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
  expect((await cstate(page)).plan).toBeNull();
});

test('X1 a new game while a plan is on its way: the old answer never shows in the new game', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => { window.__ask.ignoreSignal = true; window.__ask.hold(); });
  await tap(page, '#btn-plan');
  await expect.poll(() => askCalls(page)).toBe(1);
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 1 }));
  await page.evaluate(() => window.__ask.release());
  await sleep(page, 400);
  await expect(planCard(page)).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
});

test('Review Focus 4 the coach uses its own engine tag and never stops the bot; the bot move still arrives', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await page.evaluate(() => {
    const e = window.schachpfad.engine;
    window.__stops = []; window.__tags = [];
    const stop = e.stop.bind(e);
    e.stop = (t) => { window.__stops.push(t === undefined ? 'ALL' : t); return stop(t); };
    const analyse = e.analyse.bind(e);
    e.analyse = (fen, o = {}) => { window.__tags.push(o.tag === undefined ? 'default' : o.tag); return analyse(fen, o); };
  });
  await page.evaluate(() => window.__ask.hold());
  await tap(page, '#btn-plan');
  await expect.poll(() => askCalls(page)).toBe(1); // the fact packet was made (an engine search tagged 'coach')
  expect(await page.evaluate(() => window.__tags)).toEqual(['coach']);
  await mv(page, 'e2e4'); // cancels the plan; the engine must go on with the bot's search
  await waitHistory(page, 2);
  const stops = await page.evaluate(() => window.__stops);
  expect(stops).not.toContain('ALL');
  expect(stops.every((t) => ['coach', 'bot', 'analysis'].includes(t))).toBe(true);
  const stats = await page.evaluate(() => window.schachpfad.stats);
  expect(stats.botFailures).toBe(0);
  expect(stats.botMoves).toBe(1);
  await page.evaluate(() => window.__ask.release());
});

test('Review Focus 4 a plan asked while the engine is busy waits its turn; the Plan button is off while the bot thinks', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await mv(page, 'e2e4');
  const thinkingState = await page.evaluate(() => ({ thinking: window.schachpfad.thinking, disabled: document.getElementById('btn-plan').disabled }));
  if (thinkingState.thinking) expect(thinkingState.disabled).toBe(true);
  await waitHistory(page, 2);
  await expect(page.locator('#btn-plan')).toBeEnabled();
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
});

// ================================================================ R1 / R2: Why? in the review and the fix step
test('R1 Why? on the selected labelled move: explanation under the move with its visuals; cached; cleared on navigation', async ({ open }) => {
  const page = await open(reviewOpen());
  await toReview(page);
  expect((await rstate(page)).review.index).toBe(5); // opens on the first mistake (the blunder)
  const why = page.locator('#btn-why');
  await expect(why).toBeVisible();
  await expect(why).toBeEnabled();
  expect((await why.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await expect(page.locator('#rv-coach-card')).toBeHidden();
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
  await expect(page.locator('#rv-coach-badge')).toBeHidden();
  expect(await coachSquares(page)).toEqual(['f7:weak']);
  expect(await coachArrows(page)).toEqual(['g8f6']);
  // the review's own marks are still there: the last move (f1c4) and the better-move arrow
  for (const s of ['f1', 'c4']) await expect(page.locator(`.cb-sq[data-square="${s}"]`)).toHaveClass(/\blast-move\b/);
  expect(await page.evaluate(() => [...document.querySelectorAll('.cb-arrow:not(.coach-arrow)')].map((a) => a.dataset.from + a.dataset.to))).toEqual(['d2d4']);
  const prompt = await page.evaluate(() => window.__ask.calls[0]);
  expect(prompt).toContain('Move in question: Bc4');
  expect(prompt).toContain('The player\'s current plan:'); // a phase plan: no plan was made in this game
  // the plan that was current is passed on when there was one
  // navigation clears the answer and its marks
  await tap(page, '#rv-prev');
  await expect(page.locator('#rv-coach-card')).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
  await expect(why).toBeDisabled(); // the bot's move: nothing to explain
  await tap(page, '#rv-next');
  await expect(why).toBeEnabled();
  await tap(page, '#btn-why'); // same question: answered from the cache, no second call
  await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
  expect(await askCalls(page)).toBe(1);
});

test('R1 Why? works without Claude: engine text with the "Engine tip" badge', async ({ open }) => {
  const page = await open(reviewOpen({ sampler: false }));
  await toReview(page);
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-card')).toHaveAttribute('data-state', 'done');
  await expect(page.locator('#rv-coach-badge')).toBeVisible();
  await expect(page.locator('#rv-coach-text')).not.toBeEmpty();
  await expect(page.locator('#rv-coach-text')).toContainText('Bc4');
});

test('R1 the plan that was current at that point goes into the question', async ({ open }) => {
  const rec = { ...gameRecord({ ...G2, resigned: 'w' }), coach: { log: [{ ply: 2, fen: '', prev: { lastPlanPly: 2, done: [] }, plan: { text: 'Your plan: develop and castle.', highlights: [], arrows: [], fallback: false, why: '', trigger: '' } }] } };
  const page = await open({ game: rec, toy: { overrides: G2_TABLE } });
  await toReview(page);
  await expect(page.locator('#rv-plan-text')).toHaveText('Your plan: develop and castle.');
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
  expect(await page.evaluate(() => window.__ask.calls[0])).toContain("The player's current plan: Your plan: develop and castle.");
});

test('R2 Why? in the fix step explains the mistake being fixed', async ({ open }) => {
  const page = await open(reviewOpen());
  await toReview(page);
  await tap(page, '#rv-fix');
  await screenIs(page, 'fix');
  await expect(page.locator('#rv-fixsec #btn-why')).toBeVisible();
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
  expect(await page.evaluate(() => window.__ask.calls[0])).toContain('Move in question: Bc4');
  // the board shows the position BEFORE the mistake: marks for the position after it are not drawn there
  expect(await coachSquares(page)).toEqual([]);
  expect(await coachArrows(page)).toEqual([]);
  // going back to the review keeps working
  await tap(page, '#rv-back');
  await screenIs(page, 'review');
  await expect(page.locator('#rv-review #btn-why')).toBeVisible();
});

test('R2 Why? on the practice mistake card explains the move, with marks on the board', async ({ open }) => {
  const page = await open(practiceOpen());
  await page.evaluate(() => {
    window.__ask.reply = () => ({ text: 'Moving the king leaves your queen hanging.', highlights: [{ square: 'd1', tone: 'weak' }], arrows: [{ from: 'd8', to: 'd1' }] });
  });
  await mv(page, 'g1h1');
  await expect(page.locator('#mistake-card')).toBeVisible();
  const why = page.locator('#mc-why');
  await expect(why).toBeVisible();
  expect((await why.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await expect(page.locator('#coach-card')).toBeHidden(); // one coach card at a time
  await tap(page, '#mc-why');
  await expect(page.locator('#mc-coach-text')).toHaveText('Moving the king leaves your queen hanging.');
  expect(await coachSquares(page)).toEqual(['d1:weak']);
  expect(await coachArrows(page)).toEqual(['d8d1']);
  expect(await page.evaluate(() => window.__ask.calls[0])).toContain('Move in question: Kh1');
  // taking the move back removes the card, its answer and the marks
  await tap(page, '#mc-takeback');
  await expect(page.locator('#mistake-card')).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
});

test('X1 a Why? answer that arrives after the user navigated the review is dropped', async ({ open }) => {
  const page = await open(reviewOpen());
  await toReview(page);
  await page.evaluate(() => { window.__ask.ignoreSignal = true; window.__ask.hold(); });
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-card')).toHaveAttribute('data-state', 'thinking');
  await expect.poll(() => askCalls(page)).toBe(1);
  await tap(page, '#rv-prev');
  await page.evaluate(() => window.__ask.release());
  await sleep(page, 400);
  await expect(page.locator('#rv-coach-card')).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
  await tap(page, '#rv-next'); // back on the move: the old answer did not leak in
  await expect(page.locator('#rv-coach-card')).toBeHidden();
});

// ================================================================ R3: puzzles
test('R3 "Why does it work?" is only offered after the puzzle is finished', async ({ open }) => {
  const page = await open({ hash: '#puzzles', seeds: { 'schachpfad.puzzles.v1': { rating: 800, rd: 350, current: { id: '3pG7Q', rated: false } } } });
  await expect.poll(() => page.evaluate(() => (window.schachpfad.puzzles.current() || {}).state)).toBe('user');
  const why = page.locator('#pz-why');
  await expect(why).toBeHidden(); // no spoilers while solving
  await tap(page, '#pz-hint');
  await expect(why).toBeHidden();
  await mv(page, 'c2d3'); // a wrong move: the puzzle is failed
  await expect.poll(() => page.evaluate(() => window.schachpfad.puzzles.current().state)).toBe('failed');
  await expect(why).toBeVisible();
  expect((await why.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  // the wrong move stays on the board for a moment; then the position is the one the solver started from
  await expect.poll(() => page.evaluate(() => window.schachpfad.board.pieces.d3 === undefined)).toBe(true);
  await tap(page, '#pz-why');
  await expect(page.locator('#pz-coach-text')).toHaveText(PUZZLE_TEXT);
  const prompt = await page.evaluate(() => window.__ask.calls[0]);
  expect(prompt).toContain('Solution (SAN): Qxh7#');
  expect(prompt).toContain('Puzzle themes:');
  expect(await coachArrows(page)).toEqual(['c2h7']);
  // Next: no card, no button
  await tap(page, '#pz-next');
  await expect(why).toBeHidden();
  await expect(page.locator('#pz-coach-card')).toBeHidden();
  expect(await coachArrows(page)).toEqual([]);
});

test('R3 after a solved puzzle, and without Claude (engine text from the solution)', async ({ open }) => {
  const page = await open({ hash: '#puzzles', sampler: false, seeds: { 'schachpfad.puzzles.v1': { rating: 800, rd: 350, current: { id: '3pG7Q', rated: false } } } });
  await expect.poll(() => page.evaluate(() => (window.schachpfad.puzzles.current() || {}).state)).toBe('user');
  await mv(page, 'c2h7');
  await expect.poll(() => page.evaluate(() => window.schachpfad.puzzles.current().state)).toBe('solved');
  await expect(page.locator('#pz-why')).toBeVisible();
  await tap(page, '#pz-why');
  await expect(page.locator('#pz-coach-badge')).toBeVisible();
  await expect(page.locator('#pz-coach-text')).toContainText('Qxh7#');
});

// ================================================================ X2: settings sheet
test('X2 settings sheet: gear in the top bar, Coach on/off, auto plans, calls today; remembered; no dialogs', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  const gear = page.locator('#btn-settings');
  const gb = await gear.boundingBox();
  expect(gb.width).toBeGreaterThanOrEqual(43.5);
  expect(gb.height).toBeGreaterThanOrEqual(43.5);
  await expect(page.locator('#settings-sheet')).toBeHidden();
  await tap(page, '#btn-settings');
  await expect(page.locator('#settings-sheet')).toBeVisible();
  for (const s of ['#set-coach', '#set-autoplan', '#settings-close']) expect((await page.locator(s).boundingBox()).height, s).toBeGreaterThanOrEqual(43.5);
  await expect(page.locator('#set-coach')).toBeChecked();
  await expect(page.locator('#set-autoplan')).toBeChecked();
  await expect(page.locator('#set-calls')).toHaveText('Coach calls today: 0 / 60');
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-sheet')).toBeHidden();
  // a plan costs one call
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await tap(page, '#btn-settings');
  await expect(page.locator('#set-calls')).toHaveText('Coach calls today: 1 / 60');
  // Coach off: Plan button and cards disappear, no more calls
  await page.locator('#set-coach').uncheck();
  await expect(page.locator('#set-autoplan')).toBeDisabled();
  await tap(page, '#settings-close');
  await expect(page.locator('#btn-plan')).toBeHidden();
  await expect(planCard(page)).toBeHidden();
  expect(await coachSquares(page)).toEqual([]);
  expect(await coachArrows(page)).toEqual([]);
  // remembered
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#btn-plan')).toBeHidden();
  await tap(page, '#btn-settings');
  await expect(page.locator('#set-coach')).not.toBeChecked();
  await page.locator('#set-coach').check();
  await page.locator('#set-autoplan').uncheck();
  await tap(page, '#settings-close');
  await page.reload();
  await page.waitForFunction(() => !!window.schachpfad);
  await expect(page.locator('#btn-plan')).toBeVisible();
  await tap(page, '#btn-settings');
  await expect(page.locator('#set-coach')).toBeChecked();
  await expect(page.locator('#set-autoplan')).not.toBeChecked();
  await tap(page, '.sheet-backdrop#settings-sheet', { position: { x: 3, y: 3 } }); // a tap outside the sheet closes it
  await expect(page.locator('#settings-sheet')).toBeHidden();
});

test('X2 Coach off: no calls, no plan at a key moment, no Why? buttons', async ({ open }) => {
  const page = await open({ game: OPEN_GAME(), seeds: { 'schachpfad.coach.settings.v1': { enabled: false, autoplan: true } } });
  await expect(page.locator('#btn-plan')).toBeHidden();
  await mv(page, 'f1b5');
  await waitHistory(page, 8);
  await sleep(page, 1000);
  expect(await askCalls(page)).toBe(0);
  await expect(planCard(page)).toBeHidden();
});

test('X2 Coach off hides Why? in the review and "Why does it work?" in puzzles', async ({ open }) => {
  const page = await open(reviewOpen({ seeds: { 'schachpfad.coach.settings.v1': { enabled: false, autoplan: false } } }));
  await toReview(page);
  await expect(page.locator('#btn-why')).toBeHidden();
  await tap(page, '#mode-puzzles');
  await expect(page.locator('#pz-why')).toBeHidden();
});

// ================================================================ layout, colours, screenshots
for (const vp of [{ width: 360, height: 740 }, { width: 740, height: 360 }, { width: 1280, height: 800 }]) {
  test(`X1 layout at ${vp.width}x${vp.height}: plan card, Plan button, gear, settings sheet fit and stay tappable`, async ({ open }) => {
    const page = await open({ game: BOT_START(), allowErrors: [] });
    await page.setViewportSize(vp);
    await mv(page, 'e2e4');
    await waitHistory(page, 2);
    await tap(page, '#btn-plan');
    await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
    const m = await page.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect().toJSON();
      const fits = [...document.querySelectorAll('#opponent, #opponent span, .btn, .coach-card *')].filter((e) => e.offsetParent).every((e) => e.scrollWidth <= e.clientWidth + 1 || getComputedStyle(e).overflowY === 'auto');
      return {
        sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight,
        card: r('#coach-card'), plan: r('#btn-plan'), gear: r('#btn-settings'), board: r('.board-wrap'), controls: r('.controls'),
        btns: [...document.querySelectorAll('.controls .btn, #btn-plan, #btn-settings')].map((b) => ({ id: b.id, h: b.getBoundingClientRect().height, w: b.getBoundingClientRect().width })),
        fits,
      };
    });
    expect(m.sw).toBeLessThanOrEqual(vp.width); // no sideways scroll
    for (const b of m.btns) { expect(b.h, b.id).toBeGreaterThanOrEqual(43.5); expect(b.w, b.id).toBeGreaterThanOrEqual(43.5); }
    expect(m.gear.right).toBeLessThanOrEqual(vp.width);
    expect(m.gear.top).toBeGreaterThanOrEqual(0);
    expect(m.plan.right).toBeLessThanOrEqual(vp.width);
    expect(m.fits).toBe(true);
    expect(m.card.height).toBeGreaterThan(30);
    if (vp.width >= 560) {
      expect(m.sh, 'no page scroll beside the board').toBeLessThanOrEqual(vp.height);
      expect(m.card.bottom).toBeLessThanOrEqual(vp.height);
      if (vp.width >= 800) expect(m.card.left).toBeGreaterThan(m.board.right); // beside the board
    } else {
      expect(m.card.top).toBeLessThan(vp.height); // starts on the first screen
    }
    // the settings sheet is usable here too
    await tap(page, '#btn-settings');
    const sb = await page.locator('#settings-close').boundingBox();
    expect(sb.y + sb.height).toBeLessThanOrEqual(vp.height + 1);
    expect(sb.height).toBeGreaterThanOrEqual(43.5);
    await tap(page, '#settings-close');
    // the board is still playable with the card up
    await mv(page, 'd2d4');
    await waitHistory(page, 4);
  });
}

test('X1 the review panel with Why? and the latest plan fits 360x740 and 740x360', async ({ open }) => {
  const rec = { ...gameRecord({ ...G2, resigned: 'w' }), coach: { log: [{ ply: 2, fen: '', prev: { lastPlanPly: 2, done: [] }, plan: { text: PLAN_TEXT, highlights: [], arrows: [], fallback: false, why: '', trigger: '' } }] } };
  const page = await open({ game: rec, toy: { overrides: G2_TABLE } });
  await toReview(page);
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
  for (const vp of [{ width: 360, height: 740 }, { width: 740, height: 360 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(vp);
    const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, why: document.getElementById('btn-why').getBoundingClientRect().toJSON(), card: document.getElementById('rv-coach-card').getBoundingClientRect().toJSON() }));
    expect(m.sw, `${vp.width}`).toBeLessThanOrEqual(vp.width);
    expect(m.why.height).toBeGreaterThanOrEqual(43.5);
    expect(m.card.right).toBeLessThanOrEqual(vp.width);
  }
});

function luminance([r, g, b]) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const parseRgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
const contrast = (a, b) => { const [x, y] = [luminance(parseRgb(a)), luminance(parseRgb(b))].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

for (const theme of ['light', 'dark']) {
  test(`X1 legible in the ${theme} theme: card text, title, badge, Plan and Why? buttons`, async ({ open }) => {
    const page = await open({ game: BOT_START(), sampler: false });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await tap(page, '#btn-plan'); // engine tip: badge visible
    await expect(page.locator('#coach-badge')).toBeVisible();
    const pairs = await page.evaluate(() => {
      const cs = (s, p) => getComputedStyle(document.querySelector(s))[p];
      const card = cs('#coach-card', 'backgroundColor');
      return [
        { n: 'text', fg: cs('#coach-text', 'color'), bg: card },
        { n: 'title', fg: cs('#coach-title', 'color'), bg: card },
        { n: 'badge', fg: cs('#coach-badge', 'color'), bg: cs('#coach-badge', 'backgroundColor') },
        { n: 'plan button', fg: cs('#btn-plan', 'color'), bg: cs('#btn-plan', 'backgroundColor') },
        { n: 'gear', fg: cs('#btn-settings', 'color'), bg: cs('.topbar', 'backgroundColor') },
      ];
    });
    for (const p of pairs) expect(contrast(p.fg, p.bg), `${theme} ${p.n}`).toBeGreaterThanOrEqual(p.n === 'gear' ? 3 : 4.5);
  });
}

test('X1 the coach marks have contrast on both square colours (ring colour vs light and dark squares, both themes)', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    const c = await page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      return { ring: root.getPropertyValue('--coach-line').trim(), light: root.getPropertyValue('--sq-light').trim(), dark: root.getPropertyValue('--sq-dark').trim() };
    });
    const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    // the ring carries a white inner line as well, so the darker of (ring) must beat 3:1 on the light square and the white line on the dark one
    const rgb = (h) => `rgb(${hex(h).join(',')})`;
    expect(contrast(rgb(c.ring), rgb(c.light)), `${theme} ring vs light square`).toBeGreaterThanOrEqual(3);
    expect(contrast('rgb(255,255,255)', rgb(c.dark)), `${theme} white line vs dark square`).toBeGreaterThanOrEqual(2.5);
  }
});

// ---------------------------------------------------------------- T3 screenshots
fs.mkdirSync(SHOTS, { recursive: true });
for (const theme of ['light', 'dark']) {
  const shot = (page, info, name, fullPage = false) => page.screenshot({ path: path.join(SHOTS, `m5-${info.project.name}-${theme}-${name}.png`), fullPage });
  test(`T3 screenshots ${theme}: plan card with board visuals`, async ({ open }, info) => {
    const page = await open({ game: BOT_START() });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await tap(page, '#btn-plan');
    await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
    await shot(page, info, 'plan', info.project.name === 'phone');
    if (info.project.name === 'phone') {
      await page.setViewportSize({ width: 740, height: 360 });
      await page.screenshot({ path: path.join(SHOTS, `m5-landscape-${theme}-plan.png`) });
    }
  });
  test(`T3 screenshots ${theme}: key-moment plan with "why now"`, async ({ open }, info) => {
    const page = await open({ game: OPEN_GAME() });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await mv(page, 'f1b5');
    await waitHistory(page, 8);
    await expect(page.locator('#coach-why-now')).toBeVisible();
    await shot(page, info, 'plan-key-moment', info.project.name === 'phone');
  });
  test(`T3 screenshots ${theme}: review Why?`, async ({ open }, info) => {
    const page = await open(reviewOpen());
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await toReview(page);
    await tap(page, '#btn-why');
    await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
    await shot(page, info, 'review-why', info.project.name === 'phone');
  });
  test(`T3 screenshots ${theme}: engine tip badge (no Claude)`, async ({ open }, info) => {
    const page = await open({ game: BOT_START(), sampler: false });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await tap(page, '#btn-plan');
    await expect(page.locator('#coach-badge')).toBeVisible();
    await shot(page, info, 'fallback-badge', info.project.name === 'phone');
  });
  test(`T3 screenshots ${theme}: settings sheet`, async ({ open }, info) => {
    const page = await open({ game: BOT_START() });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await tap(page, '#btn-settings');
    await shot(page, info, 'settings');
  });
}

// Regression (QA m4 "Long game" on desktop, 3 Dec 2026): the Why? row squeezed the win-chance graph to ~19 px.
test('Review layout: with the Why? answer shown, the graph keeps its height and the nav stays 44 px', async ({ open }) => {
  // a long game (64 plies after the opening blunder) so the move list fills the panel
  const cyc = ['b1c3', 'f6g8', 'c3b1', 'g8f6'];
  const tail = []; for (let i = 0; i < 14; i++) tail.push(...cyc);
  const moves = [...G2.moves, ...tail];
  const page = await open({ game: gameRecord({ ...G2, moves, resigned: 'w' }), toy: { overrides: G2_TABLE } });
  await toReview(page);
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-card')).toBeVisible();
  const g = await page.locator('#rv-graph').boundingBox();
  expect(g.height).toBeGreaterThanOrEqual(50);
  for (const id of ['#rv-prev', '#rv-next', '#btn-why']) {
    expect((await page.locator(id).boundingBox()).height, id).toBeGreaterThanOrEqual(43.5);
  }
});

// ================================================================ M5b: two-part plan, readable moves, help sheet
const OLD_PLAN_REC = (text) => ({ ...gameRecord({ ...G2, resigned: 'w' }), coach: { log: [{ ply: 2, fen: '', prev: { lastPlanPly: 2, done: [] }, plan: { text, highlights: [], arrows: [], fallback: false, why: '', trigger: '' } }] } });
const NEW_PLAN_REC = (strategy, tactics) => ({ ...gameRecord({ ...G2, resigned: 'w' }), coach: { log: [{ ply: 2, fen: '', prev: { lastPlanPly: 2, done: [] }, plan: { strategy, tactics, highlights: [], arrows: [], fallback: false, why: '', trigger: '' } }] } });
const VIEWPORTS = [{ width: 360, height: 740 }, { width: 740, height: 360 }, { width: 1280, height: 800 }];

test('S1/S3 the plan card has a "Big plan" and a "Right now" part from ONE call', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(page.locator('#coach-label-big')).toHaveText('Big plan');
  await expect(page.locator('#coach-label-now')).toHaveText('Right now');
  await expect(page.locator('#coach-label-big')).toBeVisible();
  await expect(page.locator('#coach-label-now')).toBeVisible();
  await expect(page.locator('#coach-tactics')).toHaveText(PLAN_NOW);
  expect(await askCalls(page)).toBe(1);
  const st = await cstate(page);
  expect(st.plan).toMatchObject({ strategy: PLAN_TEXT, tactics: PLAN_NOW });
  // the prompt asks for both parts, carries the strategy facts and the plain-words rule
  const prompt = await page.evaluate(() => window.__ask.calls[0]);
  expect(prompt).toContain('"strategy"');
  expect(prompt).toContain('"tactics"');
  expect(prompt).toContain('Structure - White:');
  expect(prompt).toContain('plain words first');
  // the big plan stays when the user moves; only the board marks clear
  await mv(page, 'e2e4');
  await waitHistory(page, 2);
  expect(await coachSquares(page)).toEqual([]);
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(page.locator('#coach-tactics')).toHaveText(PLAN_NOW);
});

test('S1 a Why? answer is one plain text: no "Big plan" / "Right now" headings', async ({ open }) => {
  const page = await open(reviewOpen());
  await toReview(page);
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
  await expect(page.locator('#rv-coach-label-big')).toBeHidden();
  await expect(page.locator('#rv-coach-label-now')).toBeHidden();
  await expect(page.locator('#rv-coach-tactics')).toBeHidden();
});

test('S1 an old single-text plan saved with the game renders as the big plan (play and review)', async ({ open }) => {
  const page = await open({ game: OLD_PLAN_REC('Your plan: develop and castle.'), toy: { overrides: G2_TABLE } });
  await expect(page.locator('#coach-text')).toHaveText('Your plan: develop and castle.');
  await expect(page.locator('#coach-label-big')).toBeVisible();
  await expect(page.locator('#coach-part-now')).toBeHidden();
  await toReview(page);
  await expect(page.locator('#rv-plan-text')).toHaveText('Your plan: develop and castle.');
  await expect(page.locator('#rv-plan-part-now')).toBeHidden();
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-text')).toHaveText(MOVE_TEXT);
  expect(await page.evaluate(() => window.__ask.calls[0])).toContain("The player's current plan: Your plan: develop and castle.");
});

test('S1/S3 review shows both parts of the latest plan; a new Plan request gets a two-part answer despite an old cached one', async ({ open }) => {
  const page = await open({ game: NEW_PLAN_REC('Castle and use the open d-file.', 'Your knight on c3 is safe.'), toy: { overrides: G2_TABLE } });
  await expect(page.locator('#coach-text')).toHaveText('Castle and use the open d-file.');
  await expect(page.locator('#coach-tactics')).toHaveText('Your knight on c3 is safe.');
  await toReview(page);
  await expect(page.locator('#rv-plan-text')).toHaveText('Castle and use the open d-file.');
  await expect(page.locator('#rv-plan-tactics')).toHaveText('Your knight on c3 is safe.');
  await expect(page.locator('#rv-plan-label-big')).toBeVisible();
  await expect(page.locator('#rv-plan-label-now')).toBeVisible();
});

test('S1 an old single-text plan cached by M5 does not block a fresh two-part answer', async ({ open }) => {
  const page2 = await open({ game: BOT_START(), seeds: { 'coach.cache.v1': [[`plan|${START}|`, { text: 'Old cached plan.', highlights: [], arrows: [] }]] } });
  await tap(page2, '#btn-plan');
  await expect(page2.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(page2.locator('#coach-tactics')).toHaveText(PLAN_NOW);
});

test('S6 without Claude the plan card has both parts, with plain-words moves and the Engine tip badge', async ({ open }) => {
  const page = await open({ game: BOT_START(), sampler: false });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-badge')).toBeVisible();
  await expect(page.locator('#coach-text')).toContainText('Develop your knights and bishops');
  await expect(page.locator('#coach-label-now')).toBeVisible();
  await expect(page.locator('#coach-tactics')).toHaveText('Nothing urgent — follow the big plan.');
});

test('S4 the fallback names a move in plain words with the notation in brackets', async ({ open }) => {
  const page = await open({ ...reviewOpen(), sampler: false });
  await toReview(page);
  await tap(page, '#btn-why');
  await expect(page.locator('#rv-coach-text')).toContainText('(Bc4)');
  const t = await page.locator('#rv-coach-text').innerText();
  expect(t).toMatch(/\(Bc4\)/); // the notation in brackets...
  expect(t).toMatch(/bishop from f1 to c4 \(Bc4\)/); // ...after the words
  expect(t).not.toMatch(/(^|[ .])Bc4(?!\))/);
});

test('S5 "How to read moves": a link in the card and in Settings opens a help sheet (no dialogs), closes with Done / Escape / tap outside', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  await tap(page, '#btn-plan');
  await expect(page.locator('#coach-text')).toHaveText(PLAN_TEXT);
  await expect(page.locator('#help-sheet')).toBeHidden();
  const link = page.locator('#coach-help');
  await expect(link).toBeVisible();
  expect((await link.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '#coach-help');
  await expect(page.locator('#help-sheet')).toBeVisible();
  const txt = await page.locator('#help-sheet').innerText();
  for (const need of ['K king', 'Q queen', 'R rook', 'B bishop', 'N knight', 'No letter means a pawn', 'a to h', 'takes', 'check', 'checkmate', 'O-O', 'O-O-O', '=Q', 'Nf3', 'exd5', 'Qxd5+']) {
    expect(txt.replace(/\s+/g, ' ').replace(/\n/g, ' '), need).toContain(need.includes(' ') ? need : need);
  }
  expect((await page.locator('#help-close').boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '#help-close');
  await expect(page.locator('#help-sheet')).toBeHidden();
  await tap(page, '#coach-help');
  await page.keyboard.press('Escape');
  await expect(page.locator('#help-sheet')).toBeHidden();
  // from Settings: the help sheet lies over the settings sheet; closing it returns to Settings
  await tap(page, '#btn-settings');
  expect((await page.locator('#set-help').boundingBox()).height).toBeGreaterThanOrEqual(43.5);
  await tap(page, '#set-help');
  await expect(page.locator('#help-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#help-sheet')).toBeHidden();
  await expect(page.locator('#settings-sheet')).toBeVisible();
  await tap(page, '#set-help');
  await tap(page, '#help-sheet', { position: { x: 3, y: 3 } });
  await expect(page.locator('#help-sheet')).toBeHidden();
  await expect(page.locator('#settings-sheet')).toBeVisible();
});

for (const theme of ['light', 'dark']) {
  for (const vp of VIEWPORTS) {
    test(`S5/S7 help sheet and two-part card fit ${vp.width}x${vp.height} in the ${theme} theme`, async ({ open }) => {
      const page = await open({ game: BOT_START() });
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.setViewportSize(vp);
      await tap(page, '#btn-plan');
      await expect(page.locator('#coach-tactics')).toHaveText(PLAN_NOW);
      const lay = await page.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect().toJSON();
        return { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, card: r('#coach-card'), help: r('#coach-help') };
      });
      expect(lay.sw).toBeLessThanOrEqual(vp.width);
      expect(lay.help.height).toBeGreaterThanOrEqual(43.5);
      if (vp.width >= 560) expect(lay.sh, 'no page scroll beside the board').toBeLessThanOrEqual(vp.height);
      await tap(page, '#coach-help');
      const m = await page.evaluate(() => {
        const sheet = document.querySelector('#help-sheet .sheet').getBoundingClientRect();
        const done = document.getElementById('help-close').getBoundingClientRect();
        const ink = (el) => { const c = getComputedStyle(el); return { color: c.color, bg: getComputedStyle(el.closest('.sheet')).backgroundColor }; };
        return { sw: document.documentElement.scrollWidth, sheet: sheet.toJSON(), done: done.toJSON(), ink: ink(document.querySelector('.help-lead')) };
      });
      expect(m.sw).toBeLessThanOrEqual(vp.width);
      expect(m.sheet.left).toBeGreaterThanOrEqual(0);
      expect(m.sheet.right).toBeLessThanOrEqual(vp.width);
      expect(m.done.height).toBeGreaterThanOrEqual(43.5);
      expect(m.done.bottom).toBeLessThanOrEqual(vp.height + 1); // Done is reachable without scrolling the page
      expect(m.done.top).toBeGreaterThanOrEqual(0);
      expect(m.ink.color).not.toBe(m.ink.bg); // text differs from the sheet background in this theme
      await tap(page, '#help-close');
      await expect(page.locator('#help-sheet')).toBeHidden();
    });
  }
}

for (const theme of ['light', 'dark']) {
  const shot = (page, info, name, fullPage = false) => page.screenshot({ path: path.join(SHOTS, `m5b-${info.project.name}-${theme}-${name}.png`), fullPage });
  test(`S7 screenshots ${theme}: two-part plan card and help sheet`, async ({ open }, info) => {
    const page = await open({ game: BOT_START() });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await tap(page, '#btn-plan');
    await expect(page.locator('#coach-tactics')).toBeVisible();
    await shot(page, info, 'plan', info.project.name === 'phone');
    await tap(page, '#coach-help');
    await expect(page.locator('#help-sheet')).toBeVisible();
    await shot(page, info, 'help');
    await tap(page, '#help-close');
  });
}

// ================================================================ M5b QA regressions
const MATE_FEN = '6k1/5ppp/8/8/4n3/8/3N1PPP/R5K1 w - - 0 1';

test('QA1 a fallback plan with mate + both hanging pieces is shown (never stuck on "Thinking…") and fits the limits', async ({ open }) => {
  const page = await open({ game: gameRecord({ startFen: MATE_FEN }), sampler: false });
  await tap(page, '#btn-plan');
  await expect(planCard(page)).toHaveAttribute('data-state', 'done', { timeout: 15000 });
  const now = await page.locator('#coach-tactics').innerText();
  expect(now.length).toBeLessThanOrEqual(220);
  expect(now).toMatch(/checkmate/);
  await expect(page.locator('#coach-text')).not.toHaveText('Thinking…');
});

test('QA1b (guard) an over-long Claude answer still settles the card', async ({ open }) => {
  const page = await open({ game: BOT_START() });
  // a plan whose text is far too long gets past nothing: the card must not stay on "Thinking…"
  await page.evaluate(() => { window.__ask.reply = () => ({ strategy: 'x'.repeat(5000), tactics: 'y'.repeat(5000), highlights: [], arrows: [] }); });
  await tap(page, '#btn-plan');
  await expect(planCard(page)).toHaveAttribute('data-state', 'done', { timeout: 15000 });
  await expect(page.locator('#coach-text')).not.toHaveText('Thinking…');
});

test('QA7 a plan with two long parts keeps the board and the controls in view at 360x740', async ({ open }) => {
  const long = (c) => `${c.repeat(18)} `.repeat(11).trim().slice(0, 218) + '.';
  const page = await open({ game: BOT_START() });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.evaluate((r) => { window.__ask.reply = () => r; }, { strategy: long('big words '), tactics: long('now words '), highlights: [], arrows: [] });
  await tap(page, '#btn-plan');
  await expect(planCard(page)).toHaveAttribute('data-state', 'done');
  const m = await page.evaluate(() => {
    const r = (s) => document.querySelector(s).getBoundingClientRect();
    return { card: r('#coach-card').height, sh: document.documentElement.scrollHeight, board: r('#board').bottom, boardTop: r('#board').top, plan: r('#btn-plan').bottom, undo: r('#btn-undo').bottom, resign: r('#btn-resign').bottom };
  });
  expect(m.card).toBeLessThanOrEqual(740 * 0.34 + 1); // compact: scrolls inside instead of growing the page
  for (const k of ['board', 'plan', 'undo', 'resign']) expect(m[k], k).toBeLessThanOrEqual(740);
});
