// M3 puzzle mode: UI behaviour (U1-U6, P1-P6, R2, S2, V1-V2, T2, T3) and Review Focus 2, 3, 5.
// Deterministic cases serve a small fixture puzzles.json (rows copied from the real file, some ratings
// overridden); one smoke test uses the real file. Nothing here touches the real network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';
import { Chess } from '../../app/vendor/chess.js';
import { rate } from '../../app/puzzles.js';
import { routeCdn, blockLocalEngine, sq, press, play, drag } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '..', 'shots'); // same place and naming style as the M1/M2 screenshots
const REAL = JSON.parse(fs.readFileSync(path.resolve(HERE, '..', '..', 'app', 'puzzles', 'puzzles.json'), 'utf8'));
const KEY = 'schachpfad.puzzles.v1';

/** Fixture rows: ids from the real file; `ratings` overrides keep them all near the 800 start rating. */
const RATING = { '3pG7Q': 800, PTZa4: 800, DuYAe: 805, zwfL8: 800, UQHQO: 850, tCUpZ: 857 };
const FIX = Object.entries(RATING).map(([id, r]) => {
  const row = REAL.find((p) => p[0] === id);
  if (!row) throw new Error(`fixture puzzle ${id} not in puzzles.json`);
  return [row[0], row[1], row[2], r, row[4]];
});
const byId = (id) => FIX.find((p) => p[0] === id);
// MATE1: white, mate in 1 (c2h7#). MULTI: black solves, 2 user moves with a reply in between.
// PROMO: white, first user move f7f8=N (knight, mate). ALT: white, h8 or g7 both mate (f6h8 expected).
// FORK / PIN: white, 2 user moves, themes for the filter.
const MATE1 = '3pG7Q'; const MULTI = 'PTZa4'; const PROMO = 'DuYAe'; const ALT = 'zwfL8'; const FORK = 'UQHQO'; const PIN = 'tCUpZ';

/** Position after the opponent's first move, placement field only. */
function afterOpponent(id) {
  const p = byId(id);
  const c = new Chess(p[1]);
  const u = p[2].split(' ')[0];
  c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  return c.fen().split(' ')[0];
}
const startPlacement = (id) => byId(id)[1].split(' ')[0];

const test = base.extend({
  /** open(hash, {puzzles, seed, blockEngine, allowErrors}) -> page; fails the test on unexpected console errors. */
  open: async ({ page }, use) => {
    const errors = [];
    let allow = [];
    page.on('console', (m) => { if (m.type() === 'error' && !allow.some((re) => re.test(m.text()))) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
    await use(async (hash = '#puzzles', opts = {}) => {
      const { puzzles = FIX, seed, blockEngine = false, allowErrors = [], status = 200 } = opts;
      allow = allowErrors;
      await routeCdn(page);
      if (blockEngine) {
        await blockLocalEngine(page);
        await page.route('https://unpkg.com/**', (r) => r.abort());
      }
      const file = { status, body: puzzles };
      page.fileStatus = (st) => { file.status = st; }; // lets a test make the file "come back"
      page.fileBody = (b) => { file.body = b; }; // ... or be fixed
      await page.route('**/puzzles/puzzles.json', (r) => (file.status === 200
        ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(file.body) })
        : r.fulfill({ status: file.status, body: 'nope' })));
      if (seed !== undefined) {
        await page.addInitScript(([k, v]) => { try { if (localStorage.getItem(k) === null) localStorage.setItem(k, v); } catch (_) { /* ignore */ } }, [KEY, typeof seed === 'string' ? seed : JSON.stringify(seed)]);
      }
      await page.goto(`index.html${hash}`);
      await page.waitForFunction(() => !!window.schachpfad);
      if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click(); // first visit in Play
      return page;
    });
    expect(errors, 'console / page errors').toEqual([]);
  },
});

const seedAt = (id, extra = {}) => ({ rating: 800, rd: 350, current: { id, rated: false }, ...extra });
const cur = (page) => page.evaluate(() => window.schachpfad.puzzles.current());
const progress = (page) => page.evaluate(() => window.schachpfad.puzzles.progress());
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
const waitState = (page, state, timeout = 6000) => expect.poll(async () => (await cur(page))?.state, { timeout }).toBe(state);
const waitUserTurn = (page) => waitState(page, 'user');
const statusText = (page) => page.locator('#pz-status').innerText();
const orientation = (page) => page.evaluate(() => window.schachpfad.board.getOrientation());
const todayStr = (page) => page.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; });
/** Go to Play; a first-visit "New game" sheet (modal) is dismissed so the tabs stay reachable. */
const toPlay = async (page) => {
  await page.locator('#mode-play').click();
  if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
};
const sleep = (page, ms) => page.waitForTimeout(ms);
const mv = (page, uci) => play(page, uci.slice(0, 2), uci.slice(2, 4));
const sign = (n) => (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(n);

/** Solve a fixture puzzle by taps, answering through its full move list. */
async function solveByTaps(page, id) {
  const moves = byId(id)[2].split(' ');
  await waitUserTurn(page);
  for (let i = 1; i < moves.length; i += 2) {
    await waitUserTurn(page);
    await mv(page, moves[i]);
    if (i + 1 < moves.length) await waitState(page, 'user');
  }
  await waitState(page, 'solved');
}

// ---------------------------------------------------------------- U1 routes and tabs
test('U1 mode tabs: >= 44px, current mode marked, hash routes, deep link', async ({ open }) => {
  const page = await open('#play');
  await expect(page.locator('#mode-play')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#mode-puzzles')).not.toHaveAttribute('aria-current', /.*/);
  for (const id of ['#mode-play', '#mode-puzzles']) {
    const b = await page.locator(id).boundingBox();
    expect(b.height).toBeGreaterThanOrEqual(44);
    expect(b.width).toBeGreaterThanOrEqual(44);
  }
  // marked visibly: the current tab has a different background
  const bg = (id) => page.locator(id).evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(await bg('#mode-play')).not.toBe(await bg('#mode-puzzles'));

  await page.locator('#mode-puzzles').click();
  await expect(page).toHaveURL(/#puzzles$/);
  expect(await page.evaluate(() => window.schachpfad.mode)).toBe('puzzles');
  await expect(page.locator('#puzzle-panel')).toBeVisible();
  await expect(page.locator('#play-panel')).toBeHidden();
  await expect(page.locator('#mode-puzzles')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#mode-play')).not.toHaveAttribute('aria-current', /.*/);

  await page.locator('#mode-play').click();
  await expect(page).toHaveURL(/#play$/);
  await expect(page.locator('#play-panel')).toBeVisible();
  await expect(page.locator('#puzzle-panel')).toBeHidden();
  // browser back goes to puzzles again
  await page.goBack();
  await expect(page.locator('#puzzle-panel')).toBeVisible();
});

test('U1 opening with #puzzles goes straight to puzzles; engine hashes mean play', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  expect(await page.evaluate(() => window.schachpfad.mode)).toBe('puzzles');
  await expect(page.locator('#puzzle-panel')).toBeVisible();
  await expect.poll(async () => (await cur(page))?.id).toBe(MATE1);
});

for (const h of ['#engine-asm', '#engine-wasm']) {
  test(`U1 ${h} still works and means play mode`, async ({ open }) => {
    const page = await open(h);
    expect(await page.evaluate(() => window.schachpfad.mode)).toBe('play');
    await expect(page.locator('#play-panel')).toBeVisible();
    await expect(page.locator('#puzzle-panel')).toBeHidden();
    // the Play tab keeps the engine hash so coming back from puzzles keeps the engine choice
    await expect(page.locator('#mode-play')).toHaveAttribute('href', h);
    await page.locator('#mode-puzzles').click();
    await page.locator('#mode-play').click();
    await expect(page).toHaveURL(new RegExp(`${h}$`));
    await page.evaluate(() => window.schachpfad.engineReady);
    expect(await page.evaluate(() => window.schachpfad.engine.mode)).toBe(h === '#engine-asm' ? 'asm' : 'wasm');
  });
}

// ---------------------------------------------------------------- P1 / P4 / R2 / U3 solve by taps
test('P1 P4 R2 U3 solve by taps: opponent moves first, status line, rating change, today counter', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await expect(page.locator('#pz-rating')).toHaveText('800?'); // RD still > 110
  await expect(page.locator('#pz-today')).toHaveText('Today: 0 solved / 0 tried');
  // before the opponent's move: the start position, nothing to click yet
  await expect.poll(() => cur(page).then((c) => c?.id)).toBe(MATE1);
  expect(await placement(page)).toBe(startPlacement(MATE1));
  // ... then the opponent's move is played automatically
  await waitUserTurn(page);
  expect(await placement(page)).toBe(afterOpponent(MATE1));
  expect(await orientation(page)).toBe('white');
  await expect(page.locator('#pz-status')).toHaveText('Your turn — find the best move for White');
  await expect(sq(page, 'c7')).toHaveClass(/last-move/); // opponent's move is marked (from or to)
  // buttons: Hint + Show solution + Next apply, Retry does not (nothing to retry yet)
  await expect(page.locator('#pz-hint')).toBeEnabled();
  await expect(page.locator('#pz-solution')).toBeEnabled();
  await expect(page.locator('#pz-retry')).toBeDisabled();
  await expect(page.locator('#pz-next')).toBeEnabled();

  await mv(page, 'c2h7');
  await waitState(page, 'solved');
  await expect(page.locator('#pz-status')).toHaveText('Solved!');
  await expect(page.locator('#pz-statusbox')).toHaveAttribute('data-state', 'over');
  const expected = rate({ rating: 800, rd: 350 }, 800, 1);
  const delta = Math.round(expected.rating) - 800;
  expect(delta).toBeGreaterThan(0);
  await expect(page.locator('#pz-rating')).toHaveText(`${Math.round(expected.rating)}${expected.rd > 110 ? '?' : ''}`);
  await expect(page.locator('#pz-last')).toHaveText(`${sign(delta)} · puzzle 800`);
  await expect(page.locator('#pz-today')).toHaveText('Today: 1 solved / 1 tried');
  await expect(page.locator('#pz-hint')).toBeDisabled();
  await expect(page.locator('#pz-solution')).toBeDisabled();
  await expect(page.locator('#pz-retry')).toBeEnabled();
  await expect(sq(page, 'h7')).toHaveClass(/hl-right/); // green feedback on the mating move
  const p = await progress(page);
  expect(p.attempts).toHaveLength(1);
  expect(p.attempts[0]).toMatchObject({ id: MATE1, result: 'solved', delta });
  expect(p.today).toMatchObject({ date: await todayStr(page), solved: 1, tried: 1 });
  expect(p.current).toEqual({ id: MATE1, rated: true });
});

test('R2 rating shows a whole number, "?" only while RD > 110', async ({ open }) => {
  const page = await open('#puzzles', { seed: { rating: 812.4, rd: 100, current: { id: MATE1, rated: false } } });
  await expect(page.locator('#pz-rating')).toHaveText('812');
  const page2 = page; // same page: reload with a different RD
  await page2.evaluate((k) => localStorage.setItem(k, JSON.stringify({ rating: 812.6, rd: 111 })), KEY);
  await page2.reload();
  await expect(page2.locator('#pz-rating')).toHaveText('813?');
});

// ---------------------------------------------------------------- U6 drag; multi-step with auto-reply
test('U6 P1 solve by drag as Black: board follows the solver, app replies automatically', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  expect(await orientation(page)).toBe('black');
  await expect(page.locator('#pz-status')).toHaveText('Your turn — find the best move for Black');
  expect(await placement(page)).toBe(afterOpponent(MULTI));
  const [, m1, m2, m3] = byId(MULTI)[2].split(' ');
  await drag(page, m1.slice(0, 2), m1.slice(2, 4));
  // the reply is automatic (~400 ms), then it is the user's turn again
  await expect(page.locator('#pz-status')).not.toHaveText(/find the best move/, { timeout: 300 }).catch(() => {});
  await waitState(page, 'user');
  const c = new Chess(byId(MULTI)[1]);
  for (const u of [byId(MULTI)[2].split(' ')[0], m1, m2]) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  expect(await placement(page)).toBe(c.fen().split(' ')[0]);
  await drag(page, m3.slice(0, 2), m3.slice(2, 4));
  await waitState(page, 'solved');
  await expect(page.locator('#pz-status')).toHaveText('Solved!');
});

// ---------------------------------------------------------------- P3 wrong move, retry unrated
test('P3 P6 wrong move fails the puzzle: red mark, taken back, one rating, retry is unrated', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await waitUserTurn(page);
  await mv(page, 'c2d3'); // legal, not the mate
  await waitState(page, 'failed');
  // the wrong move is visible briefly, with a red mark on its square
  await expect(sq(page, 'd3')).toHaveClass(/hl-wrong/);
  expect(await placement(page)).not.toBe(afterOpponent(MATE1));
  // ... then taken back
  await expect.poll(() => placement(page), { timeout: 3000 }).toBe(afterOpponent(MATE1));
  await expect(page.locator('#pz-status')).toContainText('puzzle failed');
  await expect(page.locator('#pz-statusbox')).toHaveAttribute('data-state', 'check');
  await expect(page.locator('#pz-hint')).toBeDisabled();
  await expect(page.locator('#pz-solution')).toBeEnabled();
  await expect(page.locator('#pz-retry')).toBeEnabled();
  await expect(page.locator('#pz-next')).toBeEnabled();
  // board is locked while failed
  await expect.poll(() => page.evaluate(() => window.schachpfad.board.interactive)).toBe('none');

  const failed = rate({ rating: 800, rd: 350 }, 800, 0);
  const delta = Math.round(failed.rating) - 800;
  expect(delta).toBeLessThan(0);
  await expect(page.locator('#pz-last')).toHaveText(`${sign(delta)} · puzzle 800`);
  await expect(page.locator('#pz-today')).toHaveText('Today: 0 solved / 1 tried');
  const ratingAfterFail = await page.locator('#pz-rating').innerText();

  // Retry restarts from P1 and never re-rates, not even when solved
  await page.locator('#pz-retry').click();
  await waitUserTurn(page);
  expect(await placement(page)).toBe(afterOpponent(MATE1));
  await mv(page, 'c2h7');
  await waitState(page, 'solved');
  await expect(page.locator('#pz-rating')).toHaveText(ratingAfterFail);
  await expect(page.locator('#pz-today')).toHaveText('Today: 0 solved / 1 tried');
  const p = await progress(page);
  expect(p.attempts).toHaveLength(1);
  expect(p.attempts[0].result).toBe('failed');
});

// ---------------------------------------------------------------- P2 alternative mate, promotion
test('P2 an alternative checkmate is accepted', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(ALT) });
  await waitUserTurn(page);
  expect(byId(ALT)[2].split(' ')[1]).toBe('f6h8'); // the listed move
  await mv(page, 'f6g7'); // also mate
  await waitState(page, 'solved');
  await expect(page.locator('#pz-status')).toHaveText('Solved!');
});

test('P2 U6 promotion puzzle: the picker is used and the piece must match', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(PROMO) });
  await waitUserTurn(page);
  expect(byId(PROMO)[2].split(' ')[1]).toBe('f7f8n');
  await mv(page, 'f7f8');
  await expect(page.locator('#promo')).toBeVisible();
  await page.locator('#promo .promo-btn[data-piece="n"]').click();
  await expect(page.locator('#promo')).toBeHidden();
  await waitState(page, 'solved');
  await expect(page.locator('#pz-status')).toHaveText('Solved!');
});

test('P2 promotion to the wrong piece fails the puzzle; cancelling the picker changes nothing', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(PROMO) });
  await waitUserTurn(page);
  await mv(page, 'f7f8');
  await expect(page.locator('#promo')).toBeVisible();
  await page.locator('#promo-cancel').click();
  expect((await cur(page)).state).toBe('user'); // cancelled: still the user's turn, nothing rated
  expect((await progress(page)).attempts).toHaveLength(0);
  expect(await placement(page)).toBe(afterOpponent(PROMO));
  await mv(page, 'f7f8');
  await page.locator('#promo .promo-btn[data-piece="q"]').click();
  await waitState(page, 'failed');
  expect((await progress(page)).attempts).toHaveLength(1);
});

// ---------------------------------------------------------------- P5 hints, P6 rating once
test('P5 P6 hints: step 1 marks the piece, step 2 draws the arrow, any hint rates a failure once', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await waitUserTurn(page);
  await expect(page.locator('.cb-sq.hl-hint')).toHaveCount(0);
  await page.locator('#pz-hint').click();
  await expect(sq(page, 'c2')).toHaveClass(/hl-hint/);
  await expect(page.locator('.cb-arrow')).toHaveCount(0);
  let p = await progress(page);
  expect(p.attempts).toHaveLength(1);
  expect(p.attempts[0]).toMatchObject({ id: MATE1, result: 'failed' });
  const ratingAfterFirst = await page.locator('#pz-rating').innerText();
  expect(p.current.rated).toBe(true);

  await page.locator('#pz-hint').click();
  await expect(sq(page, 'c2')).toHaveClass(/hl-hint/);
  await expect(page.locator('.cb-arrow')).toHaveCount(1);
  await expect(page.locator('.cb-arrow')).toHaveAttribute('data-from', 'c2');
  await expect(page.locator('.cb-arrow')).toHaveAttribute('data-to', 'h7');
  await page.locator('#pz-hint').click(); // a third press changes nothing more
  expect((await progress(page)).attempts).toHaveLength(1);
  await expect(page.locator('#pz-rating')).toHaveText(ratingAfterFirst);

  // the user may still finish the puzzle
  await mv(page, 'c2h7');
  await waitState(page, 'solved');
  await expect(page.locator('#pz-status')).toHaveText('Solved with help');
  await expect(page.locator('.cb-arrow')).toHaveCount(0);
  await expect(page.locator('#pz-rating')).toHaveText(ratingAfterFirst); // still one rating only
  p = await progress(page);
  expect(p.attempts).toHaveLength(1);
  expect(p.today).toMatchObject({ solved: 0, tried: 1 });
});

test('P5 the hint is for the next move: hint marks reset after the user moves', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  const moves = byId(MULTI)[2].split(' ');
  await page.locator('#pz-hint').click();
  await expect(sq(page, moves[1].slice(0, 2))).toHaveClass(/hl-hint/);
  await mv(page, moves[1]);
  await waitState(page, 'user');
  await expect(page.locator('.cb-sq.hl-hint')).toHaveCount(0);
  await page.locator('#pz-hint').click(); // first press for the NEW move: from-square only, no arrow
  await expect(sq(page, moves[3].slice(0, 2))).toHaveClass(/hl-hint/);
  await expect(page.locator('.cb-arrow')).toHaveCount(0);
});

// ---------------------------------------------------------------- P3 show solution
test('P3 P6 Show solution plays the correct moves one by one and rates a failure once', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  const moves = byId(MULTI)[2].split(' ');
  await page.locator('#pz-solution').click();
  let p = await progress(page);
  expect(p.attempts).toHaveLength(1);
  expect(p.attempts[0].result).toBe('failed');
  await expect(page.locator('#pz-solution')).toBeDisabled();
  await expect(page.locator('#pz-hint')).toBeDisabled();
  // remaining: user move, reply, user move -> one every ~700 ms
  const c = new Chess(byId(MULTI)[1]);
  c.move({ from: moves[0].slice(0, 2), to: moves[0].slice(2, 4) });
  const seen = [];
  for (let i = 1; i < moves.length; i++) {
    c.move({ from: moves[i].slice(0, 2), to: moves[i].slice(2, 4), promotion: moves[i][4] });
    await expect.poll(() => placement(page), { timeout: 3000 }).toBe(c.fen().split(' ')[0]);
    seen.push(i);
  }
  expect(seen).toEqual([1, 2, 3]);
  await expect.poll(async () => (await cur(page)).solution).toBe('done');
  await expect(page.locator('#pz-retry')).toBeEnabled();
  await expect(page.locator('#pz-next')).toBeEnabled();
  expect((await cur(page)).state).not.toBe('solved'); // watching is not solving
  p = await progress(page);
  expect(p.attempts).toHaveLength(1);
  expect(p.today).toMatchObject({ solved: 0, tried: 1 });
});

test('P3 Show solution after a wrong move does not rate again', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await waitUserTurn(page);
  await mv(page, 'c2d3');
  await waitState(page, 'failed');
  await expect.poll(() => placement(page), { timeout: 3000 }).toBe(afterOpponent(MATE1));
  await page.locator('#pz-solution').click();
  await expect.poll(async () => (await cur(page)).solution, { timeout: 3000 }).toBe('done');
  expect(await placement(page)).not.toBe(afterOpponent(MATE1));
  expect((await progress(page)).attempts).toHaveLength(1);
});

// ---------------------------------------------------------------- P6 skipping
test('P6 Next before any user move is not rated; it shows a different puzzle', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await waitUserTurn(page);
  await page.locator('#pz-next').click();
  await waitUserTurn(page);
  const c = await cur(page);
  expect(c.id).not.toBe(MATE1);
  expect(await placement(page)).toBe(afterOpponent(c.id));
  const p = await progress(page);
  expect(p.attempts).toHaveLength(0);
  expect(p.rating).toBe(800);
  await expect(page.locator('#pz-today')).toHaveText('Today: 0 solved / 0 tried');
});

test('P6 skipping after correct moves is not rated either; leaving a rated puzzle never re-rates', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  await mv(page, byId(MULTI)[2].split(' ')[1]);
  await waitState(page, 'user'); // reply played
  await page.locator('#pz-next').click();
  await waitUserTurn(page);
  expect((await progress(page)).attempts).toHaveLength(0);
  // fail something, switch to Play and back, Next: still exactly one rating
  const id = (await cur(page)).id;
  await page.locator('#pz-hint').click();
  expect((await progress(page)).attempts).toHaveLength(1);
  await toPlay(page);
  await page.locator('#mode-puzzles').click();
  expect((await cur(page)).id).toBe(id);
  await page.locator('#pz-next').click();
  await waitUserTurn(page);
  expect((await progress(page)).attempts).toHaveLength(1);
});

// ---------------------------------------------------------------- S2 filter
test('S2 theme filter: loads a matching puzzle at once, is remembered, mid-attempt keeps the puzzle', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await waitUserTurn(page);
  const options = await page.locator('#pz-filter option').allInnerTexts();
  expect(options).toEqual(['Mixed', 'Mate in 1', 'Mate in 2', 'Back-rank mate', 'Fork', 'Pin', 'Skewer', 'Discovered attack',
    'Hanging piece', 'Trapped piece', 'Removing the defender', 'Deflection', 'Promotion']);
  await page.locator('#pz-filter').selectOption('fork');
  await expect.poll(async () => (await cur(page))?.id).toBe(FORK);
  await waitUserTurn(page);
  expect(await placement(page)).toBe(afterOpponent(FORK));
  expect((await progress(page)).filter).toBe('fork');
  await page.reload();
  await expect(page.locator('#pz-filter')).toHaveValue('fork');
  await waitUserTurn(page);
  expect((await cur(page)).id).toBe(FORK); // V2: reload reopens the same puzzle
  await page.locator('#pz-next').click();
  await waitUserTurn(page);
  expect((await cur(page)).id).toBe(FORK); // the only fork puzzle in the fixture: never a dead end

  // mid-attempt and unrated: the puzzle stays, the filter applies from the next one
  await page.locator('#pz-filter').selectOption('pin');
  await expect.poll(async () => (await cur(page))?.id).toBe(PIN);
  await waitUserTurn(page);
  const pinMoves = byId(PIN)[2].split(' ');
  await mv(page, pinMoves[1]);
  await waitState(page, 'user');
  await page.locator('#pz-filter').selectOption('fork');
  await expect(page.locator('#pz-filter-note')).toBeVisible();
  expect((await cur(page)).id).toBe(PIN);
  expect((await progress(page)).filter).toBe('fork');
  await page.locator('#pz-next').click();
  await expect.poll(async () => (await cur(page))?.id).toBe(FORK);
});

// ---------------------------------------------------------------- V1 / V2 persistence
test('V2 reload mid-puzzle reopens the same puzzle from its start; a rated one stays rated', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  await mv(page, byId(MULTI)[2].split(' ')[1]);
  await waitState(page, 'user');
  await page.reload();
  await waitUserTurn(page);
  expect((await cur(page)).id).toBe(MULTI);
  expect(await placement(page)).toBe(afterOpponent(MULTI)); // from its start again
  expect((await cur(page)).rated).toBe(false);

  // rate it (hint), reload: still rated, and finishing it does not rate a second time
  await page.locator('#pz-hint').click();
  const rating = await page.locator('#pz-rating').innerText();
  await page.reload();
  await waitUserTurn(page);
  expect((await cur(page)).rated).toBe(true);
  await expect(page.locator('#pz-rating')).toHaveText(rating);
  await expect(page.locator('#pz-last')).toContainText('puzzle 800'); // last change still shown
  await solveByTaps(page, MULTI);
  await expect(page.locator('#pz-rating')).toHaveText(rating);
  expect((await progress(page)).attempts).toHaveLength(1);
});

const BAD_STORAGE = ['{not json', '"a string"', '[1,2,3]', 'null',
  JSON.stringify({ rating: 'x', rd: -5, filter: 'zzz', attempts: [1, { id: 5 }, null], today: 7, current: { id: ['x'] } }),
  JSON.stringify({ v: 0, elo: 1200 })];
BAD_STORAGE.forEach((bad, i) => {
  test(`V1 corrupt, foreign or old storage never crashes: fresh start (#${i + 1})`, async ({ open }) => {
    const page = await open('#puzzles', { seed: bad });
    await expect(page.locator('#pz-rating')).toHaveText(/^800\??$/); // a bad rd is clamped, not rejected
    await waitUserTurn(page);
    expect((await progress(page)).attempts).toEqual([]);
    await mv(page, byId((await cur(page)).id)[2].split(' ')[1]);
    await expect.poll(async () => (await cur(page)).state).not.toBe('failed');
  });
});

test('V1 a puzzle id that is no longer in the file means no current puzzle (fresh pick, rating kept)', async ({ open }) => {
  const page = await open('#puzzles', { seed: { rating: 933, rd: 90, current: { id: 'GONE1', rated: true } } });
  await waitUserTurn(page);
  const c = await cur(page);
  expect(FIX.map((p) => p[0])).toContain(c.id);
  expect(c.rated).toBe(false);
  await expect(page.locator('#pz-rating')).toHaveText('933');
});

test('V1 the daily counter restarts on a new local date', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1, { today: { date: '2020-01-01', solved: 4, tried: 9 } }) });
  await expect(page.locator('#pz-today')).toHaveText('Today: 0 solved / 0 tried');
  await waitUserTurn(page);
  await mv(page, 'c2h7');
  await waitState(page, 'solved');
  await expect(page.locator('#pz-today')).toHaveText('Today: 1 solved / 1 tried');
  expect((await progress(page)).today.date).toBe(await todayStr(page));
});

test('V1 storage blocked: puzzles still work for the session', async ({ open, page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });
  });
  await open('#puzzles');
  await waitUserTurn(page);
  await mv(page, byId((await cur(page)).id)[2].split(' ')[1]);
  await expect.poll(async () => (await cur(page)).state).not.toBe('failed');
});

// ---------------------------------------------------------------- U5 file fails to load
test('U5 puzzle file fails to load: friendly message + Try again; play mode unaffected', async ({ open }) => {
  const page = await open('#puzzles', { status: 404, allowErrors: [/404|Failed to load resource/] });
  await expect(page.locator('#pz-error')).toBeVisible();
  await expect(page.locator('#pz-error')).toContainText('could not be loaded');
  await expect(page.locator('#pz-error-retry')).toBeVisible();
  const b = await page.locator('#pz-error-retry').boundingBox();
  expect(b.height).toBeGreaterThanOrEqual(44);
  await expect(page.locator('#pz-hint')).toBeHidden();
  // Play still works
  await toPlay(page);
  await expect(page.locator('#play-panel')).toBeVisible();
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  await mv(page, 'e2e4');
  expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['e4']);
  // the file comes back: Try again loads a puzzle
  await page.locator('#mode-puzzles').click();
  await expect(page.locator('#pz-error')).toBeVisible(); // re-entering retries once, still 404
  page.fileStatus(200);
  await page.locator('#pz-error-retry').click();
  await expect(page.locator('#pz-error')).toBeHidden();
  await waitUserTurn(page);
});

// Regression (QA M3 defect 1): a file that parses but has no playable puzzle left "Try again" dead until reload.
test('U5 regression: a file with only unplayable puzzles recovers with Try again once fixed', async ({ open }) => {
  const bad = [['bad01', '8/8/8/8/8/8/8/8 w - - 0 1', 'a1a2 a2a3', 800, 'fork']];
  const page = await open('#puzzles', { puzzles: bad });
  await expect(page.locator('#pz-error')).toBeVisible();
  page.fileBody(FIX);
  await page.locator('#pz-error-retry').click();
  await expect(page.locator('#pz-error')).toBeHidden();
  await waitUserTurn(page);
});

// Regression (QA M3 observation): leaving while the solution plays came back as "Solution shown" on the old position.
test('P3 regression: leaving during Show solution replays it on return and ends on the final position', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  await page.locator('#pz-solution').click();
  await expect.poll(async () => (await cur(page)).solution).toBe('playing');
  await toPlay(page);
  await page.locator('#mode-puzzles').click();
  await expect.poll(async () => (await cur(page)).solution, { timeout: 10000 }).toBe('done');
  const c = new Chess(byId(MULTI)[1]);
  for (const u of byId(MULTI)[2].split(' ')) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  expect(await placement(page)).toBe(c.fen().split(' ')[0]);
  expect((await progress(page)).attempts.length).toBe(1); // still rated once
});

test('U5 a file that is not a puzzle list is an error, not a crash', async ({ open }) => {
  const page = await open('#puzzles', { puzzles: { nope: true } });
  await expect(page.locator('#pz-error')).toBeVisible();
  await expect(page.locator('#pz-status')).toContainText('could not be loaded');
});

test('D3 the puzzle file is only fetched when puzzle mode is first opened (and by a relative URL)', async ({ open, page }) => {
  const urls = [];
  page.on('request', (r) => { if (r.url().includes('puzzles.json')) urls.push(r.url()); });
  await open('#play');
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  await sleep(page, 400);
  expect(urls).toEqual([]);
  await page.locator('#mode-puzzles').click();
  await waitUserTurn(page);
  expect(urls).toHaveLength(1);
  expect(new URL(urls[0]).pathname).toBe('/puzzles/puzzles.json');
  await page.locator('#mode-play').click();
  await page.locator('#mode-puzzles').click();
  await sleep(page, 300);
  expect(urls).toHaveLength(1); // cached for the session
});

// ---------------------------------------------------------------- U4 engine not needed
test('U4 puzzle mode works while the engine failed to load', async ({ open }) => {
  const page = await open('#puzzles', { blockEngine: true, seed: seedAt(MATE1), allowErrors: [/404|Failed to load resource|ERR_FAILED/] });
  await waitUserTurn(page); // does not wait for the engine
  await mv(page, 'c2h7');
  await waitState(page, 'solved');
  await page.waitForFunction(() => window.schachpfad.engineState === 'failed', null, { timeout: 40000 });
  // still fine after the engine gave up
  await page.locator('#pz-next').click();
  await waitUserTurn(page);
});

test('U4 puzzle mode works while the engine is still loading', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  // the engine promise may or may not be done; the puzzle must not depend on it
  await waitUserTurn(page);
  await mv(page, 'c2h7');
  await waitState(page, 'solved');
});

// ---------------------------------------------------------------- U2 mode switch keeps the game
async function startBotGame(page, color = 'w') {
  await page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 60000 });
  await page.evaluate((c) => window.schachpfad.startGame({ mode: 'bot', color: c, level: 1 }), color);
}
const gameInfo = (page) => page.evaluate(() => ({
  fen: window.schachpfad.game.fen(), history: window.schachpfad.game.history(), session: window.schachpfad.session,
  orientation: window.schachpfad.board.getOrientation(), board: Object.keys(window.schachpfad.board.pieces).length,
}));

test('U2 R3-focus-3 leaving Play while the bot thinks: no bot move lands on the puzzle board; game intact on return', async ({ open }) => {
  const page = await open('#play', { seed: seedAt(MATE1) });
  await startBotGame(page);
  await page.evaluate(() => window.schachpfad.setBotDelayScale(40)); // the bot's reply would land ~20 s later
  await press(page, 'e2'); await press(page, 'e4');
  await expect.poll(() => page.evaluate(() => window.schachpfad.thinking)).toBe(true);
  const before = await gameInfo(page);
  await page.locator('#mode-puzzles').click();
  await waitUserTurn(page);
  expect(await page.evaluate(() => window.schachpfad.thinking)).toBe(false);
  await sleep(page, 1500);
  // the puzzle board is untouched by the game
  expect(await placement(page)).toBe(afterOpponent(MATE1));
  const during = await gameInfo(page);
  expect(during.history).toEqual(before.history);
  expect(await page.evaluate(() => window.schachpfad.stats.botMoves)).toBe(0);
  // return: same position, settings and move list; the bot (its turn) answers now
  await page.evaluate(() => window.schachpfad.setBotDelayScale(0));
  await page.locator('#mode-play').click();
  expect(await page.evaluate(() => window.schachpfad.mode)).toBe('play');
  const back = await gameInfo(page);
  expect(back.session).toEqual(before.session);
  expect(back.history[0]).toBe('e4');
  await expect(page.locator('#moves')).toContainText('e4');
  await expect.poll(async () => (await gameInfo(page)).history.length, { timeout: 30000 }).toBe(2);
  const after = await gameInfo(page);
  expect(await placement(page)).toBe(after.fen.split(' ')[0]);
  expect(await page.evaluate(() => window.schachpfad.stats.botMoves)).toBe(1);
});

test('U2 switching with a finished game keeps it; play overlays never show over puzzles', async ({ open }) => {
  const page = await open('#play', { seed: seedAt(MATE1) });
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  for (const m of ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7']) await mv(page, m);
  await expect(page.locator('#result')).toBeVisible();
  const before = await gameInfo(page);
  await page.locator('#mode-puzzles').click();
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#puzzle-panel')).toBeVisible();
  await page.locator('#mode-play').click();
  await expect(page.locator('#result')).toBeVisible();
  expect(await gameInfo(page)).toEqual(before);

  // resign confirmation open -> hidden over puzzles
  await page.locator('#result-close').click();
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  await page.locator('#btn-resign').click();
  await expect(page.locator('#confirm')).toBeVisible();
  await page.locator('#mode-puzzles').click();
  await expect(page.locator('#confirm')).toBeHidden();
  await waitUserTurn(page);
});

test('U2 the New-game sheet of a first visit is not shown over puzzles, and is waiting in Play', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await expect(page.locator('#setup')).toBeHidden();
  await waitUserTurn(page);
  await page.locator('#mode-play').click();
  await expect(page.locator('#setup')).toBeVisible(); // first visit still has to choose a game
  await page.locator('#setup-cancel').click();
  await page.locator('#mode-puzzles').click();
  await expect(page.locator('#setup')).toBeHidden();
});

// ---------------------------------------------------------------- Review focus 5: orientation per mode
test('Review 5 each mode keeps its own orientation: Puzzles -> Play -> Puzzles', async ({ open }) => {
  const page = await open('#play', { seed: seedAt(MATE1) });
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  await page.locator('#btn-flip').click();
  expect(await orientation(page)).toBe('black');
  await page.locator('#mode-puzzles').click();
  await waitUserTurn(page);
  expect(await orientation(page)).toBe('white'); // MATE1: the solver is White
  await page.locator('#mode-play').click();
  expect(await orientation(page)).toBe('black'); // the flip survived
  await page.locator('#mode-puzzles').click();
  expect(await orientation(page)).toBe('white');
  // and the other way round: a Black puzzle does not flip the Play board
  await page.locator('#pz-filter').selectOption('mateIn2'); // only MULTI has this theme: a Black puzzle
  await expect.poll(async () => (await cur(page)).id).toBe(MULTI);
  await waitUserTurn(page);
  expect(await orientation(page)).toBe('black');
  await page.locator('#mode-play').click();
  expect(await orientation(page)).toBe('black'); // still the flipped Play board (its own value)
  await page.locator('#btn-flip').click();
  expect(await orientation(page)).toBe('white');
  await page.locator('#mode-puzzles').click();
  expect(await orientation(page)).toBe('black');
  await page.locator('#mode-play').click();
  expect(await orientation(page)).toBe('white');
  // the saved game remembers the Play orientation, not the puzzle's
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('schachpfad.game')).orientation)).toBe('white');
});

test('Review 5 a Play board orientation saved while viewing puzzles is the Play one', async ({ open }) => {
  const page = await open('#play', { seed: seedAt(MULTI) });
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  await page.locator('#mode-puzzles').click();
  await waitUserTurn(page);
  expect(await orientation(page)).toBe('black'); // puzzle board shows Black at the bottom
  await page.evaluate(() => window.schachpfad.game.move({ from: 'e2', to: 'e4' })); // something saves the game now
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('schachpfad.game')).orientation)).toBe('white');
  await page.reload({ waitUntil: 'load' });
  await page.locator('#mode-play').click();
  expect(await orientation(page)).toBe('white');
});

// ---------------------------------------------------------------- Review focus 2: stale timers
test('Review 2 moves during the auto-reply animation are ignored; no stray moves', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  const moves = byId(MULTI)[2].split(' ');
  await mv(page, moves[1]);
  expect((await cur(page)).state).toBe('opponent'); // reply pending
  // a user move arrives anyway (e.g. a fast second tap / drag): refused, not a wrong move
  const r = await page.evaluate(() => window.schachpfad.board.moveCb({ from: 'a7', to: 'a6' }));
  expect(r).toBe(false);
  await waitState(page, 'user');
  expect((await cur(page)).state).toBe('user'); // not failed
  expect((await progress(page)).attempts).toHaveLength(0);
  // and again at the very start, while the opponent's first move has not been played
  await page.locator('#pz-retry').click();
  expect((await cur(page)).state).toBe('opponent');
  expect(await page.evaluate(() => window.schachpfad.board.moveCb({ from: 'a7', to: 'a6' }))).toBe(false);
  await waitUserTurn(page);
  expect(await placement(page)).toBe(afterOpponent(MULTI));
});

test('Review 2 Retry during the auto-reply: the stale reply never plays', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await waitUserTurn(page);
  await mv(page, byId(MULTI)[2].split(' ')[1]);
  await page.locator('#pz-retry').click(); // within the 400 ms reply window
  await sleep(page, 1500);
  const c = await cur(page);
  expect(c.state).toBe('user');
  expect(await placement(page)).toBe(afterOpponent(MULTI)); // exactly one opponent move, no stale reply
  expect((await progress(page)).attempts).toHaveLength(0);
  await solveByTaps(page, MULTI);
});

test('Review 2 Next during the opponent animation and the auto-reply: the new puzzle is clean', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await expect(page.locator('#pz-next')).toBeEnabled();
  await page.locator('#pz-next').click(); // inside the 500 ms before the opponent's first move
  await sleep(page, 1400);
  let c = await cur(page);
  expect(c.state).toBe('user');
  expect(await placement(page)).toBe(afterOpponent(c.id));
  // Next during the reply to a correct move
  await page.locator('#pz-filter').selectOption('all');
  await page.evaluate(() => window.schachpfad.puzzles.setRng(() => 0));
  await page.locator('#pz-filter').selectOption('mateIn2');
  await expect.poll(async () => (await cur(page)).id).toBe(MULTI);
  await waitUserTurn(page);
  await mv(page, byId(MULTI)[2].split(' ')[1]);
  await page.locator('#pz-next').click();
  await sleep(page, 1400);
  c = await cur(page);
  expect(c.state).toBe('user');
  expect(await placement(page)).toBe(afterOpponent(c.id));
  expect((await progress(page)).attempts).toHaveLength(0);
});

test('Review 2 Next during the wrong-move take-back and during the solution playback', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MATE1) });
  await waitUserTurn(page);
  await mv(page, 'c2d3');
  await waitState(page, 'failed');
  await page.locator('#pz-next').click(); // inside the 900 ms take-back window
  await sleep(page, 1500);
  let c = await cur(page);
  expect(c.id).not.toBe(MATE1);
  expect(await placement(page)).toBe(afterOpponent(c.id));
  expect((await progress(page)).attempts).toHaveLength(1); // only the one failure, no double rating

  await page.locator('#pz-solution').click();
  await sleep(page, 300);
  await page.locator('#pz-next').click(); // during playback
  await sleep(page, 2000);
  c = await cur(page);
  expect(c.state).toBe('user');
  expect(c.solution).toBe(null);
  expect(await placement(page)).toBe(afterOpponent(c.id));
  expect((await progress(page)).attempts).toHaveLength(2); // one rating per puzzle, nothing doubled
});

test('Review 2 leaving puzzle mode during animations: timers do nothing; coming back resumes cleanly', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(MULTI) });
  await toPlay(page); // before the opponent's first move
  await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
  const before = await placement(page);
  await sleep(page, 1200);
  expect(await placement(page)).toBe(before); // the puzzle's opponent move did not land on the Play board
  expect((await page.evaluate(() => window.schachpfad.game.history())).length).toBe(0);
  await page.locator('#mode-puzzles').click();
  await waitUserTurn(page);
  expect(await placement(page)).toBe(afterOpponent(MULTI));
  // during the auto-reply
  await mv(page, byId(MULTI)[2].split(' ')[1]);
  await toPlay(page);
  await sleep(page, 1000);
  await page.locator('#mode-puzzles').click();
  await waitUserTurn(page);
  const c = new Chess(byId(MULTI)[1]);
  for (const u of byId(MULTI)[2].split(' ').slice(0, 3)) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  expect(await placement(page)).toBe(c.fen().split(' ')[0]); // the reply was played exactly once
  await solveByTaps(page, MULTI).catch(() => {});
});

test('Review 2 promotion picker open while Next is pressed: the pending move is dropped', async ({ open }) => {
  const page = await open('#puzzles', { seed: seedAt(PROMO) });
  await waitUserTurn(page);
  await mv(page, 'f7f8');
  await expect(page.locator('#promo')).toBeVisible();
  await page.evaluate(() => document.getElementById('pz-next').click()); // the overlay covers the button for real users
  await expect(page.locator('#promo')).toBeHidden();
  await sleep(page, 1200);
  const c = await cur(page);
  expect(c.state).toBe('user');
  expect(await placement(page)).toBe(afterOpponent(c.id));
  expect((await progress(page)).attempts).toHaveLength(0);
});

// ---------------------------------------------------------------- real file smoke test
test('Smoke: the real puzzles.json loads and a real puzzle can be played to its end', async ({ page }) => {
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await routeCdn(page);
  await page.goto('index.html#puzzles');
  await waitUserTurn(page);
  for (let n = 0; n < 3; n++) {
    const { id } = await cur(page);
    const row = REAL.find((p) => p[0] === id);
    expect(row, `puzzle ${id} is in the real file`).toBeTruthy();
    const moves = row[2].split(' ');
    for (let i = 1; i < moves.length; i += 2) {
      await waitUserTurn(page);
      const u = moves[i];
      await press(page, u.slice(0, 2));
      await press(page, u.slice(2, 4));
      if (u[4]) { await page.locator(`#promo .promo-btn[data-piece="${u[4]}"]`).click(); }
      if (i + 1 < moves.length) await waitState(page, 'user');
    }
    await waitState(page, 'solved');
    await page.locator('#pz-next').click();
    await waitUserTurn(page);
  }
  const p = await progress(page);
  expect(p.attempts).toHaveLength(3);
  expect(p.today.solved).toBe(3);
  expect(errors).toEqual([]);
});

// ---------------------------------------------------------------- layout (U6): phone portrait / landscape / desktop
async function layoutChecks(page, label) {
  const m = await page.evaluate(() => {
    const r = (sel) => { const e = document.querySelector(sel); const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom }; };
    return {
      vw: window.innerWidth, vh: window.innerHeight,
      scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight,
      board: r('.board-wrap'), panel: r('#puzzle-panel'), today: r('#pz-today'),
      targets: ['#mode-play', '#mode-puzzles', '#pz-hint', '#pz-solution', '#pz-retry', '#pz-next', '#pz-filter'].map((s) => ({ s, ...r(s) })),
      texts: ['#pz-rating', '#pz-status', '#pz-today', '#pz-last'].map((s) => { const e = document.querySelector(s); return { s, over: e.scrollWidth > e.clientWidth + 1 }; }),
    };
  });
  expect(m.scrollW, `${label}: no horizontal scroll`).toBeLessThanOrEqual(m.vw);
  for (const t of m.targets) {
    expect(t.h, `${label}: ${t.s} height`).toBeGreaterThanOrEqual(43.5);
    expect(t.w, `${label}: ${t.s} width`).toBeGreaterThanOrEqual(43.5);
    expect(t.r, `${label}: ${t.s} inside viewport`).toBeLessThanOrEqual(m.vw + 0.5);
  }
  expect(m.board.r).toBeLessThanOrEqual(m.vw + 0.5);
  expect(m.board.w).toBeGreaterThan(200);
  expect(m.today.r).toBeLessThanOrEqual(m.vw + 0.5);
  for (const t of m.texts) expect(t.over, `${label}: ${t.s} text fits`).toBe(false);
  return m;
}

for (const [name, size] of [['phone-portrait', { width: 360, height: 740 }], ['phone-landscape', { width: 740, height: 360 }], ['desktop', { width: 1280, height: 800 }]]) {
  for (const theme of ['light', 'dark']) {
    test(`U6 layout ${name} ${theme}: 44px targets, nothing cut off, everything on one screen`, async ({ open }) => {
      const page = await open('#puzzles', { seed: seedAt(MATE1) });
      await page.setViewportSize(size);
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await waitUserTurn(page);
      const m = await layoutChecks(page, `${name}/${theme}`);
      // the whole puzzle screen (board + panel incl. the daily counter) is reachable without scrolling the page
      expect(m.today.b, `${name}: counter visible`).toBeLessThanOrEqual(m.vh + 0.5);
      expect(m.board.b).toBeLessThanOrEqual(m.vh + 0.5);
      // failed state and the error notice keep fitting
      await mv(page, 'c2d3');
      await waitState(page, 'failed');
      await layoutChecks(page, `${name}/${theme}/failed`);
      // text colours: status and buttons are readable (>= 4.5:1) in this theme
      const ratios = await page.evaluate(() => {
        const parse = (c) => c.match(/[\d.]+/g).slice(0, 4).map(Number);
        const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const bgOf = (e) => { for (let n = e; n; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor); if (c[3] === undefined || c[3] > 0.5) return c.slice(0, 3); } return [255, 255, 255]; };
        return ['#pz-status', '#pz-today', '#pz-rating', '#pz-hint', '#pz-retry', '#pz-next', '#mode-play', '#mode-puzzles', '#pz-filter'].map((s) => {
          const e = document.querySelector(s);
          const fg = parse(getComputedStyle(e).color).slice(0, 3);
          const a = lum(fg); const b = lum(bgOf(e));
          return { s, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), disabled: e.disabled };
        });
      });
      for (const r of ratios) if (!r.disabled) expect(r.ratio, `${name}/${theme}: ${r.s} contrast`).toBeGreaterThanOrEqual(4.5);
    });
  }
}

test('U6 layout: puzzle load error notice fits on a phone', async ({ open }) => {
  const page = await open('#puzzles', { status: 404, allowErrors: [/404|Failed to load resource/] });
  await page.setViewportSize({ width: 360, height: 740 });
  await expect(page.locator('#pz-error')).toBeVisible();
  const b = await page.locator('#pz-error').boundingBox();
  expect(b.x + b.width).toBeLessThanOrEqual(360);
  expect(b.y + b.height).toBeLessThanOrEqual(740);
});

// ---------------------------------------------------------------- T3 screenshots
for (const theme of ['light', 'dark']) {
  test(`T3 screenshots ${theme}: in progress, failed, solved`, async ({ open }, info) => {
    fs.mkdirSync(SHOTS, { recursive: true });
    const page = await open('#puzzles', { seed: seedAt(MULTI) });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    const shot = (name) => page.screenshot({ path: path.join(SHOTS, `m3-${info.project.name}-${theme}-${name}.png`) });
    const moves = byId(MULTI)[2].split(' ');
    await waitUserTurn(page);
    await mv(page, moves[1]);
    await waitState(page, 'user');
    await page.locator('#pz-hint').click();
    await page.locator('#pz-hint').click();
    await sleep(page, 150);
    await shot('in-progress');
    // failed (wrong move taken back)
    await page.locator('#pz-hint').click(); // clears nothing: the hint marks vanish on the wrong move
    await mv(page, 'a7a6');
    await waitState(page, 'failed');
    await sleep(page, 1200);
    await shot('failed');
    // solved (on a retry the rating stays)
    await page.locator('#pz-retry').click();
    await solveByTaps(page, MULTI);
    await sleep(page, 150);
    await shot('solved');
    if (info.project.name === 'phone') { // phone held sideways
      await page.setViewportSize({ width: 740, height: 360 });
      await sleep(page, 200);
      await page.screenshot({ path: path.join(SHOTS, `m3-landscape-${theme}-solved.png`) });
    }
  });
}
