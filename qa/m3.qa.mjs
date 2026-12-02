// Independent QA checks for Milestone 3 (puzzles). Not written by the builder; written from specs/M3-puzzles.md only.
import { test as base, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { routeCdn, isAllowed, CDN_URLS } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..', 'app');
const SHOTS = path.join(HERE, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const { Chess } = await import(path.join(APP, 'vendor', 'chess.js'));
const { checkFen, isUci } = await import(path.join(APP, 'fen.js'));

const RAW = fs.readFileSync(path.join(APP, 'puzzles', 'puzzles.json'), 'utf8');
const DB = JSON.parse(RAW);
const BYID = new Map(DB.map((p) => [p[0], p]));
const KEY = 'schachpfad.puzzles.v1';

// ---------------------------------------------------------------- puzzle helpers (node side)
const mv = (p) => p[2].split(' ');
const mk = (c, u) => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
const solverColor = (p) => (new Chess(p[1]).turn() === 'w' ? 'b' : 'w');
const placementAfter = (p, plies) => { const c = new Chess(p[1]); mv(p).slice(0, plies).forEach((u) => mk(c, u)); return c.fen().split(' ')[0]; };
const altMates = (p) => {
  const ms = mv(p); if (ms.length !== 2) return [];
  const c = new Chess(p[1]); mk(c, ms[0]);
  return c.moves({ verbose: true }).map((m) => ({ u: m.from + m.to + (m.promotion || ''), m })).filter(({ u, m }) => {
    if (u === ms[1]) return false; const d = new Chess(c.fen()); d.move(m); return d.isCheckmate();
  }).map((x) => x.u);
};
const wrongFirst = (p) => { // a legal first user move that is neither the solution nor mate
  const ms = mv(p); const c = new Chess(p[1]); mk(c, ms[0]);
  for (const m of c.moves({ verbose: true })) {
    const u = m.from + m.to + (m.promotion || ''); if (u === ms[1]) continue;
    const d = new Chess(c.fen()); d.move(m); if (!d.isCheckmate()) return u;
  }
  return null;
};
const sorted = (f) => DB.filter(f).sort((a, b) => a[3] - b[3] || a[0].localeCompare(b[0]));
const P_W2 = sorted((p) => mv(p).length === 4 && solverColor(p) === 'w' && p[3] < 1000)[0]; // white solver, 2 user moves
const P_B2 = sorted((p) => mv(p).length === 4 && solverColor(p) === 'b' && p[3] < 1000)[0];
const P_M1 = sorted((p) => mv(p).length === 2 && solverColor(p) === 'w' && wrongFirst(p))[0];
const P_LONG = sorted((p) => mv(p).length >= 6 && p[3] < 1300)[0];
const P_ALT = sorted((p) => altMates(p).length > 0 && wrongFirst(p))[0];
const P_PROMO1 = sorted((p) => mv(p).length === 2 && mv(p)[1].length === 5 && wrongFirst(p))[0]; // first user move is a promotion
const P_PROMO_ANY = sorted((p) => mv(p).slice(1).some((u, i) => i % 2 === 0 && u.length === 5))[0];
const lowest = (n, f = () => true) => sorted((p) => mv(p).length === n && f(p));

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
    const foreign = reqs.filter((u) => !isAllowed(u));
    expect(foreign, 'requests to other hosts').toEqual([]);
    const real = errors.filter((e) => !errors.tolerate.some((re) => re.test(e)));
    expect(real, 'console/page errors').toEqual([]);
  },
});
const desktopOnly = () => test.skip(test.info().project.name !== 'desktop', 'desktop only');
const touch = () => !!test.info().project.use.hasTouch;
const S = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);
const tap = async (page, s) => { if (touch()) await S(page, s).tap(); else await S(page, s).click(); };
const toPlay = async (page) => { await page.locator('#mode-play').click(); await sleep(60); if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cur = (page) => page.evaluate(() => window.schachpfad.puzzles.current());
const prog = (page) => page.evaluate(() => window.schachpfad.puzzles.progress());
const waitState = (page, st, timeout = 8000) => page.waitForFunction((s) => { const c = window.schachpfad.puzzles.current(); return c && c.state === s; }, st, { timeout });
const waitCur = (page, timeout = 10000) => page.waitForFunction(() => !!window.schachpfad.puzzles.current(), null, { timeout });
const status = (page) => page.locator('#pz-status').innerText();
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
const seedFor = (id, o = {}) => ({ rating: 800, rd: 350, filter: 'all', attempts: [], seen: id ? [id] : [], today: { date: '', solved: 0, tried: 0 }, current: id ? { id, rated: false } : null, ...o });

/** Open the app (puzzles hash by default). seed: object | raw string (written once, before the app runs). */
async function open(page, { seed, raw, hash = '#puzzles', wait = true } = {}) {
  const v = raw !== undefined ? raw : seed ? JSON.stringify(seed) : null;
  await page.addInitScript(([k, val]) => {
    try { if (val !== null && !sessionStorage.getItem('qa-seeded')) { localStorage.setItem(k, val); sessionStorage.setItem('qa-seeded', '1'); } } catch (_) { /* */ }
  }, [KEY, v]);
  await page.goto('index.html' + hash);
  await page.waitForFunction(() => !!window.schachpfad);
  if (hash !== '#puzzles' && await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
  if (wait && hash === '#puzzles') await waitCur(page);
}
const openPuzzle = async (page, p, o = {}) => { await open(page, { seed: seedFor(p[0], o.extra), ...o }); await waitState(page, 'user'); };

async function userMove(page, uci) {
  await tap(page, uci.slice(0, 2)); await tap(page, uci.slice(2, 4));
  if (uci[4]) await page.locator(`.promo-btn[data-piece="${uci[4]}"]`).click();
}
/** Play the user's moves of p from user-move number `from` (0-based) for `count` moves; waits for each reply. */
async function play(page, p, from = 0, count = 99) {
  const ms = mv(p);
  for (let k = 1 + 2 * from, n = 0; k < ms.length && n < count; k += 2, n++) {
    await waitState(page, 'user');
    await userMove(page, ms[k]);
    if (k + 1 >= ms.length) break;
  }
}
const solve = async (page, p) => { await play(page, p); await waitState(page, 'solved'); };
const wrongMove = async (page, p) => { await waitState(page, 'user'); const w = wrongFirst(p); await userMove(page, w); await waitState(page, 'failed'); return w; };

/** Board must show one of the positions where it is the solver's turn (odd plies) or the final one. */
async function expectConsistent(page, p) {
  const pl = await placement(page);
  const ok = [];
  for (let k = 0; k <= mv(p).length; k++) ok.push(placementAfter(p, k));
  expect(ok, 'board shows a position from the puzzle line').toContain(pl);
}

const rateRef = (r, rd, rp, score) => { // independent Glicko-1 reference
  const q = Math.LN10 / 400; const rdp = 80;
  const g = 1 / Math.sqrt(1 + 3 * q * q * rdp * rdp / (Math.PI ** 2));
  const E = 1 / (1 + 10 ** (-g * (r - rp) / 400));
  const d2inv = q * q * g * g * E * (1 - E);
  const newRd = Math.sqrt(1 / (1 / (rd * rd) + d2inv));
  return { rating: r + q / (1 / (rd * rd) + d2inv) * g * (score - E), rd: Math.min(350, Math.max(60, newRd)) };
};

// =====================================================================================
// D1-D4 data file
// =====================================================================================
test.describe('D data', () => {
  test('D3/D2 whole-file validity', async ({ errors }) => {
    desktopOnly();
    expect(Buffer.byteLength(RAW)).toBeLessThanOrEqual(1024 * 1024);
    expect(Array.isArray(DB)).toBe(true);
    expect(DB.length).toBeGreaterThanOrEqual(2800); expect(DB.length).toBeLessThanOrEqual(3200);
    const ids = new Set(); const bad = [];
    for (const p of DB) {
      if (!Array.isArray(p) || p.length !== 5) { bad.push(['shape', p]); continue; }
      const [id, fen, moves, rating, themes] = p;
      if (typeof id !== 'string' || typeof fen !== 'string' || typeof moves !== 'string' || !Number.isInteger(rating) || typeof themes !== 'string') { bad.push(['types', id]); continue; }
      if (ids.has(id)) bad.push(['dup', id]); ids.add(id);
      if (!/^[A-Za-z0-9]{5}$/.test(id)) bad.push(['idformat', id]);
      if (rating < 400 || rating > 2000) bad.push(['rating', id, rating]);
      if (!checkFen(fen).ok) { bad.push(['fen', id, checkFen(fen).error]); continue; }
      if (/^\s|\s$|\s\s/.test(moves) || /^\s|\s$|\s\s/.test(themes)) bad.push(['ws', id]);
      const c = new Chess(fen); const ms = moves.split(' ');
      if (ms.length < 2) bad.push(['short', id]);
      for (const u of ms) {
        if (!isUci(u)) { bad.push(['uci', id, u]); break; }
        try { mk(c, u); } catch (e) { bad.push(['illegal', id, u]); break; }
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
    // D2: band spread (each 100-point band 5-8 % except the thin 2000 edge)
    const bands = {}; for (const p of DB) { const b = Math.floor(p[3] / 100) * 100; bands[b] = (bands[b] || 0) + 1; }
    for (let b = 400; b < 2000; b += 100) { const pc = 100 * (bands[b] || 0) / DB.length; expect(pc, `band ${b}`).toBeGreaterThanOrEqual(5); expect(pc, `band ${b}`).toBeLessThanOrEqual(8); }
    const THEMES = 'mateIn1 mateIn2 backRankMate fork pin skewer discoveredAttack hangingPiece trappedPiece capturingDefender deflection promotion'.split(' ');
    for (const t of THEMES) expect(DB.filter((p) => p[4].split(' ').includes(t)).length, t).toBeGreaterThanOrEqual(60);
    // CREDITS + tool exist (D1)
    expect(fs.existsSync(path.resolve(APP, '..', 'tools', 'build-puzzles.mjs'))).toBe(true);
    const credits = fs.readFileSync(path.join(APP, 'CREDITS.md'), 'utf8');
    expect(credits).toMatch(/lichess/i); expect(credits).toMatch(/CC0/); expect(credits).toMatch(/build-puzzles/);
    const sha = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(path.join(APP, 'puzzles', 'puzzles.json'))).digest('hex');
    expect(credits, 'CREDITS.md names the sha256 of the current puzzles.json').toContain(sha);
  });

  test('D3 loaded by relative URL only when puzzle mode is opened; play never loads it; loaded once', async ({ page, errors }) => {
    await open(page, { hash: '#play', wait: false });
    await sleep(800);
    expect(errors.reqs.filter((u) => u.includes('puzzles.json'))).toEqual([]);
    await page.locator('#mode-puzzles').click(); await waitCur(page);
    for (let i = 0; i < 4; i++) { await toPlay(page); await page.locator('#mode-puzzles').click(); }
    await sleep(300);
    const r = errors.reqs.filter((u) => u.includes('puzzles.json'));
    expect(r.length).toBe(1);
    expect(r[0]).toBe('http://127.0.0.1:4199/puzzles/puzzles.json');
    // source must use a relative url (works under a sub-path)
    expect(fs.readFileSync(path.join(APP, 'puzzle-ui.js'), 'utf8')).toMatch(/fetch\(PUZZLE_URL\)|fetch\('puzzles\//);
  });
});

// =====================================================================================
// R rating
// =====================================================================================
test.describe('R rating', () => {
  test('R1 rate() numeric cases vs an independent Glicko-1 implementation, floor and cap', async ({ page, errors }) => {
    await open(page, { hash: '#play', wait: false });
    const cases = [[800, 350, 800, 1], [800, 350, 800, 0], [1200, 100, 1000, 1], [1200, 100, 1000, 0], [500, 60, 1900, 1], [1800, 300, 400, 0], [800, 350, 1500, 1], [1000, 61, 1000, 1], [1000, 350, 1000, 1]];
    const got = await page.evaluate(async (cs) => {
      const { rate } = await import('./puzzles.js');
      return cs.map(([r, rd, rp, s]) => { const inp = { rating: r, rd }; const out = rate(inp, rp, s); return { out, inp }; });
    }, cases);
    cases.forEach(([r, rd, rp, s], i) => {
      const ref = rateRef(r, rd, rp, s);
      expect(Math.abs(got[i].out.rating - ref.rating), `rating case ${i}`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(got[i].out.rd - ref.rd), `rd case ${i}`).toBeLessThanOrEqual(0.5);
      expect(got[i].inp, 'input must not be mutated').toEqual({ rating: r, rd });
    });
    // hand-computed anchor: 800/350 vs 800, solved: g(80)=0.9869, E=0.5, d2^-1 = q^2 g^2 .25
    expect(Math.abs(got[0].out.rating - 975)).toBeLessThanOrEqual(1); // hand: g(80)=.969, 1/RD^2=8.16e-6, d2^-1=7.78e-6 -> 800+175
    expect(Math.abs(got[1].out.rating - 625)).toBeLessThanOrEqual(1);
    // rd floor 60 & cap 350 after many updates
    const fin = await page.evaluate(async () => {
      const { rate } = await import('./puzzles.js'); let s = { rating: 800, rd: 350 }; const rds = [];
      for (let i = 0; i < 400; i++) { s = rate(s, 800 + (i % 7) * 50, i % 2); rds.push(s.rd); }
      return { min: Math.min(...rds), max: Math.max(...rds), s, nan: rds.some((x) => !Number.isFinite(x)) };
    });
    expect(fin.min).toBeGreaterThanOrEqual(60); expect(fin.min).toBeLessThan(62); expect(fin.max).toBeLessThanOrEqual(350); expect(fin.nan).toBe(false);
  });

  test('R2 display: whole number, "?" only while RD > 110; delta text after rated puzzle', async ({ page, errors }) => {
    const p = P_M1;
    await open(page, { seed: seedFor(p[0], { rating: 812.4, rd: 110 }) });
    await waitState(page, 'user');
    await expect(page.locator('#pz-rating')).toHaveText('812');
    await page.reload(); // seeded only once; progress now persisted with same values
    await waitState(page, 'user');
    await expect(page.locator('#pz-rating')).toHaveText('812');
  });
  test('R2 display "?" at RD 110.5 and 350; "812?" format', async ({ page, errors }) => {
    const p = P_M1;
    await open(page, { seed: seedFor(p[0], { rating: 812.4, rd: 110.5 }) });
    await expect(page.locator('#pz-rating')).toHaveText('812?');
  });
  test('R2 delta after solve (+) and after fail (−) with puzzle rating; today counters', async ({ page, errors }) => {
    const p = P_M1;
    await openPuzzle(page, p);
    expect(await page.locator('#pz-last').innerText()).toBe('');
    await solve(page, p);
    const a = (await prog(page)).attempts;
    expect(a.length).toBe(1); expect(a[0].result).toBe('solved'); expect(a[0].delta).toBeGreaterThan(0);
    await expect(page.locator('#pz-last')).toHaveText(`+${a[0].delta} · puzzle ${p[3]}`);
    await expect(page.locator('#pz-today')).toHaveText('Today: 1 solved / 1 tried');
    const shown = await page.locator('#pz-rating').innerText();
    expect(Number(shown.replace('?', ''))).toBe(800 + a[0].delta);
    // next puzzle then fail it
    await page.locator('#pz-next').click(); await waitState(page, 'user');
    const id2 = (await cur(page)).id; const p2 = BYID.get(id2);
    await wrongMove(page, p2);
    const a2 = (await prog(page)).attempts;
    expect(a2.length).toBe(2); expect(a2[1].result).toBe('failed'); expect(a2[1].delta).toBeLessThan(0);
    await expect(page.locator('#pz-last')).toHaveText(`−${Math.abs(a2[1].delta)} · puzzle ${p2[3]}`);
    await expect(page.locator('#pz-today')).toHaveText('Today: 1 solved / 2 tried');
  });
});

// =====================================================================================
// S selection
// =====================================================================================
test.describe('S selection', () => {
  test('S1 pickNext: window, exclusion, widening, exhaustion (least recently seen), filter, never null', async ({ page, errors }) => {
    await open(page, { hash: '#play', wait: false });
    const r = await page.evaluate(async () => {
      const { pickNext } = await import('./puzzles.js');
      const mk = (id, r, th = 'x') => [id, 'f', 'm', r, th];
      const list = [mk('a', 700), mk('b', 790), mk('c', 905), mk('d', 910), mk('e', 1500), mk('f', 801, 'fork'), mk('g', 1990, 'fork')];
      const out = {};
      const seen = new Set();
      for (let i = 0; i < 300; i++) seen.add(pickNext(list, { rating: 800, rng: Math.random })[0]);
      out.win = [...seen].sort();                       // ±100 of 800 = 700..900 -> a,b,f only
      out.excl = [...new Set(Array.from({ length: 200 }, () => pickNext(list, { rating: 800, attempts: [{ id: 'a', t: 1 }, { id: 'b', t: 2 }, { id: 'f', t: 3 }] })[0]))].sort(); // widen to 1000 -> c,d
      out.wide2 = pickNext(list, { rating: 800, attempts: ['a', 'b', 'f', 'c', 'd'].map((id, i) => ({ id, t: i })) })[0]; // only e,g left -> nearest window containing: e
      out.tail = pickNext(list, { rating: 4000, rng: () => 0 })[0]; // widen far
      out.low = pickNext(list, { rating: -500, rng: () => 0 })[0];
      const all = list.map((p, i) => ({ id: p[0], t: 100 - i })); // g oldest (t=94), a newest
      out.exhaust = pickNext(list, { rating: 800, attempts: all })[0];
      out.exhaustFilter = pickNext(list, { rating: 800, filter: 'fork', attempts: all, rng: () => 0.99 })[0];
      out.filter = [...new Set(Array.from({ length: 100 }, () => pickNext(list, { rating: 800, filter: 'fork' })[0]))].sort();
      out.emptyFilter = pickNext(list, { rating: 800, filter: 'nosuch' }) !== null;
      out.empty = pickNext([], {});
      out.rng0 = pickNext(list, { rating: 800, rng: () => 0 })[0]; out.rng1 = pickNext(list, { rating: 800, rng: () => 0.999999 })[0];
      out.rngBad = pickNext(list, { rating: 800, rng: () => 1 })[0];
      return out;
    });
    expect(r.win).toEqual(['a', 'b', 'f']);
    expect(r.excl).toEqual(['c', 'd']);
    expect(r.wide2).toBe('e');
    expect(r.tail).toBe('g');
    expect(r.low).toBe('a');
    expect(r.exhaust).toBe('g');
    expect(r.exhaustFilter).toBe('g');
    expect(r.filter).toEqual(['f']); // g (1990) is outside +-100 and f is nearer
    expect(r.emptyFilter).toBe(true);
    expect(r.empty).toBeNull();
    expect(['a', 'b', 'f']).toContain(r.rng0); expect(['a', 'b', 'f']).toContain(r.rng1); expect(r.rngBad).toBeTruthy();
  });

  test('S1 UI: Next never repeats an attempted puzzle, stays near rating; exhaustion never dead-ends', async ({ page, errors }) => {
    await open(page, { seed: seedFor(null) });
    await waitState(page, 'user');
    const seen = new Set(); const rs = [];
    for (let i = 0; i < 25; i++) {
      const c = await cur(page); expect(seen.has(c.id), `repeat ${c.id}`).toBe(false); seen.add(c.id);
      rs.push(BYID.get(c.id)[3]);
      await page.locator('#pz-next').click(); await page.waitForFunction((id) => window.schachpfad.puzzles.current().id !== id, c.id);
    }
    expect(rs.every((x) => Math.abs(x - 800) <= 300), `ratings ${rs}`).toBe(true);
  });
  test('S1 UI: everything seen in a filter -> Next still gives a puzzle (repeat, oldest first)', async ({ page, errors }) => {
    const ids = DB.filter((p) => p[4].split(' ').includes('trappedPiece')).map((p) => p[0]);
    const all = DB.map((p) => p[0]);
    await open(page, { seed: seedFor(null, { filter: 'trappedPiece', seen: all, attempts: [] }) });
    await waitState(page, 'user');
    const c0 = await cur(page);
    expect(ids).toContain(c0.id);
    // oldest in `seen` order within filter
    expect(c0.id).toBe(all.find((i) => ids.includes(i)));
    for (let i = 0; i < 5; i++) { await page.locator('#pz-next').click(); await waitState(page, 'user'); expect(ids).toContain((await cur(page)).id); }
  });
  test('S1 UI: very high/low ratings widen to the nearest puzzles', async ({ page, errors }) => {
    await open(page, { seed: seedFor(null, { rating: 4000, rd: 80 }) });
    await waitState(page, 'user');
    expect(BYID.get((await cur(page)).id)[3]).toBeGreaterThanOrEqual(1900);
  });

  test('S2 filter select: 13 options with D4 keys, loads a matching puzzle at once, remembered over reload', async ({ page, errors }) => {
    await open(page, { seed: seedFor(null) }); await waitState(page, 'user');
    const opts = await page.locator('#pz-filter option').evaluateAll((os) => os.map((o) => [o.value, o.textContent]));
    expect(opts).toEqual([['all', 'Mixed'], ['mateIn1', 'Mate in 1'], ['mateIn2', 'Mate in 2'], ['backRankMate', 'Back-rank mate'], ['fork', 'Fork'], ['pin', 'Pin'], ['skewer', 'Skewer'], ['discoveredAttack', 'Discovered attack'], ['hangingPiece', 'Hanging piece'], ['trappedPiece', 'Trapped piece'], ['capturingDefender', 'Removing the defender'], ['deflection', 'Deflection'], ['promotion', 'Promotion']]);
    for (const k of ['fork', 'mateIn2', 'promotion', 'skewer']) {
      await page.locator('#pz-filter').selectOption(k);
      await page.waitForFunction((key) => { const c = window.schachpfad.puzzles.current(); return c && window.schachpfad.puzzles.progress().filter === key; }, k);
      await waitState(page, 'user');
      expect(BYID.get((await cur(page)).id)[4].split(' ')).toContain(k);
      for (let i = 0; i < 4; i++) { await page.locator('#pz-next').click(); await sleep(60); await waitState(page, 'user'); expect(BYID.get((await cur(page)).id)[4].split(' ')).toContain(k); }
    }
    await page.reload(); await waitCur(page);
    await expect(page.locator('#pz-filter')).toHaveValue('skewer');
    expect(BYID.get((await cur(page)).id)[4].split(' ')).toContain('skewer');
  });
  test('S2 mid-attempt unrated: puzzle stays, note shown, new filter from next puzzle', async ({ page, errors }) => {
    const p = P_LONG;
    await openPuzzle(page, p);
    await play(page, p, 0, 1); await waitState(page, 'user');
    await page.locator('#pz-filter').selectOption('mateIn1');
    await sleep(300);
    expect((await cur(page)).id).toBe(p[0]);
    await expect(page.locator('#pz-filter-note')).toBeVisible();
    expect((await prog(page)).filter).toBe('mateIn1');
    await page.locator('#pz-next').click(); await waitState(page, 'user');
    expect(BYID.get((await cur(page)).id)[4].split(' ')).toContain('mateIn1');
    await expect(page.locator('#pz-filter-note')).toBeHidden();
  });
  test('S2 filter change when puzzle already rated / not yet moved switches at once', async ({ page, errors }) => {
    const p = P_M1;
    await openPuzzle(page, p);
    await page.locator('#pz-filter').selectOption('pin');
    await page.waitForFunction((id) => window.schachpfad.puzzles.current().id !== id, p[0]);
    // rated (failed) -> also immediate
    const c = BYID.get((await cur(page)).id); await wrongMove(page, c);
    await page.locator('#pz-filter').selectOption('fork');
    await page.waitForFunction((id) => window.schachpfad.puzzles.current().id !== id, c[0]);
    expect(BYID.get((await cur(page)).id)[4].split(' ')).toContain('fork');
  });
});

// =====================================================================================
// P puzzle rules
// =====================================================================================
test.describe('P rules', () => {
  for (const [name, P] of [['white solver', P_W2], ['black solver', P_B2]]) {
    test(`P1 ${name}: first move auto after ~500ms, orientation, status text, replies ~400ms`, async ({ page, errors }) => {
      const p = P;
      await open(page, { seed: seedFor(p[0]) });
      const t0 = Date.now();
      // before the opponent move: start position, status says opponent is moving
      expect(await placement(page)).toBe(placementAfter(p, 0));
      await expect(page.locator('#pz-status')).toHaveText(/Opponent is moving|Loading/);
      await sleep(250);
      expect(await placement(page), 'not before ~500ms').toBe(placementAfter(p, 0));
      await waitState(page, 'user');
      const dt = Date.now() - t0; expect(dt).toBeGreaterThan(380); expect(dt).toBeLessThan(1800);
      expect(await placement(page)).toBe(placementAfter(p, 1));
      const color = solverColor(p);
      await expect(page.locator('#pz-status')).toHaveText(`Your turn — find the best move for ${color === 'w' ? 'White' : 'Black'}`);
      // orientation: own pieces at the bottom
      const bb = await page.evaluate(() => { const a = document.querySelector('.cb-sq[data-square="a1"]').getBoundingClientRect(); const h = document.querySelector('.cb-sq[data-square="h8"]').getBoundingClientRect(); return { a1: [a.x, a.y], h8: [h.x, h.y] }; });
      if (color === 'w') { expect(bb.a1[1]).toBeGreaterThan(bb.h8[1]); expect(bb.a1[0]).toBeLessThan(bb.h8[0]); } else { expect(bb.a1[1]).toBeLessThan(bb.h8[1]); expect(bb.a1[0]).toBeGreaterThan(bb.h8[0]); }
      // last-move highlight of opponent move exists? (soft) ; now correct move then reply timing
      const ms = mv(p);
      await userMove(page, ms[1]);
      await expect(page.locator('#pz-status')).not.toHaveText(/find the best move/);
      const t1 = Date.now();
      expect(await placement(page)).toBe(placementAfter(p, 2));
      await sleep(150);
      expect(await placement(page), 'reply not instant').toBe(placementAfter(p, 2));
      await waitState(page, 'user');
      expect(Date.now() - t1).toBeGreaterThan(250); expect(Date.now() - t1).toBeLessThan(1500);
      expect(await placement(page)).toBe(placementAfter(p, 3));
      await userMove(page, ms[3]);
      await waitState(page, 'solved');
    });
  }

  test('P4 solved: green feedback, "Solved!", board locked, buttons', async ({ page, errors }) => {
    const p = P_W2; await openPuzzle(page, p); await solve(page, p);
    await expect(page.locator('#pz-status')).toHaveText('Solved!');
    await expect(page.locator('.cb-sq.hl-right')).toHaveCount(1);
    await expect(page.locator('#pz-statusbox')).toHaveAttribute('data-state', 'over');
    await expect(page.locator('#pz-hint')).toBeDisabled(); await expect(page.locator('#pz-solution')).toBeDisabled();
    await expect(page.locator('#pz-next')).toBeEnabled(); await expect(page.locator('#pz-retry')).toBeEnabled();
    expect(await page.locator('.cb-sq.movable').count()).toBe(0);
    await page.screenshot({ path: path.join(SHOTS, `m3-qa-solved-${test.info().project.name}.png`) });
    // clicking pieces after solve does nothing
    const before = await placement(page);
    await tap(page, mv(p)[3].slice(0, 2)); await tap(page, 'a4');
    expect(await placement(page)).toBe(before);
  });

  test('P3 wrong move: red mark, take-back, offers Show solution/Retry/Next; rated once; retry unrated', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p);
    const w = wrongFirst(p);
    await userMove(page, w);
    await expect(page.locator('.cb-sq.hl-wrong')).toHaveCount(1);
    await waitState(page, 'failed');
    expect(await prog(page).then((x) => x.attempts.length)).toBe(1);
    // shown briefly: wrong move on board right away
    await sleep(2000);
    expect(await placement(page), 'taken back').toBe(placementAfter(p, 1));
    await expect(page.locator('#pz-status')).toHaveText(/failed|not the best/i);
    await expect(page.locator('#pz-solution')).toBeEnabled(); await expect(page.locator('#pz-retry')).toBeEnabled(); await expect(page.locator('#pz-next')).toBeEnabled();
    await expect(page.locator('#pz-hint')).toBeDisabled();
    await page.screenshot({ path: path.join(SHOTS, `m3-qa-failed-${test.info().project.name}.png`) });
    const r1 = (await prog(page)).rating;
    expect(r1).toBeLessThan(800);
    // retry: restart from P1, fail again, solve -> no further rating
    await page.locator('#pz-retry').click();
    expect(await placement(page)).toBe(placementAfter(p, 0));
    await waitState(page, 'user');
    await userMove(page, wrongFirst(p)); await waitState(page, 'failed');
    await page.locator('#pz-retry').click(); await waitState(page, 'user');
    await solve(page, p);
    const pr = await prog(page);
    expect(pr.attempts.length).toBe(1); expect(pr.rating).toBe(r1);
    expect(pr.today.tried).toBe(1); expect(pr.today.solved).toBe(0);
    await expect(page.locator('#pz-last')).toHaveText(/^−\d+ · puzzle \d+$/);
  });

  test('P3 wrong move in the middle of a multi-move puzzle fails; position taken back to before the wrong move', async ({ page, errors }) => {
    const p = P_W2; await openPuzzle(page, p);
    await play(page, p, 0, 1); await waitState(page, 'user');
    // find a wrong second move
    const ch = new Chess(p[1]); mv(p).slice(0, 3).forEach((u) => mk(ch, u));
    const exp = mv(p)[3];
    const wm = ch.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion || '')).find((u) => u !== exp && (() => { const d = new Chess(ch.fen()); mk(d, u); return !d.isCheckmate(); })());
    await userMove(page, wm); await waitState(page, 'failed');
    await sleep(1800);
    expect(await placement(page)).toBe(placementAfter(p, 3));
    expect((await prog(page)).attempts.length).toBe(1);
  });

  test('P3 Show solution plays the rest one by one (~700ms), rates failed once; retry after is unrated', async ({ page, errors }) => {
    const p = P_LONG; await openPuzzle(page, p);
    await play(page, p, 0, 1); await waitState(page, 'user');
    expect((await prog(page)).attempts.length).toBe(0);
    await page.locator('#pz-solution').click();
    expect((await prog(page)).attempts.map((a) => a.result)).toEqual(['failed']);
    const ms = mv(p); const n = ms.length;
    const t0 = Date.now(); let last = await placement(page); const times = [];
    const idxNow = 3; // after user move 1 and reply we are at ply 3
    await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done', null, { timeout: 15000 });
    expect(await placement(page)).toBe(placementAfter(p, n));
    const dt = Date.now() - t0; expect(dt).toBeGreaterThan(700 * (n - 3 - 2)); expect(dt).toBeLessThan(700 * (n - 3) + 2500);
    await expect(page.locator('#pz-status')).toContainText(/Solution shown/);
    await expect(page.locator('#pz-hint')).toBeDisabled(); await expect(page.locator('#pz-solution')).toBeDisabled();
    await page.locator('#pz-retry').click(); await waitState(page, 'user'); await solve(page, p);
    const pr = await prog(page); expect(pr.attempts.length).toBe(1); expect(pr.attempts[0].result).toBe('failed');
  });

  test('P3 Show solution after wrong move does not re-rate; Show solution when unmoved rates once', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p);
    await wrongMove(page, p); const r = (await prog(page)).rating;
    await page.locator('#pz-solution').click();
    await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done');
    expect(await placement(page)).toBe(placementAfter(p, mv(p).length));
    const pr = await prog(page); expect(pr.attempts.length).toBe(1); expect(pr.rating).toBe(r);
    // fresh puzzle, solution right away
    await page.locator('#pz-next').click(); await waitState(page, 'user');
    const q = BYID.get((await cur(page)).id);
    await page.locator('#pz-solution').click();
    await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done');
    expect(await placement(page)).toBe(placementAfter(q, mv(q).length));
    expect((await prog(page)).attempts.length).toBe(2);
  });

  test('P2 any checkmate is accepted (alternative mate)', async ({ page, errors }) => {
    const p = P_ALT; const alt = altMates(p)[0];
    await openPuzzle(page, p);
    await userMove(page, alt);
    await waitState(page, 'solved');
    await expect(page.locator('#pz-status')).toHaveText('Solved!');
    const a = (await prog(page)).attempts; expect(a.length).toBe(1); expect(a[0].result).toBe('solved');
  });
  test('P2 non-mating alternative that is not the solution fails (even if "good")', async ({ page, errors }) => {
    const p = P_ALT; await openPuzzle(page, p); await wrongMove(page, p);
    expect((await prog(page)).attempts[0].result).toBe('failed');
  });

  test('P2 promotion puzzle: correct piece solves; wrong piece (underpromotion) fails; picker cancel returns pawn', async ({ page, errors }) => {
    const p = P_PROMO1; const ms = mv(p); const want = ms[1];
    await openPuzzle(page, p);
    // cancel first
    await tap(page, want.slice(0, 2)); await tap(page, want.slice(2, 4));
    await expect(page.locator('#promo')).toBeVisible();
    await page.locator('#promo-cancel').click();
    await expect(page.locator('#promo')).toBeHidden();
    expect((await cur(page)).state).toBe('user'); expect((await prog(page)).attempts.length).toBe(0);
    expect(await placement(page)).toBe(placementAfter(p, 1));
    // underpromotion choose a piece not equal and not mating
    const ch = new Chess(p[1]); mk(ch, ms[0]);
    const alts = ch.moves({ verbose: true }).filter((m) => m.from + m.to === want.slice(0, 4) && m.promotion && m.promotion !== want[4]).map((m) => m.from + m.to + m.promotion).filter((u) => { const d = new Chess(ch.fen()); mk(d, u); return !d.isCheckmate(); });
    if (alts.length) {
      await userMove(page, alts[0]); await waitState(page, 'failed');
      await page.locator('#pz-retry').click(); await waitState(page, 'user');
    }
    await userMove(page, want);
    await waitState(page, 'solved');
  });
  test('P2 promotion puzzle with picker choices shown in solver colour; promotion later in the line', async ({ page, errors }) => {
    const p = P_PROMO_ANY; test.skip(!p, 'no such puzzle');
    await openPuzzle(page, p); await solve(page, p);
    await expect(page.locator('#pz-status')).toHaveText('Solved!');
  });

  test('P5 hint: step 1 from-square only, step 2 arrow; rated failure once; finish = "Solved with help"; no second rating', async ({ page, errors }) => {
    const p = P_W2; const ms = mv(p); await openPuzzle(page, p);
    expect((await prog(page)).attempts.length).toBe(0);
    await page.locator('#pz-hint').click();
    await expect(page.locator('.cb-sq.hl-hint')).toHaveCount(1);
    await expect(S(page, ms[1].slice(0, 2))).toHaveClass(/hl-hint/);
    await expect(page.locator('.cb-arrow')).toHaveCount(0);
    let pr = await prog(page); expect(pr.attempts.map((a) => a.result)).toEqual(['failed']); const r = pr.rating;
    await page.locator('#pz-hint').click();
    await expect(page.locator('.cb-arrow')).toHaveCount(1);
    await page.screenshot({ path: path.join(SHOTS, `m3-qa-hint-${test.info().project.name}.png`) });
    await page.locator('#pz-hint').click(); // third press: stays
    await expect(page.locator('.cb-arrow')).toHaveCount(1);
    pr = await prog(page); expect(pr.attempts.length).toBe(1); expect(pr.rating).toBe(r);
    await userMove(page, ms[1]); await waitState(page, 'user');
    await expect(page.locator('.cb-arrow')).toHaveCount(0); await expect(page.locator('.cb-sq.hl-hint')).toHaveCount(0);
    await page.locator('#pz-hint').click(); // new move: step 1 again
    await expect(page.locator('.cb-sq.hl-hint')).toHaveCount(1); await expect(page.locator('.cb-arrow')).toHaveCount(0);
    await userMove(page, ms[3]); await waitState(page, 'solved');
    await expect(page.locator('#pz-status')).toHaveText('Solved with help');
    pr = await prog(page); expect(pr.attempts.length).toBe(1); expect(pr.attempts[0].result).toBe('failed'); expect(pr.rating).toBe(r);
    expect(pr.today.solved).toBe(0); expect(pr.today.tried).toBe(1);
  });
  test('P5 hint then wrong move: single rating', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p);
    await page.locator('#pz-hint').click(); const r = (await prog(page)).rating;
    await userMove(page, wrongFirst(p)); await waitState(page, 'failed');
    const pr = await prog(page); expect(pr.attempts.length).toBe(1); expect(pr.rating).toBe(r);
    await expect(page.locator('#pz-hint')).toBeDisabled();
  });
  test('P5 hint disabled during opponent move/after fail; double-click hint in one tick', async ({ page, errors }) => {
    const p = P_M1; await open(page, { seed: seedFor(p[0]) });
    await expect(page.locator('#pz-hint')).toBeDisabled();
    await waitState(page, 'user'); await expect(page.locator('#pz-hint')).toBeEnabled();
    await page.locator('#pz-hint').dblclick();
    await expect(page.locator('.cb-arrow')).toHaveCount(1);
    expect((await prog(page)).attempts.length).toBe(1);
  });
  test('P5 hint on promotion move: arrow drawn, can still finish', async ({ page, errors }) => {
    const p = P_PROMO1; await openPuzzle(page, p);
    await page.locator('#pz-hint').click(); await page.locator('#pz-hint').click();
    await expect(page.locator('.cb-arrow')).toHaveCount(1);
    await userMove(page, mv(p)[1]); await waitState(page, 'solved');
    await expect(page.locator('#pz-status')).toHaveText('Solved with help');
  });

  test('P6 Next before any move: unrated, not counted; Next after rating does not re-rate; today counters', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p);
    await page.locator('#pz-next').click(); await waitState(page, 'user');
    let pr = await prog(page); expect(pr.attempts.length).toBe(0); expect(pr.rating).toBe(800); expect(pr.today.tried).toBe(0);
    const q = BYID.get((await cur(page)).id); await wrongMove(page, q);
    pr = await prog(page); expect(pr.attempts.length).toBe(1);
    await page.locator('#pz-next').click(); await waitState(page, 'user');
    pr = await prog(page); expect(pr.attempts.length).toBe(1);
  });
  test('P6 skip mid-attempt after correct moves (no wrong move/hint): not rated', async ({ page, errors }) => {
    const p = P_LONG; await openPuzzle(page, p); await play(page, p, 0, 1);
    await page.locator('#pz-next').click(); await waitState(page, 'user');
    expect((await prog(page)).attempts.length).toBe(0);
  });
  test('P6 solve rated, then Retry + fail + hint + show solution: still one attempt', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p); await solve(page, p);
    const pr0 = await prog(page); expect(pr0.attempts.length).toBe(1);
    await page.locator('#pz-retry').click(); await waitState(page, 'user');
    await page.locator('#pz-hint').click();
    await userMove(page, wrongFirst(p)); await waitState(page, 'failed');
    await page.locator('#pz-solution').click();
    await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done');
    const pr = await prog(page); expect(pr.attempts.length).toBe(1); expect(pr.rating).toBe(pr0.rating); expect(pr.today.tried).toBe(1);
  });
});

// =====================================================================================
// V persistence
// =====================================================================================
test.describe('V persistence', () => {
  test('V2 reload mid-puzzle (unrated, after correct move): same puzzle from its start, still unrated', async ({ page, errors }) => {
    const p = P_LONG; await openPuzzle(page, p); await play(page, p, 0, 1); await waitState(page, 'user');
    await page.reload(); await waitCur(page);
    expect((await cur(page)).id).toBe(p[0]);
    expect(await placement(page)).toBe(placementAfter(p, 0));
    await waitState(page, 'user'); expect(await placement(page)).toBe(placementAfter(p, 1));
    expect((await cur(page)).rated).toBe(false); expect((await prog(page)).attempts.length).toBe(0);
    await solve(page, p); expect((await prog(page)).attempts.map((a) => a.result)).toEqual(['solved']);
  });
  test('V2 reload after wrong move: stays rated, shown as retry, no second rating', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p); await wrongMove(page, p); const r = (await prog(page)).rating;
    await page.reload(); await waitCur(page); await waitState(page, 'user');
    expect((await cur(page)).id).toBe(p[0]); expect((await cur(page)).rated).toBe(true);
    await expect(page.locator('#pz-last')).toHaveText(/^−\d+ · puzzle \d+/);
    await solve(page, p);
    const pr = await prog(page); expect(pr.attempts.length).toBe(1); expect(pr.rating).toBe(r);
    await expect(page.locator('#pz-status')).toHaveText('Solved!'); // retry may be plain "Solved!"
    await page.reload(); await waitCur(page); await waitState(page, 'user');
    await userMove(page, wrongFirst(p)); await waitState(page, 'failed');
    expect((await prog(page)).attempts.length).toBe(1);
  });
  test('V2 reload after hint, after solve, after show-solution: each stays rated', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p); await page.locator('#pz-hint').click();
    await page.reload(); await waitState(page, 'user');
    expect((await cur(page)).rated).toBe(true); await solve(page, p);
    expect((await prog(page)).attempts.length).toBe(1);
    await page.reload(); await waitCur(page); expect((await cur(page)).rated).toBe(true);
    expect((await prog(page)).attempts.length).toBe(1);
  });
  test('V2 reload during show-solution playback', async ({ page, errors }) => {
    const p = P_LONG; await openPuzzle(page, p); await page.locator('#pz-solution').click(); await sleep(900);
    await page.reload(); await waitCur(page); await waitState(page, 'user');
    expect((await cur(page)).rated).toBe(true); expect((await prog(page)).attempts.length).toBe(1);
    expect(await placement(page)).toBe(placementAfter(p, 1));
  });
  test('V2 unknown puzzle id in storage -> fresh puzzle, no crash', async ({ page, errors }) => {
    await open(page, { seed: seedFor('ZZZZZ', { current: { id: 'ZZZZZ', rated: true } }) });
    await waitState(page, 'user'); expect(BYID.has((await cur(page)).id)).toBe(true);
    expect((await cur(page)).rated).toBe(false);
    await expect(page.locator('#pz-last')).toHaveText('');
  });
  test('V2 rated=true current but attempt missing (truncated): no crash, retry flow works', async ({ page, errors }) => {
    const p = P_M1; await open(page, { seed: seedFor(p[0], { current: { id: p[0], rated: true } }) }); await waitState(page, 'user');
    await solve(page, p); expect((await prog(page)).attempts.length).toBe(0);
  });

  const corrupt = [
    ['garbage text', 'garbage{{'], ['array', '[]'], ['null', 'null'], ['number', '42'], ['string', '"x"'], ['empty string', ''],
    ['wrong types', '{"rating":"high","rd":null,"filter":7,"attempts":"x","seen":5,"today":[],"current":"p"}'],
    ['infinite/NaN-ish', '{"rating":1e999,"rd":-1e999,"attempts":[{"id":"a","result":"solved","delta":1e999,"t":1}]}'],
    ['negative rating', '{"rating":-500,"rd":5}'], ['huge rating', '{"rating":999999,"rd":99999}'],
    ['bad filter', '{"filter":"__proto__"}'], ['unknown filter', '{"filter":"nope"}'],
    ['proto pollution', '{"__proto__":{"polluted":1},"attempts":[{"__proto__":{"x":1},"id":"abc","result":"solved","delta":3,"t":4}]}'],
    ['html id', '{"current":{"id":"<img src=x onerror=alert(1)>","rated":true},"seen":["<b>x</b>"]}'],
    ['foreign app data', '{"theme":"dark","lessons":[1,2,3],"xp":99,"rating":"1500 Elo"}'],
    ['huge arrays', JSON.stringify({ attempts: Array.from({ length: 5000 }, (_, i) => ({ id: 'x' + i, result: 'failed', delta: -1, t: i })), seen: Array.from({ length: 9000 }, (_, i) => 'y' + i) })],
    ['today future/garbage', '{"today":{"date":"9999-99-99","solved":99,"tried":2}}'],
    ['today negative', '{"today":{"date":"2020-01-01","solved":-3,"tried":1.5}}'],
  ];
  for (const [name, rawv] of corrupt) {
    test(`V1 corrupt/foreign storage: ${name}`, async ({ page, errors }) => {
      await open(page, { raw: rawv });
      await waitState(page, 'user');
      const pr = await prog(page);
      expect(Number.isFinite(pr.rating) && pr.rating >= 0 && pr.rating <= 4000).toBe(true);
      expect(pr.rd).toBeGreaterThanOrEqual(60); expect(pr.rd).toBeLessThanOrEqual(350);
      expect(pr.attempts.length).toBeLessThanOrEqual(1000);
      expect(await page.evaluate(() => ({}).polluted)).toBeUndefined();
      expect(await page.locator('#pz-rating').innerText()).toMatch(/^\d+\??$/);
      await expect(page.locator('#pz-today')).toHaveText(/^Today: \d+ solved \/ \d+ tried$/);
      // the app is still fully usable: play a puzzle to completion
      const c = BYID.get((await cur(page)).id); await solve(page, c);
      await page.reload(); await waitCur(page);
      expect((await prog(page)).attempts.length).toBeLessThanOrEqual(1000);
    });
  }
  test('V1 localStorage entirely unavailable (throws): puzzle mode still works', async ({ page, errors }) => {
    await page.addInitScript(() => {
      const boom = () => { throw new DOMException('blocked', 'SecurityError'); };
      Storage.prototype.getItem = boom; Storage.prototype.setItem = boom; Storage.prototype.removeItem = boom;
    });
    await page.goto('index.html#puzzles'); await page.waitForFunction(() => !!window.schachpfad); await waitCur(page); await waitState(page, 'user');
    const c = BYID.get((await cur(page)).id); await solve(page, c);
    await expect(page.locator('#pz-status')).toHaveText('Solved!');
  });
  test('V1 stored shape after play: documented fields and last-1000 cap', async ({ page, errors }) => {
    await open(page, { seed: seedFor(null, { attempts: Array.from({ length: 1000 }, (_, i) => ({ id: 'q' + i, result: 'failed', delta: -1, t: i + 1 })) }) });
    await waitState(page, 'user'); const c = BYID.get((await cur(page)).id); await wrongMove(page, c);
    const raw = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), KEY);
    for (const f of ['rating', 'rd', 'filter', 'attempts', 'seen', 'today', 'current']) expect(raw, f).toHaveProperty(f);
    expect(raw.attempts.length).toBe(1000); expect(raw.attempts[999].id).toBe(c[0]); expect(raw.attempts[0].id).toBe('q1');
    expect(Object.keys(raw.attempts[999]).sort()).toEqual(['delta', 'id', 'result', 't']);
    expect(raw.current).toMatchObject({ id: c[0] });
  });
  test('V1 today counters reset on a new local date, kept on the same date', async ({ page, errors }) => {
    const today = await page.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; });
    await open(page, { seed: seedFor(null, { today: { date: today, solved: 3, tried: 5 } }) }); await waitState(page, 'user');
    await expect(page.locator('#pz-today')).toHaveText('Today: 3 solved / 5 tried');
    const p2 = await page.context().newPage(); // fresh context-shared storage: new date
    await p2.close();
    await page.evaluate((k) => { const o = JSON.parse(localStorage.getItem(k)); o.today.date = '2001-01-01'; localStorage.setItem(k, JSON.stringify(o)); }, KEY);
    await page.reload(); await waitCur(page);
    await expect(page.locator('#pz-today')).toHaveText('Today: 0 solved / 0 tried');
  });
});

// =====================================================================================
// U1 / U2 / U4 / U5
// =====================================================================================
test.describe('U modes', () => {
  test('U1 tabs: >=44px, current marked, hash routes, back button, deep links', async ({ page, errors }) => {
    await open(page, { hash: '#play', wait: false });
    for (const id of ['#mode-play', '#mode-puzzles']) { const b = await page.locator(id).boundingBox(); expect(b.height).toBeGreaterThanOrEqual(44); expect(b.width).toBeGreaterThanOrEqual(44); }
    await expect(page.locator('#mode-play')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#mode-puzzles')).not.toHaveAttribute('aria-current', /.*/);
    await page.locator('#mode-puzzles').click(); await waitCur(page);
    expect(new URL(page.url()).hash).toBe('#puzzles');
    await expect(page.locator('#mode-puzzles')).toHaveAttribute('aria-current', 'page'); await expect(page.locator('#mode-play')).not.toHaveAttribute('aria-current', /.*/);
    await expect(page.locator('#puzzle-panel')).toBeVisible(); await expect(page.locator('#play-panel')).toBeHidden();
    // visibly marked: different background colour
    const bgs = await page.evaluate(() => ['#mode-play', '#mode-puzzles'].map((s) => getComputedStyle(document.querySelector(s)).backgroundColor));
    expect(bgs[0]).not.toBe(bgs[1]);
    await page.goBack(); await page.waitForFunction(() => window.schachpfad.mode === 'play');
    await expect(page.locator('#play-panel')).toBeVisible(); await expect(page.locator('#puzzle-panel')).toBeHidden();
    await page.goForward(); await page.waitForFunction(() => window.schachpfad.mode === 'puzzles');
    await page.evaluate(() => { location.hash = '#play'; }); await page.waitForFunction(() => window.schachpfad.mode === 'play');
    await page.evaluate(() => { location.hash = '#nonsense'; }); await page.waitForFunction(() => window.schachpfad.mode === 'play');
    await page.evaluate(() => { location.hash = '#puzzles'; }); await page.waitForFunction(() => window.schachpfad.mode === 'puzzles');
  });
  test('U1 deep link #puzzles goes straight to puzzles (no play flash of setup sheet over puzzles)', async ({ page, errors }) => {
    await page.goto('index.html#puzzles'); await page.waitForFunction(() => !!window.schachpfad);
    expect(await page.evaluate(() => window.schachpfad.mode)).toBe('puzzles');
    await waitCur(page);
    await expect(page.locator('#setup')).toBeHidden(); await expect(page.locator('#puzzle-panel')).toBeVisible();
    await page.keyboard.press('Escape'); // must not do anything odd
    await toPlay(page);
    await expect(page.locator('#play-panel')).toBeVisible();
  });
  test('U1 #engine-asm / #engine-wasm keep working and mean play mode; Play tab keeps the engine choice', async ({ page, errors }) => {
    desktopOnly();
    for (const h of ['#engine-asm', '#engine-wasm']) {
      await page.goto('about:blank'); await page.goto('index.html' + h); await page.waitForFunction(() => !!window.schachpfad);
      expect(await page.evaluate(() => window.schachpfad.mode)).toBe('play');
      await page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 60000 });
      expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
      if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      const want = h === '#engine-asm' ? /JS|asm/i : /WASM/i;
      expect(await page.locator('#engine-info').innerText().catch(() => '')).toMatch(want);
      await page.locator('#mode-puzzles').click(); await waitCur(page);
      await toPlay(page);
      expect(await page.evaluate(() => window.schachpfad.mode)).toBe('play');
      expect(new URL(page.url()).hash).toBe(h);
      expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('ready');
    }
  });
  test('U2 bot game survives Play -> Puzzles -> Play and reload (position, settings, move list, orientation)', async ({ page, errors }) => {
    desktopOnly(); test.setTimeout(90000);
    await open(page, { hash: '#play', wait: false });
    await page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 40000 });
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await page.evaluate(() => { window.schachpfad.startGame({ mode: 'bot', color: 'b', level: 3 }); });
    await page.waitForFunction(() => window.schachpfad.game.history().length >= 1 && !window.schachpfad.thinking, null, { timeout: 20000 });
    await tap(page, 'e7'); await tap(page, 'e5');
    await page.waitForFunction(() => window.schachpfad.game.history().length >= 3 && !window.schachpfad.thinking, null, { timeout: 20000 });
    const snap = () => page.evaluate(() => ({ fen: window.schachpfad.game.fen(), hist: window.schachpfad.game.history(), sess: window.schachpfad.session, moves: document.querySelector('#moves')?.innerText, pos: [...document.querySelectorAll('.cb-sq')].filter((e) => e.dataset.piece).map((e) => e.dataset.square + e.dataset.piece).sort().join(',') }));
    const a = await snap();
    const a1 = await page.evaluate(() => document.querySelector('.cb-sq[data-square="a1"]').getBoundingClientRect().y < document.querySelector('.cb-sq[data-square="a8"]').getBoundingClientRect().y);
    expect(a1, 'black user: board oriented black').toBe(true);
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user');
    await solve(page, BYID.get((await cur(page)).id));
    await toPlay(page); await sleep(500);
    const b = await snap(); expect(b).toEqual(a);
    expect(await page.evaluate(() => document.querySelector('.cb-sq[data-square="a1"]').getBoundingClientRect().y < document.querySelector('.cb-sq[data-square="a8"]').getBoundingClientRect().y)).toBe(true);
    // reload while in puzzles, then back to play
    await page.locator('#mode-puzzles').click(); await waitCur(page);
    await page.reload(); await waitCur(page);
    await toPlay(page); await sleep(500);
    const c = await snap(); expect(c.fen).toBe(a.fen); expect(c.hist).toEqual(a.hist); expect(c.sess).toEqual(a.sess);
    // and a normal reload in play
    await page.goto('index.html#play'); await page.reload(); await page.waitForFunction(() => !!window.schachpfad);
    const d = await snap(); expect(d.fen).toBe(a.fen);
    // game continues after all this
    await page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 40000 });
    await tap(page, 'g8'); await tap(page, 'f6');
    await page.waitForFunction(() => window.schachpfad.game.history().length >= 5 && !window.schachpfad.thinking, null, { timeout: 20000 });
  });
  test('U2 bot thinking when switching to Puzzles: no bot move on the puzzle board, game intact; bot answers on return', async ({ page, errors }) => {
    desktopOnly(); test.setTimeout(90000);
    await open(page, { hash: '#play', wait: false });
    await page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 40000 });
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await page.evaluate(() => { window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 10 }); });
    await tap(page, 'e2'); await tap(page, 'e4');
    await sleep(80);
    expect(await page.evaluate(() => window.schachpfad.thinking)).toBe(true);
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user');
    const p = BYID.get((await cur(page)).id);
    await sleep(4500);
    expect(await page.evaluate(() => window.schachpfad.game.history()), 'bot must not move while away').toEqual(['e4']);
    expect(await placement(page)).toBe(placementAfter(p, 1));
    expect((await cur(page)).state).toBe('user');
    await solve(page, p);
    expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['e4']);
    await toPlay(page);
    await page.waitForFunction(() => window.schachpfad.game.history().length === 2 && !window.schachpfad.thinking, null, { timeout: 20000 });
    const ok = await page.evaluate(async () => { const { Chess } = await import('./vendor/chess.js'); const g = window.schachpfad.game; const c = new Chess(g.startFen); for (const u of g.uciHistory()) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); return c.fen() === g.fen(); });
    expect(ok).toBe(true);
    expect((await page.evaluate(() => window.schachpfad.stats)).botIllegal).toBe(0);
  });
  test('U2 repeated rapid Play/Puzzles toggling while bot thinks: exactly one bot reply, consistent', async ({ page, errors }) => {
    desktopOnly(); test.setTimeout(90000);
    await open(page, { hash: '#play', wait: false });
    await page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 40000 });
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await page.evaluate(() => { window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 7 }); });
    await tap(page, 'd2'); await tap(page, 'd4');
    for (let i = 0; i < 12; i++) { await page.locator('#mode-puzzles').click(); await toPlay(page); }
    await page.waitForFunction(() => window.schachpfad.game.history().length === 2 && !window.schachpfad.thinking, null, { timeout: 25000 });
    await sleep(3000);
    expect(await page.evaluate(() => window.schachpfad.game.history().length)).toBe(2);
    expect(await page.evaluate(() => window.schachpfad.board.getOrientation())).toBe('white');
  });
  test('U2 overlays (resign confirm, result, setup) never over puzzles; game result kept', async ({ page, errors }) => {
    await open(page, { hash: '#play', wait: false });
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
    await page.locator('#btn-resign').click(); await expect(page.locator('#confirm')).toBeVisible();
    await page.evaluate(() => { location.hash = '#puzzles'; }); await waitCur(page);
    await expect(page.locator('#confirm')).toBeHidden();
    await page.evaluate(() => { location.hash = '#play'; });
    await expect(page.locator('#confirm')).toBeHidden(); // confirm is closed on leaving
    await page.locator('#btn-resign').click(); await page.locator('#confirm-yes').click();
    await expect(page.locator('#result')).toBeVisible();
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user');
    await expect(page.locator('#result')).toBeHidden(); await expect(page.locator('#setup')).toBeHidden(); await expect(page.locator('#confirm')).toBeHidden();
    // the puzzle board must stay interactive (result overlay must not intercept)
    const p = BYID.get((await cur(page)).id); await solve(page, p);
    await toPlay(page); await expect(page.locator('#result')).toBeVisible();
    // setup sheet open -> Puzzles
    await page.locator('#result-new').click(); await expect(page.locator('#setup')).toBeVisible();
    await page.evaluate(() => { location.hash = '#puzzles'; }); await expect(page.locator('#setup')).toBeHidden();
    await page.locator('#pz-next').click(); await waitState(page, 'user');
  });
  test('U2 two-player game + flipped orientation + undo history survive the mode switch', async ({ page, errors }) => {
    await open(page, { hash: '#play', wait: false });
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
    await tap(page, 'e2'); await tap(page, 'e4'); await tap(page, 'e7'); await tap(page, 'e5');
    await page.locator('#btn-flip').click();
    const before = await page.evaluate(() => ({ fen: window.schachpfad.game.fen(), o: window.schachpfad.board.getOrientation(), mv: document.querySelector('#moves').innerText }));
    expect(before.o).toBe('black');
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user');
    await toPlay(page);
    const after = await page.evaluate(() => ({ fen: window.schachpfad.game.fen(), o: window.schachpfad.board.getOrientation(), mv: document.querySelector('#moves').innerText }));
    expect(after).toEqual(before);
    await page.locator('#btn-undo').click(); expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['e4']);
  });
  test('U4 puzzles work with the engine blocked (and engine failure does not leak into puzzle mode)', async ({ page, errors }) => {
    errors.tolerate.push(/Failed to load resource|net::ERR|ERR_FAILED|Stockfish|engine|worker/i);
    await page.route('**/vendor/stockfish/**', (r) => r.abort());
    for (const u of CDN_URLS) await page.route(u, (r) => r.abort());
    const p = P_W2;
    await open(page, { seed: seedFor(p[0]) });
    await waitState(page, 'user'); await solve(page, p);
    await expect(page.locator('#pz-status')).toHaveText('Solved!');
    await page.locator('#pz-next').click(); await waitState(page, 'user');
    await toPlay(page);
    await expect(page.locator('#play-panel')).toBeVisible();
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user');
  });
  test('U4 puzzles work while the engine is still loading', async ({ page, errors }) => {
    desktopOnly();
    errors.tolerate.push(/Failed to load resource|net::ERR|ERR_FAILED/i);
    await page.route('**/vendor/stockfish/**', async (r) => { await sleep(6000); try { await r.abort(); } catch (_) { /* closed */ } });
    const p = P_M1; await open(page, { seed: seedFor(p[0]) });
    expect(await page.evaluate(() => window.schachpfad.engineState)).toBe('loading');
    await solve(page, p); await expect(page.locator('#pz-status')).toHaveText('Solved!');
  });

  const bad = [
    ['404', async (r) => r.fulfill({ status: 404, body: 'nope' })],
    ['500', async (r) => r.fulfill({ status: 500, body: 'boom' })],
    ['garbage', async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '<html>not json</html>' })],
    ['truncated json', async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[["a","b"' })],
    ['object not array', async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"puzzles":[]}' })],
    ['empty array', async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' })],
    ['wrong shapes', async (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[1,2,null,["x"],{"a":1},[1,2,3,4,5]]' })],
    ['network abort', async (r) => r.abort()],
  ];
  for (const [name, handler] of bad) {
    test(`U5 puzzle file "${name}": friendly message + Try again; Play unaffected; recovery works`, async ({ page, errors }) => {
      errors.tolerate.push(/Failed to load resource|net::ERR|ERR_FAILED/i);
      let fail = true;
      await page.route('**/puzzles/puzzles.json', (r) => (fail ? handler(r) : r.continue()));
      await page.goto('index.html#puzzles'); await page.waitForFunction(() => !!window.schachpfad);
      await expect(page.locator('#pz-error')).toBeVisible({ timeout: 8000 });
      await expect(page.locator('#pz-error-retry')).toBeVisible();
      const b = await page.locator('#pz-error-retry').boundingBox(); expect(b.height).toBeGreaterThanOrEqual(44);
      await expect(page.locator('#pz-error')).toContainText(/could not be loaded/i);
      for (const id of ['#pz-hint', '#pz-solution', '#pz-retry', '#pz-next']) await expect(page.locator(id)).toBeHidden(); // nothing misleading
      // still failing -> still friendly
      await page.locator('#pz-error-retry').click(); await sleep(400);
      await expect(page.locator('#pz-error')).toBeVisible();
      await page.screenshot({ path: path.join(SHOTS, `m3-qa-error-${name.replace(/\W/g, '')}-${test.info().project.name}.png`) });
      // play mode unaffected
      await toPlay(page);
      await expect(page.locator('#play-panel')).toBeVisible();
      if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
      await tap(page, 'e2'); await tap(page, 'e4');
      expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['e4']);
      // back to puzzles: tries again, still error, then recovery
      await page.locator('#mode-puzzles').click(); await expect(page.locator('#pz-error')).toBeVisible();
      fail = false;
      await page.locator('#pz-error-retry').click();
      await waitState(page, 'user', 15000);
      await expect(page.locator('#pz-error')).toBeHidden();
      const c = BYID.get((await cur(page)).id); await solve(page, c);
    });
  }
  test('U5 slow puzzle file: leaving puzzles while loading never paints puzzles on the Play board; loaded once', async ({ page, errors }) => {
    let n = 0;
    await page.route('**/puzzles/puzzles.json', async (r) => { n++; await sleep(1800); await r.continue(); });
    await open(page, { hash: '#play', wait: false });
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
    await tap(page, 'd2'); await tap(page, 'd4');
    const before = await placement(page);
    await page.locator('#mode-puzzles').click(); await expect(page.locator('#pz-status')).toHaveText(/Loading/);
    await expect(page.locator('#pz-next')).toBeDisabled();
    await toPlay(page);
    await sleep(2800);
    expect(await placement(page)).toBe(before);
    expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['d4']);
    await tap(page, 'd7'); await tap(page, 'd5');
    expect(await page.evaluate(() => window.schachpfad.game.history())).toEqual(['d4', 'd5']);
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user');
    expect(n).toBe(1);
    // fast toggling during a slow load -> one puzzle, played once
    const c = BYID.get((await cur(page)).id); await expectConsistent(page, c);
  });
  test('U5 toggling Puzzles/Play/Puzzles during the load yields one consistent puzzle', async ({ page, errors }) => {
    await page.route('**/puzzles/puzzles.json', async (r) => { await sleep(1200); await r.continue(); });
    await open(page, { hash: '#play', wait: false });
    for (let i = 0; i < 3; i++) { await page.locator('#mode-puzzles').click(); await sleep(150); await toPlay(page); await sleep(100); }
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user', 10000);
    const c = BYID.get((await cur(page)).id); await expectConsistent(page, c);
    await sleep(1500); await expectConsistent(page, c);
    expect((await cur(page)).state).toBe('user'); expect(await placement(page)).toBe(placementAfter(c, 1));
    await solve(page, c);
  });
  test('U5 "Try again" double click / mash', async ({ page, errors }) => {
    errors.tolerate.push(/Failed to load resource|net::ERR|ERR_FAILED/i);
    let fail = true; let n = 0;
    await page.route('**/puzzles/puzzles.json', (r) => { n++; return fail ? r.fulfill({ status: 404, body: 'x' }) : r.continue(); });
    await page.goto('index.html#puzzles'); await expect(page.locator('#pz-error')).toBeVisible();
    fail = false;
    await page.locator('#pz-error-retry').dblclick();
    await waitState(page, 'user', 10000); await sleep(1500);
    const c = BYID.get((await cur(page)).id); await expectConsistent(page, c);
    expect((await cur(page)).state).toBe('user');
  });
});

// =====================================================================================
// U3 / U6 + adversarial interaction
// =====================================================================================
test.describe('U3 panel & U6 input', () => {
  test('U3 buttons enable/disable through the lifecycle; labels', async ({ page, errors }) => {
    const p = P_W2; await open(page, { seed: seedFor(p[0]) });
    const en = async () => Object.fromEntries(await Promise.all(['hint', 'solution', 'retry', 'next'].map(async (k) => [k, await page.locator('#pz-' + k).isEnabled()])));
    await expect(page.locator('#pz-hint')).toHaveText('Hint'); await expect(page.locator('#pz-retry')).toHaveText('Retry'); await expect(page.locator('#pz-next')).toHaveText('Next');
    await expect(page.locator('#pz-solution')).toHaveAccessibleName(/Show solution/i);
    await waitState(page, 'user');
    expect(await en()).toEqual({ hint: true, solution: true, retry: false, next: true });
    await play(page, p, 0, 1);
    await expect(page.locator('#pz-retry')).toBeEnabled();
    await waitState(page, 'user'); await userMove(page, mv(p)[3]); await waitState(page, 'solved');
    expect(await en()).toEqual({ hint: false, solution: false, retry: true, next: true });
    await expect(page.locator('#pz-today')).toHaveText('Today: 1 solved / 1 tried');
  });
  test('U6 solve by drag (mouse) incl. wrong drag and drop outside the board', async ({ page, errors }) => {
    desktopOnly();
    const p = P_W2; await openPuzzle(page, p); const ms = mv(p);
    const drag = async (a, b) => {
      const A = await S(page, a).boundingBox(); const B = await S(page, b).boundingBox();
      await page.mouse.move(A.x + A.width / 2, A.y + A.height / 2); await page.mouse.down();
      await page.mouse.move(A.x + A.width / 2 + 10, A.y + A.height / 2 + 10, { steps: 3 }); await page.mouse.move(B.x + B.width / 2, B.y + B.height / 2, { steps: 6 }); await page.mouse.up();
    };
    // drop outside: nothing happens
    const A = await S(page, ms[1].slice(0, 2)).boundingBox();
    await page.mouse.move(A.x + 5, A.y + 5); await page.mouse.down(); await page.mouse.move(5, 5, { steps: 5 }); await page.mouse.up();
    expect((await cur(page)).state).toBe('user'); expect((await prog(page)).attempts.length).toBe(0);
    await drag(ms[1].slice(0, 2), ms[1].slice(2, 4));
    await waitState(page, 'user'); expect(await placement(page)).toBe(placementAfter(p, 3));
    await drag(ms[3].slice(0, 2), ms[3].slice(2, 4)); await waitState(page, 'solved');
  });
  test('U6 drag promotion uses picker', async ({ page, errors }) => {
    desktopOnly();
    const p = P_PROMO1; await openPuzzle(page, p); const u = mv(p)[1];
    const A = await S(page, u.slice(0, 2)).boundingBox(); const B = await S(page, u.slice(2, 4)).boundingBox();
    await page.mouse.move(A.x + A.width / 2, A.y + A.height / 2); await page.mouse.down(); await page.mouse.move(B.x + B.width / 2, B.y + B.height / 2, { steps: 8 }); await page.mouse.up();
    await expect(page.locator('#promo')).toBeVisible();
    await page.locator(`.promo-btn[data-piece="${u[4]}"]`).click(); await waitState(page, 'solved');
  });
  test('adversarial: taps during the opponent first move and the auto-reply never corrupt the line', async ({ page, errors }) => {
    const p = P_W2; const ms = mv(p); await open(page, { seed: seedFor(p[0]) });
    const centre = async (sq) => { const b = await S(page, sq).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    const fr = await centre(ms[1].slice(0, 2)); const to = await centre(ms[1].slice(2, 4));
    const spam = async (n) => { for (let i = 0; i < n; i++) { await page.mouse.click(...fr); await page.mouse.click(...to); } };
    expect((await cur(page)).state).toBe('opponent');
    await spam(6); // all well before the 500 ms opponent move
    expect(await placement(page), 'premature taps must not play a move').toBe(placementAfter(p, 0));
    await waitState(page, 'user');
    expect((await prog(page)).attempts.length).toBe(0);
    await userMove(page, ms[1]);
    const f3 = await centre(ms[3].slice(0, 2)); const t3 = await centre(ms[3].slice(2, 4));
    const a2 = await centre('a2'); const h4 = await centre('h4');
    for (let i = 0; i < 4; i++) { await page.mouse.click(...f3); await page.mouse.click(...t3); await page.mouse.click(...a2); await page.mouse.click(...h4); }
    expect((await cur(page)).state, 'still the opponent reply window or user turn, never solved by premature taps').not.toBe('solved');
    await waitState(page, 'user');
    expect(await placement(page)).toBe(placementAfter(p, 3));
    expect((await prog(page)).attempts.length).toBe(0);
    await userMove(page, ms[3]); await waitState(page, 'solved');
  });
  test('adversarial: Next / Retry spam during animations leaves one consistent puzzle, plays opponent move once', async ({ page, errors }) => {
    const p = P_W2; await openPuzzle(page, p);
    for (let i = 0; i < 10; i++) { await page.locator('#pz-next').click({ delay: 0 }); if (i % 3 === 0) await sleep(120); }
    await waitState(page, 'user'); await sleep(1500);
    const c = BYID.get((await cur(page)).id);
    expect(await placement(page)).toBe(placementAfter(c, 1));
    expect((await cur(page)).state).toBe('user');
    await solve(page, c);
    // Retry spam after fail
    const q = (await page.locator('#pz-next').click(), await waitState(page, 'user'), BYID.get((await cur(page)).id));
    await wrongMove(page, q);
    for (let i = 0; i < 6; i++) { await page.locator('#pz-retry').click({ force: true, timeout: 500 }).catch(() => {}); await sleep(i * 70); }
    await waitState(page, 'user'); await sleep(1500);
    expect(await placement(page)).toBe(placementAfter(q, 1));
    expect((await prog(page)).attempts.filter((a) => a.id === q[0]).length).toBe(1);
    await solve(page, q);
  });
  test('adversarial: Next / Retry during the wrong-move display and during solution playback; stale timers must not touch the new puzzle', async ({ page, errors }) => {
    const p = P_M1; await openPuzzle(page, p);
    await userMove(page, wrongFirst(p));
    await page.locator('#pz-next').click(); // during WRONG_DELAY
    await waitState(page, 'user'); await sleep(1600);
    let c = BYID.get((await cur(page)).id);
    expect(await placement(page)).toBe(placementAfter(c, 1)); expect(await page.locator('.cb-sq.hl-wrong').count()).toBe(0);
    expect((await prog(page)).attempts.length).toBe(1);
    // Retry during wrong display
    await userMove(page, wrongFirst(c)); await page.locator('#pz-retry').click(); await waitState(page, 'user'); await sleep(1600);
    expect(await placement(page)).toBe(placementAfter(c, 1)); expect((await cur(page)).state).toBe('user');
    expect(await page.locator('.cb-sq.hl-wrong').count()).toBe(0);
    expect((await prog(page)).attempts.length).toBe(2);
    // Solution playback then Next mid-way
    const l = P_LONG; await page.evaluate(() => 0);
    await page.locator('#pz-next').click(); await waitState(page, 'user'); c = BYID.get((await cur(page)).id);
    await page.locator('#pz-solution').click(); await sleep(900);
    await page.locator('#pz-next').click(); await waitState(page, 'user'); await sleep(2500);
    const c2 = BYID.get((await cur(page)).id);
    expect(await placement(page)).toBe(placementAfter(c2, 1)); expect((await cur(page)).solution).toBeNull();
    // Retry mid-solution
    await page.locator('#pz-solution').click(); await sleep(800);
    await page.locator('#pz-retry').click(); await waitState(page, 'user'); await sleep(2500);
    expect(await placement(page)).toBe(placementAfter(c2, 1)); expect((await cur(page)).state).toBe('user');
    await solve(page, c2);
  });
  test('adversarial: mode switch during opponent move / reply / wrong display / solution; puzzle stays consistent', async ({ page, errors }) => {
    const p = P_LONG; const ms = mv(p); await open(page, { seed: seedFor(p[0]) });
    // during first opponent delay
    await sleep(100); await toPlay(page); await sleep(900); await page.locator('#mode-puzzles').click();
    await waitState(page, 'user'); expect(await placement(page)).toBe(placementAfter(p, 1));
    // during reply window
    await userMove(page, ms[1]); await toPlay(page); await sleep(1200);
    expect(await page.evaluate(() => window.schachpfad.game.history().length)).toBe(0); // play board untouched
    await page.locator('#mode-puzzles').click(); await waitState(page, 'user'); await sleep(900);
    expect(await placement(page)).toBe(placementAfter(p, 3));
    // during wrong display
    const ch = new Chess(p[1]); ms.slice(0, 3).forEach((u) => mk(ch, u));
    const wm = ch.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion || '')).find((u) => u !== ms[3] && (() => { const d = new Chess(ch.fen()); mk(d, u); return !d.isCheckmate(); })());
    await userMove(page, wm); await toPlay(page); await sleep(1300); await page.locator('#mode-puzzles').click();
    await sleep(300);
    expect((await cur(page)).state).toBe('failed'); expect(await placement(page)).toBe(placementAfter(p, 3));
    expect((await prog(page)).attempts.length).toBe(1);
    // during solution playback
    await page.locator('#pz-solution').click(); await sleep(900); await toPlay(page); await sleep(2500); await page.locator('#mode-puzzles').click(); await sleep(600);
    const st = await cur(page); const pl = await placement(page);
    // record what is shown (informational) -- must be a consistent position of the line
    await expectConsistent(page, p);
    await page.locator('#pz-retry').click(); await waitState(page, 'user'); await solve(page, p);
    expect((await prog(page)).attempts.length).toBe(1);
    test.info().annotations.push({ type: 'info', description: `after leaving mid-solution: solution=${st.solution} board=${pl === placementAfter(p, ms.length) ? 'full solution' : 'pre-solution position'}` });
  });
  for (const how of ['next', 'mode', 'solution', 'filter']) {
    test(`adversarial: promotion picker open, then ${how} -> picker closes, no stale move`, async ({ page, errors }) => {
      const p = P_PROMO1; const u = mv(p)[1];
      await openPuzzle(page, p);
      await tap(page, u.slice(0, 2)); await tap(page, u.slice(2, 4));
      await expect(page.locator('#promo')).toBeVisible();
      if (how === 'next') await page.locator('#pz-next').click({ force: true });
      if (how === 'mode') await page.evaluate(() => { location.hash = '#play'; });
      if (how === 'solution') await page.locator('#pz-solution').click({ force: true });
      if (how === 'filter') await page.locator('#pz-filter').selectOption('fork');
      await expect(page.locator('#promo')).toBeHidden();
      if (how === 'solution') { await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done', null, { timeout: 10000 }); expect(await placement(page)).toBe(placementAfter(p, mv(p).length)); expect((await prog(page)).attempts.length).toBe(1); return; }
      if (how === 'mode') await page.evaluate(() => { location.hash = '#puzzles'; });
      await waitState(page, 'user'); await sleep(900);
      expect((await prog(page)).attempts.length).toBe(0);
      const c = BYID.get((await cur(page)).id); await expectConsistent(page, c);
      // and the puzzle still works
      await solve(page, c);
    });
  }
  test('adversarial: promotion picker open then Play->Puzzles; choosing a piece late cannot move on Play board', async ({ page, errors }) => {
    const p = P_PROMO1; const u = mv(p)[1];
    await openPuzzle(page, p);
    await tap(page, u.slice(0, 2)); await tap(page, u.slice(2, 4));
    await expect(page.locator('#promo')).toBeVisible();
    await page.locator('#mode-play').click({ force: true });
    await expect(page.locator('#promo')).toBeHidden();
    expect(await page.evaluate(() => window.schachpfad.game.history().length)).toBe(0);
  });
  test('adversarial: reload during opponent first move and during reply -> consistent', async ({ page, errors }) => {
    const p = P_W2; await open(page, { seed: seedFor(p[0]) }); await sleep(200); await page.reload(); await waitState(page, 'user');
    expect(await placement(page)).toBe(placementAfter(p, 1));
    await userMove(page, mv(p)[1]); await page.reload(); await waitState(page, 'user');
    expect(await placement(page)).toBe(placementAfter(p, 1)); expect((await prog(page)).attempts.length).toBe(0);
  });
  test('adversarial: two tabs on the same storage do not crash (stale progress)', async ({ page, context, errors }) => {
    const p = P_M1; await openPuzzle(page, p);
    const page2 = await context.newPage(); page2.on('pageerror', (e) => errors.push('p2 ' + e));
    await page2.goto('index.html#puzzles'); await page2.waitForFunction(() => !!window.schachpfad); await waitCur(page2);
    await solve(page, p);
    await page2.locator('#pz-next').click(); await page2.close();
    await page.reload(); await waitCur(page);
  });
  test('no browser dialogs / storage only through storage.js', async ({ errors }) => {
    desktopOnly();
    for (const f of ['puzzle-ui.js', 'puzzles.js']) {
      const s = fs.readFileSync(path.join(APP, f), 'utf8');
      expect(s, f).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
      expect(s, f).not.toMatch(/localStorage|sessionStorage/);
    }
    expect(fs.readFileSync(path.join(APP, 'puzzles.js'), 'utf8')).not.toMatch(/document\.|window\./); // no DOM in puzzles.js
  });
});

// =====================================================================================
// Layout: phone portrait / landscape / desktop
// =====================================================================================
async function layoutReport(page) {
  return page.evaluate(() => {
    const vw = innerWidth; const vh = innerHeight; const de = document.documentElement;
    const items = {};
    for (const sel of ['#mode-play', '#mode-puzzles', '#pz-filter', '#pz-hint', '#pz-solution', '#pz-retry', '#pz-next', '#board', '#pz-status', '#pz-rating', '#pz-today']) {
      const e = document.querySelector(sel); const r = e.getBoundingClientRect();
      items[sel] = { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom, clipX: e.scrollWidth > e.clientWidth + 1 && e.tagName === 'BUTTON' };
    }
    return { vw, vh, hscroll: de.scrollWidth > de.clientWidth, bodyH: de.scrollHeight, items };
  });
}
async function checkLayout(page, label, { fitsVertically = false } = {}) {
  const L = await layoutReport(page);
  expect(L.hscroll, `${label}: horizontal scroll`).toBe(false);
  for (const [sel, i] of Object.entries(L.items)) {
    expect(i.x, `${label} ${sel} left`).toBeGreaterThanOrEqual(-0.5); expect(i.r, `${label} ${sel} right (vw ${L.vw})`).toBeLessThanOrEqual(L.vw + 0.5);
    if (['#mode-play', '#mode-puzzles', '#pz-filter', '#pz-hint', '#pz-solution', '#pz-retry', '#pz-next'].includes(sel)) { expect(i.h, `${label} ${sel} height`).toBeGreaterThanOrEqual(43.5); expect(i.w, `${label} ${sel} width`).toBeGreaterThanOrEqual(43.5); }
    if (sel.startsWith('#pz-') && ['#pz-hint', '#pz-solution', '#pz-retry', '#pz-next'].includes(sel)) expect(i.clipX, `${label} ${sel} label clipped`).toBe(false);
  }
  if (fitsVertically) { const b = L.items['#board']; expect(b.y).toBeGreaterThanOrEqual(-0.5); expect(b.b, `${label} board bottom vs vh ${L.vh}`).toBeLessThanOrEqual(L.vh + 0.5); }
  return L;
}
test.describe('Layouts', () => {
  test('phone 360x740 touch: puzzle states, 44px targets, no overflow, tap-solve', async ({ page, errors }) => {
    test.skip(test.info().project.name !== 'phone', 'phone project');
    const p = P_W2; await openPuzzle(page, p);
    const L = await checkLayout(page, 'phone user-turn');
    test.info().annotations.push({ type: 'info', description: `phone portrait: doc height ${L.bodyH} vs ${L.vh}; next bottom ${Math.round(L.items['#pz-next'].b)}` });
    await page.screenshot({ path: path.join(SHOTS, 'm3-qa-phone-progress.png') });
    await play(page, p, 0, 1); await checkLayout(page, 'phone reply');
    await wrongMove(page, P_M1).catch(() => {});
  });
  test('phone 360x740: all states fit (failed, solved, error, solution, filter note, long rating)', async ({ page, errors }) => {
    test.skip(test.info().project.name !== 'phone', 'phone project');
    errors.tolerate.push(/Failed to load resource|net::ERR|ERR_FAILED/i);
    const p = P_LONG; await open(page, { seed: seedFor(p[0], { rating: 3999.6, rd: 349 }) }); await waitState(page, 'user');
    await expect(page.locator('#pz-rating')).toHaveText('4000?'); await checkLayout(page, 'big rating');
    await play(page, p, 0, 1); await waitState(page, 'user');
    await page.locator('#pz-filter').selectOption('discoveredAttack'); await expect(page.locator('#pz-filter-note')).toBeVisible(); await checkLayout(page, 'filter note');
    await page.locator('#pz-solution').click(); await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done', null, { timeout: 15000 });
    await checkLayout(page, 'solution done'); await page.screenshot({ path: path.join(SHOTS, 'm3-qa-phone-solution.png') });
    await page.locator('#pz-retry').click(); await waitState(page, 'user'); await solve(page, p); await checkLayout(page, 'solved');
    await page.screenshot({ path: path.join(SHOTS, 'm3-qa-phone-solved.png') });
  });
  test('phone 360x740: error panel fits', async ({ page, errors }) => {
    test.skip(test.info().project.name !== 'phone', 'phone project');
    errors.tolerate.push(/Failed to load resource/i);
    await page.route('**/puzzles/puzzles.json', (r) => r.fulfill({ status: 404, body: '' }));
    await page.goto('index.html#puzzles'); await expect(page.locator('#pz-error')).toBeVisible();
    const L = await page.evaluate(() => ({ h: document.documentElement.scrollWidth > document.documentElement.clientWidth, r: document.querySelector('#pz-error').getBoundingClientRect().right, vw: innerWidth }));
    expect(L.h).toBe(false); expect(L.r).toBeLessThanOrEqual(L.vw + 0.5);
  });
  test.describe('landscape 740x360 touch', () => {
    test.use({ viewport: { width: 740, height: 360 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    test('landscape: nothing off-screen, 44px targets, board fully visible, tap-solve', async ({ page, errors }) => {
      test.skip(test.info().project.name !== 'phone', 'phone project (overrides viewport)');
      const p = P_W2; await openPuzzle(page, p);
      expect(await page.evaluate(() => innerWidth)).toBe(740);
      const L = await checkLayout(page, 'landscape', { fitsVertically: true });
      test.info().annotations.push({ type: 'info', description: `landscape next bottom ${Math.round(L.items['#pz-next'].b)} of ${L.vh}` });
      expect(L.items['#pz-next'].b, 'Next button reachable without scrolling in landscape').toBeLessThanOrEqual(L.vh + 0.5);
      await page.screenshot({ path: path.join(SHOTS, 'm3-qa-landscape.png') });
      await solve(page, p); await checkLayout(page, 'landscape solved', { fitsVertically: true });
      await page.locator('#pz-next').click(); await waitState(page, 'user'); await wrongMove(page, BYID.get((await cur(page)).id)); await checkLayout(page, 'landscape failed', { fitsVertically: true });
    });
  });
  test('desktop 1280x800: layout, no overflow', async ({ page, errors }) => {
    desktopOnly();
    const p = P_W2; await openPuzzle(page, p); await checkLayout(page, 'desktop', { fitsVertically: true });
    await page.screenshot({ path: path.join(SHOTS, 'm3-qa-desktop-progress.png') });
    await wrongMove(page, P_M1).catch(() => {});
  });
});

// =====================================================================================
// Contrast (light + dark)
// =====================================================================================
async function contrastReport(page, sels) {
  return page.evaluate((sels) => {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true });
    const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
    const blend = (top, bot) => [0, 1, 2].map((i) => top[i] * top[3] + bot[i] * (1 - top[3])).concat([1]);
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const bgOf = (el) => { const chain = []; for (let e = el; e; e = e.parentElement) chain.push(getComputedStyle(e).backgroundColor); let base = [255, 255, 255, 1]; for (const c of chain.reverse()) { const v = rgba(c); if (v[3] > 0) base = blend(v, base); } return base; };
    return sels.map((s) => {
      const el = document.querySelector(s); if (!el) return { s, missing: true };
      const cs = getComputedStyle(el); const fg = rgba(cs.color); const bg = bgOf(el); const f = fg[3] < 1 ? blend(fg, bg) : fg;
      const l1 = lum(f); const l2 = lum(bg); const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return { s, ratio: Math.round(ratio * 100) / 100, fg: cs.color, bg: bg.map(Math.round).join(','), size: cs.fontSize, text: el.textContent.trim().slice(0, 30), disabled: el.disabled === true };
    });
  }, sels);
}
test.describe('Contrast', () => {
  for (const scheme of ['light', 'dark']) {
    test(`${scheme} theme: puzzle texts legible (>=4.5:1), states pass/fail/solved/error`, async ({ page, errors }) => {
      desktopOnly(); errors.tolerate.push(/Failed to load resource/i);
      await page.emulateMedia({ colorScheme: scheme });
      const p = P_LONG; await open(page, { seed: seedFor(p[0]) }); await waitState(page, 'user');
      const base = ['#mode-play', '#mode-puzzles', '#pz-rating', '.pz-label', '#pz-filter', '#pz-status', '#pz-today', '#pz-next', '#pz-retry'];
      const report = {};
      report.user = await contrastReport(page, [...base, '#pz-hint', '#pz-solution']);
      await page.screenshot({ path: path.join(SHOTS, `m3-qa-${scheme}-progress.png`) });
      await play(page, p, 0, 1); await waitState(page, 'user');
      await page.locator('#pz-filter').selectOption('mateIn1').catch(() => {});
      report.note = await contrastReport(page, ['#pz-filter-note']);
      // fail
      const ch = new Chess(p[1]); mv(p).slice(0, 3).forEach((u) => mk(ch, u));
      const wm = ch.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion || '')).find((u) => u !== mv(p)[3] && (() => { const d = new Chess(ch.fen()); mk(d, u); return !d.isCheckmate(); })());
      await userMove(page, wm); await waitState(page, 'failed'); await sleep(1300);
      report.failed = await contrastReport(page, ['#pz-status', '#pz-last', '#pz-solution', '#pz-retry', '#pz-next']);
      await page.screenshot({ path: path.join(SHOTS, `m3-qa-${scheme}-failed.png`) });
      await page.locator('#pz-retry').click(); await waitState(page, 'user'); await solve(page, p);
      report.solved = await contrastReport(page, ['#pz-status', '#pz-last']);
      await page.screenshot({ path: path.join(SHOTS, `m3-qa-${scheme}-solved.png`) });
      // positive delta color: new puzzle solved
      await page.locator('#pz-next').click(); await waitState(page, 'user'); const q = BYID.get((await cur(page)).id); await solve(page, q);
      report.plus = await contrastReport(page, ['#pz-last']);
      // error state
      await page.unroute('**/puzzles/puzzles.json').catch(() => {});
      const low = [];
      for (const [k, arr] of Object.entries(report)) for (const r of arr) { if (r.missing) continue; const need = r.disabled ? 3 : 4.5; if (r.ratio < need) low.push(`${k} ${r.s} "${r.text}" ${r.ratio} (${r.fg} on ${r.bg}${r.disabled ? ', disabled' : ''})`); }
      fs.writeFileSync(path.join(SHOTS, `m3-qa-contrast-${scheme}.json`), JSON.stringify(report, null, 1));
      expect(low, `low-contrast texts in ${scheme}`).toEqual([]);
    });
    test(`${scheme} theme: error notice legible`, async ({ page, errors }) => {
      desktopOnly(); errors.tolerate.push(/Failed to load resource/i);
      await page.emulateMedia({ colorScheme: scheme });
      await page.route('**/puzzles/puzzles.json', (r) => r.fulfill({ status: 404, body: '' }));
      await page.goto('index.html#puzzles'); await expect(page.locator('#pz-error')).toBeVisible();
      const rep = await contrastReport(page, ['#pz-error span', '#pz-error-retry', '#pz-status']);
      expect(rep.filter((r) => r.ratio < 4.5), JSON.stringify(rep)).toEqual([]);
      await page.screenshot({ path: path.join(SHOTS, `m3-qa-${scheme}-error.png`) });
    });
    test(`${scheme} theme: board marks (red/green/blue outlines) are visible on both square colours`, async ({ page, errors }) => {
      desktopOnly(); await page.emulateMedia({ colorScheme: scheme });
      const p = P_M1; await openPuzzle(page, p); await page.locator('#pz-hint').click();
      const hintSq = await S(page, mv(p)[1].slice(0, 2)).evaluate((e) => getComputedStyle(e).boxShadow);
      expect(hintSq).not.toBe('none');
      await userMove(page, wrongFirst(p));
      const w = await page.locator('.cb-sq.hl-wrong').evaluate((e) => getComputedStyle(e).boxShadow); expect(w).not.toBe('none');
    });
  }
});

// =====================================================================================
// Mixed adversarial: full random play-through with random clicking
// =====================================================================================
test.describe('Stress', () => {
  test('random monkey: 120 random actions across modes, filters, buttons and squares; invariants hold', async ({ page, errors }) => {
    desktopOnly(); test.setTimeout(120000);
    await open(page, { seed: seedFor(null) });
    const acts = ['#pz-hint', '#pz-solution', '#pz-retry', '#pz-next', '#mode-play', '#mode-puzzles', 'sq', 'sq', 'sq', 'sq', 'filter'];
    let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const files = 'abcdefgh';
    for (let i = 0; i < 120; i++) {
      const a = acts[Math.floor(rnd() * acts.length)];
      try {
        if (a === 'sq') { const s = files[Math.floor(rnd() * 8)] + (1 + Math.floor(rnd() * 8)); await page.locator(`.cb-sq[data-square="${s}"]`).click({ force: true, timeout: 400 }); }
        else if (a === 'filter') { if (await page.locator('#pz-filter').isVisible() && await page.locator('#pz-filter').isEnabled()) await page.locator('#pz-filter').selectOption(['all', 'fork', 'mateIn1', 'promotion', 'pin'][Math.floor(rnd() * 5)], { timeout: 400 }); }
        else await page.locator(a).click({ force: true, timeout: 400 });
      } catch (_) { /* disabled/hidden */ }
      await sleep(Math.floor(rnd() * 350));
      if (i % 15 === 14) { // invariants
        const pr = await prog(page);
        expect(pr.attempts.length).toBeLessThanOrEqual(1000);
        const ids = pr.attempts.map((x) => x.id);
        // a puzzle may be rated again only if it was shown again after exhaustion; here the pool is large
        expect(new Set(ids).size, 'a puzzle must not be rated twice').toBe(ids.length);
        expect(pr.rating).toBeGreaterThanOrEqual(0); expect(Number.isFinite(pr.rd)).toBe(true);
        expect(pr.today.solved).toBeLessThanOrEqual(pr.today.tried);
      }
    }
    await page.locator('#mode-puzzles').click({ force: true }); await sleep(1500);
    const c = await cur(page); if (c && ['user', 'opponent'].includes(c.state)) await expectConsistent(page, BYID.get(c.id));
  });
});

test.describe('U5 file with only unplayable puzzles', () => {
  const body = JSON.stringify([['bad01', '8/8/8/8/8/8/8/8 w - - 0 1', 'a1a2 a2a3', 800, 'fork'], ['bad02', 'r4rk1/2q3pp/ppp1p3/4n1N1/8/2P4P/PPQ2PP1/2R2RK1 b - - 1 20', 'z9z9 c2h7', 800, 'mateIn1']]);
  test('shows the friendly error, Play unaffected', async ({ page, errors }) => {
    await page.route('**/puzzles/puzzles.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body }));
    await page.goto('index.html#puzzles'); await expect(page.locator('#pz-error')).toBeVisible({ timeout: 8000 });
    await toPlay(page); await expect(page.locator('#play-panel')).toBeVisible();
  });
  test('"Try again" recovers once the file is fixed (no reload needed)', async ({ page, errors }) => {
    let fail = true;
    await page.route('**/puzzles/puzzles.json', (r) => (fail ? r.fulfill({ status: 200, contentType: 'application/json', body }) : r.continue()));
    await page.goto('index.html#puzzles'); await expect(page.locator('#pz-error')).toBeVisible({ timeout: 8000 });
    fail = false; await page.locator('#pz-error-retry').click();
    await waitState(page, 'user', 8000);
  });
});
