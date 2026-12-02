// M4 Task 1 — review.js core: win chance (C1), move loss + labels (C2), firstMistake (C3),
// analyseGame (A1) with a fake engine, sanitizePractice (G5). Pure Node tests: no page, no network.
import { test, expect } from '@playwright/test';
import { Chess } from '../../app/vendor/chess.js';
import {
  winPct, moveLoss, label, LABEL_SYMBOL, classifyGame, firstMistake, analyseGame,
  sanitizePractice, PRACTICE_KEY,
} from '../../app/review.js';

test.beforeEach(({}, testInfo) => { // eslint-disable-line no-empty-pattern
  test.skip(testInfo.project.name !== 'desktop', 'node-only tests run once');
});

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const near = (a, b, tol = 0.01) => expect(Math.abs(a - b), `${a} vs ${b}`).toBeLessThan(tol);

/** FENs of every position of a game (N moves -> N+1 fens). */
function fensOf(startFen, ucis) {
  const c = new Chess(startFen);
  const out = [c.fen()];
  for (const u of ucis) {
    c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    out.push(c.fen());
  }
  return out;
}

// ------------------------------------------------------------------ C1 winPct
/*
 winPct(cp) = 50 + 50 * (2 / (1 + e^(-0.00368208 cp)) - 1)
   cp = 0:     e^0 = 1          -> 2/2 - 1 = 0                 -> 50
   cp = 1000:  e^-3.68208 = 0.025171 -> 2/1.025171 = 1.950909 -> 50 + 50*0.950909 = 97.545
   cp = -1000: symmetric                                       -> 2.455
   cp = 100:   e^-0.368208 = 0.69185 -> 2/1.69185 = 1.18215    -> 59.103
*/
test('C1 winPct: 0 -> 50, +-1000 -> 50 +- 47.5 (0.1), 100 -> 59.10', () => {
  expect(winPct({ scoreCp: 0 })).toBe(50);
  near(winPct({ scoreCp: 1000 }), 97.5, 0.1);
  near(winPct({ scoreCp: -1000 }), 2.5, 0.1);
  near(winPct({ scoreCp: 100 }), 59.103, 0.01);
  near(winPct({ scoreCp: -100 }), 40.897, 0.01);
  expect(winPct({ scoreCp: 100 }) + winPct({ scoreCp: -100 })).toBeCloseTo(100, 9);
});

test('C1 mate scores count as +-1000 cp (also huge cp is bounded)', () => {
  // mate for the side to move -> 1000 cp -> 97.545 ; mated -> -1000 -> 2.455, however far away the mate is
  for (const m of [1, 3, 25]) near(winPct({ mate: m }), winPct({ scoreCp: 1000 }), 1e-9);
  for (const m of [-1, -4, -30]) near(winPct({ mate: m }), winPct({ scoreCp: -1000 }), 1e-9);
  // mate 0 = the side to move IS mated (terminal position)
  near(winPct({ mate: 0 }), winPct({ scoreCp: -1000 }), 1e-9);
  // monotone and inside 0..100
  expect(winPct({ scoreCp: 99999 })).toBeLessThanOrEqual(100);
  expect(winPct({ scoreCp: -99999 })).toBeGreaterThanOrEqual(0);
  expect(winPct({ scoreCp: 50 })).toBeGreaterThan(winPct({ scoreCp: 49 }));
});

// ------------------------------------------------------------------ C2 moveLoss + label
/*
 moveLoss(before, after): before = mover to move, after = opponent to move (their view).
   loss = winPct(before) - (100 - winPct(after))
   +300 -> opponent then sees +300: 75.113 - (100 - 75.113) = 50.226
   +40 -> opponent sees -40: 53.675 - (100 - 46.325) = 0
   +0 -> opponent sees -300: 50 - (100 - 24.887) = -25.113 (a gain)
*/
test('C2 moveLoss: sign handling (after-score is the opponent\'s view)', () => {
  near(moveLoss({ scoreCp: 40 }, { scoreCp: -40 }), 0, 1e-9); // 53.675 - (100-46.325)
  near(moveLoss({ scoreCp: 300 }, { scoreCp: 300 }), 50.226, 0.01); // 75.113 - 24.887
  // mover was winning (+300) and delivers a position where the opponent is at -300: improved by 50.2
  near(moveLoss({ scoreCp: 300 }, { scoreCp: -300 }), 0, 1e-9); // same chance kept
  near(moveLoss({ scoreCp: 0 }, { scoreCp: -300 }), -25.113, 0.01); // 50 - 75.113 : gain, negative loss
  // throwing away a mate: mate in 2 for me (97.545) then opponent mates me (mate:1 for them -> they 97.545, me 2.455)
  near(moveLoss({ mate: 2 }, { mate: 1 }), 95.09, 0.01);
  // the mate-delivering move: after = {mate: 0} (opponent mated -> opp 2.455 -> me 97.545)
  near(moveLoss({ mate: 1 }, { mate: 0 }), 0, 1e-9);
});

test('C2 label thresholds: exact boundaries 10 / 20 / 30', () => {
  expect(label(30)).toBe('blunder');
  expect(label(29.999)).toBe('mistake');
  expect(label(20)).toBe('mistake');
  expect(label(19.999)).toBe('inaccuracy');
  expect(label(10)).toBe('inaccuracy');
  expect(label(9.999)).toBe(null);
  expect(label(0)).toBe(null);
  expect(label(-12)).toBe(null); // an improvement is never labelled
  expect(label(100)).toBe('blunder');
  expect(LABEL_SYMBOL).toEqual({ blunder: '??', mistake: '?', inaccuracy: '?!' });
});

// ------------------------------------------------------------------ C2/C3 classifyGame, both colours
// Game 1.e4 e5 2.Nf3 Nc6; scores from the SIDE TO MOVE (cp):
//   p0 (w) +40   p1 (b) -40   p2 (w) +40   p3 (b) +250   p4 (w) +500
// win%:  w(40) = 53.675  w(-40) = 46.325  w(250) = 71.515  w(500) = 86.307
function scripted() {
  const ucis = ['e2e4', 'e7e5', 'g1f3', 'b8c6'];
  const fens = fensOf(START, ucis);
  const cps = [40, -40, 40, 250, 500];
  const bestUci = ['d2d4', 'g1f3', 'f1c4', 'f8c5', 'd2d4'];
  const plies = fens.map((fen, i) => ({
    fen, score: { scoreCp: cps[i] }, best: { uci: bestUci[i], san: bestUci[i] }, uci: i < ucis.length ? ucis[i] : null,
  }));
  return { ucis, plies };
}

test('classifyGame, White user: only White moves labelled; Nf3 (ply 3) is a mistake', () => {
  const { plies } = scripted();
  const cl = classifyGame(plies, 'w');
  expect(cl.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3', 'Nc6']);
  expect(cl.map((m) => m.ply)).toEqual([1, 2, 3, 4]);
  expect(cl.map((m) => m.color)).toEqual(['w', 'b', 'w', 'b']);
  expect(cl.map((m) => m.uci)).toEqual(['e2e4', 'e7e5', 'g1f3', 'b8c6']);
  // e4: 53.675 - (100 - 46.325) = 0
  near(cl[0].loss, 0, 1e-9); expect(cl[0].label).toBe(null);
  // Nf3: before w(+40) = 53.675 ; after black to move +250 -> white 100 - 71.515 = 28.485 ; loss 25.19 -> mistake
  near(cl[2].loss, 25.19, 0.01); expect(cl[2].label).toBe('mistake');
  expect(cl[2].best).toEqual({ uci: 'f1c4', san: 'f1c4' }); // engine's best in p2 = the position BEFORE Nf3
  // Black's moves are the bot's: never labelled (Nc6 would be 57.8 = blunder for Black)
  expect(cl[1].label).toBe(null);
  expect(cl[3].label).toBe(null);
  expect(firstMistake(cl)).toBe(cl[2]);
});

test('classifyGame, Black user: same scores, only Black moves labelled; Nc6 (ply 4) is a blunder', () => {
  const { plies } = scripted();
  const cl = classifyGame(plies, 'b');
  // e5: before w(-40) = 46.325 ; after white to move +40 -> black 100 - 53.675 = 46.325 ; loss 0
  near(cl[1].loss, 0, 1e-9); expect(cl[1].label).toBe(null);
  // Nc6: before black +250 = 71.515 ; after white +500 -> black 100 - 86.307 = 13.693 ; loss 57.82 -> blunder
  near(cl[3].loss, 57.82, 0.01); expect(cl[3].label).toBe('blunder');
  // White's Nf3 would be a mistake for White, but White is the bot here
  expect(cl[2].label).toBe(null);
  expect(cl[0].label).toBe(null);
  expect(firstMistake(cl)).toBe(cl[3]);
});

test('classifyGame: a sign bug (scores read as White\'s view) would give different answers', () => {
  // Re-read the same game with every score negated on Black-to-move positions turned into White's view:
  // p1 (b) -40 -> +40 for White, p3 (b) +250 -> -250 for White. The correct side-to-move reading must be kept.
  const { plies } = scripted();
  const cl = classifyGame(plies, 'w');
  expect(cl[2].loss).toBeGreaterThan(20); // not ~0, not negative
  expect(cl[2].loss).toBeLessThan(30);
});

test('classifyGame: a move that delivers mate is never labelled (even with a bad "before" score)', () => {
  // 1.f3 e5 2.g4 Qh4# ; Black user. Final position is checkmate.
  const ucis = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];
  const fens = fensOf(START, ucis);
  // p3 (black to move): only +100 ; p4 (terminal, white to move): a bogus +900 -> black sees ~3.5% -> loss 55.6
  const cps = [0, 0, 0, 100, 900];
  const plies = fens.map((fen, i) => ({ fen, score: { scoreCp: cps[i] }, best: null, uci: i < 4 ? ucis[i] : null }));
  const cl = classifyGame(plies, 'b');
  expect(cl[3].san).toBe('Qh4#');
  near(cl[3].loss, 59.103 - (100 - 96.49), 0.02); // 59.103 - 3.51 = 55.59: would be a blunder...
  expect(cl[3].label).toBe(null);                  // ...but mate-delivering moves are never labelled
  expect(firstMistake(cl)).toBe(null);
});

test('C3 firstMistake: none / inaccuracies only / first of several / blunder counts', () => {
  expect(firstMistake([])).toBe(null);
  const e = (ply, lab) => ({ ply, label: lab });
  expect(firstMistake([e(1, null), e(3, 'inaccuracy'), e(5, 'inaccuracy')])).toBe(null);
  const a = e(7, 'mistake'); const b = e(9, 'blunder');
  expect(firstMistake([e(1, 'inaccuracy'), a, b])).toBe(a);
  expect(firstMistake([e(1, null), b, a])).toBe(b); // order in the list decides, not severity
});

test('classifyGame: zero moves -> []', () => {
  expect(classifyGame([{ fen: START, score: { scoreCp: 0 }, best: null, uci: null }], 'w')).toEqual([]);
  expect(classifyGame([], 'b')).toEqual([]);
});

// ------------------------------------------------------------------ A1 analyseGame with a fake engine
/** Fake engine: scores come from a function of the fen; records calls and stop(). */
function fakeEngine({ scoreOf = () => ({ scoreCp: 20 }), hangOn = null } = {}) {
  const e = {
    calls: [], stops: [], hung: 0, resolvers: [],
    analyse(fen, opts) {
      e.calls.push({ fen, opts });
      if (hangOn && e.calls.length === hangOn) { // never answers until stop() -> then null (like engine.js)
        e.hung += 1;
        return new Promise((res) => e.resolvers.push(res));
      }
      return Promise.resolve([{ move: 'e2e4', san: 'e4', depth: 10, pv: ['e2e4'], ...scoreOf(fen, e.calls.length) }]);
    },
    stop(tag) { e.stops.push(tag); e.resolvers.splice(0).forEach((r) => r(null)); },
  };
  return e;
}

test('A1 analyseGame: N moves -> N+1 positions, engine asked with movetime 300 + tag, progress reported', async () => {
  const ucis = ['e2e4', 'e7e5', 'g1f3'];
  const eng = fakeEngine({ scoreOf: (fen, n) => ({ scoreCp: 10 * n }) });
  const progress = [];
  const res = await analyseGame(eng, START, ucis, { onProgress: (done, total) => progress.push([done, total]) });
  expect(res.complete).toBe(true);
  expect(res.plies.length).toBe(4);
  expect(eng.calls.length).toBe(4);
  expect(eng.calls.map((c) => c.fen)).toEqual(fensOf(START, ucis));
  expect(eng.calls[0].opts).toMatchObject({ movetime: 300, tag: 'analysis' });
  expect(res.plies.map((p) => p.fen)).toEqual(fensOf(START, ucis));
  expect(res.plies.map((p) => p.score)).toEqual([{ scoreCp: 10 }, { scoreCp: 20 }, { scoreCp: 30 }, { scoreCp: 40 }]);
  expect(res.plies[0].best).toEqual({ uci: 'e2e4', san: 'e4' });
  expect(res.plies.map((p) => p.uci)).toEqual([...ucis, null]);
  expect(progress).toEqual([[1, 4], [2, 4], [3, 4], [4, 4]]);
});

test('A1 analyseGame: custom movetime and mate scores pass through', async () => {
  const eng = fakeEngine({ scoreOf: () => ({ mate: -2 }) });
  const res = await analyseGame(eng, START, [], { movetime: 120 });
  expect(eng.calls[0].opts.movetime).toBe(120);
  expect(res.plies[0].score).toEqual({ mate: -2 });
});

test('A1 zero-move game: one position, still analysed and classifiable', async () => {
  const eng = fakeEngine();
  const res = await analyseGame(eng, START, []);
  expect(res.complete).toBe(true);
  expect(res.plies.length).toBe(1);
  expect(eng.calls.length).toBe(1);
  expect(classifyGame(res.plies, 'w')).toEqual([]);
});

test('A1 terminal positions never reach the engine: checkmate = mated (mate 0), stalemate = 0 cp', async () => {
  // Fool's mate: 5 positions, the last one is checkmate for White (White to move, mated)
  const ucis = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];
  const eng = fakeEngine();
  const res = await analyseGame(eng, START, ucis);
  expect(res.plies.length).toBe(5);
  expect(eng.calls.length).toBe(4);
  expect(res.plies[4].score).toEqual({ mate: 0 });
  expect(res.plies[4].best).toBe(null);
  near(winPct(res.plies[4].score), 2.455, 0.01);
  // classification of the mating move for Black user: unlabelled, loss ~0 since the mover's chance stays/rises
  const cl = classifyGame(res.plies, 'b');
  expect(cl[3].label).toBe(null);

  // Stalemate: white Kg6 Qf7 vs black Kh8, black to move
  const stale = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
  expect(new Chess(stale).isStalemate()).toBe(true);
  const eng2 = fakeEngine();
  const r2 = await analyseGame(eng2, stale, []);
  expect(eng2.calls.length).toBe(0);
  expect(r2.plies).toEqual([{ fen: stale, score: { scoreCp: 0 }, best: null, uci: null }]);

  // game that ends in stalemate: Qf1-f7 from a position one move before
  const pre = '7k/8/6K1/8/8/8/8/5Q2 w - - 0 1';
  const eng3 = fakeEngine();
  const r3 = await analyseGame(eng3, pre, ['f1f7']);
  expect(eng3.calls.length).toBe(1);
  expect(r3.plies[1].score).toEqual({ scoreCp: 0 });
  expect(r3.plies[1].best).toBe(null);
  expect(winPct(r3.plies[1].score)).toBe(50);
});

test('A1 a game that starts in checkmate (zero moves) renders: 1 ply, mate 0, no engine call', async () => {
  const mated = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
  expect(new Chess(mated).isCheckmate()).toBe(true);
  const eng = fakeEngine();
  const res = await analyseGame(eng, mated, []);
  expect(eng.calls.length).toBe(0);
  expect(res.plies.length).toBe(1);
  expect(res.plies[0].score).toEqual({ mate: 0 });
});

test('A1 abort mid-analysis: result null, engine told to stop (tag analysis), no further positions', async () => {
  const ucis = ['e2e4', 'e7e5', 'g1f3', 'b8c6'];
  const eng = fakeEngine({ hangOn: 3 }); // 3rd position hangs until stop()
  const ac = new AbortController();
  const progress = [];
  const p = analyseGame(eng, START, ucis, { signal: ac.signal, onProgress: (d) => progress.push(d) });
  // wait until the engine is hanging on the 3rd position
  await expect.poll(() => eng.hung).toBe(1);
  expect(eng.stops).toEqual([]);
  ac.abort();
  const res = await p;
  expect(res).toBe(null);
  expect(eng.stops).toContain('analysis');
  expect(eng.calls.length).toBe(3); // 4th and 5th never requested
  expect(progress).toEqual([1, 2]);
});

test('A1 abort already requested before the start, or from inside onProgress: null, nothing more asked', async () => {
  const eng = fakeEngine();
  const ac = new AbortController(); ac.abort();
  expect(await analyseGame(eng, START, ['e2e4'], { signal: ac.signal })).toBe(null);
  expect(eng.calls.length).toBe(0);

  const eng2 = fakeEngine();
  const ac2 = new AbortController();
  const res = await analyseGame(eng2, START, ['e2e4', 'e7e5', 'g1f3'], {
    signal: ac2.signal, onProgress: (done) => { if (done === 2) ac2.abort(); },
  });
  expect(res).toBe(null);
  expect(eng2.calls.length).toBe(2);
  expect(eng2.stops).toContain('analysis');
});

test('A1 engine stopped from outside (analyse resolves null) is treated as aborted, never a half result', async () => {
  const eng = fakeEngine();
  const orig = eng.analyse.bind(eng);
  eng.analyse = (fen, o) => (eng.calls.length === 1 ? (eng.calls.push({ fen, opts: o }), Promise.resolve(null)) : orig(fen, o));
  expect(await analyseGame(eng, START, ['e2e4', 'e7e5'])).toBe(null);
});

test('A1 bad input: illegal move / invalid start FEN reject (never a partial result)', async () => {
  await expect(analyseGame(fakeEngine(), START, ['e2e5'])).rejects.toThrow();
  await expect(analyseGame(fakeEngine(), 'not a fen', [])).rejects.toThrow();
  await expect(analyseGame(fakeEngine(), START, ['zzzz'])).rejects.toThrow();
});

test('A1 engine errors propagate', async () => {
  const eng = { analyse: () => Promise.reject(new Error('boom')), stop() {} };
  await expect(analyseGame(eng, START, ['e2e4'])).rejects.toThrow('boom');
});

test('A1 + C2 end to end with a Black user: hand-scored fake engine reproduces the classification', async () => {
  const ucis = ['e2e4', 'e7e5', 'g1f3', 'b8c6'];
  const fens = fensOf(START, ucis);
  const cps = new Map(fens.map((f, i) => [f, [40, -40, 40, 250, 500][i]]));
  const eng = fakeEngine({ scoreOf: (fen) => ({ scoreCp: cps.get(fen) }) });
  const res = await analyseGame(eng, START, ucis);
  const cl = classifyGame(res.plies, 'b');
  expect(cl.map((m) => m.label)).toEqual([null, null, null, 'blunder']);
});

// ------------------------------------------------------------------ G5 sanitizePractice
const GOOD = {
  id: 'p1', startFen: '4k3/8/8/8/8/8/4PPP1/4K2R b - - 0 1', level: 3, color: 'w',
  sourceGameDate: '2026-12-01', mistakeSan: 'Qxb7', moves: ['e8d8', 'h1h8'], status: 'unfinished',
};

test('G5 PRACTICE_KEY', () => { expect(PRACTICE_KEY).toBe('practice.v1'); });

test('G5 sanitizePractice: valid entries kept as-is, status forced to unfinished', () => {
  const out = sanitizePractice([GOOD, { ...GOOD, id: 'p2', status: 'whatever', moves: [] }]);
  expect(out.length).toBe(2);
  expect(out[0]).toEqual(GOOD);
  expect(out[1].status).toBe('unfinished');
  expect(out[1].moves).toEqual([]);
});

test('G5 sanitizePractice: junk in -> empty list, never throws', () => {
  for (const raw of [null, undefined, 0, 1, 'x', {}, { a: 1 }, true, [], [null], [1, 'a', []], [{}]]) {
    expect(sanitizePractice(raw)).toEqual([]);
  }
});

test('G5 sanitizePractice: bad entries dropped, good neighbours kept', () => {
  const bad = [
    { ...GOOD, id: '' }, { ...GOOD, id: 5 }, { ...GOOD, id: undefined },
    { ...GOOD, startFen: 'nonsense' }, { ...GOOD, startFen: '8/8/8/8/8/8/8/8 w - - 0 1' }, // no kings
    { ...GOOD, startFen: 7 },
    { ...GOOD, color: 'x' }, { ...GOOD, color: 'white' },
    { ...GOOD, level: 'hard' }, { ...GOOD, level: NaN }, { ...GOOD, level: null },
    { ...GOOD, mistakeSan: 7 },
    { ...GOOD, moves: 'e8d8' }, { ...GOOD, moves: ['zz99'] }, { ...GOOD, moves: [3] },
    { ...GOOD, moves: ['e8d8', 'e8d8'] },           // second move illegal in the position
    { ...GOOD, moves: ['e1e5'] },                    // illegal (wrong side to move / no piece)
  ];
  const out = sanitizePractice([...bad, { ...GOOD, id: 'ok' }]);
  expect(out.map((p) => p.id)).toEqual(['ok']);
});

test('G5 sanitizePractice: old shape with missing optional fields is repaired or dropped safely', () => {
  // sourceGameDate missing -> '' ; mistakeSan missing -> ''; level out of range -> clamped 1..10; level string digit -> number
  const out = sanitizePractice([{ id: 'old', startFen: GOOD.startFen, level: 99, color: 'b', moves: [] }]);
  expect(out.length).toBe(1);
  expect(out[0]).toMatchObject({ id: 'old', level: 10, color: 'b', sourceGameDate: '', mistakeSan: '', moves: [], status: 'unfinished' });
  expect(Object.keys(out[0]).sort()).toEqual(['color', 'id', 'level', 'mistakeSan', 'moves', 'sourceGameDate', 'startFen', 'status']);
});

test('G5 sanitizePractice: completed entries are dropped, duplicate ids keep the first, extra fields stripped', () => {
  const out = sanitizePractice([{ ...GOOD, id: 'a', status: 'completed', evil: 1 }, { ...GOOD, id: 'b', evil: 1 }, { ...GOOD, id: 'b', mistakeSan: 'dup' }]);
  expect(out.map((p) => p.id)).toEqual(['b']);
  expect(out[0].evil).toBeUndefined();
  expect(out[0].mistakeSan).toBe('Qxb7');
});

test('G5 sanitizePractice: cap 5 keeps the FIRST five (list is newest first, oldest dropped)', () => {
  const six = Array.from({ length: 6 }, (_, i) => ({ ...GOOD, id: `n${i}` })); // n0 newest ... n5 oldest
  const out = sanitizePractice(six);
  expect(out.map((p) => p.id)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
  // junk entries do not count against the cap
  const mixed = [null, ...six.slice(0, 3), 'x', ...six.slice(3), {}];
  expect(sanitizePractice(mixed).map((p) => p.id)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
});

test('G5 sanitizePractice: does not mutate its input and returns fresh arrays', () => {
  const raw = [{ ...GOOD, moves: ['e8d8'] }];
  const copy = JSON.stringify(raw);
  const out = sanitizePractice(raw);
  out[0].moves.push('h1h8');
  expect(JSON.stringify(raw)).toBe(copy);
});
