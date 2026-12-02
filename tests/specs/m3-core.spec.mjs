// M3 Task 2 — puzzles.js core: rating (R1), selection (S1), PuzzleRun (P1–P5), sanitizeProgress (V1).
// Pure Node tests: no page, no network.
import { test, expect } from '@playwright/test';
import { Chess } from '../../app/vendor/chess.js';
import {
  rate, THEMES, pickNext, PuzzleRun, sanitizeProgress,
} from '../../app/puzzles.js';

test.beforeEach(({}, testInfo) => { // eslint-disable-line no-empty-pattern
  test.skip(testInfo.project.name !== 'desktop', 'node-only tests run once');
});

// ------------------------------------------------------------------ fixtures (Lichess format)
// [id, fen BEFORE the opponent's move, moves (moves[0] = opponent), rating, themes]
const FX_LONG = ['long1', '4k3/8/8/8/8/8/4PPP1/4K2R b - - 0 1', 'e8d8 h1h8 d8e7 h8h7', 900, 'short']; // white solves, 2 user moves
const FX_MATE = ['mate1', '6k1/5ppp/8/n7/8/8/5PPP/R1R3K1 b - - 0 1', 'a5b3 a1a8', 700, 'mateIn1 backRankMate']; // Ra8# and Rc8# both mate
const FX_PROMO = ['promo1', '7k/P7/8/8/8/8/8/K7 b - - 0 1', 'h8g8 a7a8q', 1000, 'promotion']; // Qa8+ (not mate)
const FX_BLACK = ['black1', '4k3/8/8/8/8/8/4PPP1/4K2R w - - 0 1', 'e2e4 e8d8', 600, 'short']; // black solves

test('fixtures are legal move sequences', () => {
  for (const [id, fen, moves] of [FX_LONG, FX_MATE, FX_PROMO, FX_BLACK]) {
    const c = new Chess(fen);
    for (const u of moves.split(' ')) {
      expect(() => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }), `${id} ${u}`).not.toThrow();
    }
  }
  // the alternative mate really is a mate, and Qa8+ really is not
  const a = new Chess(FX_MATE[1]); a.move('Nb3');
  const alt = new Chess(a.fen()); alt.move({ from: 'c1', to: 'c8' });
  expect(alt.isCheckmate()).toBe(true);
  const p = new Chess(FX_PROMO[1]); p.move('Kg8'); p.move({ from: 'a7', to: 'a8', promotion: 'q' });
  expect(p.isCheckmate()).toBe(false);
});

// ------------------------------------------------------------------ R1 rating
/*
 Glicko-1, q = ln10/400 = 0.00575646, puzzle RD = 80:
   g(80) = 1/sqrt(1 + 3 q^2 80^2 / pi^2) = 1/sqrt(1 + 3*3.31370e-5*6400/9.86960) = 1/sqrt(1.064463) = 0.969247
   E     = 1/(1 + 10^(-g (r - rp)/400))
   d^2   = 1/(q^2 g^2 E (1-E))
   post  = 1/(1/RD^2 + 1/d^2);  r' = r + q * post * g * (s - E);  RD' = sqrt(post)
*/
test('R1 case 1: 800/350 beats an 800 puzzle -> 974.95, RD 250.42', () => {
  // E = 0.5 ; d^2 = 1/(3.31370e-5 * 0.939443 * 0.25) = 128 493 ; 1/RD^2 = 8.16327e-6 ; 1/d^2 = 7.78236e-6
  // post = 1/(1.594563e-5) = 62 712 ; RD' = 250.42 ; r' = 800 + 0.00575646*62712*0.969247*(1-0.5) = 800 + 174.95
  const r = rate({ rating: 800, rd: 350 }, 800, 1);
  expect(Math.abs(r.rating - 974.95)).toBeLessThan(0.5);
  expect(Math.abs(r.rd - 250.42)).toBeLessThan(0.5);
});

test('R1 case 2: 800/350 loses to an 800 puzzle -> 625.05 (symmetric)', () => {
  // same d^2/post as case 1, (s - E) = -0.5  ->  800 - 174.95
  const r = rate({ rating: 800, rd: 350 }, 800, 0);
  expect(Math.abs(r.rating - 625.05)).toBeLessThan(0.5);
  expect(Math.abs(r.rd - 250.42)).toBeLessThan(0.5);
});

test('R1 case 3: 1200/100 vs a 1000 puzzle: win +13.02, loss -39.73, RD 97.23', () => {
  // E = 1/(1+10^(-0.969247*200/400)) = 1/(1+10^-0.484624) = 1/(1+0.327) = 0.75323
  // d^2 = 1/(3.31370e-5*0.939443*0.75323*0.24677) = 172 820 ; 1/RD^2 = 1e-4 ; 1/d^2 = 5.78636e-6
  // post = 1/(1.0578636e-4) = 9 453.0 ; RD' = 97.23
  // win : 1200 + 0.00575646*9453.0*0.969247*(1-0.75323)   = 1200 + 13.02
  // loss: 1200 + 0.00575646*9453.0*0.969247*(0-0.75323)   = 1200 - 39.73
  const w = rate({ rating: 1200, rd: 100 }, 1000, 1);
  const l = rate({ rating: 1200, rd: 100 }, 1000, 0);
  expect(Math.abs(w.rating - 1213.02)).toBeLessThan(0.5);
  expect(Math.abs(l.rating - 1160.27)).toBeLessThan(0.5);
  expect(Math.abs(w.rd - 97.23)).toBeLessThan(0.5);
});

test('R1 case 4: 1500/350 loses to a 2000 puzzle: E = 0.0579 -> -32.75', () => {
  // g(80)(r-rp)/400 = -1.21156 ; E = 1/(1+10^1.21156) = 0.057882
  // d^2 = 1/(3.31370e-5*0.939443*0.057882*0.942118) = 589 072 ; 1/RD^2 = 8.16327e-6 ; 1/d^2 = 1.69759e-6
  // post = 1/(9.86086e-6) = 101 411 ; RD' = 318.45 ; delta = 0.00575646*101411*0.969247*(0-0.057882) = -32.75
  const r = rate({ rating: 1500, rd: 350 }, 2000, 0);
  expect(Math.abs(r.rating - 1467.25)).toBeLessThan(0.5);
  expect(Math.abs(r.rd - 318.45)).toBeLessThan(0.5);
});

test('R1 RD floor 60: 1500/60 vs 1500 would give 59.18 ', () => {
  // 1/60^2 = 2.77778e-4 ; 1/d^2 = 7.78236e-6 -> post = 3501.9 -> sqrt = 59.18 -> floored to 60
  expect(rate({ rating: 1500, rd: 60 }, 1500, 1).rd).toBe(60);
  expect(rate({ rating: 1500, rd: 60 }, 1500, 0).rd).toBe(60);
  // rating still moves: 1500 + 0.00575646*3501.9*0.969247*0.5 = +9.77
  expect(Math.abs(rate({ rating: 1500, rd: 60 }, 1500, 1).rating - 1509.77)).toBeLessThan(0.5);
});

test('R1 RD never exceeds 350 and never drops below 60', () => {
  for (const rd of [350, 400, 1000, 61, 60, 10]) {
    for (const s of [0, 1]) {
      const out = rate({ rating: 900, rd }, 1300, s).rd;
      expect(out).toBeLessThanOrEqual(350);
      expect(out).toBeGreaterThanOrEqual(60);
    }
  }
  // 10 rated games shrink 350 towards but not below the floor
  let st = { rating: 800, rd: 350 };
  for (let i = 0; i < 200; i++) st = rate(st, 800, i % 2);
  expect(st.rd).toBe(60);
});

test('THEMES lists D4 in order', () => {
  expect(THEMES.map((t) => t.key)).toEqual(['all', 'mateIn1', 'mateIn2', 'backRankMate', 'fork', 'pin', 'skewer',
    'discoveredAttack', 'hangingPiece', 'trappedPiece', 'capturingDefender', 'deflection', 'promotion']);
  expect(THEMES[0].name).toBe('Mixed');
  expect(THEMES[10].name).toBe('Removing the defender');
});

// ------------------------------------------------------------------ S1 selection
const mk = (id, rating, themes = 'x') => [id, 'fen', 'a2a3 a7a6', rating, themes];
const seeded = (seed) => () => { // mulberry32
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pool = [
  mk('a', 500), mk('b', 650), mk('c', 700), mk('d', 750), mk('e', 900), mk('f', 901), mk('g', 1000),
  mk('h', 1100), mk('i', 1101), mk('j', 1500), mk('k', 2000),
];

test('S1 picks only within ±100 of the rating when possible (inclusive)', () => {
  const seen = new Set();
  for (let s = 1; s <= 200; s++) {
    const p = pickNext(pool, { rating: 1000, filter: 'all', attempts: [], rng: seeded(s) });
    seen.add(p[0]);
  }
  expect([...seen].sort()).toEqual(['e', 'f', 'g', 'h']); // 900..1100 ; i (1101) excluded
});

test('S1 skips attempted puzzles and widens by 100 steps', () => {
  const attempts = ['e', 'f', 'g', 'h'].map((id, i) => ({ id, t: i }));
  const seen = new Set();
  for (let s = 1; s <= 200; s++) seen.add(pickNext(pool, { rating: 1000, filter: 'all', attempts, rng: seeded(s) })[0]);
  // window 100 empty (i is 101 away) -> 200: i (1101) only; d 750 is 250 away, j 500 away
  expect([...seen]).toEqual(['i']);
  const attempts2 = [...attempts, { id: 'i', t: 9 }];
  const seen2 = new Set();
  for (let s = 1; s <= 200; s++) seen2.add(pickNext(pool, { rating: 1000, filter: 'all', attempts: attempts2, rng: seeded(s) })[0]);
  expect([...seen2].sort()).toEqual(['c', 'd']); // d is 250 away, c 300: window 300; b 350, a/j 500 are further
});

test('S1 widening reaches far puzzles', () => {
  const p = pickNext([mk('far', 2000)], { rating: 400, filter: 'all', attempts: [], rng: () => 0 });
  expect(p[0]).toBe('far');
});

test('S1 exhaustion: every puzzle attempted -> least recently seen, never null', () => {
  const small = [mk('p', 800), mk('q', 810), mk('r', 2000)];
  const attempts = [{ id: 'q', t: 50 }, { id: 'p', t: 300 }, { id: 'r', t: 20 }, { id: 'q', t: 5 }];
  // last seen: q 50 (max of its two), p 300, r 20  -> r is least recent
  expect(pickNext(small, { rating: 800, filter: 'all', attempts, rng: () => 0.99 })[0]).toBe('r');
  const attempts2 = [{ id: 'p', t: 300 }, { id: 'q', t: 50 }, { id: 'r', t: 400 }];
  expect(pickNext(small, { rating: 800, filter: 'all', attempts: attempts2, rng: () => 0 })[0]).toBe('q');
});

test('S1 respects the theme filter, also when exhausted; unknown filter falls back to all', () => {
  const ps = [mk('m1', 800, 'mateIn1 short'), mk('m2', 820, 'mateIn2'), mk('f1', 810, 'fork'), mk('f2', 2000, 'fork pin')];
  for (let s = 1; s <= 50; s++) {
    expect(['f1', 'f2']).toContain(pickNext(ps, { rating: 800, filter: 'fork', attempts: [], rng: seeded(s) })[0]);
  }
  expect(pickNext(ps, { rating: 800, filter: 'fork', attempts: [{ id: 'f1', t: 1 }], rng: () => 0 })[0]).toBe('f2'); // widening inside filter
  const both = [{ id: 'f1', t: 9 }, { id: 'f2', t: 3 }, { id: 'm1', t: 1 }];
  expect(pickNext(ps, { rating: 800, filter: 'fork', attempts: both, rng: () => 0 })[0]).toBe('f2');
  expect(pickNext(ps, { rating: 800, filter: 'pin', attempts: [], rng: () => 0 })[0]).toBe('f2'); // 'pin' theme is a whole word
  expect(pickNext(ps, { rating: 800, filter: 'skewer', attempts: [], rng: () => 0 })).toBeTruthy(); // no skewers -> falls back
  expect(pickNext([], { rating: 800 })).toBe(null);
});

test('S1 theme match is by whole key (mateIn1 does not match mateIn10-like keys)', () => {
  const ps = [mk('x', 800, 'mateIn10'), mk('y', 800, 'mateIn1')];
  for (let s = 1; s <= 20; s++) expect(pickNext(ps, { rating: 800, filter: 'mateIn1', attempts: [], rng: seeded(s) })[0]).toBe('y');
});

test('S1 is deterministic with a seeded rng and covers the window', () => {
  const run = (seed) => Array.from({ length: 10 }, (_, i) => pickNext(pool, { rating: 1000, filter: 'all', attempts: [], rng: seeded(seed + i) })[0]);
  expect(run(7)).toEqual(run(7));
  expect(pickNext(pool, { rating: 1000, filter: 'all', attempts: [], rng: () => 0 })[0]).toBe('e');
  expect(pickNext(pool, { rating: 1000, filter: 'all', attempts: [], rng: () => 0.999999 })[0]).toBe('h');
  expect(pickNext(pool, { rating: 1000, filter: 'all', attempts: [], rng: () => 1 })[0]).toBe('h'); // rng==1 does not overrun
});

// ------------------------------------------------------------------ PuzzleRun
test('P1 opponent moves first, solver colour, then user/opponent alternate to solved', () => {
  const run = new PuzzleRun(FX_LONG);
  expect(run.color).toBe('w');
  expect(run.state).toBe('opponent');
  expect(run.fen()).toBe(FX_LONG[1]);
  expect(run.tryMove('h1h8')).toBe(null); // not the user's turn yet: ignored
  expect(run.state).toBe('opponent');
  expect(run.opponentMove()).toBe('e8d8');
  expect(run.state).toBe('user');
  expect(run.opponentMove()).toBe(null); // not the opponent's turn
  expect(run.fen()).toBe('3k4/8/8/8/8/8/4PPP1/4K2R w - - 1 2');
  expect(run.tryMove('h1h8')).toBe('correct');
  expect(run.state).toBe('opponent');
  expect(run.opponentMove()).toBe('d8e7');
  expect(run.state).toBe('user');
  expect(run.tryMove('h8h7')).toBe('solved');
  expect(run.state).toBe('solved');
  expect(run.hintUsed).toBe(false);
  expect(run.userMoves).toBe(2);
  expect(run.solutionRemaining()).toEqual([]);
  expect(run.tryMove('h7h8')).toBe(null);
});

test('P1 black solver: colour b, white opponent opens', () => {
  const run = new PuzzleRun(FX_BLACK);
  expect(run.color).toBe('b');
  expect(run.opponentMove()).toBe('e2e4');
  expect(run.tryMove('e8d8')).toBe('solved');
});

test('P3 wrong move fails the puzzle, position is unchanged, retry via reset', () => {
  const run = new PuzzleRun(FX_LONG);
  run.opponentMove();
  const before = run.fen();
  expect(run.tryMove('h1h2')).toBe('wrong'); // legal but not the solution
  expect(run.state).toBe('failed');
  expect(run.wrongMove).toBe('h1h2');
  expect(run.fen()).toBe(before);
  expect(run.tryMove('h1h8')).toBe(null); // finished: nothing more is accepted
  expect(run.hint()).toBe(null);
  expect(run.solutionRemaining()).toEqual(['h1h8', 'd8e7', 'h8h7']);
  run.reset();
  expect(run.state).toBe('opponent');
  expect(run.wrongMove).toBe(null);
  expect(run.fen()).toBe(FX_LONG[1]);
  expect(run.solutionRemaining()).toEqual(['e8d8', 'h1h8', 'd8e7', 'h8h7']);
});

test('wrong move in the second step also fails; illegal / malformed moves are ignored, not failed', () => {
  const run = new PuzzleRun(FX_LONG);
  run.opponentMove();
  run.tryMove('h1h8'); run.opponentMove();
  expect(run.tryMove('h8h9')).toBe(null);
  expect(run.tryMove('zz')).toBe(null);
  expect(run.tryMove('a1a2')).toBe(null); // no piece there
  expect(run.tryMove(42)).toBe(null);
  expect(run.state).toBe('user');
  expect(run.tryMove('h8g8')).toBe('wrong');
  expect(run.state).toBe('failed');
  expect(run.solutionRemaining()).toEqual(['h8h7']);
});

test('P2 an alternative checkmate is accepted on the mating move', () => {
  const alt = new PuzzleRun(FX_MATE);
  alt.opponentMove();
  expect(alt.tryMove('c1c8')).toBe('solved'); // expected a1a8, c1c8 also mates
  expect(alt.state).toBe('solved');
  expect(alt.fen().startsWith('2R3k1/')).toBe(true);
  const exact = new PuzzleRun(FX_MATE);
  exact.opponentMove();
  expect(exact.tryMove('a1a8')).toBe('solved');
  const wrong = new PuzzleRun(FX_MATE);
  wrong.opponentMove();
  expect(wrong.tryMove('c1c7')).toBe('wrong'); // not mate
  expect(wrong.state).toBe('failed');
});

test('P2 a mating move ends a longer line as solved at once', () => {
  const longer = ['lm', FX_MATE[1], 'a5b3 a1a7 g8f8 a7a8', 900, 'x']; // expected line is slower than the mate Rc8#
  expect(() => new PuzzleRun(longer)).not.toThrow();
  const run = new PuzzleRun(longer);
  run.opponentMove();
  expect(run.tryMove('c1c8')).toBe('solved');
  expect(run.state).toBe('solved');
  expect(run.solutionRemaining()).toEqual([]);
  const follow = new PuzzleRun(longer);
  follow.opponentMove();
  expect(follow.tryMove('a1a7')).toBe('correct'); // the expected line still works
  expect(follow.opponentMove()).toBe('g8f8');
  expect(follow.tryMove('a7a8')).toBe('solved');
});

test('P2 promotion is compared including the piece', () => {
  const ok = new PuzzleRun(FX_PROMO);
  ok.opponentMove();
  expect(ok.tryMove('a7a8q')).toBe('solved');

  const under = new PuzzleRun(FX_PROMO);
  under.opponentMove();
  expect(under.tryMove('a7a8n')).toBe('wrong'); // same squares, different piece, no mate
  expect(under.wrongMove).toBe('a7a8n');
  expect(under.state).toBe('failed');

  const bare = new PuzzleRun(FX_PROMO);
  bare.opponentMove();
  expect(bare.tryMove('a7a8')).toBe(null); // a promotion without a piece is not a move
  expect(bare.state).toBe('user');

  // underpromotion expected: Kg6 ... a8=N+ is the solution, a8=Q is a different move (and stalemate-free here)
  const knight = new PuzzleRun(['n', '8/P5k1/8/8/8/8/8/K7 b - - 0 1', 'g7g6 a7a8n', 1200, 'promotion']);
  knight.opponentMove();
  expect(knight.tryMove('a7a8q')).toBe('wrong');
  const knight2 = new PuzzleRun(['n', '8/P5k1/8/8/8/8/8/K7 b - - 0 1', 'g7g6 a7a8n', 1200, 'promotion']);
  knight2.opponentMove();
  expect(knight2.tryMove('a7a8n')).toBe('solved');
});

test('P5 hint: step 1 from-square, step 2 whole move, step resets after each move; hintUsed stays', () => {
  const run = new PuzzleRun(FX_LONG);
  run.opponentMove();
  expect(run.hintUsed).toBe(false);
  expect(run.hint()).toEqual({ step: 1, from: 'h1', to: 'h8' });
  expect(run.hintUsed).toBe(true);
  expect(run.hint()).toEqual({ step: 2, from: 'h1', to: 'h8' });
  expect(run.hint()).toEqual({ step: 2, from: 'h1', to: 'h8' }); // stays at 2
  expect(run.tryMove('h1h8')).toBe('correct');
  expect(run.hint()).toBe(null); // opponent's turn
  run.opponentMove();
  expect(run.hint()).toEqual({ step: 1, from: 'h8', to: 'h7' }); // back to step 1 for the next move
  expect(run.tryMove('h8h7')).toBe('solved');
  expect(run.state).toBe('solved'); // finishing after a hint is still 'solved'; the caller shows "Solved with help"
  expect(run.hintUsed).toBe(true);
  run.reset();
  expect(run.hintUsed).toBe(false);
});

test('solutionRemaining shrinks as the run progresses', () => {
  const run = new PuzzleRun(FX_LONG);
  expect(run.solutionRemaining()).toEqual(['e8d8', 'h1h8', 'd8e7', 'h8h7']);
  run.opponentMove();
  expect(run.solutionRemaining()).toEqual(['h1h8', 'd8e7', 'h8h7']);
  run.tryMove('h1h8');
  expect(run.solutionRemaining()).toEqual(['d8e7', 'h8h7']);
});

test('PuzzleRun refuses bad input: bad FEN, illegal move, short or malformed move list', () => {
  expect(() => new PuzzleRun(['x', 'not a fen', 'e2e4 e7e5', 800, ''])).toThrow();
  // side not to move is in check -> checkFen rejects
  expect(() => new PuzzleRun(['x', '4k3/8/8/8/8/8/4R3/4K3 w - - 0 1', 'e2e7 e8d8', 800, ''])).toThrow();
  expect(() => new PuzzleRun(['x', FX_LONG[1], 'e8d8 h1h9', 800, ''])).toThrow(); // malformed uci
  expect(() => new PuzzleRun(['x', FX_LONG[1], 'e8d8 h1h5', 800, ''])).not.toThrow(); // legal rook move
  expect(() => new PuzzleRun(['x', FX_LONG[1], 'e8d8 a1a2', 800, ''])).toThrow(); // no piece on a1
  expect(() => new PuzzleRun(['x', FX_LONG[1], 'e8d8', 800, ''])).toThrow(); // needs a user move
  expect(() => new PuzzleRun(['x', FX_LONG[1], '', 800, ''])).toThrow();
  expect(() => new PuzzleRun(null)).toThrow();
  expect(() => new PuzzleRun({})).toThrow();
});

// ------------------------------------------------------------------ V1 sanitizeProgress
test('V1 junk inputs give a fresh default', () => {
  const fresh = { rating: 800, rd: 350, filter: 'all', attempts: [], seen: [], today: { date: '', solved: 0, tried: 0 }, current: null };
  for (const junk of [null, undefined, 'hello', 42, true, [], [1, 2], {}, () => 1]) {
    expect(sanitizeProgress(junk)).toEqual(fresh);
  }
  expect(sanitizeProgress({ rating: 'x', rd: null, filter: 7, attempts: 'no', seen: 5, today: 'now', current: 'p' })).toEqual(fresh);
});

test('V1 numeric fields are clamped, non-finite values replaced', () => {
  expect(sanitizeProgress({ rating: NaN, rd: Infinity }).rating).toBe(800);
  expect(sanitizeProgress({ rating: NaN, rd: Infinity }).rd).toBe(350);
  expect(sanitizeProgress({ rating: 1e9, rd: 9999 })).toMatchObject({ rating: 4000, rd: 350 });
  expect(sanitizeProgress({ rating: -50, rd: 3 })).toMatchObject({ rating: 0, rd: 60 });
  expect(sanitizeProgress({ rating: 1234.5, rd: 88.8 })).toMatchObject({ rating: 1234.5, rd: 88.8 });
});

test('V1 filter must be a known theme key', () => {
  expect(sanitizeProgress({ filter: 'fork' }).filter).toBe('fork');
  expect(sanitizeProgress({ filter: 'FORK' }).filter).toBe('all');
  expect(sanitizeProgress({ filter: '__proto__' }).filter).toBe('all');
});

test('V1 attempts: junk entries dropped, last 1000 kept, fields copied only', () => {
  const good = { id: 'abc12', result: 'solved', delta: 12.5, t: 1000 };
  const out = sanitizeProgress({
    attempts: [good, null, 7, 'x', [], { id: 'a', result: 'maybe', delta: 1, t: 1 }, { id: 5, result: 'solved', delta: 1, t: 1 },
      { id: 'b', result: 'failed', delta: 'NaN', t: 1 }, { id: 'c', result: 'failed', delta: -9, t: null },
      { id: '<script>', result: 'solved', delta: 1, t: 1 }, { ...good, evil: 'x' }, { id: 'ok2', result: 'failed', delta: -9, t: 2 }],
  }).attempts;
  expect(out).toEqual([good, good, { id: 'ok2', result: 'failed', delta: -9, t: 2 }]);

  const many = Array.from({ length: 1500 }, (_, i) => ({ id: `p${i}`, result: 'solved', delta: 1, t: i }));
  const kept = sanitizeProgress({ attempts: many }).attempts;
  expect(kept.length).toBe(1000);
  expect(kept[0].id).toBe('p500');
  expect(kept[999].id).toBe('p1499');
});

test('V1 seen is a de-duplicated list of valid ids; today and current are validated', () => {
  const out = sanitizeProgress({
    seen: ['a1', 'a1', 7, null, 'b2', '', 'x y'],
    today: { date: '2026-12-02', solved: 3, tried: 5 },
    current: { id: 'a1', rated: true },
  });
  expect(out.seen).toEqual(['a1', 'b2']);
  expect(out.today).toEqual({ date: '2026-12-02', solved: 3, tried: 5 });
  expect(out.current).toEqual({ id: 'a1', rated: true });

  expect(sanitizeProgress({ today: { date: 'yesterday', solved: 3, tried: 5 } }).today).toEqual({ date: '', solved: 0, tried: 0 });
  expect(sanitizeProgress({ today: { date: '2026-12-02', solved: -1, tried: 'many' } }).today).toEqual({ date: '2026-12-02', solved: 0, tried: 0 });
  expect(sanitizeProgress({ today: { date: '2026-12-02', solved: 9, tried: 2 } }).today.solved).toBe(2);
  expect(sanitizeProgress({ current: { id: 'a1', rated: 'yes' } }).current).toEqual({ id: 'a1', rated: false });
  expect(sanitizeProgress({ current: { rated: true } }).current).toBe(null);
});

test('V1 is idempotent and does not mutate its input', () => {
  const raw = { rating: 1000, attempts: [{ id: 'a', result: 'solved', delta: 3, t: 1 }], seen: ['a'] };
  const snapshot = JSON.stringify(raw);
  const once = sanitizeProgress(raw);
  expect(JSON.stringify(raw)).toBe(snapshot);
  expect(sanitizeProgress(once)).toEqual(once);
  expect(sanitizeProgress(JSON.parse(JSON.stringify(once)))).toEqual(once);
});
