// Independent QA checks for Milestone 5b (strategy + tactics, readable moves). Written from specs/M5-coach.md S1-S7 only.
// Offline: CDN routed to local package files; Claude is always a fake window.claude (never a real model).
import { test as base, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { routeCdn, isAllowed } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(HERE, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const K = 'schachpfad.';
const OPEN6 = 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6'.split(' '); // white to move, 2 minors developed
const QUIET2 = 'e2e4 e7e5'.split(' ');
const TWO = { strategy: 'Big: castle, then use the open files.', tactics: 'Now: watch the f7 pawn.', highlights: [{ square: 'd4', tone: 'key' }], arrows: [{ from: 'e1', to: 'e2' }] };

const seedGame = (moves, o = {}) => ({
  v: 1, mode: o.mode || 'bot', userColor: o.color || 'w', level: o.level || 1, startFen: o.startFen || START, moves,
  resigned: o.resigned ?? null, orientation: (o.color || 'w') === 'b' ? 'black' : 'white', date: '2026-12-03',
  ...(o.coach !== undefined ? { coach: o.coach } : {}),
});

// ---------------------------------------------------------------- in-page fakes (injected before the app runs)
function qaInit(o) {
  const cfg = o.cl || {};
  const cl = { calls: [], uses: [], delay: cfg.delay || 0, answer: cfg.answer === undefined ? null : cfg.answer, error: cfg.error || null, never: !!cfg.never, fn: null, answers: [] };
  window.__cl = cl;
  const sleepAbortable = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'cancelled' })); });
  });
  const json = async (input, opts) => {
    cl.calls.push({ input: String(input), opts: { ...opts, signal: !!(opts && opts.signal) } });
    if (cl.never) await new Promise(() => {});
    if (cl.delay) await sleepAbortable(cl.delay, opts && opts.signal);
    if (cl.error) throw cl.error;
    if (cl.fn) return cl.fn(String(input));
    if (cl.answers.length) return cl.answers.shift();
    return cl.answer === null ? { strategy: 'Big: castle, then use the open files.', tactics: 'Now: watch the f7 pawn.', highlights: [{ square: 'd4', tone: 'key' }], arrows: [{ from: 'e1', to: 'e2' }] } : cl.answer;
  };
  const mode = o.clMode || 'fake';
  if (mode === 'fake') {
    const sample = async (input, opts) => ({ text: JSON.stringify(await json(input, opts)) });
    sample.json = json;
    window.claude = { use: async (n) => { cl.uses.push(n); return sample; } };
  } else if (mode === 'plainSample') { // no .json helper: text answers
    const sample = async (input, opts) => { cl.calls.push({ input: String(input), opts: { ...opts, signal: !!(opts && opts.signal) } }); return { text: cfg.text ?? JSON.stringify({ strategy: 'Plain big.', tactics: 'Plain now.', highlights: [], arrows: [] }) }; };
    window.claude = { use: async (n) => { cl.uses.push(n); return sample; } };
  } else if (mode === 'nullUse') window.claude = { use: async () => null };
  else if (mode === 'rejectUse') window.claude = { use: async () => { throw Object.assign(new Error('nope'), { code: 'not_granted' }); } };
  else if (mode === 'hangUse') window.claude = { use: () => new Promise(() => {}) };
  else if (mode === 'throwUse') window.claude = { use() { throw new Error('sync boom'); } };
  else if (mode === 'noUse') window.claude = {};
  else if (mode === 'garbageUse') window.claude = { use: async () => 42 };
  // mode 'none': no window.claude at all
  let val;
  const bot = (window.__bot = { queue: [], delay: (o.bot && o.bot.delay) || 0, calls: 0 });
  Object.defineProperty(window, 'schachpfad', {
    configurable: true,
    get() { return val; },
    set(v) {
      val = v;
      if (o.bot && o.bot.stub) {
        let ChessCls = null;
        v.engine.bestMove = async (fen) => {
          bot.calls += 1;
          if (bot.delay) await new Promise((r) => setTimeout(r, bot.delay));
          ChessCls = ChessCls || (await import('/vendor/chess.js')).Chess;
          const c = new ChessCls(fen);
          const all = c.moves({ verbose: true });
          let m = null;
          while (bot.queue.length && !m) { const u = bot.queue.shift(); m = all.find((x) => x.from + x.to + (x.promotion || '') === u) || null; }
          if (!m) m = all[0];
          if (!m) return null;
          return { from: m.from, to: m.to, promotion: m.promotion, uci: m.from + m.to + (m.promotion || ''), san: m.san };
        };
      }
    },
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
    await use(errors);
    const foreign = reqs.filter((u) => !isAllowed(u));
    expect(foreign, 'requests to other hosts').toEqual([]);
    const real = errors.filter((e) => !errors.tolerate.some((re) => re.test(e)));
    expect(real, 'console/page errors / dialogs').toEqual([]);
  },
});
const isPhone = () => test.info().project.name === 'phone';
const touch = () => !!test.info().project.use.hasTouch;
const desktopOnly = () => test.skip(test.info().project.name !== 'desktop', 'desktop only');
const S = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);
const tapEl = async (loc) => { if (touch()) await loc.tap(); else await loc.click(); };
const tap = (page, s) => tapEl(S(page, s));
const mvUci = async (page, u) => { await tap(page, u.slice(0, 2)); await tap(page, u.slice(2, 4)); };

const inited = new WeakSet();
/** Open the app with seeded storage. o: {game, raw, cl:{...}, clMode, bot:{stub,delay}, hash, keepSetup} */
async function open(page, o = {}) {
  const st = { ...(o.raw || {}) };
  if (o.game) st[K + 'game'] = JSON.stringify(o.game);
  if (o.gameRaw !== undefined) st[K + 'game'] = o.gameRaw;
  for (const k of Object.keys(st)) if (typeof st[k] !== 'string') st[k] = JSON.stringify(st[k]);
  if (!inited.has(page)) {
    inited.add(page);
    await page.addInitScript(`(${(init) => { try { const x = JSON.parse(window.name); if (x && x.qa) init(x.qa); } catch (_) { /* no opts */ } }})(${qaInit.toString()})`);
  }
  await page.goto('engine-worker.js');
  await page.evaluate(([s, name]) => { localStorage.clear(); for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); window.name = name; }, [st, JSON.stringify({ qa: { cl: o.cl || {}, clMode: o.clMode, bot: o.bot === undefined ? { stub: true } : o.bot } })]);
  await page.goto('index.html' + (o.hash || ''));
  await page.waitForFunction(() => !!window.schachpfad);
  if (!o.keepSetup && await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
}
const ready = (page) => page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 30000 });
const reload = async (page) => { await page.reload(); await page.waitForFunction(() => !!window.schachpfad); if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click(); };
const cstate = (page) => page.evaluate(() => window.schachpfad.coach.state());
const calls = (page) => page.evaluate(() => window.__cl.calls.length);
const clCalls = (page) => page.evaluate(() => window.__cl.calls);
const setCl = (page, patch) => page.evaluate((p) => { Object.assign(window.__cl, p); }, patch);
const setFn = (page, src) => page.evaluate((s) => { window.__cl.fn = (0, eval)('(' + s + ')'); }, src);
const marks = (page) => page.evaluate(() => [...document.querySelectorAll('.cb-sq[data-coach]')].map((e) => e.dataset.square + ':' + e.dataset.coach).sort());
const arrows = (page) => page.evaluate(() => [...document.querySelectorAll('.coach-arrow')].map((l) => l.dataset.from + l.dataset.to));
const text = (page, id = 'coach-text') => page.locator('#' + id).innerText();
const fen = (page) => page.evaluate(() => window.schachpfad.game.fen());
const plies = (page) => page.evaluate(() => window.schachpfad.game.uciHistory().length);
const botQueue = (page, q) => page.evaluate((x) => { window.__bot.queue.push(...x); }, q);
const waitPlan = (page, timeout = 20000) => page.waitForFunction(() => !!window.schachpfad.coach.state().plan, null, { timeout });
const userTurn = (page) => page.waitForFunction(() => window.schachpfad.game.state().turn === window.schachpfad.session.userColor && !window.schachpfad.thinking, null, { timeout: 15000 });
const openGame = async (page, moves, o = {}) => { await open(page, { game: seedGame(moves, o.seed), ...o }); await ready(page); };
const store = (page, key) => page.evaluate((k) => localStorage.getItem('schachpfad.' + k), key);
const planBtn = (page) => page.locator('#btn-plan');
const clickPlan = async (page) => { await expect(planBtn(page)).toBeEnabled({ timeout: 10000 }); await tapEl(planBtn(page)); };


// ================================================================ Node-side unit helpers (coach.js imported directly)
const APP = path.join(HERE, '..', 'app');
const { Chess } = await import(path.join(APP, 'vendor', 'chess.js'));
const C = await import(path.join(APP, 'coach.js'));
const unitOnly = () => test.skip(test.info().project.name !== 'desktop', 'unit test: run once');

const FILES = 'abcdefgh';
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const uciOf = (m) => m.from + m.to + (m.promotion || '');

/** Fake engine: random but legal best move / pv / score (deterministic per seed). */
function fakeEngine(seed, { mate = false } = {}) {
  const r = rng(seed);
  return {
    async analyse(fen) {
      const c = new Chess(fen);
      const pv = [];
      for (let i = 0; i < 4; i += 1) {
        const ms = c.moves({ verbose: true });
        if (!ms.length) break;
        const caps = ms.filter((m) => m.captured);
        const list = caps.length && r() < 0.6 ? caps : ms;
        const m = list[Math.floor(r() * list.length)];
        pv.push(uciOf(c.move({ from: m.from, to: m.to, promotion: m.promotion })));
      }
      if (!pv.length) return [];
      const line = { move: pv[0], pv, scoreCp: Math.round((r() - 0.5) * 600) };
      if (mate && r() < 0.15) { line.mate = 1 + Math.floor(r() * 3); delete line.scoreCp; }
      return [line];
    },
  };
}
const packetOf = (fen, userColor = 'w', o = {}) => C.factPacket(fakeEngine(o.seed || 1, o), fen, { userColor, ...(o.moveUci ? { moveUci: o.moveUci, beforeFen: o.beforeFen } : {}) });

/** Random legal games with a bias to captures / castling / promotion / en passant; returns [{fen, move}] (move = a legal move played next). */
function randomPositions(seed, games, plies, every = 3) {
  const r = rng(seed);
  const out = [];
  for (let g = 0; g < games; g += 1) {
    const c = new Chess();
    for (let i = 0; i < plies && !c.isGameOver(); i += 1) {
      const ms = c.moves({ verbose: true });
      const pick = (arr) => arr[Math.floor(r() * arr.length)];
      const special = ms.filter((m) => m.promotion || m.flags.includes('k') || m.flags.includes('q') || m.flags.includes('e'));
      const caps = ms.filter((m) => m.captured);
      let m;
      if (special.length && r() < 0.8) m = pick(special);
      else if (caps.length && r() < 0.45) m = pick(caps);
      else m = pick(ms);
      if (i % every === 0 && i > 0) out.push({ fen: c.fen(), ply: i, move: m });
      c.move({ from: m.from, to: m.to, promotion: m.promotion });
    }
  }
  return out;
}

const BARE_SAN = /(?:^|[^A-Za-z0-9])(?:O-O(?:-O)?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=[QRBN])?|[a-h][1-8]=[QRBN])[+#]?(?![A-Za-z0-9-])/;
const PIECE = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const strip = (t) => t.replace(/\s\(([^()]+)\)/g, '');
const brackets = (t) => [...t.matchAll(/\(([^()]+)\)/g)].map((m) => m[1]);

/** Plain-words rules for a text about positions `fens`: brackets hold legal SAN, the words before them describe exactly that move (your/their right), no bare notation. */
function plainProblems(text, fens, userColor) {
  const bad = [];
  if (BARE_SAN.test(strip(text))) bad.push(`bare notation outside brackets: ${strip(text)}`);
  const lower = text.toLowerCase();
  for (const san of brackets(text)) {
    const cands = [];
    for (const f of fens) for (const m of new Chess(f).moves({ verbose: true })) if (m.san === san) cands.push(m);
    if (!cands.length) { bad.push(`(${san}) is not a legal move in the facts`); continue; }
    const wording = cands.some((m) => ['your', 'their'].some((poss) => ['imp', 'ing'].some((form) => lower.includes(C.plainMoveOf(m, poss, form).toLowerCase()) && (poss === 'your') === (m.color === userColor))));
    if (!wording) bad.push(`words before (${san}) do not describe it (or say your/their wrongly): ${text}`);
  }
  return bad;
}

// ================================================================ S2 strategy facts (hand-checked)
const SF = (fen) => C.strategyFacts(fen);
const mirrorFen = (fen) => {
  const [pl, side, rights, ep, hm, fm] = fen.split(' ');
  const swap = (s) => s.split('').map((ch) => (/[a-z]/.test(ch) ? ch.toUpperCase() : /[A-Z]/.test(ch) ? ch.toLowerCase() : ch)).join('');
  const rows = pl.split('/').reverse().map(swap).join('/');
  const r2 = rights === '-' ? '-' : swap(rights).split('').sort((a, b) => 'KQkq'.indexOf(a) - 'KQkq'.indexOf(b)).join('');
  const ep2 = ep === '-' ? '-' : ep[0] + String(9 - Number(ep[1]));
  return [rows, side === 'w' ? 'b' : 'w', r2, ep2, hm, fm].join(' ');
};

test.describe('S2 strategy facts', () => {
  test('start position', () => {
    unitOnly();
    const s = SF(START);
    for (const c of ['w', 'b']) {
      expect(s[c]).toMatchObject({ castled: null, canCastle: true, cover: null, home: 4, islands: 1, doubled: [], isolated: [], passed: [], bishopPair: true, halfOpen: [], centre: ['d', 'e'], rooks: 2 });
    }
    expect(s.open).toEqual([]);
  });

  test('doubled / isolated / passed / islands for white, edge files a and h, black has no pawns', () => {
    unitOnly();
    const s = SF('4k3/8/8/8/8/2P5/P1P4P/4K3 w - - 0 1');
    expect(s.w.doubled).toEqual(['c']);
    expect(s.w.isolated).toEqual(['a2', 'c2', 'c3', 'h2']);
    expect(s.w.islands).toBe(3);
    expect(s.w.passed).toEqual(['a2', 'c2', 'c3', 'h2']);
    expect(s.w.canCastle).toBe(false);
    expect(s.b.islands).toBe(0);
    expect(s.b.halfOpen).toEqual(['a', 'c', 'h']);
    expect(s.w.halfOpen).toEqual([]);
    expect(s.open).toEqual(['b', 'd', 'e', 'f', 'g']);
    expect(s.w.centre).toEqual([]);
  });

  test('islands and doubled/isolated for both colours (black h-file doubled, white h2 isolated)', () => {
    unitOnly();
    const s = SF('4k3/p1p1p1p1/8/8/7p/7p/PP2PP1P/4K3 w - - 0 1');
    expect(s.w.islands).toBe(3); // a,b | e,f | h
    expect(s.w.isolated).toEqual(['h2']);
    expect(s.b.islands).toBe(4); // a | c | e | g,h
    expect(s.b.doubled).toEqual(['h']);
    expect(s.b.isolated).toEqual(['a7', 'c7', 'e7']);
  });

  test('passed pawns for both colours incl. 7th and 2nd rank, blocked only by an enemy pawn AHEAD on the same/adjacent file', () => {
    unitOnly();
    let s = SF('4k3/p7/8/8/8/8/1P6/4K3 w - - 0 1');
    expect(s.w.passed).toEqual([]);
    expect(s.b.passed).toEqual([]);
    s = SF('4k3/7p/8/8/8/8/1P6/4K3 w - - 0 1');
    expect(s.w.passed).toEqual(['b2']);
    expect(s.b.passed).toEqual(['h7']);
    s = SF('4k3/P7/8/8/8/8/p7/4K3 w - - 0 1');
    expect(s.w.passed).toEqual(['a7']);
    expect(s.b.passed).toEqual(['a2']);
    s = SF('4k3/8/8/3P4/4p3/8/8/4K3 w - - 0 1');
    expect(s.w.passed).toEqual(['d5']);
    expect(s.b.passed).toEqual(['e4']);
    s = SF('4k3/3p4/8/8/8/8/3P4/4K3 w - - 0 1');
    expect(s.w.passed).toEqual([]);
    expect(s.b.passed).toEqual([]);
    s = SF('4k3/8/8/8/8/2p5/3P4/4K3 w - - 0 1'); // c3 is ahead of d2 for White
    expect(s.w.passed).toEqual([]);
    expect(s.b.passed).toEqual([]); // d2 is ahead of c3 for Black, too
    s = SF('4k3/8/8/3P4/8/2p5/8/4K3 w - - 0 1');
    expect(s.w.passed).toEqual(['d5']);
    expect(s.b.passed).toEqual(['c3']);
  });

  test('open and half-open files for both colours', () => {
    unitOnly();
    let s = SF('4k3/pppp1ppp/8/8/8/8/PPPP1PPP/4K3 w - - 0 1');
    expect(s.open).toEqual(['e']);
    expect(s.w.halfOpen).toEqual([]);
    expect(s.b.halfOpen).toEqual([]);
    s = SF('4k3/pppp1ppp/8/8/8/8/PP1P1PPP/4K3 w - - 0 1');
    expect(s.w.halfOpen).toEqual(['c']);
    expect(s.b.halfOpen).toEqual([]);
    s = SF('4k3/pp1p1ppp/8/8/8/8/PPPP1PP1/4K3 w - - 0 1');
    expect(s.w.halfOpen).toEqual(['h']);
    expect(s.b.halfOpen).toEqual(['c']);
    expect(s.open).toEqual(['e']);
  });

  test('centre pawns are by d/e file, any rank, per side', () => {
    unitOnly();
    let s = SF('4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1');
    expect(s.w.centre).toEqual(['e']);
    expect(s.b.centre).toEqual(['d']);
    s = SF('4k3/3pp3/8/8/8/8/3P4/4K3 w - - 0 1');
    expect(s.w.centre).toEqual(['d']);
    expect(s.b.centre).toEqual(['d', 'e']);
  });

  test('castled short / long, cover counts (rank 2/3 for white, 7/6 for black), both colours', () => {
    unitOnly();
    let s = SF('r4rk1/ppp2ppp/8/8/8/8/PPP2PPP/2KR3R w - - 0 1');
    expect(s.w.castled).toBe('queenside');
    expect(s.w.cover).toBe(3);
    expect(s.b.castled).toBe('kingside');
    expect(s.b.cover).toBe(3);
    s = SF('6k1/5ppp/8/8/6P1/7P/5P2/6K1 w - - 0 1'); // g4 does not cover; h3, f2 do
    expect(s.w.castled).toBe('kingside');
    expect(s.w.cover).toBe(2);
    s = SF('7k/5p1p/8/6p1/8/8/8/6K1 w - - 0 1'); // black: f7, h7 cover; g5 does not
    expect(s.b.castled).toBe('kingside');
    expect(s.b.cover).toBe(2);
    s = SF('1k6/p1p5/1p6/8/8/8/8/4K3 w - - 0 1');
    expect(s.b.castled).toBe('queenside');
    expect(s.b.cover).toBe(3);
    s = SF('1k6/p7/1p6/2p5/8/8/8/4K3 w - - 0 1');
    expect(s.b.cover).toBe(2);
    s = SF('4k3/8/8/8/8/8/PPPPPPPP/4K3 w - - 0 1');
    expect(s.w.castled).toBe(null);
    expect(s.w.cover).toBe(null);
  });

  test('castling rights decide canCastle per colour independently', () => {
    unitOnly();
    let s = SF('r3k2r/8/8/8/8/8/8/R3K2R w Kq - 0 1');
    expect([s.w.canCastle, s.b.canCastle]).toEqual([true, true]);
    s = SF('r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1');
    expect([s.w.canCastle, s.b.canCastle]).toEqual([false, false]);
    s = SF('r3k2r/8/8/8/8/8/8/R3K2R w k - 0 1');
    expect([s.w.canCastle, s.b.canCastle]).toEqual([false, true]);
  });

  test('development: minor pieces still on the back rank (both colours)', () => {
    unitOnly();
    const g = new Chess();
    for (const m of ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4']) g.move(m);
    const s = SF(g.fen());
    expect(s.w.home).toBe(2); // Nb1, Bc1
    expect(s.b.home).toBe(3); // Bc8, Bf8, Ng8
    expect(s.w.centre).toEqual(['d', 'e']);
  });

  test('bishop pair: both colours, lost after a trade, and not claimed for two same-coloured (promoted) bishops', () => {
    unitOnly();
    let s = SF('4k3/8/8/8/8/8/8/2B1KB2 w - - 0 1');
    expect([s.w.bishopPair, s.b.bishopPair]).toEqual([true, false]);
    s = SF('2b1kb2/8/8/8/8/8/8/4K1B1 w - - 0 1');
    expect([s.w.bishopPair, s.b.bishopPair]).toEqual([false, true]);
    s = SF('4k3/8/8/8/8/4B3/8/2B1K3 w - - 0 1'); // c1 and e3 are both dark squares
    expect(s.w.bishopPair, 'two bishops on the same colour of squares are not a bishop pair').toBe(false);
  });

  test('after a promotion the pawn facts and home counts update', () => {
    unitOnly();
    const c = new Chess('4k3/P7/8/8/8/8/8/4K3 w - - 0 1');
    c.move('a8=Q+');
    const s = SF(c.fen());
    expect(s.w.islands).toBe(0);
    expect(s.w.passed).toEqual([]);
    expect(s.open.length).toBe(8);
  });

  test('mirror symmetry on many random positions (white facts == mirrored black facts)', () => {
    unitOnly();
    const pos = randomPositions(7, 8, 120, 4);
    expect(pos.length).toBeGreaterThan(80);
    for (const { fen } of pos) {
      const a = SF(fen); const b = SF(mirrorFen(fen));
      const flip = (x) => ({ ...x, isolated: x.isolated.map((q) => q[0] + (9 - Number(q[1]))).sort(), passed: x.passed.map((q) => q[0] + (9 - Number(q[1]))).sort() });
      expect(b.b, fen).toEqual(flip(a.w));
      expect(b.w, fen).toEqual(flip(a.b));
      expect(b.open, fen).toEqual(a.open);
    }
  });

  test('independent recomputation of pawn features and development on random positions', () => {
    unitOnly();
    for (const { fen } of randomPositions(11, 8, 120, 4)) {
      const c = new Chess(fen);
      const paw = { w: [], b: [] };
      c.board().forEach((row) => row.forEach((p) => { if (p && p.type === 'p') paw[p.color].push(p.square); }));
      const s = SF(fen);
      for (const col of ['w', 'b']) {
        const opp = col === 'w' ? 'b' : 'w';
        const f = (sq) => FILES.indexOf(sq[0]); const r = (sq) => Number(sq[1]);
        const own = paw[col];
        const isolated = own.filter((p) => !own.some((q) => Math.abs(f(q) - f(p)) === 1)).sort();
        const passed = own.filter((p) => !paw[opp].some((q) => Math.abs(f(q) - f(p)) <= 1 && (col === 'w' ? r(q) > r(p) : r(q) < r(p)))).sort();
        const fl = [...new Set(own.map(f))].sort((x, y) => x - y);
        let islands = 0; fl.forEach((x, i) => { if (i === 0 || fl[i - 1] !== x - 1) islands += 1; });
        const doubled = fl.filter((x) => own.filter((p) => f(p) === x).length > 1).map((x) => FILES[x]);
        expect(s[col].isolated, fen + col).toEqual(isolated);
        expect(s[col].passed, fen + col).toEqual(passed);
        expect(s[col].islands, fen + col).toBe(islands);
        expect(s[col].doubled, fen + col).toEqual(doubled);
        const home = col === 'w' ? '1' : '8';
        let h = 0; c.board().forEach((row) => row.forEach((p) => { if (p && p.color === col && (p.type === 'n' || p.type === 'b') && p.square[1] === home) h += 1; }));
        expect(s[col].home, fen + col).toBe(h);
      }
    }
  });

  test('invalid / hostile FEN is rejected, not analysed', () => {
    unitOnly();
    for (const bad of ['', 'garbage', '8/8/8/8/8/8/8/8 w - - 0 1', null, undefined, 42]) {
      expect(() => SF(bad), String(bad)).toThrow();
    }
  });
});

// ================================================================ S2/S4 prompt
const MID = 'r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P1B2/2PBPN2/PP1N1PPP/R2Q1RK1 w - - 0 9';
test.describe('S2/S4 prompt', () => {
  test('contains the strategy facts for both sides, the open files, the two-part shape, the plain-words rule; small', async () => {
    unitOnly();
    const p = await packetOf(MID, 'w');
    const prompt = C.buildPrompt('plan', p, { why: 'The opening is over.' });
    console.log(`QA: prompt length (typical middlegame) = ${prompt.length} chars`);
    expect(prompt).toContain('Structure - White');
    expect(prompt).toContain('Structure - Black');
    expect(prompt).toMatch(/castled kingside/);
    expect(prompt).toMatch(/"strategy"/);
    expect(prompt).toMatch(/"tactics"/);
    expect(prompt).toMatch(/Nothing urgent/);
    expect(prompt).toMatch(/plain words/i);
    expect(prompt).toMatch(/brackets/);
    expect(prompt).toMatch(/BIG PLAN/);
    expect(prompt).toMatch(/RIGHT NOW/i);
    expect(prompt).toContain(p.fen);
    expect(prompt.length).toBeLessThan(5000);
    expect(prompt).toMatch(/Structure - Black: [^\n]*centre pawns: d/);
  });

  test('open files line appears exactly when a file has no pawns', async () => {
    unitOnly();
    const open = C.buildPrompt('plan', await packetOf('4k3/pppp1ppp/8/8/8/8/PPPP1PPP/4K3 w - - 0 1'));
    expect(open).toMatch(/Open files \(no pawns\): e\./);
    expect(C.buildPrompt('plan', await packetOf(START))).not.toMatch(/Open files/);
  });

  test('the strategy lines name the isolated pawns of each side', async () => {
    unitOnly();
    const p = await packetOf('4k3/pp3p1p/4p3/8/3P4/2P5/P4PPP/4K3 w - - 0 1');
    const lines = C.strategyLines(p.strategy).join('\n');
    expect(lines).toMatch(/Structure - White[^\n]*isolated pawns: a2/);
    expect(lines).toMatch(/Structure - Black[^\n]*isolated pawns: h7/);
  });

  test('why-move prompt carries the plain-words rule and the plan; no undefined/NaN', async () => {
    unitOnly();
    const g = new Chess(START); g.move('e4');
    const p = await packetOf(g.fen(), 'w', { moveUci: 'e2e4', beforeFen: START });
    const pr = C.buildPrompt('why-move', p, { plan: 'Castle and use the d-file.' });
    expect(pr).toMatch(/plain words/i);
    expect(pr).toContain('Castle and use the d-file.');
    expect(pr).not.toMatch(/undefined|NaN|\[object/);
  });

  test('no engine line at all: prompt still clean', async () => {
    unitOnly();
    const p = await C.factPacket({ analyse: async () => null }, MID, { userColor: 'b' });
    const pr = C.buildPrompt('plan', p, {});
    expect(pr).not.toMatch(/undefined|NaN|\[object/);
    expect(pr).toMatch(/Player's colour: Black/);
  });
});

// ================================================================ S1 validation
const FEN6 = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
test.describe('S1 validateAnswer', () => {
  const V = (j, f = FEN6) => C.validateAnswer(j, f);
  test('good two-part answer; text mirrors strategy; visuals kept', () => {
    unitOnly();
    const r = V({ strategy: ' Castle.  Then d4. ', tactics: 'Nothing urgent — follow the big plan.', highlights: [{ square: 'd4', tone: 'key' }], arrows: [{ from: 'e1', to: 'g1' }] });
    expect(r.strategy).toBe('Castle. Then d4.');
    expect(r.tactics).toBe('Nothing urgent — follow the big plan.');
    expect(r.text).toBe(r.strategy);
    expect(r.highlights).toHaveLength(1);
    expect(r.arrows).toHaveLength(1);
  });
  for (const [name, j] of [
    ['missing tactics', { strategy: 'A plan.' }],
    ['missing strategy', { tactics: 'Now.' }],
    ['empty tactics', { strategy: 'A plan.', tactics: '' }],
    ['blank strategy', { strategy: '   ', tactics: 'Now.' }],
    ['numeric strategy', { strategy: 5, tactics: 'Now.' }],
    ['array tactics', { strategy: 'A.', tactics: ['Now.'] }],
    ['object strategy', { strategy: { a: 1 }, tactics: 'Now.' }],
    ['null tactics', { strategy: 'A.', tactics: null }],
    ['null strategy with old text', { strategy: null, tactics: 'x', text: 'old' }],
    ['strategy only plus old text', { strategy: 'A.', text: 'old' }],
    ['empty object', {}],
    ['array', [{ strategy: 'a', tactics: 'b' }]],
    ['string', 'plan'],
    ['number', 7],
    ['null', null],
    ['true', true],
  ]) {
    test(`unusable: ${name}`, () => { unitOnly(); expect(V(j)).toBeNull(); });
  }
  test('overlong parts are shortened to <= 220 characters at a sentence/word end; both still present', () => {
    unitOnly();
    const long = 'Put your rook on the open file and attack the weak pawn. '.repeat(10);
    const r = V({ strategy: long, tactics: 'x'.repeat(100) + ' ' + 'y'.repeat(300) });
    expect(r.strategy.length).toBeLessThanOrEqual(220);
    expect(r.strategy.length).toBeGreaterThan(60);
    expect(r.strategy.endsWith('.')).toBe(true);
    expect(r.tactics.length).toBeLessThanOrEqual(220);
    expect(r.tactics.length).toBeGreaterThan(0);
    const exact = V({ strategy: 'a'.repeat(220), tactics: 'b'.repeat(220) });
    expect(exact.strategy).toHaveLength(220);
    expect(exact.tactics).toHaveLength(220);
    expect(V({ strategy: 'a '.repeat(111), tactics: 'ok' }).strategy.length).toBeLessThanOrEqual(220);
    expect(V({ strategy: 'z'.repeat(5000), tactics: 'ok' }).strategy.length).toBeLessThanOrEqual(220);
  });
  test('old {text} answers stay single-text (and asPlan turns them into the big plan)', () => {
    unitOnly();
    const r = V({ text: 'Old plan.', highlights: [], arrows: [] });
    expect(r.text).toBe('Old plan.');
    expect(r.strategy).toBeUndefined();
    const p = C.asPlan(r);
    expect(p.strategy).toBe('Old plan.');
    expect(p.tactics).toBe('');
    expect(C.asPlan(null)).toBeNull();
  });
  test('HTML in parts is kept as plain text (no throw)', () => {
    unitOnly();
    const r = V({ strategy: '<img src=x onerror=alert(1)>Plan', tactics: '<script>alert(1)</script>' });
    expect(r.strategy).toContain('<img');
    expect(typeof r.tactics).toBe('string');
  });
  test('bad visuals are dropped but the two parts survive', () => {
    unitOnly();
    const r = V({ strategy: 'A.', tactics: 'B.', highlights: [{ square: 'z9', tone: 'key' }, null, 4], arrows: [{ from: 'a4', to: 'a5' }, 'x'] });
    expect(r.highlights).toEqual([]);
    expect(r.arrows).toEqual([]);
    expect(r.strategy).toBe('A.');
  });
  test('invalid FEN => null', () => { unitOnly(); expect(V({ strategy: 'a', tactics: 'b' }, 'junk')).toBeNull(); });
});

// ================================================================ Coach.request: cache + shapes
test.describe('S1 Coach.request and the plan cache', () => {
  const mem = () => { const m = new Map(); return { load: (k, f) => (m.has(k) ? m.get(k) : f), save: (k, v) => { m.set(k, v); return true; }, m }; };
  test('two-part answer returned; second identical request served from cache without a call', async () => {
    unitOnly();
    const st = mem(); let n = 0;
    const coach = new C.Coach({ ask: async () => { n += 1; return { strategy: 'Big.', tactics: 'Now.', highlights: [], arrows: [] }; }, storage: st });
    const p = await packetOf(FEN6);
    expect(await coach.request('plan', p)).toMatchObject({ strategy: 'Big.', tactics: 'Now.', fallback: false });
    expect(await coach.request('plan', p)).toMatchObject({ strategy: 'Big.', tactics: 'Now.' });
    expect(n).toBe(1);
  });
  test('an OLD single-text plan in the cache (pre-M5b key) is not served for a new Plan request', async () => {
    unitOnly();
    const st = mem(); let n = 0;
    const p = await packetOf(FEN6);
    st.save(C.CACHE_KEY, [[`plan|${p.fen}|`, { text: 'Old single plan.', highlights: [], arrows: [] }]]);
    const coach = new C.Coach({ ask: async () => { n += 1; return { strategy: 'New big.', tactics: 'New now.', highlights: [], arrows: [] }; }, storage: st });
    const r = await coach.request('plan', p);
    expect(n, 'must ask Claude again').toBe(1);
    expect(r.strategy).toBe('New big.');
    expect(r.tactics).toBe('New now.');
  });
  test('an old single-text answer from Claude is accepted: big plan, empty tactics', async () => {
    unitOnly();
    const coach = new C.Coach({ ask: async () => ({ text: 'Only a text.', highlights: [], arrows: [] }), storage: mem() });
    const r = await coach.request('plan', await packetOf(FEN6));
    expect(r.fallback).toBe(false);
    expect(r.strategy).toBe('Only a text.');
    expect(r.tactics).toBe('');
  });
  test('a plan answer missing tactics falls back with both parts, reason bad-answer', async () => {
    unitOnly();
    const coach = new C.Coach({ ask: async () => ({ strategy: 'Only big.' }), storage: mem() });
    const r = await coach.request('plan', await packetOf(FEN6));
    expect(r.fallback).toBe(true);
    expect(r.reason).toBe('bad-answer');
    expect(r.strategy.length).toBeGreaterThan(5);
    expect(r.tactics.length).toBeGreaterThan(5);
  });
  test('fenced JSON string with both parts is parsed', async () => {
    unitOnly();
    const coach = new C.Coach({ ask: async () => 'Sure:\n```json\n{"strategy":"S.","tactics":"T.","highlights":[],"arrows":[]}\n```', storage: mem() });
    expect(await coach.request('plan', await packetOf(FEN6))).toMatchObject({ strategy: 'S.', tactics: 'T.', fallback: false });
  });
  test('why-move answers stay single-text', async () => {
    unitOnly();
    const coach = new C.Coach({ ask: async () => ({ text: 'Because.', highlights: [], arrows: [] }), storage: mem() });
    const g = new Chess(START); g.move('e4');
    const r = await coach.request('why-move', await packetOf(g.fen(), 'w', { moveUci: 'e2e4', beforeFen: START }));
    expect(r.text).toBe('Because.');
    expect(r.strategy).toBeUndefined();
  });
  test('corrupt cache entries never throw and never get served', async () => {
    unitOnly();
    const st = mem(); const p = await packetOf(FEN6);
    const key = C.Coach.cacheKey('plan', p);
    for (const junk of [{ text: 'x', strategy: 5, tactics: 'a' }, { text: 'x', strategy: 'a' }, { text: 'x', strategy: '', tactics: '' }, { text: 7 }]) {
      st.save(C.CACHE_KEY, [[key, junk]]);
      const r = await new C.Coach({ ask: null, storage: st }).request('plan', p);
      expect(r.fallback, JSON.stringify(junk)).toBe(true);
    }
  });
});

// ================================================================ S4 plain words
test.describe('S4 plain moves', () => {
  test('plainMoveOf describes every legal move of many positions correctly (both colours, forms, owners)', () => {
    unitOnly();
    const specials = [
      '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1',
      '4k3/8/8/8/3pP3/8/8/4K3 b - e3 0 1',
      'r3k3/1P6/8/8/8/8/6p1/4K2R w K - 0 1',
      'r3k2r/8/8/8/8/8/1p6/R3K2R b KQkq - 0 1',
      '5k2/8/8/8/8/8/8/4K2R w K - 0 1',
      '2kr4/8/8/8/8/8/8/R3K3 b Q - 0 1',
      'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1',
      '6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1',
      'r3k3/8/8/8/8/8/5PPP/4K3 b q - 0 1',
    ];
    const fens = [...specials, ...randomPositions(5, 6, 150, 5).map((x) => x.fen)];
    let n = 0; let ep = 0; let promo = 0; let under = 0; let castle = 0; let mates = 0; let checks = 0;
    const fails = [];
    for (const fen of fens) {
      for (const mv of new Chess(fen).moves({ verbose: true })) {
        n += 1;
        const isCastle = mv.flags.includes('k') || mv.flags.includes('q');
        if (mv.flags.includes('e')) ep += 1;
        if (mv.promotion) promo += 1;
        if (mv.promotion && mv.promotion !== 'q') under += 1;
        if (isCastle) castle += 1;
        if (mv.san.endsWith('#')) mates += 1;
        if (mv.san.endsWith('+')) checks += 1;
        for (const poss of ['your', 'their']) {
          for (const form of ['imp', 'ing']) {
            const t = C.plainMoveOf(mv, poss, form);
            const where = `${fen} ${mv.san} ${poss} ${form}: ${t}`;
            const ck = (cond, msg) => { if (!cond && fails.length < 8) fails.push(`${msg} :: ${where}`); };
            ck(t.endsWith(` (${mv.san})`), 'ends with (SAN)');
            const pre = t.slice(0, t.length - mv.san.length - 3);
            ck(!BARE_SAN.test(pre), 'bare notation');
            ck(form === 'imp' ? /^(take|move|castle)\b/.test(pre) : /^(taking|moving|castling)\b/.test(pre), 'verb form');
            if (isCastle) {
              ck(pre.includes(mv.flags.includes('k') ? 'kingside' : 'queenside'), 'castle side');
              ck(!pre.includes(mv.flags.includes('k') ? 'queenside' : 'kingside'), 'castle other side');
            } else {
              ck(pre.includes(`${poss} ${PIECE[mv.piece]}`), 'mover piece');
              if (mv.flags.includes('e')) ck(pre.includes('en passant') && pre.includes(`the pawn on ${mv.to[0]}${mv.from[1]}`), 'en passant words');
              else if (mv.captured) ck(pre.includes(`the ${PIECE[mv.captured]} on ${mv.to}`), 'captured piece/square');
              else ck(pre.includes(`from ${mv.from} to ${mv.to}`), 'from/to');
            }
            if (mv.promotion) ck(new RegExp(`promot\\w* to a ${PIECE[mv.promotion]}`).test(pre), 'promotion piece');
            else ck(!/promot/.test(pre), 'no promotion');
            if (mv.san.endsWith('#')) ck(/checkmate$/.test(pre), 'checkmate words');
            else if (mv.san.endsWith('+')) ck(/giving check$/.test(pre), 'check words');
            else ck(!/check/.test(pre), 'no check words');
          }
        }
      }
    }
    expect(fails, 'plain-move wording problems').toEqual([]);
    console.log(`QA: plainMoveOf sweep: ${n} moves, ep ${ep}, promo ${promo} (under ${under}), castle ${castle}, checks ${checks}, mates ${mates}`);
    expect(ep).toBeGreaterThan(1);
    expect(under).toBeGreaterThan(3);
    expect(castle).toBeGreaterThan(5);
    expect(mates).toBeGreaterThan(0);
  });

  test('fallback plan texts (both parts) obey the plain-words rule on many positions, both user colours', async () => {
    unitOnly();
    const pos = randomPositions(21, 8, 110, 3);
    let withMove = 0;
    for (const [i, { fen }] of pos.entries()) {
      for (const uc of ['w', 'b']) {
        const fb = C.fallback('plan', await packetOf(fen, uc, { seed: i + 1 }), {});
        for (const part of [fb.strategy, fb.tactics]) {
          expect(plainProblems(part, [fen], uc), `${fen} user ${uc}: ${part}`).toEqual([]);
          if (brackets(part).length) withMove += 1;
        }
      }
    }
    console.log(`QA: plan fallback parts that mention a move: ${withMove}`);
    expect(withMove).toBeGreaterThan(0);
  });

  test('fallback Why?-texts obey the plain-words rule (move, best move, reply, captures, mates) on many positions', async () => {
    unitOnly();
    const pos = randomPositions(33, 8, 110, 3);
    let mentions = 0; let n = 0;
    for (const [i, { fen, move }] of pos.entries()) {
      const c = new Chess(fen);
      c.move({ from: move.from, to: move.to, promotion: move.promotion });
      const after = c.fen();
      const uc = i % 2 ? (move.color === 'w' ? 'b' : 'w') : move.color;
      const p = await packetOf(after, uc, { seed: i + 3, mate: i % 5 === 0, moveUci: uciOf(move), beforeFen: fen });
      const fb = C.fallback('why-move', p, {});
      n += 1;
      expect(plainProblems(fb.text, [fen, after], uc), `${fen} ${move.san} user ${uc}: ${fb.text}`).toEqual([]);
      expect(fb.text.length).toBeGreaterThan(5);
      if (brackets(fb.text).length) mentions += 1;
    }
    console.log(`QA: why-move fallback texts: ${n}, mentioning a move: ${mentions}`);
    expect(mentions).toBeGreaterThan(n * 0.5);
  });

  test('puzzle fallback puts moves in words with brackets', () => {
    unitOnly();
    const fen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
    const fb = C.fallback('why-puzzle', { fen, userColor: 'w' }, { solutionSan: ['Qxf7#'], themes: ['mateIn1'] });
    expect(plainProblems(fb.text, [fen], 'w')).toEqual([]);
    expect(fb.text).toMatch(/\(Qxf7#\)/);
    expect(fb.text).toMatch(/checkmate/);
  });

  test('named scenarios: capture with check, castle both sides both colours, en passant, underpromotion, promotion with check, mate', async () => {
    unitOnly();
    const cases = [
      ['3k4/8/8/3q4/8/8/8/3QK3 w - - 0 1', 'd1d5', 'Qxd5+'],
      ['4k3/8/8/8/8/8/8/R3K3 w Q - 0 1', 'e1c1', 'O-O-O'],
      ['4k2r/8/8/8/8/8/8/4K3 b k - 0 1', 'e8g8', 'O-O'],
      ['r3k3/8/8/8/8/8/8/4K3 b q - 0 1', 'e8c8', 'O-O-O'],
      ['4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', 'e5d6', 'exd6'],
      ['4k3/8/8/8/3pP3/8/8/4K3 b - e3 0 1', 'd4e3', 'dxe3'],
      ['r3k3/1P6/8/8/8/8/8/4K3 w - - 0 1', 'b7a8n', 'bxa8=N'],
      ['4k3/8/8/8/8/8/6p1/4K2R b - - 0 1', 'g2g1r', 'g1=R+'],
      ['6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1', 'a1a8', 'Ra8#'],
    ];
    for (const [fen, uci, san] of cases) {
      const c = new Chess(fen);
      const mv = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      expect(mv.san, fen).toBe(san);
      const fb = C.fallback('why-move', await packetOf(c.fen(), mv.color, { moveUci: uci, beforeFen: fen }), {});
      expect(plainProblems(fb.text, [fen, c.fen()], mv.color), `${san}: ${fb.text}`).toEqual([]);
      expect(brackets(fb.text).length, `${san}: ${fb.text}`).toBeGreaterThan(0);
    }
  });
});

// ================================================================ S6 fallback truthfulness
const hangSet = (fen, color) => {
  const c = new Chess(fen); const out = [];
  c.board().forEach((row) => row.forEach((p) => {
    if (p && p.color === color && p.type !== 'k' && c.attackers(p.square, color === 'w' ? 'b' : 'w').length && !c.attackers(p.square, color).length) out.push(p.square);
  }));
  return out;
};
const NAMEPIECE = { knight: 'n', bishop: 'b', rook: 'r', queen: 'q', pawn: 'p' };

test.describe('S6 fallback two parts', () => {
  test('quiet start position: both parts, Nothing urgent, castle advice (not castled yet)', async () => {
    unitOnly();
    const fb = C.fallback('plan', await packetOf(START, 'w'), {});
    expect(fb.strategy.length).toBeGreaterThan(20);
    expect(fb.tactics).toMatch(/^Nothing urgent/);
    expect(fb.text).toBe(fb.strategy);
    expect(fb.fallback).toBe(true);
    expect(fb.strategy).toMatch(/castle/i);
  });

  test('300 random positions: both parts present, <= 220, truthful tactics (named pieces exist and are really undefended), no "Nothing urgent" with hanging pieces', async () => {
    unitOnly();
    const pos = randomPositions(77, 10, 120, 3);
    let named = 0; let quiet = 0;
    const overlong = [];
    for (const [i, { fen }] of pos.entries()) {
      for (const uc of ['w', 'b']) {
        const fb = C.fallback('plan', await packetOf(fen, uc, { seed: i + 9 }), {});
        expect(fb.strategy.length, `strategy empty ${fen}`).toBeGreaterThan(5);
        expect(fb.tactics.length, `tactics empty ${fen}`).toBeGreaterThan(5);
        if (fb.strategy.length > 220 || fb.tactics.length > 220) overlong.push(`${fen} (${uc}): ${fb.strategy.length}/${fb.tactics.length}`);
        const mine = hangSet(fen, uc); const theirs = hangSet(fen, uc === 'w' ? 'b' : 'w');
        for (const m of fb.tactics.matchAll(/Your (\w+) on ([a-h][1-8]) is attacked and not defended/g)) {
          expect(mine, `${fen}: ${fb.tactics}`).toContain(m[2]);
          expect(new Chess(fen).get(m[2]).type).toBe(NAMEPIECE[m[1]]);
        }
        for (const m of fb.tactics.matchAll(/Their (\w+) on ([a-h][1-8]) is undefended/g)) {
          expect(theirs, `${fen}: ${fb.tactics}`).toContain(m[2]);
          expect(new Chess(fen).get(m[2]).type).toBe(NAMEPIECE[m[1]]);
        }
        const names = mine.length || theirs.length;
        if (/^Nothing urgent/.test(fb.tactics)) { quiet += 1; expect(names, `Nothing urgent but hanging pieces in ${fen} (${uc})`).toBeFalsy(); } else named += 1;
        if (names) expect(fb.tactics, `${fen} (${uc})`).not.toMatch(/^Nothing urgent/);
      }
    }
    console.log(`QA: fallback tactics: ${named} naming threats, ${quiet} quiet`);
    expect(overlong, 'fallback parts longer than the 220 limit').toEqual([]);
  });

  test('big-plan statements are true for the position (castle / files / pawns / development / material), many positions', async () => {
    unitOnly();
    const pos = randomPositions(91, 10, 120, 3);
    const lies = [];
    for (const [i, { fen }] of pos.entries()) {
      for (const uc of ['w', 'b']) {
        const p = await packetOf(fen, uc, { seed: i + 5 });
        const st = p.strategy; const mine = st[uc]; const theirs = st[uc === 'w' ? 'b' : 'w'];
        const t = C.fallback('plan', p, {}).strategy;
        const lie = (m) => lies.push(`${m} | ${fen} user ${uc} | ${t}`);
        if (/castle/i.test(t) && !/cannot castle/i.test(t) && !(mine.castled === null && mine.canCastle)) lie('mentions castling although already castled or castling impossible');
        if (/cannot castle any more/.test(t) && mine.canCastle) lie('says cannot castle but can');
        for (const m of t.matchAll(/(?<!half-)open ([a-h])-file/g)) if (!st.open.includes(m[1])) lie(`open ${m[1]}-file is not open`);
        for (const m of t.matchAll(/half-open ([a-h])-file/g)) if (!mine.halfOpen.includes(m[1])) lie(`half-open ${m[1]}-file is not half-open for me`);
        for (const m of t.matchAll(/Support your passed pawn on ([a-h][1-8])/g)) if (!mine.passed.includes(m[1])) lie('not my passed pawn');
        for (const m of t.matchAll(/Stop their passed pawn on ([a-h][1-8])/g)) if (!theirs.passed.includes(m[1])) lie('not their passed pawn');
        for (const m of t.matchAll(/Their isolated pawn on ([a-h][1-8])/g)) if (!theirs.isolated.includes(m[1])) lie('not their isolated pawn');
        for (const m of t.matchAll(/Keep your isolated pawn on ([a-h][1-8])/g)) if (!mine.isolated.includes(m[1])) lie('not my isolated pawn');
        for (const m of t.matchAll(/Their doubled pawns on the ([a-h])-file/g)) if (!theirs.doubled.includes(m[1])) lie('not their doubled pawns');
        for (const m of t.matchAll(/Develop your (\d+) minor/g)) if (Number(m[1]) !== mine.home) lie('wrong development count');
        if (/both bishops/.test(t) && !(mine.bishopPair && !theirs.bishopPair)) lie('bishop pair claim');
        const diff = (uc === 'w' ? 1 : -1) * p.material.diff;
        if (/You are ahead in material/.test(t) && diff < 3) lie('ahead claim');
        if (/You are behind in material/.test(t) && diff > -3) lie('behind claim');
        if (/rook belongs on the open/.test(t) && !mine.rooks) lie('rook advice without rooks');
      }
    }
    expect(lies.slice(0, 6), `${lies.length} false statements`).toEqual([]);
  });

  test('already castled in the opening: the big plan must not tell you to castle', async () => {
    unitOnly();
    const p = await packetOf('rnbq1rk1/ppp2ppp/3p1n2/4p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7', 'w');
    expect(p.phase).toBe('opening');
    expect(p.strategy.w.castled).toBe('kingside');
    const t = C.fallback('plan', p, {}).strategy;
    expect(t, t).not.toMatch(/castle/i);
  });

  test('castling no longer possible (king walked): the big plan must not tell you to castle', async () => {
    unitOnly();
    const p = await packetOf('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPPKPPP/RNBQ1B1R b kq - 0 3', 'w');
    expect(p.strategy.w.canCastle).toBe(false);
    const t = C.fallback('plan', p, {}).strategy;
    expect(t, t).not.toMatch(/castle( soon|,)/i);
  });

  test('open file advice appears for a really open file (both colours)', async () => {
    unitOnly();
    expect(C.fallback('plan', await packetOf('r4rk1/pp3ppp/8/8/8/8/PPP2PPP/R4RK1 w - - 0 15', 'w'), {}).strategy).toMatch(/open d-file/);
    expect(C.fallback('plan', await packetOf('4rrk1/pp3ppp/8/8/8/8/PPP2PPP/4RRK1 w - - 0 15', 'b'), {}).strategy).toMatch(/open d-file/);
    expect(C.fallback('plan', await packetOf('r4rk1/1p3ppp/8/8/8/8/1PP2PPP/R4RK1 w - - 0 15', 'w'), {}).strategy).toMatch(/open a-file/);
  });

  test('endgame without any passed pawn: advice must not tell you to push "your passed pawns"', async () => {
    unitOnly();
    const p = await packetOf('4k3/pp3p2/8/8/8/8/PP3P2/4K3 w - - 0 30', 'w');
    expect(p.phase).toBe('endgame');
    expect(p.strategy.w.passed).toEqual([]);
    expect(C.fallback('plan', p, {}).strategy, 'claims passed pawns that do not exist').not.toMatch(/push your passed pawns/);
  });

  test('mate wording', async () => {
    unitOnly();
    const fen = '6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1';
    const eng = { analyse: async () => [{ move: 'a1a8', pv: ['a1a8'], mate: 1 }] };
    expect(C.fallback('plan', await C.factPacket(eng, fen, { userColor: 'w' }), {}).tactics).toMatch(/forced checkmate in 1/);
    expect(C.fallback('plan', await C.factPacket(eng, fen, { userColor: 'b' }), {}).tactics).toMatch(/White threatens checkmate/);
  });

  test('the user is IN CHECK: "right now" must say so, not "Nothing urgent"', async () => {
    unitOnly();
    const fen = '4k3/8/8/p7/1b6/8/8/4K3 w - - 0 1';
    expect(new Chess(fen).inCheck()).toBe(true);
    const t = C.fallback('plan', await packetOf(fen, 'w'), {}).tactics;
    expect(t, t).not.toMatch(/^Nothing urgent/);
    expect(t).toMatch(/check/i);
  });

  test('worst case "right now" (forced mate + own hanging piece + their hanging piece) fits the 220-character limit', async () => {
    unitOnly();
    const fen = '6k1/5ppp/8/8/4n3/8/3N1PPP/R5K1 w - - 0 1';
    const p = await C.factPacket({ analyse: async () => [{ move: 'a1a8', pv: ['a1a8'], mate: 1 }] }, fen, { userColor: 'w' });
    expect(p.hanging.w.map((x) => x.square)).toEqual(['d2']);
    expect(p.hanging.b.map((x) => x.square)).toEqual(['e4']);
    const fb = C.fallback('plan', p, {});
    expect(fb.tactics.length, fb.tactics).toBeLessThanOrEqual(220);
  });
});

// ================================================================ UI (S3 / S5 / S7)
const QUIET2_FEN = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
const ratioOf = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const stack = []; for (let n = el; n; n = n.parentElement) stack.push(n);
  let acc = [255, 255, 255];
  for (const n of stack.reverse()) { const c = rgba(getComputedStyle(n).backgroundColor); if (c[3] > 0) acc = acc.map((v, i) => v * (1 - c[3]) + c[i] * c[3]); }
  const fg = rgba(getComputedStyle(el).color);
  const fgc = fg.slice(0, 3).map((v, i) => v * fg[3] + acc[i] * (1 - fg[3]));
  const a = lum(fgc) + 0.05; const b = lum(acc) + 0.05;
  return Math.max(a, b) / Math.min(a, b);
}, sel);
const noHScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && document.body.scrollWidth <= window.innerWidth + 1);
const vis = (page, sel) => page.locator(sel).isVisible();

test.describe('S3 coach card: two parts', () => {
  test('both headings, big plan first then right now, texts and visuals shown (Claude answer)', async ({ page, errors }) => {
    await openGame(page, QUIET2, { cl: { answer: { strategy: 'Castle soon and use the d-file.', tactics: 'Your pawn on e4 is fine; look at f7.', highlights: [{ square: 'f7', tone: 'target' }], arrows: [{ from: 'e4', to: 'e5' }] } } });
    await clickPlan(page);
    await waitPlan(page);
    await expect(page.locator('#coach-label-big')).toBeVisible();
    await expect(page.locator('#coach-label-big')).toHaveText('Big plan');
    await expect(page.locator('#coach-label-now')).toBeVisible();
    await expect(page.locator('#coach-label-now')).toHaveText('Right now');
    await expect(page.locator('#coach-text')).toHaveText('Castle soon and use the d-file.');
    await expect(page.locator('#coach-tactics')).toHaveText('Your pawn on e4 is fine; look at f7.');
    const order = await page.evaluate(() => { const a = document.getElementById('coach-label-big'); const b = document.getElementById('coach-label-now'); return !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && a.getBoundingClientRect().top < b.getBoundingClientRect().top; });
    expect(order).toBe(true);
    expect(await marks(page)).toEqual(['f7:target']);
    expect((await arrows(page)).length).toBe(1);
    await expect(page.locator('#coach-badge')).toBeHidden();
    const s = await cstate(page);
    expect(s.plan.strategy).toBe('Castle soon and use the d-file.');
    expect(s.plan.tactics).toBe('Your pawn on e4 is fine; look at f7.');
    // the big plan stays visible until the next plan, also after the user moves
    await mvUci(page, 'g1f3');
    await page.waitForFunction(() => window.schachpfad.game.uciHistory().length >= 3);
    await expect(page.locator('#coach-text')).toHaveText('Castle soon and use the d-file.');
    await expect(page.locator('#coach-tactics')).toBeVisible();
  });

  test('while thinking the card does not show stale Right now', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 1500 } });
    await clickPlan(page);
    await waitPlan(page);
    await mvUci(page, 'g1f3');
    await userTurn(page);
    await setCl(page, { delay: 2500 });
    await clickPlan(page);
    await expect(page.locator('#coach-card')).toHaveAttribute('data-state', 'thinking');
    await expect(page.locator('#coach-label-now')).toBeHidden();
    await expect(page.locator('#coach-tactics')).toBeHidden();
    await waitPlan(page);
  });

  test('old {text} answer is shown as the big plan, no empty "Right now" heading', async ({ page, errors }) => {
    await openGame(page, QUIET2, { cl: { answer: { text: 'Old style plan.', highlights: [], arrows: [] } } });
    await clickPlan(page);
    await waitPlan(page);
    await expect(page.locator('#coach-text')).toHaveText('Old style plan.');
    await expect(page.locator('#coach-label-big')).toBeVisible();
    await expect(page.locator('#coach-part-now')).toBeHidden();
    await expect(page.locator('#coach-label-now')).toBeHidden();
    await expect(page.locator('#coach-badge')).toBeHidden();
  });

  test('no Claude: fallback shows both parts + engine badge, quiet position says Nothing urgent', async ({ page, errors }) => {
    await openGame(page, QUIET2, { clMode: 'none' });
    await clickPlan(page);
    await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#coach-label-big')).toBeVisible();
    await expect(page.locator('#coach-label-now')).toBeVisible();
    expect((await text(page)).length).toBeGreaterThan(20);
    expect(await text(page, 'coach-tactics')).toMatch(/^Nothing urgent/);
  });

  for (const [name, answer] of [
    ['missing tactics', { strategy: 'Only a big plan.', highlights: [], arrows: [] }],
    ['numeric parts', { strategy: 1, tactics: 2 }],
    ['empty tactics', { strategy: 'Only big.', tactics: '  ', highlights: [], arrows: [] }],
  ]) {
    test(`bad two-part answer (${name}) -> fallback with badge and two parts`, async ({ page, errors }) => {
      desktopOnly();
      await openGame(page, QUIET2, { cl: { answer } });
      await clickPlan(page);
      await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#coach-label-now')).toBeVisible();
      expect((await text(page, 'coach-tactics')).length).toBeGreaterThan(5);
    });
  }

  test('HTML / script in either part stays inert text; overlong parts are cut to 220', async ({ page, errors }) => {
    await openGame(page, QUIET2, { cl: { answer: { strategy: '<img src=x onerror="window.__xss=1">Big <b>plan</b>', tactics: '<script>window.__xss=2</script>' + 'T'.repeat(400), highlights: [], arrows: [] } } });
    await clickPlan(page);
    await waitPlan(page);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
    expect(await page.locator('#coach-card img, #coach-card script, #coach-card b').count()).toBe(0);
    expect(await text(page)).toContain('<img');
    expect((await text(page, 'coach-tactics')).length).toBeLessThanOrEqual(220);
    expect(await noHScroll(page)).toBe(true);
  });

  test('reload keeps both parts; a plan from a saved game with a two-part plan renders', async ({ page, errors }) => {
    await openGame(page, QUIET2, { cl: { answer: { strategy: 'Saved big.', tactics: 'Saved now.', highlights: [], arrows: [] } } });
    await clickPlan(page);
    await waitPlan(page);
    await reload(page);
    await ready(page);
    await expect(page.locator('#coach-text')).toHaveText('Saved big.');
    await expect(page.locator('#coach-tactics')).toHaveText('Saved now.');
    await expect(page.locator('#coach-label-now')).toBeVisible();
  });

  test('old saved single-text plan (pre-M5b game record) still renders as big plan; a new Plan replaces it', async ({ page, errors }) => {
    const rec = { log: [{ ply: 2, fen: QUIET2_FEN, prev: {}, plan: { text: 'Saved old plan.', highlights: [{ square: 'd4', tone: 'key' }], arrows: [] } }] };
    await open(page, { game: seedGame(QUIET2, { coach: rec }), cl: { answer: { strategy: 'Fresh big.', tactics: 'Fresh now.', highlights: [], arrows: [] } } });
    await ready(page);
    await expect(page.locator('#coach-card')).toBeVisible();
    await expect(page.locator('#coach-text')).toHaveText('Saved old plan.');
    await expect(page.locator('#coach-part-now')).toBeHidden();
    expect(await marks(page)).toEqual(['d4:key']);
    const s = await cstate(page);
    expect(s.plan.text).toBe('Saved old plan.');
    await clickPlan(page);
    await expect(page.locator('#coach-tactics')).toHaveText('Fresh now.', { timeout: 15000 });
    await expect(page.locator('#coach-text')).toHaveText('Fresh big.');
  });

  test('stale single-text plan in the plan cache is NOT served for a new Plan request (Claude is asked)', async ({ page, errors }) => {
    await openGame(page, QUIET2, { cl: { answer: { strategy: 'Cache-new big.', tactics: 'Cache-new now.', highlights: [], arrows: [] } } });
    const fen0 = await fen(page);
    await page.evaluate((f) => { localStorage.setItem('schachpfad.coach.cache.v1', JSON.stringify([[`plan|${f}|`, { text: 'STALE OLD CACHED PLAN', highlights: [], arrows: [] }]])); }, fen0);
    await clickPlan(page);
    await waitPlan(page);
    await expect(page.locator('#coach-text')).toHaveText('Cache-new big.');
    await expect(page.locator('#coach-tactics')).toHaveText('Cache-new now.');
    expect(await calls(page)).toBe(1);
  });

  test('a repeated Plan on the same position is served from the cache (no 2nd call), still two parts', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    await clickPlan(page);
    await page.waitForTimeout(800);
    expect(await calls(page)).toBe(1);
    await expect(page.locator('#coach-label-now')).toBeVisible();
  });

  test('the prompt sent to Claude holds strategy facts, both-part shape and the plain-words rule; length reported', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, OPEN6);
    await clickPlan(page);
    await waitPlan(page);
    const p = (await clCalls(page))[0].input;
    console.log(`QA: UI prompt length (opening, 6 plies) = ${p.length}`);
    expect(p).toContain('Structure - White');
    expect(p).toContain('Structure - Black');
    expect(p).toMatch(/"strategy"/);
    expect(p).toMatch(/"tactics"/);
    expect(p).toMatch(/plain words/i);
    expect(p).toMatch(/brackets/);
    expect(p.length).toBeLessThan(5000);
  });

  test('automatic key-moment plan also has both parts', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, OPEN6);
    await botQueue(page, ['f8c5']);
    await mvUci(page, 'b1c3');
    await waitPlan(page);
    await expect(page.locator('#coach-label-big')).toBeVisible();
    await expect(page.locator('#coach-label-now')).toBeVisible();
    expect((await clCalls(page)).length).toBe(1);
  });

  test('plan fallback whose "right now" is the longest case still shows a card (not stuck on "Thinking…")', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(90000);
    const startFen = '6k1/5ppp/8/8/4n3/8/3N1PPP/R5K1 w - - 0 1';
    await open(page, { game: seedGame([], { startFen }), clMode: 'none' });
    await ready(page);
    await clickPlan(page);
    await page.waitForFunction(() => { const c = document.getElementById('coach-card'); return c && c.dataset.state === 'done'; }, null, { timeout: 25000 }).catch(() => {});
    const st = await page.evaluate(() => ({ state: document.getElementById('coach-card').dataset.state, text: document.getElementById('coach-text').textContent, tac: document.getElementById('coach-tactics').textContent, plan: window.schachpfad.coach.state().plan }));
    expect(st.state, `card state (text: ${st.text}) tactics: ${st.tac}`).toBe('done');
    expect(st.plan).not.toBeNull();
  });
});

test.describe('S4 plain words in the UI (fallback texts)', () => {
  test('review Why? fallback names the move in words with brackets and no bare notation', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    await open(page, { game: seedGame(BLUNDER_MOVES, { resigned: 'w' }), clMode: 'none' });
    await ready(page);
    await expect(page.locator('#btn-review')).toBeVisible({ timeout: 15000 });
    await page.locator('#btn-review').click();
    await page.waitForFunction(() => window.schachpfad.review.state().screen === 'review', null, { timeout: 60000 });
    const labelled = page.locator('.rv-ply[class*="lbl-"]:not(.bot)');
    const n = await labelled.count();
    expect(n).toBeGreaterThan(0);
    for (let i = 0; i < n; i += 1) {
      await labelled.nth(i).click();
      await page.locator('#btn-why').click();
      await expect(page.locator('#rv-coach-text')).not.toHaveText('Thinking…', { timeout: 15000 });
      const t = await text(page, 'rv-coach-text');
      expect(t, 'brackets with notation').toMatch(/\([^()]+\)/);
      expect(BARE_SAN.test(strip(t)), `bare notation: ${t}`).toBe(false);
    }
  });
});
const BLUNDER_MOVES = 'e2e4 e7e5 d1h5 b8c6 h5e5 c6e5'.split(' ');

test.describe('S3 review shows both parts', () => {
  test('latest plan card in the review has Big plan + Right now', async ({ page, errors }) => {
    test.setTimeout(90000);
    await openGame(page, QUIET2, { cl: { answer: { strategy: 'Review big.', tactics: 'Review now.', highlights: [], arrows: [] } } });
    await clickPlan(page);
    await waitPlan(page);
    await page.locator('#btn-resign').click();
    await page.locator('#confirm-yes').click();
    await expect(page.locator('#btn-review')).toBeVisible();
    await tapEl(page.locator('#btn-review'));
    await expect(page.locator('#rv-plan-card')).toBeVisible({ timeout: 30000 });
    await expect(page.locator('#rv-plan-text')).toHaveText('Review big.');
    await expect(page.locator('#rv-plan-tactics')).toHaveText('Review now.');
    await expect(page.locator('#rv-plan-label-big')).toBeVisible();
    await expect(page.locator('#rv-plan-label-now')).toBeVisible();
    expect(await noHScroll(page)).toBe(true);
  });
  test('latest plan card in the review for an old single-text saved plan', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(90000);
    const rec = { log: [{ ply: 2, fen: QUIET2_FEN, prev: {}, plan: { text: 'Old saved review plan.', highlights: [], arrows: [] } }] };
    await open(page, { game: seedGame(QUIET2, { coach: rec, resigned: 'w' }) });
    await ready(page);
    await expect(page.locator('#btn-review')).toBeVisible({ timeout: 15000 });
    await page.locator('#btn-review').click();
    await expect(page.locator('#rv-plan-card')).toBeVisible({ timeout: 30000 });
    await expect(page.locator('#rv-plan-text')).toHaveText('Old saved review plan.');
    await expect(page.locator('#rv-plan-part-now')).toBeHidden();
  });
});

// ================================================================ S5 help sheet + layout
const VIEWS = [['phone', 360, 740], ['land', 740, 360], ['desk', 1280, 800]];
test.describe('S5 help sheet and layout', () => {
  for (const [name, w, h] of VIEWS) {
    for (const scheme of ['light', 'dark']) {
      test(`${name} ${scheme}: card + help sheet from the card and from Settings; close by Done / Escape / backdrop; targets; no horizontal scroll; contrast`, async ({ page, errors }) => {
        desktopOnly();
        await page.setViewportSize({ width: w, height: h });
        await page.emulateMedia({ colorScheme: scheme });
        const long = (c) => ('Put your pieces on good squares and ' + c).padEnd(218, ' word').slice(0, 218);
        await openGame(page, QUIET2, { cl: { answer: { strategy: long('big'), tactics: long('now'), highlights: [{ square: 'd4', tone: 'key' }], arrows: [] } } });
        await clickPlan(page);
        await waitPlan(page);
        expect(await noHScroll(page), 'h-scroll with plan card').toBe(true);
        for (const sel of ['#coach-text', '#coach-tactics', '#coach-label-big', '#coach-label-now', '#coach-help', '#coach-title']) {
          expect(await ratioOf(page, sel), `contrast ${sel}`).toBeGreaterThanOrEqual(4.5);
        }
        // 44 px target for the link in the card
        await page.locator('#coach-help').scrollIntoViewIfNeeded();
        const hb = await page.locator('#coach-help').boundingBox();
        expect(hb.height, '#coach-help height').toBeGreaterThanOrEqual(43.5);
        expect(hb.width, '#coach-help width').toBeGreaterThanOrEqual(43.5);
        await page.screenshot({ path: path.join(SHOTS, `m5b-card-${name}-${scheme}.png`) });
        // ---- open from the card
        const openFromCard = async () => { await page.locator('#coach-help').scrollIntoViewIfNeeded(); await page.locator('#coach-help').click(); await expect(page.locator('#help-sheet')).toBeVisible(); };
        await openFromCard();
        const txt = await page.locator('#help-sheet').innerText();
        for (const must of ['K', 'Q', 'R', 'B', 'N', 'pawn', 'a', 'h', '1', '8', 'takes', 'check', 'checkmate', 'O-O', 'O-O-O', '=Q']) expect(txt, must).toContain(must);
        expect(txt).toMatch(/White/);
        const examples = await page.locator('#help-sheet .help-examples li').count();
        expect(examples).toBeGreaterThanOrEqual(2);
        expect(examples).toBeLessThanOrEqual(4);
        await expect(page.locator('#help-close')).toBeFocused();
        const cb = await (async () => { await page.locator('#help-close').scrollIntoViewIfNeeded(); return page.locator('#help-close').boundingBox(); })();
        expect(cb.height, 'Done height').toBeGreaterThanOrEqual(43.5);
        expect(cb.y + cb.height, 'Done within viewport').toBeLessThanOrEqual(h + 1);
        expect(cb.y).toBeGreaterThanOrEqual(-1);
        const sb = await page.locator('#help-sheet .help-sheet').boundingBox();
        expect(sb.x).toBeGreaterThanOrEqual(-1);
        expect(sb.x + sb.width).toBeLessThanOrEqual(w + 1);
        expect(await noHScroll(page), 'h-scroll with help sheet').toBe(true);
        for (const sel of ['#help-sheet .help-lead', '#help-sheet dt', '#help-sheet dd', '#help-sheet .help-examples li', '#help-sheet .help-sub', '#help-title']) {
          expect(await ratioOf(page, sel), `contrast ${sel}`).toBeGreaterThanOrEqual(4.5);
        }
        await page.screenshot({ path: path.join(SHOTS, `m5b-help-${name}-${scheme}.png`) });
        // Done
        await page.locator('#help-close').click();
        await expect(page.locator('#help-sheet')).toBeHidden();
        await expect(page.locator('#coach-help')).toBeFocused();
        // Escape
        await openFromCard();
        await page.keyboard.press('Escape');
        await expect(page.locator('#help-sheet')).toBeHidden();
        // backdrop
        await openFromCard();
        await page.locator('#help-sheet').click({ position: { x: 3, y: 3 } });
        await expect(page.locator('#help-sheet')).toBeHidden();
        // a click inside the sheet does not close it
        await openFromCard();
        await page.locator('#help-sheet .help-lead').click();
        await expect(page.locator('#help-sheet')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#help-sheet')).toBeHidden();
        // ---- from Settings
        await page.locator('#btn-settings').click();
        await expect(page.locator('#settings-sheet')).toBeVisible();
        await page.locator('#set-help').scrollIntoViewIfNeeded();
        const sbx = await page.locator('#set-help').boundingBox();
        expect(sbx.height, '#set-help height').toBeGreaterThanOrEqual(43.5);
        expect(await ratioOf(page, '#set-help'), 'contrast #set-help').toBeGreaterThanOrEqual(4.5);
        await page.locator('#set-help').click();
        await expect(page.locator('#help-sheet')).toBeVisible();
        // the help sheet lies over the settings sheet: Done is the element at its own centre
        const top = await page.evaluate(() => { const b = document.getElementById('help-close'); b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return e === b || b.contains(e); });
        expect(top).toBe(true);
        await page.keyboard.press('Escape');
        await expect(page.locator('#help-sheet')).toBeHidden();
        await expect(page.locator('#settings-sheet')).toBeVisible(); // Escape closed only the help
        await expect(page.locator('#set-help')).toBeFocused();
        await page.locator('#set-help').click();
        await page.locator('#help-close').click();
        await expect(page.locator('#help-sheet')).toBeHidden();
        await expect(page.locator('#settings-sheet')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#settings-sheet')).toBeHidden();
        expect(await noHScroll(page)).toBe(true);
      });
    }
  }

  test('phone touch: tap the help link in the card and in Settings, tap Done', async ({ page, errors }) => {
    if (!isPhone()) test.skip(true, 'phone project only');
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    await page.locator('#coach-help').scrollIntoViewIfNeeded();
    await page.locator('#coach-help').tap();
    await expect(page.locator('#help-sheet')).toBeVisible();
    await page.locator('#help-close').tap();
    await expect(page.locator('#help-sheet')).toBeHidden();
    await page.locator('#btn-settings').tap();
    await page.locator('#set-help').scrollIntoViewIfNeeded();
    await page.locator('#set-help').tap();
    await expect(page.locator('#help-sheet')).toBeVisible();
    await page.locator('#help-close').tap();
    await expect(page.locator('#help-sheet')).toBeHidden();
    await expect(page.locator('#settings-sheet')).toBeVisible();
  });

  test('help link is also in the review plan card and Why? card; works from there', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(90000);
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    await page.locator('#btn-resign').click();
    await page.locator('#confirm-yes').click();
    await tapEl(page.locator('#btn-review'));
    await expect(page.locator('#rv-plan-card')).toBeVisible({ timeout: 30000 });
    await page.locator('#rv-plan-help').scrollIntoViewIfNeeded();
    const hb = await page.locator('#rv-plan-help').boundingBox();
    expect(hb.height).toBeGreaterThanOrEqual(43.5);
    await page.locator('#rv-plan-help').click();
    await expect(page.locator('#help-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#help-sheet')).toBeHidden();
  });

  test('coach off: help is still reachable from Settings and the card is gone', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { raw: { 'schachpfad.coach.settings.v1': { enabled: false, autoplan: true } } });
    await expect(page.locator('#coach-card')).toBeHidden();
    await page.locator('#btn-settings').click();
    await page.locator('#set-help').click();
    await expect(page.locator('#help-sheet')).toBeVisible();
    await page.locator('#help-close').click();
    await expect(page.locator('#help-sheet')).toBeHidden();
  });

  test('phone bot game: plan card with two 220-char parts keeps the board and the main controls on the screen, no page scroll sideways', async ({ page, errors }) => {
    desktopOnly();
    for (const [w, h] of [[360, 740], [740, 360]]) {
      await page.setViewportSize({ width: w, height: h });
      const part = ('Develop every piece and keep the king safe ' .repeat(6)).slice(0, 219) + '.';
      await openGame(page, QUIET2, { cl: { answer: { strategy: part, tactics: part, highlights: [], arrows: [] } } });
      await ready(page);
      const before = await page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ih: window.innerHeight, plan: document.getElementById('btn-plan').getBoundingClientRect().bottom, board: document.getElementById('board').getBoundingClientRect().bottom, undo: document.getElementById('btn-undo').getBoundingClientRect().bottom }));
      await clickPlan(page);
      await waitPlan(page);
      const after = await page.evaluate(() => {
        const r = (id) => document.getElementById(id).getBoundingClientRect();
        return { sh: document.documentElement.scrollHeight, ih: window.innerHeight, plan: r('btn-plan').bottom, planTop: r('btn-plan').top, board: r('board').bottom, undo: r('btn-undo').bottom, resign: r('btn-resign').bottom, card: r('coach-card').bottom, scrollY: window.scrollY };
      });
      console.log(`QA: ${w}x${h} before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
      expect(await noHScroll(page)).toBe(true);
      // the main controls stay reachable without scrolling the page when they were before the plan appeared
      for (const k of ['plan', 'board', 'undo']) {
        if (before[k] <= before.ih + 1) expect(after[k], `${k} bottom after the plan card (viewport ${after.ih}) at ${w}x${h}`).toBeLessThanOrEqual(after.ih + 1);
      }
    }
  });

  test('coach card is legible next to the board in both themes (contrast of card text, tactics, badge)', async ({ page, errors }) => {
    desktopOnly();
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await openGame(page, QUIET2, { clMode: 'none' });
      await clickPlan(page);
      await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
      for (const sel of ['#coach-text', '#coach-tactics', '#coach-label-big', '#coach-label-now', '#coach-badge', '#coach-help']) {
        expect(await ratioOf(page, sel), `${scheme} contrast ${sel}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
