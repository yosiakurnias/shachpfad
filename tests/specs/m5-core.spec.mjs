// M5 Task 1 — coach.js core: fact packet (K2), key moments (P1), prompt, answer validation (K3),
// Coach cache / daily cap / error handling (K4), fallback texts (K5), makeAsk adapter.
// Pure Node tests: no page, no network, no real model (fake engine, fake ask, fake storage).
import { test, expect } from '@playwright/test';
import { Chess } from '../../app/vendor/chess.js';
import {
  strategyFacts, strategyLines, asPlan, plainMoveOf, PLAN_VERSION, MAX_PART,
  factPacket, keyMoment, afterPlan, buildPrompt, validateAnswer, fallback, Coach, makeAsk, parseJsonText,
  DAILY_CAP, CACHE_MAX, CACHE_KEY, STORE_KEY, NOTICE_CAP, NOTICE_RATE, PLAN_SPACING,
} from '../../app/coach.js';

test.beforeEach(({}, testInfo) => { // eslint-disable-line no-empty-pattern
  test.skip(testInfo.project.name !== 'desktop', 'node-only tests run once');
});

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// Every FEN below was loaded with chess.js and passes checkFen() (see the builder report).
// HANG_W: after 1.e4 e5 2.Nc3 Nf6 3.Nb5 -- the e4 pawn lost its defender (Nf6 attacks it).   Black to move.
const B_NB5 = 'rnbqkb1r/pppp1ppp/5n2/4p3/4P3/2N5/PPPP1PPP/R1BQKBNR w KQkq - 2 3'; // before 3.Nb5
const A_NB5 = 'rnbqkb1r/pppp1ppp/5n2/1N2p3/4P3/8/PPPP1PPP/R1BQKBNR b KQkq - 3 3'; // after 3.Nb5
// after 1.e4 e5 2.Nf3 Nc6 : 3.Nd4?? exd4 / Nxd4 loses the knight (Qd1 is blocked by d2)
const B_ND4 = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
const A_ND4 = 'r1bqkbnr/pppp1ppp/2n5/4p3/3NP3/8/PPPP1PPP/RNBQKB1R b KQkq - 3 3';
// after 1.f3 e5 : 2.g4?? Qh4#
const B_G4 = 'rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2';
const A_G4 = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
// hanging pieces on both sides: Nd4 (attacked by e5) and Nd6 (attacked by Bb4), both undefended. White to move.
const BOTH_HANG = '4k3/8/3n4/4p3/1B1N4/8/8/4K3 w - - 0 1';
const ROOK_END = '4k3/8/8/8/8/8/4P3/4K2R w - - 0 1';
const FEW_QUEEN = '4k3/3n4/8/8/8/8/8/3QK3 w - - 0 1'; // one queen, non-pawn material 12
const MIDDLE = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 12';

const uci = (m) => `${m.from}${m.to}${m.promotion || ''}`;

/** Fake engine: `table[fen]` is a line object or a function(fen) -> line; records every call. */
function fakeEngine(table = {}) {
  const calls = [];
  return {
    calls,
    async analyse(fen, opts) {
      calls.push({ fen, ...opts });
      const t = typeof table === 'function' ? table(fen) : table[fen];
      if (t === undefined) throw new Error(`unexpected analyse(${fen})`);
      return t === null ? null : [t];
    },
  };
}

function history(startFen, ...sans) { // validates that every move is legal
  const c = new Chess(startFen || START);
  sans.forEach((s) => c.move(s));
  return sans;
}
const game = (sans, userColor = 'w', startFen) => ({ startFen, history: history(startFen, ...sans), userColor });

function memStore(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, load: (k, f) => (m.has(k) ? structuredClone(m.get(k)) : f), save: (k, v) => { m.set(k, structuredClone(v)); return true; } };
}

const GOOD = { text: 'Your knight is hanging, so defend it first.', highlights: [{ square: 'e4', tone: 'weak' }], arrows: [{ from: 'e2', to: 'e4' }] };
// M5b: a plan answer has two parts (text mirrors the big plan)
const PLAN_GOOD = { strategy: 'Castle, then bring your rooks to the centre.', tactics: 'Nothing urgent — follow the big plan.', highlights: [{ square: 'e4', tone: 'weak' }], arrows: [{ from: 'e2', to: 'e4' }] };
const PLAN_GOOD_V = { ...PLAN_GOOD, text: PLAN_GOOD.strategy };
const T0 = new Date(2026, 11, 3, 10, 0, 0).getTime(); // local 3 Dec 2026 10:00
const DAY = 24 * 3600 * 1000;

// ------------------------------------------------------------------ K2 fact packet
test('K2 packet: hanging pieces on both sides, material, phase, no move', async () => {
  const eng = fakeEngine({ [BOTH_HANG]: { move: 'd4e6', san: 'Ne6', scoreCp: 30, pv: ['d4e6', 'e8d7'] } });
  const p = await factPacket(eng, BOTH_HANG, { userColor: 'w', movetime: 123 });
  expect(p.hanging.w).toEqual([{ square: 'd4', piece: 'knight' }]);
  expect(p.hanging.b).toEqual([{ square: 'd6', piece: 'knight' }]);
  expect(p.material).toEqual({ w: 6, b: 4, diff: 2 }); // N+B vs N+p
  expect(p.phase).toBe('endgame'); // non-pawn material 9 <= 13
  expect(p.side).toBe('w');
  expect(p.userColor).toBe('w');
  expect(p.best).toEqual({ san: 'Ne6', uci: 'd4e6' });
  expect(p.pvSan).toEqual(['Ne6', 'Kd7']);
  expect(p.winAfter).toBe(53); // winPct(30 cp) = 52.76
  expect(p.move).toBeUndefined();
  expect(p.mate).toBeUndefined();
  // engine use: exactly one call, own tag, caller's movetime, one line
  expect(eng.calls).toHaveLength(1);
  expect(eng.calls[0]).toMatchObject({ tag: 'coach', movetime: 123, multipv: 1 });
});

test('K2 packet: phases opening / middlegame / endgame (no queens, or <= 13 points)', async () => {
  const line = (fen) => ({ move: new Chess(fen).moves({ verbose: true }).map(uci)[0], scoreCp: 0, pv: [] });
  const ph = async (fen) => (await factPacket(fakeEngine(line), fen, {})).phase;
  expect(await ph(START)).toBe('opening');
  expect(await ph(MIDDLE)).toBe('middlegame');
  expect(await ph(ROOK_END)).toBe('endgame'); // no queens
  expect(await ph(FEW_QUEEN)).toBe('endgame'); // a queen but only 12 points of pieces
});

test('K2 packet: PV is converted to SAN, cut at 6 plies, stops at an illegal move', async () => {
  const pv = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'f8c5', 'c2c3', 'g8f6'];
  let p = await factPacket(fakeEngine({ [START]: { move: 'e2e4', san: 'e4', scoreCp: 20, pv } }), START, {});
  expect(p.pvSan).toEqual(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5']);
  p = await factPacket(fakeEngine({ [START]: { move: 'e2e4', scoreCp: 20, pv: ['e2e4', 'e7e5', 'a1a8'] } }), START, {});
  expect(p.pvSan).toEqual(['e4', 'e5']);
  expect(p.best).toEqual({ san: 'e4', uci: 'e2e4' }); // san derived when the engine line has none
});

test('K2 packet: mate score is passed on; terminal positions never call the engine', async () => {
  const mateFen = new Chess(A_G4);
  expect(mateFen.isCheckmate()).toBe(false);
  const p = await factPacket(fakeEngine({ [A_G4]: { move: 'd8h4', san: 'Qh4#', mate: 1, pv: ['d8h4'] } }), A_G4, {});
  expect(p.mate).toBe(1);
  expect(p.winAfter).toBe(98); // mate counts as +1000 cp -> 97.5
  // fool's mate position (checkmated side to move): no engine call, mate 0
  const mated = new Chess(A_G4); mated.move('Qh4#');
  const eng = fakeEngine({});
  const q = await factPacket(eng, mated.fen(), {});
  expect(q.mate).toBe(0);
  expect(q.best).toBeNull();
  expect(eng.calls).toHaveLength(0);
});

test('K2 packet: invalid FEN rejects before the engine is used', async () => {
  const eng = fakeEngine({});
  await expect(factPacket(eng, 'not a fen', {})).rejects.toThrow(/Invalid position/);
  await expect(factPacket(eng, '4k3/8/8/8/8/8/4Q3/4K3 w - - 0 1', {})).rejects.toThrow(/Invalid position/); // black in check, white to move
  expect(eng.calls).toHaveLength(0);
});

test('K2 packet with a move: before/after win %, best move of the BEFORE position, opponent reply, newly hanging', async () => {
  const eng = fakeEngine({
    [B_NB5]: { move: 'f1c4', san: 'Bc4', scoreCp: 100, pv: ['f1c4', 'f6e4', 'c3e4'] }, // winPct(100) = 59.1
    [A_NB5]: { move: 'f6e4', san: 'Nxe4', scoreCp: 100, pv: ['f6e4', 'b5c7', 'd8c7'] }, // opponent +100 -> mover 40.9
  });
  const p = await factPacket(eng, A_NB5, { userColor: 'w', moveUci: 'c3b5', beforeFen: B_NB5 });
  expect(p.move).toEqual({ san: 'Nb5', uci: 'c3b5' });
  expect(p.fen).toBe(A_NB5);
  expect(p.winBefore).toBe(59);
  expect(p.winAfter).toBe(41);
  expect(p.best).toEqual({ san: 'Bc4', uci: 'f1c4' });
  expect(p.reply.san).toBe('Nxe4');
  expect(p.reply.pvSan).toEqual(['Nxe4', 'Nxc7+', 'Qxc7']);
  expect(p.hangingBefore.w).toEqual([]);
  expect(p.hanging.w).toEqual([{ square: 'e4', piece: 'pawn' }]);
  expect(eng.calls.map((c) => c.fen).sort()).toEqual([A_NB5, B_NB5].sort());
  expect(eng.calls.every((c) => c.tag === 'coach')).toBe(true);
  // a move without beforeFen is ignored (one analysis only)
  const eng2 = fakeEngine({ [A_NB5]: { move: 'f6e4', scoreCp: 0, pv: [] } });
  const q = await factPacket(eng2, A_NB5, { userColor: 'w', moveUci: 'c3b5' });
  expect(q.move).toBeUndefined();
  expect(eng2.calls).toHaveLength(1);
});

test('K2 packet: an illegal move rejects', async () => {
  const eng = fakeEngine({ [A_NB5]: { move: 'f6e4', scoreCp: 0, pv: [] } });
  await expect(factPacket(eng, A_NB5, { moveUci: 'a1a8', beforeFen: B_NB5 })).rejects.toThrow();
});

// ------------------------------------------------------------------ P1 key moments
test('P1 (a) opening end: third developed minor piece, or ply 16', () => {
  // 1.e4 e5 2.Nf3 Nc6 3.Bc4 Nf6 : two white minors developed -> nothing; 4.Nc3 : third -> opening-end at ply 7
  const dev = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Nc3'];
  expect(keyMoment({}, game(dev.slice(0, 6)))).toBeNull();
  const m = keyMoment({}, game(dev));
  expect(m.trigger).toBe('opening-end');
  expect(m.why).toMatch(/opening is over/i);
  // the OPPONENT's development does not count for the user: black user after the same moves has Nf6, Nc6 only
  expect(keyMoment({}, game(dev, 'b'))).toBeNull();
  // ply 16 without any development (pawn moves only)
  const pawns = ['a3', 'a6', 'b3', 'b6', 'c3', 'c6', 'd3', 'd6', 'e3', 'e6', 'f3', 'f6', 'g3', 'g6', 'h3', 'h6'];
  expect(keyMoment({}, game(pawns.slice(0, 15)))).toBeNull();
  expect(keyMoment({}, game(pawns)).trigger).toBe('opening-end');
});

test('P1 (a) fires once: not again after it was made part of the state', () => {
  const g = game(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Nc3']);
  const m = keyMoment({}, g);
  const st = afterPlan({}, g, m);
  expect(st.lastPlanPly).toBe(7);
  expect(st.done).toContain('opening-end');
  const g2 = game(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Nc3', 'Bb4', 'O-O', 'O-O', 'd3', 'd6', 'Bg5', 'h6', 'Bh4', 'g5']); // ply 16 (9 plies after the plan), nothing new
  expect(keyMoment(st, g2)).toBeNull();
});

test('P1 (b) queen trade: both queens gone since the last plan; (c) material jump comes first at ply 7', () => {
  const trade = ['d4', 'e5', 'dxe5', 'd6', 'exd6', 'Qxd6', 'Qxd6', 'Bxd6'];
  // ply 7: black queen just captured (+10 for white) -> material, not a trade yet
  const m7 = keyMoment({}, game(trade.slice(0, 7)));
  expect(m7.trigger).toBe('material');
  expect(m7.why).toMatch(/up 10 points/);
  // ply 8: Bxd6 -> queens off; material back to +1 vs start
  const m8 = keyMoment({}, game(trade));
  expect(m8.trigger).toBe('queen-trade');
  expect(m8.why).toMatch(/queens/i);
  // a plan was shown at ply 7 (state from afterPlan): ply 8 is inside the 8-ply spacing -> null
  const st = afterPlan({}, game(trade.slice(0, 7)), m7);
  expect(st.lastPlanPly).toBe(7);
  expect(keyMoment(st, game(trade))).toBeNull();
});

test('P1 (c) material: user down 8 points (relative to the last plan)', () => {
  const g = game(['e4', 'e5', 'Qh5', 'Nc6', 'Qxe5+', 'Nxe5']); // white wins a pawn, loses the queen: -8
  const m = keyMoment({}, g);
  expect(m.trigger).toBe('material');
  expect(m.why).toMatch(/down 8 points/);
  // from black's view the same game is +8
  expect(keyMoment({}, { ...g, userColor: 'b' }).why).toMatch(/up 8 points/);
  // after a plan at ply 6 the baseline moves: nothing new at ply 14+ without further change
  const st = afterPlan({}, g, m);
  expect(st.lastPlanDiff).toBe(-8);
});

test('P1 (d) endgame: material <= 13 with a queen on the board, and no queens at the start position', () => {
  const m = keyMoment({}, game(['Qd4'], 'w', FEW_QUEEN));
  expect(m.trigger).toBe('endgame');
  expect(m.why).toMatch(/endgame/);
  const r = keyMoment({}, game(['Rh2'], 'w', ROOK_END));
  expect(r.trigger).toBe('endgame');
  expect(r.why).toBe('The queens are off — this is an endgame now.');
  expect(keyMoment({ done: ['endgame'] }, game(['Rh2'], 'w', ROOK_END))).toBeNull();
  expect(afterPlan({}, game(['Rh2'], 'w', ROOK_END), r).done).toContain('endgame');
});

test('P1 (b) a queen trade that also makes an endgame is one plan: afterPlan marks the endgame as done', () => {
  const trade = game(['d4', 'e5', 'dxe5', 'd6', 'exd6', 'Qxd6', 'Qxd6', 'Bxd6']);
  const m = keyMoment({}, trade);
  expect(m.trigger).toBe('queen-trade');
  const st = afterPlan({}, trade, m);
  expect(st.done).toContain('endgame'); // no queens = endgame (d); do not plan twice for the same event
});

test('P1 (e) king cover: a pawn in front of the castled king moves (white user, kingside)', () => {
  const castled = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'O-O', 'Nf6'];
  expect(keyMoment({}, game(castled))).toBeNull(); // 2 minors developed, cover intact, material level
  const m = keyMoment({}, game([...castled, 'h3']));
  expect(m.trigger).toBe('king-cover');
  expect(m.why).toMatch(/pawn in front of your king/i);
  // a pawn pushed BEFORE castling does not count (cover is measured at the castling move)
  const early = ['h3', 'e5', 'Nf3', 'Nc6', 'e3', 'Bc5', 'Be2', 'Nf6', 'O-O'];
  expect(keyMoment({ done: ['opening-end'] }, game(early))).toBeNull();
  // the opponent's pawn moves do not count
  expect(keyMoment({ done: ['opening-end'] }, game([...castled, 'h3', 'h6', 'a3', 'a6'], 'b'))).toBeNull();
});

test('P1 (e) king cover for a black user castling kingside; done flag stops repeats', () => {
  const base = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'd3', 'Be7', 'Nc3', 'O-O'];
  const g11 = game([...base, 'a3']);
  expect(keyMoment({ done: ['opening-end'] }, g11)).toBeNull();
  const g12 = game([...base, 'a3', 'h6'], 'b');
  const m = keyMoment({ done: ['opening-end'] }, g12);
  expect(m.trigger).toBe('king-cover');
  expect(keyMoment({ done: ['opening-end', 'king-cover'] }, g12)).toBeNull();
});

test('P1 spacing is exactly PLAN_SPACING plies', () => {
  expect(PLAN_SPACING).toBe(8);
  const g = game(['e4', 'e5', 'Qh5', 'Nc6', 'Qxe5+', 'Nxe5']); // ply 6
  expect(keyMoment({ lastPlanPly: -2 }, g).trigger).toBe('material'); // 8 plies since
  expect(keyMoment({ lastPlanPly: -1 }, g)).toBeNull(); // 7 plies since
});

test('P1 pending trigger fires as soon as the spacing allows (not lost)', () => {
  const g = game(['e4', 'e5', 'Qh5', 'Nc6', 'Qxe5+', 'Nxe5']);
  // last plan at ply 0 with baseline diff 0; at ply 6 blocked, at ply 8 the material gap still exists
  const longer = game(['e4', 'e5', 'Qh5', 'Nc6', 'Qxe5+', 'Nxe5', 'd3', 'd6']);
  expect(keyMoment({ lastPlanPly: 0, lastPlanDiff: 0 }, g)).toBeNull();
  expect(keyMoment({ lastPlanPly: 0, lastPlanDiff: 0 }, longer).trigger).toBe('material');
});

test('P1 bad input: unplayable history -> null, never throws', () => {
  expect(keyMoment({}, { history: ['e4', 'Qh9'], userColor: 'w' })).toBeNull();
  expect(keyMoment({}, null)).toBeNull();
  expect(keyMoment(undefined, { history: [], userColor: 'w' })).toBeNull();
  expect(keyMoment({}, { history: [], userColor: 'w', startFen: 'garbage' })).toBeNull();
});

// ------------------------------------------------------------------ prompt
test('K2 prompt: instructions, facts, JSON format; beginner level; only-the-facts rule', () => {
  const packet = {
    fen: A_NB5, side: 'b', userColor: 'w', move: { san: 'Nb5', uci: 'c3b5' }, winBefore: 59, winAfter: 41,
    best: { san: 'Bc4', uci: 'f1c4' }, pvSan: ['Bc4', 'Nxe4'], reply: { san: 'Nxe4', uci: 'f6e4', pvSan: ['Nxe4', 'Nxc7+'], pvUci: ['f6e4', 'b5c7'] },
    material: { w: 39, b: 39, diff: 0 }, hanging: { w: [{ square: 'e4', piece: 'pawn' }], b: [] }, phase: 'opening',
  };
  const s = buildPrompt('why-move', packet, { plan: 'Your plan: develop and castle.' });
  expect(s).toContain(A_NB5);
  expect(s).toContain('Move in question: Nb5');
  expect(s).toContain('from 59% to 41%');
  expect(s).toContain("Engine's best move before it: Bc4");
  expect(s).toContain("Opponent's best reply after it: Nxe4");
  expect(s).toContain('pawn on e4');
  expect(s).toContain('Your plan: develop and castle.');
  expect(s).toMatch(/beginner/i);
  expect(s).toMatch(/600-900/);
  expect(s).toMatch(/ONLY the facts/);
  expect(s).toMatch(/Never invent/);
  expect(s).toContain('"highlights"');
  expect(s).toContain('"arrows"');
  expect(s).toMatch(/at most 320 characters/);
  expect(s).toMatch(/plain words first/); // S4: no bare notation
  expect(s).toMatch(/JSON/);
});

test('K2 prompt: plan asks for "Your plan:" and the trigger; puzzle carries themes and solution', () => {
  const p = { fen: START, side: 'w', userColor: 'w', best: { san: 'e4', uci: 'e2e4' }, pvSan: ['e4', 'e5'], winAfter: 52, material: { w: 39, b: 39, diff: 0 }, hanging: { w: [], b: [] }, phase: 'opening' };
  const plan = buildPrompt('plan', p, { why: 'The queens are off — this is an endgame now.' });
  expect(plan).toContain('Give the player a PLAN in two parts');
  expect(plan).toContain('"strategy"');
  expect(plan).toContain('"tactics"');
  expect(plan).toContain('Why the plan is asked now: The queens are off');
  expect(plan).toContain('Nothing urgent — follow the big plan.'); // the wording for a quiet position
  expect(plan).not.toContain('Move in question');
  const pz = buildPrompt('why-puzzle', p, { themes: ['fork', 'short'], solutionSan: ['Nxe5', 'Qxe5'] });
  expect(pz).toContain('Puzzle themes: fork, short.');
  expect(pz).toContain('Solution (SAN): Nxe5, Qxe5.');
  expect(() => buildPrompt('nope', p)).toThrow();
});

test('K2 prompt: a mate fact names who mates', () => {
  const p = { fen: A_G4, side: 'b', userColor: 'w', best: null, pvSan: [], mate: 2, material: { w: 39, b: 39, diff: 0 }, hanging: { w: [], b: [] }, phase: 'opening' };
  expect(buildPrompt('plan', p)).toContain('Black has a forced checkmate in 2.');
  expect(buildPrompt('plan', { ...p, mate: -2 })).toContain('White has a forced checkmate in 2.');
});

// ------------------------------------------------------------------ K3 validation
test('K3 validate: good answer passes unchanged', () => {
  expect(validateAnswer(GOOD, START)).toEqual(GOOD);
});

test('K3 validate: bad squares, bad tones and arrows from empty squares are dropped (Review Focus 1)', () => {
  const r = validateAnswer({
    text: 'Fine.',
    highlights: [{ square: 'z9', tone: 'key' }, { square: 'e44', tone: 'key' }, { square: 'E4', tone: 'key' }, { square: 'e4', tone: 'loud' }, { square: 'd5', tone: 'target' }, { square: 5, tone: 'key' }, null, 'e4'],
    arrows: [{ from: 'e5', to: 'e4' }, { from: 'e2', to: 'e2' }, { from: 'e2', to: 'i4' }, { from: 'g1', to: 'f3' }, { from: 'a9', to: 'a1' }, {}],
  }, START);
  expect(r.highlights).toEqual([{ square: 'd5', tone: 'target' }]);
  expect(r.arrows).toEqual([{ from: 'g1', to: 'f3' }]); // e5 is empty in START
});

test('K3 validate: arrow from an empty square is allowed only via allowFrom (PV pieces)', () => {
  const j = { text: 'x', arrows: [{ from: 'g1', to: 'f3' }] };
  const afterNf3 = new Chess(START); afterNf3.move('Nf3');
  expect(validateAnswer(j, afterNf3.fen()).arrows).toEqual([]);
  expect(validateAnswer(j, afterNf3.fen(), { allowFrom: ['g1'] }).arrows).toEqual([{ from: 'g1', to: 'f3' }]);
});

test('K3 validate: at most 3 highlights and 2 arrows; duplicates removed', () => {
  const r = validateAnswer({
    text: 'Fine.',
    highlights: ['a1', 'a1', 'b2', 'c3', 'd4', 'e5'].map((square) => ({ square, tone: 'key' })),
    arrows: [{ from: 'e2', to: 'e4' }, { from: 'e2', to: 'e4' }, { from: 'd2', to: 'd4' }, { from: 'g1', to: 'f3' }],
  }, START);
  expect(r.highlights.map((h) => h.square)).toEqual(['a1', 'b2', 'c3']);
  expect(r.arrows).toEqual([{ from: 'e2', to: 'e4' }, { from: 'd2', to: 'd4' }]);
});

test('K3 validate: text rules - required, trimmed, <= 320 characters (cut at a sentence end)', () => {
  expect(validateAnswer({ text: '' }, START)).toBeNull();
  expect(validateAnswer({ text: '   ' }, START)).toBeNull();
  expect(validateAnswer({ text: 42 }, START)).toBeNull();
  expect(validateAnswer({ highlights: [] }, START)).toBeNull();
  expect(validateAnswer({ text: '  two   spaces  ' }, START).text).toBe('two spaces');
  const sentence = 'Develop your knights and bishops first. ';
  const long = sentence.repeat(20); // 800 chars
  const r = validateAnswer({ text: long }, START);
  expect(r.text.length).toBeLessThanOrEqual(320);
  expect(r.text.endsWith('first.')).toBe(true);
  const noStops = validateAnswer({ text: 'word '.repeat(100) }, START);
  expect(noStops.text.length).toBeLessThanOrEqual(320);
  expect(noStops.text.endsWith('…')).toBe(true);
  expect(validateAnswer({ text: 'a'.repeat(320) }, START).text).toHaveLength(320);
});

test('K3 validate: non-JSON values and arrays are rejected; missing lists are fine', () => {
  for (const bad of [null, undefined, 'text', 12, true, [], [GOOD]]) expect(validateAnswer(bad, START)).toBeNull();
  expect(validateAnswer({ text: 'Only text.' }, START)).toEqual({ text: 'Only text.', highlights: [], arrows: [] });
  expect(validateAnswer({ text: 'x', highlights: 'e4', arrows: { from: 'e2' } }, START)).toEqual({ text: 'x', highlights: [], arrows: [] });
  expect(validateAnswer(GOOD, 'broken fen')).toBeNull();
});

test('K3 parseJsonText: plain, fenced and surrounded JSON; otherwise invalid_json', () => {
  expect(parseJsonText('{"text":"a"}')).toEqual({ text: 'a' });
  expect(parseJsonText('```json\n{"text":"a"}\n```')).toEqual({ text: 'a' });
  expect(parseJsonText('Sure! {"text":"a"} Hope that helps')).toEqual({ text: 'a' });
  expect(() => parseJsonText('no json here')).toThrow();
  try { parseJsonText('nope'); } catch (e) { expect(e.code).toBe('invalid_json'); }
});

// ------------------------------------------------------------------ K4 Coach
const PACKET = { fen: START, side: 'w', userColor: 'w', best: { san: 'e4', uci: 'e2e4' }, pvSan: ['e4'], winAfter: 52, material: { w: 39, b: 39, diff: 0 }, hanging: { w: [], b: [] }, phase: 'opening' };
const packetFor = (fen) => ({ ...PACKET, fen });

function makeCoach(ask, { storage = memStore(), t = { now: T0 } } = {}) {
  const coach = new Coach({ ask, storage, now: () => t.now });
  return { coach, storage, t };
}

test('K4 request: Claude answer is validated, returned, and the prompt carries the facts', async () => {
  const prompts = [];
  const { coach } = makeCoach(async (prompt) => { prompts.push(prompt); return PLAN_GOOD; });
  const r = await coach.request('plan', PACKET);
  expect(r).toEqual({ ...PLAN_GOOD_V, fallback: false });
  expect(r.reason).toBeUndefined();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(START);
  expect(coach.callsToday()).toBe(1);
});

test('K4 cache: same (kind, FEN, move) never costs twice; a different kind, FEN or move does', async () => {
  let n = 0;
  const { coach } = makeCoach(async () => { n += 1; return PLAN_GOOD; });
  const a = await coach.request('plan', PACKET);
  const b = await coach.request('plan', PACKET);
  expect(n).toBe(1);
  expect(b).toEqual(a);
  expect(coach.callsToday()).toBe(1);
  await coach.request('why-move', PACKET); // other kind
  await coach.request('plan', packetFor(A_NB5)); // other FEN
  await coach.request('plan', { ...PACKET, move: { san: 'e4', uci: 'e2e4' } }); // other move
  expect(n).toBe(4);
  // the cache survives a restart (same storage), a fallback is never cached
  const c2 = new Coach({ ask: async () => { n += 1; return PLAN_GOOD; }, storage: coach.storage, now: () => T0 });
  await c2.request('plan', PACKET);
  expect(n).toBe(4);
});

test('K4 cache hit works even without Claude (storage only) and does not count', async () => {
  const st = memStore();
  const first = new Coach({ ask: async () => PLAN_GOOD, storage: st, now: () => T0 });
  await first.request('plan', PACKET);
  const none = new Coach({ ask: null, storage: st, now: () => T0 });
  const r = await none.request('plan', PACKET);
  expect(r.fallback).toBe(false);
  expect(none.callsToday()).toBe(1);
});

test('K3/K4 a cache hit is re-validated: invented visuals from storage are dropped before they are returned', async () => {
  const bad = {
    text: 'Cached plan.',
    highlights: [{ square: 'z9', tone: 'key' }, { square: 'e4', tone: 'loud' }, { square: 'd4', tone: 'target' }],
    arrows: [{ from: 'e5', to: 'e4' }, { from: 'g1', to: 'f3' }, { from: 'a9', to: 'a1' }],
  };
  let n = 0;
  const st = memStore({ [CACHE_KEY]: [[Coach.cacheKey('plan', PACKET), bad]] });
  const coach = new Coach({ ask: async () => { n += 1; return GOOD; }, storage: st, now: () => T0 });
  const r = await coach.request('plan', PACKET);
  expect(n).toBe(0); // still a hit
  // an old single-text plan under the current key still renders: its text is the big plan
  expect(r).toEqual({ text: 'Cached plan.', strategy: 'Cached plan.', tactics: '', highlights: [{ square: 'd4', tone: 'target' }], arrows: [{ from: 'g1', to: 'f3' }], fallback: false });
  expect(coach.callsToday()).toBe(0);
});

test('K3/K4 a cache entry without usable text is a miss: it is removed and ask is called', async () => {
  let n = 0;
  const key = Coach.cacheKey('plan', PACKET);
  const other = Coach.cacheKey('plan', packetFor(A_NB5));
  const st = memStore({ [CACHE_KEY]: [[key, { text: '   ', highlights: [{ square: 'e4', tone: 'key' }] }], [other, GOOD]] });
  const coach = new Coach({ ask: async () => { n += 1; return PLAN_GOOD; }, storage: st, now: () => T0 });
  const r = await coach.request('plan', PACKET);
  expect(n).toBe(1);
  expect(r).toEqual({ ...PLAN_GOOD_V, fallback: false });
  const list = st.m.get(CACHE_KEY);
  expect(list.map((e) => e[0]).sort()).toEqual([key, other].sort());
  expect(list.find((e) => e[0] === key)[1].strategy).toBe(PLAN_GOOD.strategy); // the bad entry was replaced by the fresh answer
  // and when Claude is not available the bad entry is still gone and the caller gets a fallback
  const st2 = memStore({ [CACHE_KEY]: [[key, { text: '', arrows: [] }], [other, GOOD]] });
  const none = new Coach({ ask: null, storage: st2, now: () => T0 });
  const f = await none.request('plan', PACKET);
  expect(f.fallback).toBe(true);
  expect(st2.m.get(CACHE_KEY).map((e) => e[0])).toEqual([other]);
});

test('K4 cache LRU: oldest untouched entry is evicted, a touched one survives', async () => {
  const st = memStore();
  const seed = [];
  const keyOf = (i) => Coach.cacheKey('plan', { ...PACKET, move: { san: 'm', uci: `m${i}` } });
  const mk = (i) => [keyOf(i), { text: `t${i}`, highlights: [], arrows: [] }];
  for (let i = 0; i < CACHE_MAX; i += 1) seed.push(mk(i));
  st.save(CACHE_KEY, seed);
  let n = 0;
  const coach = new Coach({ ask: async () => { n += 1; return GOOD; }, storage: st, now: () => T0 });
  const pk = (i) => ({ ...PACKET, move: { san: 'm', uci: `m${i}` } });
  expect((await coach.request('plan', pk(0))).text).toBe('t0'); // touch the oldest -> now the newest
  expect(n).toBe(0);
  await coach.request('plan', pk(1000)); // new entry, evicts the oldest untouched (m1)
  const keys = st.load(CACHE_KEY, []).map((e) => e[0]);
  expect(keys).toHaveLength(CACHE_MAX);
  expect(keys).toContain(keyOf(0));
  expect(keys).not.toContain(keyOf(1));
  expect(keys[keys.length - 1]).toBe(keyOf(1000));
  expect(n).toBe(1);
  await coach.request('plan', pk(1)); // evicted -> asks again
  expect(n).toBe(2);
});

test('K4 daily cap of 60: the 61st call is a fallback with the notice, ask is not called', async () => {
  let n = 0;
  const { coach, t } = makeCoach(async () => { n += 1; return GOOD; });
  for (let i = 0; i < DAILY_CAP; i += 1) await coach.request('plan', { ...PACKET, move: { san: 'm', uci: `m${i}` } });
  expect(n).toBe(60);
  expect(coach.callsToday()).toBe(60);
  const r = await coach.request('plan', { ...PACKET, move: { san: 'm', uci: 'm99' } });
  expect(n).toBe(60);
  expect(r).toMatchObject({ fallback: true, reason: 'cap', notice: NOTICE_CAP });
  expect(NOTICE_CAP).toBe('Daily coach limit reached');
  expect(r.text.length).toBeGreaterThan(0);
  // a cached answer is still served at the cap
  expect((await coach.request('plan', { ...PACKET, move: { san: 'm', uci: 'm0' } })).fallback).toBe(false);
  // next local day: counter resets
  t.now += DAY;
  expect(coach.callsToday()).toBe(0);
  const again = await coach.request('plan', { ...PACKET, move: { san: 'm', uci: 'm99' } });
  expect(again.fallback).toBe(false);
  expect(n).toBe(61);
});

test('K4 daily counter persists in storage and resets by LOCAL date', async () => {
  const st = memStore();
  const t = { now: new Date(2026, 11, 3, 23, 59, 0).getTime() };
  const c1 = new Coach({ ask: async () => GOOD, storage: st, now: () => t.now });
  await c1.request('plan', PACKET);
  expect(new Coach({ ask: null, storage: st, now: () => t.now }).callsToday()).toBe(1);
  t.now += 2 * 60 * 1000; // 00:01 on 4 Dec
  expect(new Coach({ ask: null, storage: st, now: () => t.now }).callsToday()).toBe(0);
  expect(st.m.get(STORE_KEY)).toEqual({ day: '2026-12-03', calls: 1 });
  // corrupt storage is treated as empty
  st.m.set(STORE_KEY, 'garbage');
  expect(new Coach({ ask: null, storage: st, now: () => t.now }).callsToday()).toBe(0);
});

test('K4 rate_limited: fallback + notice, no latch (next request asks again)', async () => {
  let n = 0;
  const { coach } = makeCoach(async () => {
    n += 1;
    if (n === 1) throw Object.assign(new Error('slow down'), { code: 'rate_limited' });
    return GOOD;
  });
  const r = await coach.request('plan', PACKET);
  expect(r).toMatchObject({ fallback: true, reason: 'rate', notice: NOTICE_RATE });
  expect(NOTICE_RATE).toBe('Coach is resting — try later');
  expect(r.text.length).toBeGreaterThan(0);
  expect((await coach.request('plan', PACKET)).fallback).toBe(false);
  expect(n).toBe(2);
});

test('K4 not_granted latches for the visit: no second ask, even for other positions', async () => {
  let n = 0;
  const { coach } = makeCoach(async () => { n += 1; throw Object.assign(new Error('no'), { code: 'not_granted' }); });
  const r = await coach.request('plan', PACKET);
  expect(r).toMatchObject({ fallback: true, reason: 'denied' });
  const r2 = await coach.request('why-move', packetFor(A_NB5));
  expect(r2).toMatchObject({ fallback: true, reason: 'denied' });
  expect(n).toBe(1);
  // a new Coach (= a new visit) asks again
  const fresh = new Coach({ ask: async () => GOOD, storage: memStore(), now: () => T0 });
  expect((await fresh.request('plan', PACKET)).fallback).toBe(false);
  // other "hide the feature" codes latch too
  for (const code of ['sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed']) {
    let k = 0;
    const { coach: c } = makeCoach(async () => { k += 1; throw Object.assign(new Error(code), { code }); });
    await c.request('plan', PACKET); await c.request('plan', PACKET);
    expect(k, code).toBe(1);
  }
});

test('K4 no Claude (ask null) -> fallback with reason no-claude, nothing counted', async () => {
  const { coach } = makeCoach(null);
  const r = await coach.request('plan', PACKET);
  expect(r).toMatchObject({ fallback: true, reason: 'no-claude' });
  expect(coach.callsToday()).toBe(0);
  coach.setAsk(async () => GOOD);
  expect((await coach.request('plan', PACKET)).fallback).toBe(false);
});

test('K3/K4 unusable answers (non-JSON string, null, wrong shape, throw) -> fallback bad-answer, never cached, never thrown', async () => {
  for (const answer of ['I think you should castle.', null, [], { text: '' }, 42]) {
    const { coach, storage } = makeCoach(async () => answer);
    const r = await coach.request('plan', PACKET);
    expect(r, JSON.stringify(answer)).toMatchObject({ fallback: true, reason: 'bad-answer' });
    expect(r.text.length).toBeGreaterThan(0);
    expect(storage.load(CACHE_KEY, [])).toEqual([]);
  }
  const boom = makeCoach(async () => { throw Object.assign(new Error('x'), { code: 'upstream_error' }); });
  expect(await boom.coach.request('plan', PACKET)).toMatchObject({ fallback: true, reason: 'bad-answer' });
  const inv = makeCoach(async () => { throw Object.assign(new Error('x'), { code: 'invalid_json', text: 'blah' }); });
  expect(await inv.coach.request('plan', PACKET)).toMatchObject({ fallback: true, reason: 'bad-answer' });
  const plain = makeCoach(async () => { throw new Error('network'); });
  expect(await plain.coach.request('plan', PACKET)).toMatchObject({ fallback: true, reason: 'bad-answer' });
});

test('K3/K4 a JSON string answer (fenced) is parsed; invented visuals never reach the caller (Review Focus 1)', async () => {
  const wild = { text: 'Attack!', highlights: [{ square: 'k9', tone: 'key' }, { square: 'e4', tone: 'target' }], arrows: [{ from: 'e5', to: 'e4' }, { from: 'e2', to: 'e4' }] };
  const { coach } = makeCoach(async () => `\`\`\`json\n${JSON.stringify(wild)}\n\`\`\``);
  const r = await coach.request('plan', PACKET);
  expect(r.fallback).toBe(false);
  expect(r.highlights).toEqual([{ square: 'e4', tone: 'target' }]);
  expect(r.arrows).toEqual([{ from: 'e2', to: 'e4' }]); // e5 is empty in START
});

test('K3/K4 arrows may start on a PV piece that is not on the board in the shown FEN', async () => {
  const p = { ...packetFor(A_NB5), move: { san: 'Nb5', uci: 'c3b5' }, best: { san: 'Bc4', uci: 'f1c4' }, pvUci: ['f1c4'], side: 'b' };
  const { coach } = makeCoach(async () => ({ text: 'Bc4 was better.', arrows: [{ from: 'f1', to: 'c4' }, { from: 'c3', to: 'b5' }, { from: 'a4', to: 'a5' }] }));
  const r = await coach.request('why-move', p);
  expect(r.arrows).toEqual([{ from: 'f1', to: 'c4' }, { from: 'c3', to: 'b5' }]); // f1 (best), c3 (the move); a4 is empty and unknown
});

test('K4 abort: an aborted request rejects with AbortError and caches nothing', async () => {
  const ctl = new AbortController();
  const { coach, storage } = makeCoach((prompt, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'cancelled' })));
  }));
  const pending = coach.request('plan', PACKET, { signal: ctl.signal });
  ctl.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(storage.load(CACHE_KEY, [])).toEqual([]);
  const pre = new AbortController(); pre.abort();
  await expect(coach.request('plan', PACKET, { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' });
  // a late answer after abort is dropped even if the ask ignores the signal
  const ctl2 = new AbortController();
  const slow = makeCoach(() => new Promise((resolve) => setTimeout(() => resolve(GOOD), 20)));
  const p2 = slow.coach.request('plan', PACKET, { signal: ctl2.signal });
  ctl2.abort();
  await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
});

test('K4 a plan request passes extra (why / trigger) to the prompt and the fallback', async () => {
  const seen = [];
  const { coach } = makeCoach(async (prompt) => { seen.push(prompt); throw Object.assign(new Error('x'), { code: 'rate_limited' }); });
  const r = await coach.request('plan', { ...PACKET, phase: 'middlegame' }, { extra: { why: 'A pawn moved.', trigger: 'king-cover' } });
  expect(seen[0]).toContain('Why the plan is asked now: A pawn moved.');
  expect(r.strategy).toMatch(/Keep your king safe/);
  expect(r.text).toBe(r.strategy);
});

test('K4 request count is ask-calls only: cache hits and fallbacks are free', async () => {
  const { coach } = makeCoach(null);
  for (let i = 0; i < 5; i += 1) await coach.request('plan', PACKET);
  expect(coach.callsToday()).toBe(0);
});

// ------------------------------------------------------------------ K5 fallback
test('K5 fallback: hanging pawn after a move (Nb5 leaves e4 undefended: Black can play Nxe4)', async () => {
  const eng = fakeEngine({
    [B_NB5]: { move: 'f1c4', san: 'Bc4', scoreCp: 20, pv: ['f1c4'] },
    [A_NB5]: { move: 'f6e4', san: 'Nxe4', scoreCp: 20, pv: ['f6e4', 'b5c7'] },
  });
  const p = await factPacket(eng, A_NB5, { userColor: 'w', moveUci: 'c3b5', beforeFen: B_NB5 });
  const f = fallback('why-move', p);
  expect(f.fallback).toBe(true);
  expect(f.text).toBe('Moving your knight from c3 to b5 (Nb5) leaves your pawn on e4 undefended: Black can take the pawn on e4 with their knight (Nxe4).');
  expect(f.highlights).toEqual([{ square: 'e4', tone: 'weak' }]);
  expect(f.arrows).toEqual([{ from: 'f6', to: 'e4' }]);
  // and the same text arrives through Coach.request when there is no Claude
  const r = await new Coach({ ask: null, storage: memStore(), now: () => T0 }).request('why-move', p);
  expect(r).toMatchObject({ text: f.text, fallback: true, reason: 'no-claude' });
});

test('K5 fallback: mate threat (After this, Black has mate in 1/2)', async () => {
  const eng = fakeEngine({
    [B_G4]: { move: 'e1e2', san: 'Ke2', scoreCp: 0, pv: [] },
    [A_G4]: { move: 'd8h4', san: 'Qh4#', mate: 1, pv: ['d8h4'] },
  });
  const p = await factPacket(eng, A_G4, { userColor: 'w', moveUci: 'g2g4', beforeFen: B_G4 });
  expect(p.mate).toBe(1);
  expect(fallback('why-move', p).text).toBe('After this, Black has mate in 1. It starts with: Black can move their queen from d8 to h4, checkmate (Qh4#).');
  // mate in 2 wording as in the spec (engine line starts with a check)
  const p2 = { ...p, mate: 2, reply: { san: 'Qh4+', uci: 'd8h4', pvSan: ['Qh4+', 'Kd1'], pvUci: ['d8h4', 'e1d1'] } };
  expect(fallback('why-move', p2).text).toBe('After this, Black has mate in 2. It starts with: Black can move their queen from d8 to h4, checkmate (Qh4#).'); // (the toy position is mated at once)
  expect(fallback('why-move', p2).arrows).toEqual([{ from: 'd8', to: 'h4' }]);
});

test('K5 fallback: lost knight that cannot be won back', async () => {
  const eng = fakeEngine({
    [B_ND4]: { move: 'f1c4', san: 'Bc4', scoreCp: 20, pv: ['f1c4'] },
    [A_ND4]: { move: 'c6d4', san: 'Nxd4', scoreCp: 300, pv: ['c6d4', 'c2c3'] },
  });
  const p = await factPacket(eng, A_ND4, { userColor: 'w', moveUci: 'f3d4', beforeFen: B_ND4 });
  const f = fallback('why-move', p);
  expect(f.text).toBe('This loses a knight: Black can take the knight on d4 with their knight (Nxd4), and you cannot win it back.');
  expect(f.highlights).toEqual([{ square: 'd4', tone: 'weak' }]);
});

test('K5 fallback: a knight that CAN be recaptured is not called lost', async () => {
  // reply Nxd4 then white recaptures: use a position where Qd1 sees d4 (d-pawn gone)
  const before = 'r1bqkbnr/ppp2ppp/2n5/3pp3/4P3/5N2/PPP2PPP/RNBQKB1R w KQkq - 0 4';
  const after = new Chess(before); after.move('Nd4');
  const eng = fakeEngine({
    [before]: { move: 'f1c4', san: 'Bc4', scoreCp: 20, pv: ['f1c4'] },
    [after.fen()]: { move: 'c6d4', san: 'Nxd4', scoreCp: 0, pv: ['c6d4', 'd1d4'] }, // Qxd4 wins it back
  });
  const p = await factPacket(eng, after.fen(), { userColor: 'w', moveUci: 'f3d4', beforeFen: before });
  expect(fallback('why-move', p).text).not.toMatch(/loses a knight/);
});

test('K5 fallback: best move / small slip / big drop wordings', async () => {
  const base = await factPacket(fakeEngine({
    [B_NB5]: { move: 'c3b5', san: 'Nb5', scoreCp: 20, pv: ['c3b5'] },
    [A_NB5]: { move: 'a7a6', san: 'a6', scoreCp: -20, pv: ['a7a6'] },
  }), A_NB5, { userColor: 'w', moveUci: 'c3b5', beforeFen: B_NB5 });
  expect(base.best.uci).toBe(base.move.uci);
  expect(fallback('why-move', { ...base, hanging: { w: [], b: [] } }).text).toBe("Moving your knight from c3 to b5 (Nb5) is the engine's top choice here. Good move.");
  const slip = { ...base, hanging: { w: [], b: [] }, best: { san: 'Bc4', uci: 'f1c4' }, winBefore: 55, winAfter: 52, reply: { san: 'a6', uci: 'a7a6', pvSan: ['a6'], pvUci: ['a7a6'] } };
  expect(fallback('why-move', slip).text).toBe('Moving your knight from c3 to b5 (Nb5) is fine. The engine slightly prefers moving your bishop from f1 to c4 (Bc4).');
  const drop = { ...slip, winBefore: 60, winAfter: 35 };
  expect(fallback('why-move', drop).text).toBe('Moving your knight from c3 to b5 (Nb5) lowers your winning chances from 60% to 35%. The engine prefers moving your bishop from f1 to c4 (Bc4).');
});

test('K5 fallback: phase plans (opening / middlegame / endgame) and loose pieces', () => {
  const mk = (phase, extra = {}) => ({ ...PACKET, phase, ...extra });
  const open = fallback('plan', mk('opening'));
  expect(open.strategy).toBe('Develop your knights and bishops, castle, and fight for the centre.');
  expect(open.tactics).toBe('Nothing urgent — follow the big plan.');
  expect(open.text).toBe(open.strategy);
  expect(open.highlights).toEqual([{ square: 'd4', tone: 'key' }, { square: 'e4', tone: 'key' }]);
  expect(fallback('plan', mk('opening', { userColor: 'b' })).highlights).toEqual([{ square: 'd5', tone: 'key' }, { square: 'e5', tone: 'key' }]);
  expect(fallback('plan', mk('endgame')).strategy).toBe('Bring your king to the middle and push your passed pawns.');
  expect(fallback('plan', mk('middlegame')).strategy).toMatch(/^Bring every piece into play/);
  const loose = fallback('plan', mk('middlegame', { hanging: { w: [{ square: 'e4', piece: 'pawn' }], b: [] } }));
  expect(loose.tactics).toMatch(/Your pawn on e4 is attacked and not defended: protect it or move it first\.$/);
  expect(loose.highlights[0]).toEqual({ square: 'e4', tone: 'weak' });
  const target = fallback('plan', mk('middlegame', { hanging: { w: [], b: [{ square: 'd6', piece: 'knight' }] } }));
  expect(target.tactics).toMatch(/Their knight on d6 is undefended: attack it\.$/);
  expect(target.highlights[0]).toEqual({ square: 'd6', tone: 'target' });
  expect(fallback('plan', mk('middlegame', { material: { w: 45, b: 39, diff: 6 } })).strategy).toMatch(/ahead in material, so trade pieces\.$/);
  expect(fallback('plan', mk('middlegame', { material: { w: 45, b: 39, diff: 6 }, userColor: 'b' })).strategy).toMatch(/behind in material/);
  expect(fallback('plan', mk('middlegame'), { trigger: 'king-cover' }).strategy).toMatch(/Keep your king safe/);
  // every fallback is flagged and within the visual limits
  for (const ph of ['opening', 'middlegame', 'endgame']) {
    const f = fallback('plan', mk(ph));
    expect(f.fallback).toBe(true);
    expect(f.strategy.length).toBeLessThanOrEqual(220);
    expect(f.tactics.length).toBeLessThanOrEqual(220);
    expect(f.highlights.length).toBeLessThanOrEqual(3);
  }
});

test('K5 fallback: puzzle explanation from the solution and themes only', () => {
  const f = fallback('why-puzzle', PACKET, { themes: ['fork', 'short'], solutionSan: ['Nxe5', 'Qxe5'] });
  // not playable from the start position: the plain list is kept, the themes are named
  expect(f.text).toBe('The solution is Nxe5 Qxe5. The idea: fork, short.');
  expect(f.fallback).toBe(true);
  expect(fallback('why-puzzle', PACKET, {}).text).toMatch(/checks, captures and threats/);
});

test('K5 fallback highlights always pass validateAnswer-style checks (valid squares)', async () => {
  const eng = fakeEngine({
    [B_NB5]: { move: 'f1c4', san: 'Bc4', scoreCp: 20, pv: ['f1c4'] },
    [A_NB5]: { move: 'f6e4', san: 'Nxe4', scoreCp: 20, pv: ['f6e4'] },
  });
  const p = await factPacket(eng, A_NB5, { userColor: 'w', moveUci: 'c3b5', beforeFen: B_NB5 });
  for (const f of [fallback('why-move', p), fallback('plan', p)]) {
    const v = validateAnswer({ text: f.text, highlights: f.highlights, arrows: f.arrows }, p.fen, { allowFrom: ['c3', 'f1', 'f6'] });
    expect(v.highlights).toEqual(f.highlights);
    expect(v.arrows).toEqual(f.arrows);
  }
});

// ------------------------------------------------------------------ makeAsk adapter
test('makeAsk: uses sample.json with the default tier, low effort and the signal', async () => {
  const calls = [];
  const sample = Object.assign(async () => { throw new Error('sample() must not be used when json exists'); }, {
    json: async (input, options) => { calls.push({ input, options }); return GOOD; },
  });
  const ask = makeAsk(sample);
  const ctl = new AbortController();
  expect(await ask('hello', { signal: ctl.signal })).toEqual(GOOD);
  expect(calls[0].input).toBe('hello');
  expect(calls[0].options).toMatchObject({ modelTier: 'default', effort: 'low', signal: ctl.signal });
  expect(calls[0].options.cache).toBeUndefined(); // sample's own replay cache stays on
  await ask('no signal');
  expect('signal' in calls[1].options).toBe(false);
});

test('makeAsk: falls back to sample() + JSON parsing on a viewer without json(); null sample -> null', async () => {
  const sample = async (input, options) => {
    expect(options).toMatchObject({ modelTier: 'default', effort: 'low' });
    return { text: '```json\n{"text":"hi"}\n```', truncated: false };
  };
  expect(await makeAsk(sample)('x')).toEqual({ text: 'hi' });
  expect(makeAsk(null)).toBeNull();
  expect(makeAsk(undefined)).toBeNull();
  // plugged into Coach: a {code:'not_granted'} rejection from sample.json latches
  let n = 0;
  const denied = Object.assign(async () => {}, { json: async () => { n += 1; throw { code: 'not_granted', message: 'no' }; } }); // eslint-disable-line no-throw-literal
  const coach = new Coach({ ask: makeAsk(denied), storage: memStore(), now: () => T0 });
  expect((await coach.request('plan', PACKET)).reason).toBe('denied');
  await coach.request('plan', packetFor(A_NB5));
  expect(n).toBe(1);
});

// ================================================================ M5b: strategy facts (S2)
const one = (fen) => strategyFacts(fen);

test('S2 strategy facts: castling state and the pawn cover of the king', () => {
  const st = one('r4rk1/ppp2ppp/8/8/8/8/PP3PPP/R3K2R w KQ - 0 1');
  expect(st.b).toMatchObject({ castled: 'kingside', canCastle: false, cover: 3 });
  expect(st.w).toMatchObject({ castled: null, canCastle: true, cover: null });
  const q = one('2kr4/pp3ppp/8/8/8/8/PPP2PPP/2KR4 w - - 0 1');
  expect(q.w).toMatchObject({ castled: 'queenside', cover: 3 });
  expect(one('6k1/5p1p/8/8/8/8/5PPP/6K1 w - - 0 1').b).toMatchObject({ castled: 'kingside', cover: 2 }); // g-pawn missing
  expect(one('4k3/8/8/8/8/8/8/4K3 w - - 0 1').w).toMatchObject({ castled: null, canCastle: false });
});

test('S2 strategy facts: development counts minor pieces on the back rank', () => {
  expect(one(START).w.home).toBe(4);
  expect(one('rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 1').w.home).toBe(3);
  expect(one('r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 0 1').w.home).toBe(1); // only the c1 bishop is still at home
});

test('S2 strategy facts: pawn islands, doubled, isolated and passed pawns', () => {
  // white: a2 b2 | d4 d5? use explicit: pawns a2, c2, c3, e4, h2
  const st = one('4k3/8/8/8/4P3/2P5/P1P4P/4K3 w - - 0 1');
  expect(st.w.islands).toBe(4); // a | c | e | h
  expect(st.w.doubled).toEqual(['c']);
  expect(st.w.isolated).toEqual(['a2', 'c2', 'c3', 'e4', 'h2']);
  expect(st.w.passed.sort()).toEqual(['a2', 'c2', 'c3', 'e4', 'h2']); // black has no pawns
  const mix = one('4k3/p4p2/8/3P4/8/8/P4PP1/4K3 w - - 0 1');
  expect(mix.w.passed).toEqual(['d5']); // nothing on c, d, e for Black
  expect(mix.w.isolated).toEqual(['a2', 'd5']); // f2 and g2 protect each other
  expect(mix.b.passed).toEqual([]); // a7 is blocked by a2, f7 faces f2/g2
  expect(mix.b.isolated).toEqual(['a7', 'f7']);
});

test('S2 strategy facts: a pawn is not passed while an enemy pawn on its file or a neighbour file is ahead', () => {
  const st = one('4k3/3p4/8/4P3/8/8/8/4K3 w - - 0 1'); // e5 vs d7: each is ahead of the other on a neighbouring file
  expect(st.w.passed).toEqual([]);
  expect(st.b.passed).toEqual([]);
  const past = one('4k3/8/8/4P3/3p4/8/8/4K3 w - - 0 1'); // they have already passed each other
  expect(past.w.passed).toEqual(['e5']);
  expect(past.b.passed).toEqual(['d4']);
});

test('S2 strategy facts: open and half-open files, centre pawns, bishop pair', () => {
  const st = one('r3k2r/pp3ppp/8/8/8/8/PP3PPP/R3K2R w KQkq - 0 1');
  expect(st.open).toEqual(['c', 'd', 'e']);
  expect(st.w.halfOpen).toEqual([]);
  const half = one('4k3/3p4/8/8/8/8/PPP5/4K3 w - - 0 1');
  expect(half.w.halfOpen).toEqual(['d']); // white has no d-pawn, black has one
  expect(half.b.halfOpen).toEqual(['a', 'b', 'c']);
  expect(half.open).toEqual(['e', 'f', 'g', 'h']);
  expect(half.b.centre).toEqual(['d']);
  expect(one(START).w.centre).toEqual(['d', 'e']);
  expect(one('2b1kb2/8/8/8/8/8/8/2B1K3 w - - 0 1').b.bishopPair).toBe(true);
  expect(one('2b1kb2/8/8/8/8/8/8/2B1K3 w - - 0 1').w.bishopPair).toBe(false);
});

test('S2 the packet carries the strategy facts and the prompt lines are short', async () => {
  const eng = fakeEngine({ [START]: { move: 'e2e4', san: 'e4', scoreCp: 20, pv: ['e2e4'] } });
  const p = await factPacket(eng, START, { userColor: 'w' });
  expect(p.strategy.w.home).toBe(4);
  expect(p.strategy.open).toEqual([]);
  const prompt = buildPrompt('plan', p);
  expect(prompt).toContain('Structure - White: king not castled yet (can still castle); 4 minor pieces not developed; 1 pawn island');
  expect(prompt).toContain('Structure - Black:');
  const lines = strategyLines(p.strategy);
  expect(lines).toHaveLength(2); // no open-file line when there is none
  expect(strategyLines(one('4k3/3p4/8/8/8/8/PPP5/4K3 w - - 0 1')).join('\n')).toContain('Open files (no pawns): e, f, g, h.');
  expect(prompt.length).toBeLessThan(4000); // cost: the whole plan prompt stays small
});

test('S2/S4 the prompt asks for both parts, grounds them in different facts and requires plain words first', () => {
  const p = { ...PACKET };
  const plan = buildPrompt('plan', p);
  expect(plan).toMatch(/BIG PLAN/);
  expect(plan).toMatch(/RIGHT NOW/);
  expect(plan).toMatch(/Structure/);
  expect(plan).toMatch(/engine facts/);
  expect(plan).toMatch(/never give the engine's best move as an order/);
  expect(plan).toMatch(new RegExp(`at most ${MAX_PART} characters`));
  expect(plan).toContain('say it in plain words first and put the notation (SAN) in brackets');
  expect(plan).toContain('take the pawn on d5 with your queen, giving check (Qxd5+)');
  for (const kind of ['why-move', 'why-puzzle']) expect(buildPrompt(kind, p)).toContain('plain words first');
});

// ================================================================ M5b: two-part answers (S1) and old answers
test('S1 validate: a two-part plan passes; each part is required and shortened to 220 characters', () => {
  const r = validateAnswer({ strategy: '  Castle,   then   attack.', tactics: 'Nothing urgent — follow the big plan.', highlights: [], arrows: [] }, START);
  expect(r).toEqual({ strategy: 'Castle, then attack.', tactics: 'Nothing urgent — follow the big plan.', text: 'Castle, then attack.', highlights: [], arrows: [] });
  expect(validateAnswer({ strategy: 'Castle.' }, START)).toBeNull();
  expect(validateAnswer({ tactics: 'Look at e5.' }, START)).toBeNull();
  expect(validateAnswer({ strategy: '', tactics: 'x' }, START)).toBeNull();
  expect(validateAnswer({ strategy: 'x', tactics: '   ' }, START)).toBeNull();
  expect(validateAnswer({ strategy: 5, tactics: 'x' }, START)).toBeNull();
  const long = `${'Develop the pieces well. '.repeat(20)}`;
  const cut = validateAnswer({ strategy: long, tactics: 'a'.repeat(220) }, START);
  expect(cut.strategy.length).toBeLessThanOrEqual(220);
  expect(cut.strategy.endsWith('well.')).toBe(true);
  expect(cut.tactics).toHaveLength(220);
  const words = validateAnswer({ strategy: 'word '.repeat(100), tactics: 'ok' }, START);
  expect(words.strategy.length).toBeLessThanOrEqual(220);
  expect(words.strategy.endsWith('…')).toBe(true);
  // the visual rules are the same as ever
  const v = validateAnswer({ strategy: 's', tactics: 't', highlights: [{ square: 'z9', tone: 'key' }, { square: 'e4', tone: 'key' }], arrows: [{ from: 'e5', to: 'e4' }, { from: 'g1', to: 'f3' }] }, START);
  expect(v.highlights).toEqual([{ square: 'e4', tone: 'key' }]);
  expect(v.arrows).toEqual([{ from: 'g1', to: 'f3' }]);
});

test('S1 old single-text answers are still accepted and map to the big plan', () => {
  expect(validateAnswer(GOOD, START)).toEqual(GOOD);
  expect(asPlan(validateAnswer(GOOD, START))).toEqual({ ...GOOD, strategy: GOOD.text, tactics: '' });
  const two = asPlan({ ...PLAN_GOOD_V });
  expect(two).toEqual(PLAN_GOOD_V);
});

test('S1 the plan cache key carries a version: an old single-text plan never blocks a new two-part answer', async () => {
  expect(PLAN_VERSION).toBeGreaterThanOrEqual(2);
  expect(Coach.cacheKey('plan', PACKET)).toBe(`plan${PLAN_VERSION}|${START}|`);
  expect(Coach.cacheKey('why-move', PACKET)).toBe(`why-move|${START}|`); // other kinds are unchanged
  let n = 0;
  const st = memStore({ [CACHE_KEY]: [[`plan|${START}|`, { text: 'Old single plan.', highlights: [], arrows: [] }]] });
  const coach = new Coach({ ask: async () => { n += 1; return PLAN_GOOD; }, storage: st, now: () => T0 });
  const r = await coach.request('plan', PACKET);
  expect(n).toBe(1);
  expect(r).toMatchObject({ strategy: PLAN_GOOD.strategy, tactics: PLAN_GOOD.tactics, fallback: false });
  // the second time it is a hit and keeps both parts
  const again = await coach.request('plan', PACKET);
  expect(n).toBe(1);
  expect(again).toMatchObject({ strategy: PLAN_GOOD.strategy, tactics: PLAN_GOOD.tactics });
});

test('S1 a single-text Claude answer to a plan request still works (big plan only)', async () => {
  const { coach } = makeCoach(async () => GOOD);
  const r = await coach.request('plan', PACKET);
  expect(r).toMatchObject({ strategy: GOOD.text, tactics: '', fallback: false });
});

// ================================================================ M5b: plain-words moves (S4) and fallback parts (S6)
test('S4 plainMoveOf: plain words first, notation in brackets', () => {
  const c = new Chess('rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2');
  expect(plainMoveOf(c.move('exd5'), 'your')).toBe('take the pawn on d5 with your pawn (exd5)');
  const q = new Chess('rnb1kbnr/ppp1pppp/8/3q4/8/8/PPPP1PPP/RNBQKBNR w KQkq - 0 3');
  expect(plainMoveOf(q.move('Nc3'), 'your')).toBe('move your knight from b1 to c3 (Nc3)');
  const chk = new Chess('rnb1kbnr/ppp2ppp/8/3pp3/8/8/PPPPQPPP/RNB1KBNR w KQkq - 0 3');
  expect(plainMoveOf(chk.move('Qxe5+'), 'your')).toBe('take the pawn on e5 with your queen, giving check (Qxe5+)');
  const cas = new Chess('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
  expect(plainMoveOf(cas.move('O-O'), 'your')).toBe('castle kingside (O-O)');
  expect(plainMoveOf(new Chess('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R b KQkq - 0 1').move('O-O-O'), 'their')).toBe('castle queenside (O-O-O)');
  const pr = new Chess('7k/4P3/8/8/8/8/8/4K3 w - - 0 1');
  expect(plainMoveOf(pr.move('e8=Q+'), 'your')).toBe('move your pawn from e7 to e8 and promote to a queen, giving check (e8=Q+)');
  const mate = new Chess('6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1');
  expect(plainMoveOf(mate.move('Ra8#'), 'your', 'ing')).toBe('moving your rook from a1 to a8, checkmate (Ra8#)');
  const ep = new Chess('4k3/8/8/3pP3/8/8/8/4K3 w - - 0 1'); ep.load('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1');
  expect(plainMoveOf(ep.move('exd6'), 'your')).toBe('take the pawn on d5 with your pawn, en passant (exd6)');
});

test('S6 fallback plan has both parts: big plan from phase and strategy facts, right now from the engine facts', async () => {
  const fen = 'r1bq1rk1/pp3ppp/2n1pn2/2pp4/3P1B2/2PBPN2/PP3PPP/RN1QK2R w KQ - 0 8';
  const eng = fakeEngine({ [fen]: { move: 'e1g1', san: 'O-O', scoreCp: 20, pv: ['e1g1'] } });
  const p = await factPacket(eng, fen, { userColor: 'w' });
  const f = fallback('plan', p);
  expect(f.strategy).toContain('Castle soon — your king is still in the centre.');
  expect(f.strategy.length).toBeLessThanOrEqual(220);
  expect(f.tactics).toBe('Their pawn on c5 is undefended: you can take the pawn on c5 with your pawn (dxc5).');
  expect(f.text).toBe(f.strategy);
  expect(f.fallback).toBe(true);
  // quiet position: nothing urgent
  const quiet = fallback('plan', await factPacket(fakeEngine({ [START]: { move: 'e2e4', san: 'e4', scoreCp: 20, pv: ['e2e4'] } }), START, { userColor: 'w' }));
  expect(quiet.tactics).toBe('Nothing urgent — follow the big plan.');
  expect(quiet.strategy).toMatch(/^Develop your knights and bishops/);
  // an open file, passed pawn and isolated pawn show up in the big plan
  const end = await factPacket(fakeEngine({}), '4k3/5p2/8/8/8/8/P4P2/R3K3 w Q - 0 20', { userColor: 'w' }).catch(() => null);
  expect(end).toBeNull(); // the fake engine has no row for it: no hidden engine use
  const open = fallback('plan', { ...PACKET, phase: 'middlegame', strategy: one('r3k2r/pp3ppp/8/8/8/8/PP3PPP/R3K2R w KQkq - 0 15') });
  expect(open.strategy).toContain('Your rook belongs on the open c-file.');
  const passed = fallback('plan', { ...PACKET, phase: 'endgame', strategy: one('4k3/8/8/4P3/8/8/8/4K3 w - - 0 40') });
  expect(passed.strategy).toContain('Support your passed pawn on e5');
  expect(fallback('plan', { ...PACKET, phase: 'middlegame', hanging: { w: [{ square: 'e4', piece: 'pawn' }], b: [] } }).tactics).toContain('Your pawn on e4');
});

test('S6 fallback: a forced mate shows up in "right now"; every fallback move is in plain words', async () => {
  const mate = fallback('plan', { ...PACKET, phase: 'middlegame', mate: 3, side: 'w' });
  expect(mate.tactics).toMatch(/forced checkmate in 3/);
  const threat = fallback('plan', { ...PACKET, phase: 'middlegame', mate: 2, side: 'b' });
  expect(threat.tactics).toMatch(/Black threatens checkmate in 2/);
  const pz = fallback('why-puzzle', { fen: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', userColor: 'w' }, { solutionSan: ['Qxf7#'], themes: ['mateIn1'] });
  expect(pz.text).toBe('Start by taking the pawn on f7 with your queen, checkmate (Qxf7#). The idea: mateIn1.');
});

// ------------------------------------------------------------------ M5b QA regressions (fallback text truth + limits)
const stubEngine = (line) => ({ analyse: async () => (line ? [line] : null) });
const planOf = async (fen, userColor = 'w', line = null) => fallback('plan', await factPacket(stubEngine(line), fen, { userColor }));

test('QA1 fallback "Right now" always fits 220 chars: mate, own hanging piece, then what you can win', async () => {
  const f = await planOf('6k1/5ppp/8/8/4n3/8/3N1PPP/R5K1 w - - 0 1', 'w', { move: 'a1a8', san: 'Ra8#', mate: 1, scoreCp: 0, pv: ['a1a8'] });
  expect(f.tactics.length).toBeLessThanOrEqual(MAX_PART);
  expect(f.tactics).toMatch(/^You have a forced checkmate in 1/);
  expect(f.tactics).toContain('Your knight on d2');
  expect(f.tactics).toContain('e4');
  expect(f.strategy.length).toBeLessThanOrEqual(MAX_PART);
});

test('QA2 opening big plan follows the facts: no castle advice when castled or when castling is gone', async () => {
  const castled = await planOf('rnbq1rk1/ppp2ppp/3p1n2/4p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 0 7');
  expect(castled.strategy).not.toMatch(/castle|knights and bishops/i);
  const lost = await planOf('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPPKPPP/RNBQ1B1R b kq - 0 3', 'w');
  expect(lost.strategy.replace('cannot castle any more', '')).not.toMatch(/castle/i);
  expect(lost.strategy).toMatch(/king safe/);
  expect(lost.strategy).toContain('cannot castle any more');
  const start = await planOf(START);
  expect(start.strategy).toMatch(/^Develop your knights and bishops, castle, and fight for the centre\./);
});

test('QA3 "Right now" says so when the user is in check and does not name the engine move', async () => {
  const f = await planOf('4k3/8/8/p7/1b6/8/8/4K3 w - - 0 1', 'w', { move: 'e1e2', san: 'Ke2', scoreCp: -300, pv: ['e1e2'] });
  expect(f.tactics).not.toMatch(/Nothing urgent/);
  expect(f.tactics).toMatch(/in check from the bishop on b4/);
  expect(f.tactics).toMatch(/move your king/);
  expect(f.tactics).toMatch(/block/);
  expect(f.tactics).not.toMatch(/Ke2/);
});

test('QA4 endgame big plan mentions passed pawns only when there are some, and names the square', async () => {
  const none = await planOf('4k3/pp3p2/8/8/8/8/PP3P2/4K3 w - - 0 30');
  expect(none.strategy).not.toMatch(/passed pawns/);
  expect(none.strategy).toMatch(/create a passed pawn/);
  const some = await planOf('4k3/8/8/8/P7/8/8/4K3 w - - 0 30');
  expect(some.strategy).toMatch(/push your passed pawn on a4/);
});

test('QA5 bishopPair needs bishops on both square colours', () => {
  expect(strategyFacts('4k3/8/8/8/8/4B3/8/2B1K3 w - - 0 1').w.bishopPair).toBe(false);
  expect(strategyFacts('4k3/8/8/8/8/4B3/8/3BK3 w - - 0 1').w.bishopPair).toBe(true);
});

test('QA6 a defended piece attacked by a cheaper piece is warned about; the king square is stated, not "castled" claimed as fact', async () => {
  const f = await planOf('4k3/8/8/8/3p4/8/4Q3/4K3 b - - 0 1', 'b'); // black user: nothing
  expect(f.tactics).toBeTruthy();
  const q = await planOf('4k3/8/8/2p5/3Q4/3K4/8/8 w - - 0 1', 'w');
  expect(q.tactics).toMatch(/Your queen on d4 is attacked by a pawn on c5/);
  const lines = strategyLines(strategyFacts('r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P1B2/2PBPN2/PP1N1PPP/R2Q1RK1 w - - 0 9'));
  expect(lines[0]).toMatch(/king on the king side \(castled kingside, or walked there\), 3 of 3 pawns in front/);
});
