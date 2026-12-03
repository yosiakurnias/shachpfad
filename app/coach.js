// coach.js — plan coach core (no DOM). Builds engine fact packets, detects key moments, builds prompts for
// Claude, validates answers, caches / caps calls and writes engine-only fallback text.
//
// Claude is reached only through an injected `ask(prompt, {signal}) -> Promise<object|string>`. The one place
// that knows the real claude.ai `sample` capability is makeAsk() below.
//
// Conventions: scores from engine.js are from the side to move's view; win percentages here are 0..100.
// Colours are 'w' | 'b'. All visuals are validated against the FEN before they are returned (K3).

import { Chess } from './vendor/chess.js';
import { checkFen } from './fen.js';
import { winPct } from './review.js';

export const STORE_KEY = 'coach.v1';        // storage.js key: {day, calls}
export const CACHE_KEY = 'coach.cache.v1';  // storage.js key: [[key, answer], ...] oldest first
export const DAILY_CAP = 60;
export const CACHE_MAX = 300;
export const MAX_TEXT = 320;
export const MAX_PART = 220; // strategy / tactics of a plan
export const PLAN_VERSION = 2; // plan answers have two parts since M5b; part of the plan cache key
export const MAX_HIGHLIGHTS = 3;
export const MAX_ARROWS = 2;
export const PLAN_SPACING = 8; // plies between two automatic plans
export const NOTICE_CAP = 'Daily coach limit reached';
export const NOTICE_RATE = 'Coach is resting — try later';

const NAME = { w: 'White', b: 'Black' };
const PIECE_NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const SQUARE_RE = /^[a-h][1-8]$/;
const TONES = ['target', 'weak', 'key'];
const other = (c) => (c === 'w' ? 'b' : 'w');
const colorOfFen = (fen) => (String(fen).split(' ')[1] === 'b' ? 'b' : 'w');

// ================================================================ prompt (edit the wording here)

/** Shared instructions: who the reader is, what Claude may use, the answer format. */
export const PROMPT_INSTRUCTIONS = [
  'You are a friendly chess coach for a beginner rated about 600-900. Write plain English, short sentences, no jargon.',
  'Use ONLY the facts listed below. Never invent moves, pieces, squares or evaluations. If a fact is missing, do not guess it.',
  'Whenever you mention a move, say it in plain words first and put the notation (SAN) in brackets right after it, copied exactly from the facts,',
  'for example "take the pawn on d5 with your queen, giving check (Qxd5+)" or "move your knight from g1 to f3 (Nf3)". Never write bare notation, and mention a move only if it appears in the facts.',
  'Talk to the player as "you" (the player is the colour named in the facts). Be concrete and kind, never vague ("improve your position" is useless).',
  'Answer with ONE JSON object and nothing else, in the shape given in the task.',
  `Use at most ${MAX_HIGHLIGHTS} highlights and ${MAX_ARROWS} arrows.`,
  'Highlight tones: "target" = a square or enemy piece you want to attack, "weak" = a weak or undefended square or piece, "key" = a key square or piece to use.',
  'Every square must be written like "e4". Each arrow must start on a square that holds a piece in the position (or where a move in the facts starts). Leave "highlights" and "arrows" empty if unsure.',
].join('\n');

const SHAPE_TEXT = `{"text": string, "highlights": [{"square": "e4", "tone": "target"|"weak"|"key"}], "arrows": [{"from": "e2", "to": "e4"}]}\n"text" is at most ${MAX_TEXT} characters (aim for 2 short sentences).`;
const SHAPE_PLAN = `{"strategy": string, "tactics": string, "highlights": [{"square": "e4", "tone": "target"|"weak"|"key"}], "arrows": [{"from": "e2", "to": "e4"}]}\n"strategy" and "tactics" are each at most ${MAX_PART} characters (1-2 short sentences each).`;

/** The task per kind. `{why}` / `{plan}` / `{puzzle}` lines are added from `extra` by buildPrompt. */
export const PROMPT_TASKS = {
  plan: [
    'TASK: Give the player a PLAN in two parts. Answer shape:',
    SHAPE_PLAN,
    '"strategy" = the BIG PLAN for the next ~10 moves: where the pieces belong, the pawn structure, which side of the board to play on, king safety, good and bad trades, the long-term target.',
    'Ground it in the "Structure" facts and it must still make sense many moves from now, for example "Castle, then bring your rooks to the open d-file and aim at Black\'s isolated pawn on a7."',
    '"tactics" = RIGHT NOW, the next 1-3 moves: threats against the player, pieces to rescue, things the player can win, checks and captures worth a look.',
    'Ground it in the engine facts (undefended pieces, best line, the opponent\'s threat). Name the idea and the squares; never give the engine\'s best move as an order.',
    'If nothing is urgent write "Nothing urgent — follow the big plan."',
    'Use arrows for the main piece moves (at most 2) and highlights for the squares you talk about: for "tactics" if it names squares, else for the big plan.',
    'If one of your pieces is attacked and undefended, "tactics" says to fix that first.',
  ].join('\n'),
  'why-move': [
    'TASK: Explain why the move marked "Move in question" is good or bad, in 1-2 short sentences. Answer shape:',
    SHAPE_TEXT,
    'Compare it with the engine\'s best move if they differ, and say what the opponent can do now (use "Opponent\'s best reply" and its line if given).',
    'Say the idea in plain words (for example "it leaves your knight on f3 undefended, so the queen can take it").',
    'If a plan is given, say whether the move fits it. Use an arrow for the key move (the best move or the opponent\'s threat) and highlights for the pieces involved.',
  ].join('\n'),
  'why-puzzle': [
    'TASK: Explain in 1-2 short sentences why the solution works. Answer shape:',
    SHAPE_TEXT,
    'Name the tactic idea using the themes given (for example "the knight forks the king and the queen").',
    'Use only the solution moves listed; do not add other moves.',
    'Use arrows for the first move or two of the solution and highlights for the pieces that are attacked.',
  ].join('\n'),
};

const pct = (n) => `${Math.round(n)}%`;
const list = (a) => (a.length ? a.join(', ') : 'none');

function hangingText(h) {
  return h.map((x) => `${x.piece} on ${x.square}`);
}

/** One short line per side ("Structure - White: ...") plus the open files; only notable features are listed. */
export function strategyLines(st) {
  const out = ['w', 'b'].map((c) => {
    const x = st[c];
    // a FEN cannot tell a king that castled from one that walked there: say where it is and what shelters it, without claiming it castled
    const king = x.castled ? `king on the ${x.castled === 'kingside' ? 'king' : 'queen'} side (castled ${x.castled}, or walked there)${x.cover !== null ? `, ${x.cover} of 3 pawns in front` : ''}`
      : x.canCastle ? 'king not castled yet (can still castle)' : 'king not castled and can no longer castle';
    const parts = [king, x.home ? `${x.home} minor piece${x.home === 1 ? '' : 's'} not developed` : 'minor pieces developed', `${x.islands} pawn island${x.islands === 1 ? '' : 's'}`];
    if (x.doubled.length) parts.push(`doubled pawns on the ${x.doubled.join(', ')}-file`);
    if (x.isolated.length) parts.push(`isolated pawns: ${x.isolated.join(', ')}`);
    if (x.passed.length) parts.push(`passed pawns: ${x.passed.join(', ')}`);
    if (x.bishopPair) parts.push('has both bishops');
    if (x.halfOpen.length) parts.push(`half-open file${x.halfOpen.length === 1 ? '' : 's'}: ${x.halfOpen.join(', ')}`);
    parts.push(`centre pawns: ${x.centre.length ? x.centre.join(', ') : 'none'}`);
    return `Structure - ${NAME[c]}: ${parts.join('; ')}.`;
  });
  if (st.open && st.open.length) out.push(`Open files (no pawns): ${st.open.join(', ')}.`);
  return out;
}

/** The fact lines (also useful for debugging). */
export function factLines(p) {
  const me = p.userColor;
  const lines = [
    `Position (FEN): ${p.fen}`,
    `Player's colour: ${NAME[me]}. Side to move: ${NAME[p.side]}. Game phase: ${p.phase}.`,
    `Material (pawn 1, knight/bishop 3, rook 5, queen 9): White ${p.material.w}, Black ${p.material.b}.`,
    `Pieces attacked and not defended - White: ${list(hangingText(p.hanging.w))}; Black: ${list(hangingText(p.hanging.b))}.`,
  ];
  if (p.strategy) lines.push(...strategyLines(p.strategy));
  if (p.move) {
    lines.push(`Move in question: ${p.move.san}${p.winBefore !== undefined ? ` (the player's winning chances went from ${pct(p.winBefore)} to ${pct(p.winAfter)})` : ''}.`);
    if (p.best) lines.push(`Engine's best move before it: ${p.best.san}${p.pvSan.length ? `, line: ${p.pvSan.join(' ')}` : ''}.`);
    if (p.reply) lines.push(`Opponent's best reply after it: ${p.reply.san}${p.reply.pvSan.length ? `, line: ${p.reply.pvSan.join(' ')}` : ''}.`);
  } else {
    if (p.best) lines.push(`Engine's best move: ${p.best.san}${p.pvSan.length ? `, line: ${p.pvSan.join(' ')}` : ''}.`);
    if (p.winAfter !== undefined) lines.push(`The side to move has ${pct(p.winAfter)} winning chances.`);
  }
  if (p.mate !== undefined) {
    lines.push(p.mate === 0 ? 'The side to move is checkmated.'
      : `${NAME[p.mate > 0 ? p.side : other(p.side)]} has a forced checkmate in ${Math.abs(p.mate)}.`);
  }
  return lines;
}

/**
 * kind: 'plan' | 'why-move' | 'why-puzzle'. extra (all optional): {why: key-moment sentence, trigger,
 * plan: the plan that was current (text), themes: [string], solutionSan: [string]}.
 */
export function buildPrompt(kind, packet, extra = {}) {
  const task = PROMPT_TASKS[kind];
  if (!task) throw new Error(`Unknown coach kind: ${kind}`);
  const facts = factLines(packet);
  if (extra.why) facts.push(`Why the plan is asked now: ${extra.why}`);
  if (extra.plan) facts.push(`The player's current plan: ${extra.plan}`);
  if (kind === 'why-puzzle') {
    facts.push(`Puzzle themes: ${list(extra.themes || [])}.`);
    facts.push(`Solution (SAN): ${list(extra.solutionSan || [])}.`);
  }
  return `${PROMPT_INSTRUCTIONS}\n\n${task}\n\nFACTS:\n${facts.map((l) => `- ${l}`).join('\n')}\n\nJSON answer:`;
}

// ================================================================ the only place that knows `sample`

/**
 * Adapter for the claude.ai `sample` capability (`await window.claude?.use?.('sample')`, may be null).
 * Returns ask(prompt, {signal}) -> parsed JSON; rejections keep the {code, message} shape of sample.
 * Default tier with the lowest effort; sample's own answer cache stays on (identical prompts are free).
 */
export function makeAsk(sample) {
  if (typeof sample !== 'function') return null;
  const options = (signal) => ({ modelTier: 'default', effort: 'low', ...(signal ? { signal } : {}) });
  return async (prompt, { signal } = {}) => {
    if (typeof sample.json === 'function') return sample.json(prompt, options(signal));
    const { text } = await sample(prompt, options(signal));
    return parseJsonText(text);
  };
}

/** JSON.parse that tolerates a ```json fence or text around one object. Throws {code:'invalid_json'}. */
export function parseJsonText(text) {
  const s = String(text ?? '');
  const tries = [s.trim()];
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) tries.push(s.slice(a, b + 1));
  for (const t of tries) {
    try { return JSON.parse(t); } catch (_) { /* next */ }
  }
  const err = new Error('answer is not JSON');
  err.code = 'invalid_json';
  throw err;
}

// ================================================================ chess helpers

function newChess(fen) {
  const v = checkFen(fen);
  if (!v.ok) throw new Error(`Invalid position: ${v.error}`);
  return new Chess(fen);
}

function playUci(chess, uci) {
  return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
}

/** SAN of a UCI line from a FEN (stops at the first illegal move), at most `max` plies. */
function pvToSan(fen, pv, max = 6) {
  const c = new Chess(fen);
  const san = [];
  const uci = [];
  for (const u of (pv || []).slice(0, max)) {
    try { san.push(playUci(c, u).san); uci.push(u); } catch (_) { break; }
  }
  return { san, uci };
}

function counts(chess) {
  const m = { w: 0, b: 0 };
  const np = { w: 0, b: 0 }; // non-pawn, non-king material
  const queens = { w: 0, b: 0 };
  const minors = { w: 0, b: 0 };
  chess.board().forEach((row) => row.forEach((p) => {
    if (!p) return;
    m[p.color] += VALUE[p.type];
    if (p.type !== 'p' && p.type !== 'k') np[p.color] += VALUE[p.type];
    if (p.type === 'q') queens[p.color] += 1;
    if (p.type === 'n' || p.type === 'b') minors[p.color] += 1;
  }));
  return { m, np, queens, minors };
}

function isEndgame(c) {
  return (c.queens.w + c.queens.b === 0) || (c.np.w + c.np.b <= 13);
}

function phaseOf(chess) {
  const c = counts(chess);
  if (isEndgame(c)) return 'endgame';
  const fullmove = Number(chess.fen().split(' ')[5]) || 1;
  return fullmove <= 8 ? 'opening' : 'middlegame';
}

/** Pieces of `color` attacked by the opponent and not defended, most valuable first. */
function hangingOf(chess, color) {
  const out = [];
  chess.board().forEach((row) => row.forEach((p) => {
    if (!p || p.color !== color || p.type === 'k') return;
    if (chess.attackers(p.square, other(color)).length > 0 && chess.attackers(p.square, color).length === 0) {
      out.push({ square: p.square, piece: PIECE_NAME[p.type], v: VALUE[p.type] });
    }
  }));
  out.sort((a, b) => b.v - a.v || (a.square < b.square ? -1 : 1));
  return out.map(({ square, piece }) => ({ square, piece }));
}

const winOf = (line) => winPct(line && line.mate !== undefined && line.mate !== null ? { mate: line.mate } : { scoreCp: line && Number.isFinite(line.scoreCp) ? line.scoreCp : 0 });

// ================================================================ S2 strategy facts (no engine)

const FILES = 'abcdefgh';

/**
 * Strategy facts from the position alone: per colour {castled: 'kingside'|'queenside'|null, canCastle, cover (0..3
 * pawns in front of a castled king, else null), home (knights/bishops still on the back rank), islands, doubled
 * [file letters], isolated [squares], passed [squares], bishopPair, halfOpen [file letters: none of my pawns, some of
 * theirs], centre [d/e files holding a pawn of mine], rooks}, and open [files without any pawn].
 */
export function strategyFacts(fen) {
  const chess = newChess(fen);
  const rights = String(chess.fen().split(' ')[2] || '-');
  const board = chess.board();
  const pawns = { w: [], b: [] }; // {file index, rank number}
  const pieces = { w: [], b: [] };
  board.forEach((row) => row.forEach((p) => {
    if (!p) return;
    const f = FILES.indexOf(p.square[0]);
    const r = Number(p.square[1]);
    if (p.type === 'p') pawns[p.color].push({ f, r, sq: p.square });
    pieces[p.color].push({ type: p.type, f, r, sq: p.square });
  }));
  const out = {};
  for (const c of ['w', 'b']) {
    const o = other(c);
    const own = pawns[c];
    const filesOwn = new Set(own.map((x) => x.f));
    const filesEnemy = new Set(pawns[o].map((x) => x.f));
    const home = c === 'w' ? 1 : 8;
    const king = pieces[c].find((x) => x.type === 'k');
    let castled = null;
    let cover = null;
    if (king && king.r === home && king.f >= 6) castled = 'kingside';
    else if (king && king.r === home && king.f <= 2) castled = 'queenside';
    if (castled) {
      const fs = castled === 'kingside' ? [5, 6, 7] : [0, 1, 2];
      const ranks = c === 'w' ? [2, 3] : [7, 6];
      cover = fs.filter((f) => own.some((x) => x.f === f && ranks.includes(x.r))).length;
    }
    let islands = 0;
    for (let f = 0; f < 8; f += 1) if (filesOwn.has(f) && !filesOwn.has(f - 1)) islands += 1;
    const dir = c === 'w' ? 1 : -1;
    const doubled = [...filesOwn].filter((f) => own.filter((x) => x.f === f).length > 1).sort().map((f) => FILES[f]);
    const isolated = own.filter((x) => !filesOwn.has(x.f - 1) && !filesOwn.has(x.f + 1)).map((x) => x.sq).sort();
    const passed = own.filter((x) => !pawns[o].some((e) => Math.abs(e.f - x.f) <= 1 && (e.r - x.r) * dir > 0)).map((x) => x.sq).sort();
    out[c] = {
      castled,
      canCastle: c === 'w' ? /[KQ]/.test(rights) : /[kq]/.test(rights),
      cover,
      home: pieces[c].filter((x) => (x.type === 'n' || x.type === 'b') && x.r === home).length,
      islands,
      doubled,
      isolated,
      passed,
      bishopPair: new Set(pieces[c].filter((x) => x.type === 'b').map((x) => (x.f + x.r) % 2)).size === 2, // both square colours
      halfOpen: [...FILES].filter((_, f) => !filesOwn.has(f) && filesEnemy.has(f)),
      centre: [3, 4].filter((f) => filesOwn.has(f)).map((f) => FILES[f]),
      rooks: pieces[c].filter((x) => x.type === 'r').length,
    };
  }
  out.open = [...FILES].filter((_, f) => !pawns.w.some((x) => x.f === f) && !pawns.b.some((x) => x.f === f));
  return out;
}

// ================================================================ K2 fact packet

/**
 * Engine fact packet for `fen` (the position the coach looks at). Engine calls use tag 'coach'.
 *  - without moveUci: one analysis of `fen`; best/pvSan/mate/winAfter describe the side to move.
 *  - with moveUci + beforeFen (`fen` = the position AFTER the move): analyses both. winBefore / winAfter are the
 *    MOVER's chances before / after; best + pvSan are the engine's choice in beforeFen; `reply` is the
 *    opponent's best reply in `fen` (with its pvSan); `hangingBefore` lists attacked-undefended pieces before.
 *    A moveUci without beforeFen is ignored.
 * `mate` (when present) is always from the view of the side to move in `fen` (>0 it mates, 0 it is mated).
 */
export async function factPacket(engine, fen, { userColor = 'w', moveUci, beforeFen, movetime = 400 } = {}) {
  const chess = newChess(fen);
  const c = counts(chess);
  const packet = {
    fen: chess.fen(),
    side: chess.turn(),
    userColor: userColor === 'b' ? 'b' : 'w',
    best: null,
    pvSan: [],
    material: { w: c.m.w, b: c.m.b, diff: c.m.w - c.m.b },
    hanging: { w: hangingOf(chess, 'w'), b: hangingOf(chess, 'b') },
    phase: phaseOf(chess),
    strategy: strategyFacts(chess.fen()),
  };
  const analyse = async (f) => {
    if (new Chess(f).isGameOver()) return null;
    const lines = await engine.analyse(f, { movetime, multipv: 1, tag: 'coach' });
    return lines && lines[0] ? lines[0] : null;
  };
  const withMove = typeof moveUci === 'string' && typeof beforeFen === 'string';
  const top = await analyse(packet.fen);

  if (chess.isCheckmate()) packet.mate = 0;
  else if (top && top.mate !== undefined && top.mate !== null) packet.mate = top.mate;

  if (!withMove) {
    if (top) {
      const pv = pvToSan(packet.fen, top.pv && top.pv.length ? top.pv : [top.move], 6);
      packet.best = { san: top.san || pv.san[0], uci: top.move };
      packet.pvSan = pv.san;
      packet.pvUci = pv.uci;
      packet.winAfter = Math.round(winOf(top));
    }
    return packet;
  }

  const before = newChess(beforeFen);
  const bc = playUci(before, moveUci); // throws when illegal
  packet.move = { san: bc.san, uci: moveUci };
  packet.beforeFen = new Chess(beforeFen).fen();
  packet.hangingBefore = { w: hangingOf(newChess(beforeFen), 'w'), b: hangingOf(newChess(beforeFen), 'b') };
  const mover = colorOfFen(beforeFen);
  const topBefore = await analyse(beforeFen);
  if (topBefore) {
    const pv = pvToSan(beforeFen, topBefore.pv && topBefore.pv.length ? topBefore.pv : [topBefore.move], 6);
    packet.best = { san: topBefore.san || pv.san[0], uci: topBefore.move };
    packet.pvSan = pv.san;
    packet.pvUci = pv.uci;
    packet.winBefore = Math.round(winOf(topBefore));
  }
  if (chess.isCheckmate()) packet.winAfter = 100;
  else if (top) packet.winAfter = Math.round(100 - winOf(top));
  else packet.winAfter = 50; // draw by rule
  if (top) {
    const pv = pvToSan(packet.fen, top.pv && top.pv.length ? top.pv : [top.move], 6);
    packet.reply = { san: top.san || pv.san[0], uci: top.move, pvSan: pv.san, pvUci: pv.uci };
  }
  packet.mover = mover;
  return packet;
}

// ================================================================ P1 key moments

/**
 * Pure key-moment detector. game = {startFen?, history: [SAN...], userColor}. history is replayed, so the
 * position is derived from it. prevState = {lastPlanPly?, lastPlanDiff?, done?: [trigger...]} (see afterPlan).
 * Triggers (priority order): queen-trade, endgame, king-cover, material, opening-end. A queen trade that leaves no
 * queens is also an endgame; afterPlan() then marks the endgame as done too (one plan for one event).
 * One-time triggers (endgame, king-cover, opening-end) are listed in prevState.done once a plan was made for them.
 * No automatic plan within PLAN_SPACING plies of prevState.lastPlanPly. Returns {trigger, why} | null.
 */
export function keyMoment(prevState, game) {
  const prev = prevState || {};
  const info = analyseHistory(game);
  if (!info) return null;
  const { ply, now, ref, castle } = info;
  const last = Number.isFinite(prev.lastPlanPly) ? prev.lastPlanPly : null;
  if (last !== null && ply - last < PLAN_SPACING) return null;
  const done = new Set(prev.done || []);
  const me = info.userColor;
  const cnt = counts(now.chess);

  const refQueens = last === null ? info.startQueens : (ref(last) || {}).queens;
  const endgame = isEndgame(cnt);
  if (refQueens !== undefined && refQueens > 0 && cnt.queens.w + cnt.queens.b === 0) {
    // both queens left the board since the last plan; (d) "no queens" is an endgame too, so one plan covers both
    return { trigger: 'queen-trade', why: 'The queens are off — this is an endgame now.' };
  }
  if (!done.has('endgame') && endgame) {
    const noQueens = cnt.queens.w + cnt.queens.b === 0;
    return { trigger: 'endgame', why: noQueens ? 'The queens are off — this is an endgame now.' : 'Only a few pieces are left — this is an endgame now.' };
  }
  if (!done.has('king-cover') && castle && castle.coverNow < castle.coverAtCastle) {
    return { trigger: 'king-cover', why: 'A pawn in front of your king has moved or been taken, so your king is less safe.' };
  }
  const base = Number.isFinite(prev.lastPlanDiff) ? prev.lastPlanDiff : info.startDiff;
  const diff = (cnt.m[me] - cnt.m[other(me)]) - base;
  if (Math.abs(diff) >= 3) {
    return { trigger: 'material', why: diff > 0 ? `You won material: you are up ${diff} point${diff === 1 ? '' : 's'} since the last plan.` : `You lost material: you are down ${-diff} point${diff === -1 ? '' : 's'} since the last plan.` };
  }
  if (!done.has('opening-end')) {
    if (ply >= 16 || info.developed >= 3) {
      return { trigger: 'opening-end', why: 'Your pieces are developed — the opening is over.' };
    }
  }
  return null;
}

/**
 * New prevState after a plan was shown (automatic or from the Plan button) for `moment` (may be null).
 * Pure: returns a fresh object.
 */
export function afterPlan(prevState, game, moment) {
  const info = analyseHistory(game);
  const prev = prevState || {};
  const done = new Set(prev.done || []);
  if (moment && ['endgame', 'king-cover', 'opening-end'].includes(moment.trigger)) done.add(moment.trigger);
  if (!info) return { ...prev, done: [...done] };
  const cnt = counts(info.now.chess);
  if (moment && moment.trigger === 'queen-trade' && isEndgame(cnt)) done.add('endgame');
  return { lastPlanPly: info.ply, lastPlanDiff: cnt.m[info.userColor] - cnt.m[other(info.userColor)], done: [...done] };
}

/** Replays the history once. Returns null for an unusable game description. */
function analyseHistory(game) {
  if (!game || !Array.isArray(game.history)) return null;
  const startFen = game.startFen || new Chess().fen();
  if (!checkFen(startFen).ok) return null;
  const chess = new Chess(startFen);
  const start = new Chess(startFen);
  const userColor = game.userColor === 'b' ? 'b' : 'w';
  const startCnt = counts(start);
  const snaps = [{ queens: startCnt.queens.w + startCnt.queens.b }];
  let castle = null;
  for (let i = 0; i < game.history.length; i += 1) {
    let mv;
    try { mv = chess.move(game.history[i]); } catch (_) { return null; }
    if (!mv) return null;
    const cnt = counts(chess);
    snaps.push({ queens: cnt.queens.w + cnt.queens.b });
    if (!castle && mv.color === userColor && (mv.flags.includes('k') || mv.flags.includes('q'))) {
      castle = { kingside: mv.flags.includes('k'), coverAtCastle: coverCount(chess, userColor, mv.flags.includes('k')) };
    }
  }
  if (castle) castle.coverNow = coverCount(chess, userColor, castle.kingside);
  // developed minors: how many of the user's start-position knights/bishops left their start square
  const homes = [];
  start.board().forEach((row) => row.forEach((p) => { if (p && p.color === userColor && (p.type === 'n' || p.type === 'b')) homes.push(p); }));
  const developed = homes.filter((h) => { const p = chess.get(h.square); return !(p && p.color === userColor && p.type === h.type); }).length;
  const ply = game.history.length;
  const startDiff = startCnt.m[userColor] - startCnt.m[other(userColor)];
  const info = {
    ply, userColor, startDiff, startQueens: snaps[0].queens, castle, developed,
    now: { chess },
    ref: (p) => snaps[Math.max(0, Math.min(p, snaps.length - 1))],
  };
  return info;
}

function coverCount(chess, color, kingside) {
  const rank = color === 'w' ? 2 : 7;
  const files = kingside ? ['f', 'g', 'h'] : ['a', 'b', 'c'];
  return files.filter((f) => { const p = chess.get(`${f}${rank}`); return p && p.type === 'p' && p.color === color; }).length;
}

// ================================================================ K3 validation

/**
 * Validates a parsed Claude answer against the position. Returns null (unusable) or
 *  - a two-part plan {strategy, tactics, text (= strategy), highlights, arrows} when the answer has `strategy` /
 *    `tactics` (both required, each <= 220 characters), or
 *  - {text, highlights, arrows} for a single-text answer (why-move, why-puzzle, and old saved / cached plans).
 * Invalid visuals are dropped one by one; lists are cut to 3 highlights / 2 arrows; over-long texts are shortened at
 * the last sentence (else word) end. opts.allowFrom: extra squares an arrow may start on (squares of the facts' moves).
 */
export function validateAnswer(json, fen, opts = {}) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const clean = (v, max) => {
    const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
    return t.length > max ? shorten(t, max) : t;
  };
  const twoPart = json.strategy !== undefined || json.tactics !== undefined;
  let strategy = '';
  let tactics = '';
  let text = '';
  if (twoPart) {
    strategy = clean(json.strategy, MAX_PART);
    tactics = clean(json.tactics, MAX_PART);
    if (!strategy || !tactics) return null;
  } else {
    text = clean(json.text, MAX_TEXT);
    if (!text) return null;
  }
  let chess;
  try { chess = newChess(fen); } catch (_) { return null; }
  const allow = new Set(opts.allowFrom || []);

  const highlights = [];
  for (const h of Array.isArray(json.highlights) ? json.highlights : []) {
    if (!h || typeof h.square !== 'string' || !SQUARE_RE.test(h.square) || !TONES.includes(h.tone)) continue;
    if (highlights.some((x) => x.square === h.square)) continue;
    highlights.push({ square: h.square, tone: h.tone });
    if (highlights.length === MAX_HIGHLIGHTS) break;
  }
  const arrows = [];
  for (const a of Array.isArray(json.arrows) ? json.arrows : []) {
    if (!a || typeof a.from !== 'string' || typeof a.to !== 'string') continue;
    if (!SQUARE_RE.test(a.from) || !SQUARE_RE.test(a.to) || a.from === a.to) continue;
    if (!chess.get(a.from) && !allow.has(a.from)) continue;
    if (arrows.some((x) => x.from === a.from && x.to === a.to)) continue;
    arrows.push({ from: a.from, to: a.to });
    if (arrows.length === MAX_ARROWS) break;
  }
  return twoPart ? { strategy, tactics, text: strategy, highlights, arrows } : { text, highlights, arrows };
}

/** A plan answer in the two-part shape: an old single-text answer becomes the big plan, with no tactics part. */
export function asPlan(res) {
  if (!res) return res;
  if (typeof res.strategy === 'string' && typeof res.tactics === 'string') return { ...res, text: res.strategy };
  return { ...res, strategy: res.text, tactics: '' };
}

function shorten(text, max = MAX_TEXT) {
  const cut = text.slice(0, max);
  const s = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), /[.!?]$/.test(cut) ? cut.length - 1 : -1);
  if (s >= 60) return cut.slice(0, s + 1);
  const w = cut.lastIndexOf(' ', max - 1);
  return `${cut.slice(0, w > 40 ? w : max - 1).replace(/[\s,;:]+$/, '')}…`;
}

// ================================================================ S4 plain-words moves

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A chess.js verbose move in plain words with the notation in brackets, e.g. "take the pawn on d5 with your queen,
 * giving check (Qxd5+)". poss: 'your' | 'their' (whose piece moves). form 'imp' = "take ...", 'ing' = "taking ...".
 */
export function plainMoveOf(mv, poss = 'your', form = 'imp') {
  const ing = form === 'ing';
  const verb = (imp, g) => (ing ? g : imp);
  const piece = PIECE_NAME[mv.piece];
  let core;
  if (mv.flags.includes('k')) core = `${verb('castle', 'castling')} kingside`;
  else if (mv.flags.includes('q')) core = `${verb('castle', 'castling')} queenside`;
  else if (mv.flags.includes('e')) core = `${verb('take', 'taking')} the pawn on ${mv.to[0]}${mv.from[1]} with ${poss} pawn, en passant`;
  else if (mv.captured) core = `${verb('take', 'taking')} the ${PIECE_NAME[mv.captured]} on ${mv.to} with ${poss} ${piece}`;
  else core = `${verb('move', 'moving')} ${poss} ${piece} from ${mv.from} to ${mv.to}`;
  if (mv.promotion) core += ` and ${verb('promote', 'promoting')} to a ${PIECE_NAME[mv.promotion]}`;
  let tail = '';
  if (/#$/.test(mv.san)) tail = ', checkmate';
  else if (/\+$/.test(mv.san)) tail = ', giving check';
  return `${core}${tail} (${mv.san})`;
}

/** plainMoveOf for a UCI move played from `fen`; falls back to the bare notation when it cannot be replayed. */
function plainUci(fen, uci, poss, form) {
  try {
    const mv = playUci(new Chess(fen), uci);
    return plainMoveOf(mv, poss, form);
  } catch (_) { return uci; }
}

// ================================================================ K5 fallback (engine facts only)

/**
 * Engine-only text for kind 'plan' | 'why-move' | 'why-puzzle'. Built from the packet alone, so it is always
 * correct. extra: {trigger, themes, solutionSan}. Returns {text, highlights, arrows, fallback:true}; a plan also
 * has {strategy, tactics} (text = strategy).
 */
export function fallback(kind, packet, extra = {}) {
  const make = (text, highlights = [], arrows = [], more = {}) => ({
    text,
    ...more,
    highlights: highlights.filter((h, i) => highlights.findIndex((x) => x.square === h.square) === i).slice(0, MAX_HIGHLIGHTS),
    arrows: arrows.slice(0, MAX_ARROWS),
    fallback: true,
  });
  if (kind === 'why-puzzle') return puzzleFallback(packet, extra, make);
  if (kind === 'why-move' && packet.move) return whyMoveFallback(packet, make);
  return planFallback(packet, extra, make);
}

function puzzleFallback(p, extra, make) {
  const sol = extra.solutionSan || [];
  const themes = (extra.themes || []).filter(Boolean);
  let lead = 'Look for the forcing moves: checks, captures and threats.';
  if (sol.length) {
    lead = `The solution is ${sol.join(' ')}.`;
    try {
      const c = new Chess(p.fen);
      const first = c.turn();
      const parts = sol.slice(0, 3).map((san, i) => {
        const mover = c.turn();
        const mv = c.move(san);
        const poss = mover === (p.userColor || first) ? 'your' : 'their';
        return `${i === 0 ? 'Start by' : mover === (p.userColor || first) ? 'Then keep going by' : 'They answer by'} ${plainMoveOf(mv, poss, 'ing')}`;
      });
      lead = `${parts.join('. ')}.`;
    } catch (_) { /* keep the bare list */ }
  }
  return make(`${lead}${themes.length ? ` The idea: ${themes.join(', ')}.` : ''}`);
}

const FILE_WORD = (f) => `${f}-file`;

/** Big plan sentences from the strategy facts of the user's side, most useful first. */
function strategySentences(p) {
  const st = p.strategy;
  if (!st) return [];
  const me = p.userColor;
  const mine = st[me];
  const theirs = st[other(me)];
  const out = [];
  if (p.phase !== 'endgame' && !mine.castled && mine.canCastle) out.push('Castle soon — your king is still in the centre.');
  else if (p.phase !== 'endgame' && !mine.castled && !mine.canCastle) out.push('Your king cannot castle any more: keep it covered and connect your rooks.');
  const openFile = st.open && st.open[0];
  if (openFile && mine.rooks) out.push(`Your rook belongs on the open ${FILE_WORD(openFile)}.`);
  else if (mine.halfOpen.length && mine.rooks) out.push(`Put a rook on the half-open ${FILE_WORD(mine.halfOpen[0])}: it points at their pawn.`);
  if (mine.passed.length) out.push(`Support your passed pawn on ${mine.passed[0]} and push it.`);
  if (theirs.passed.length) out.push(`Stop their passed pawn on ${theirs.passed[0]}.`);
  if (theirs.isolated.length) out.push(`Their isolated pawn on ${theirs.isolated[0]} is a long-term target.`);
  else if (theirs.doubled.length) out.push(`Their doubled pawns on the ${FILE_WORD(theirs.doubled[0])} are weak: aim at them.`);
  if (mine.isolated.length) out.push(`Keep your isolated pawn on ${mine.isolated[0]} protected.`);
  if (mine.bishopPair && !theirs.bishopPair) out.push('You have both bishops: open the position and keep them.');
  if (p.phase === 'middlegame' && mine.home > 0) out.push(`Develop your ${mine.home} minor piece${mine.home === 1 ? '' : 's'} still at home.`);
  return out;
}

function planFallback(p, extra, make) {
  const me = p.userColor;
  const mine = p.hanging[me] || [];
  const theirs = p.hanging[other(me)] || [];
  const diff = (me === 'w' ? 1 : -1) * p.material.diff;
  const hl = [];
  // ---- big plan: phase rule + strategy facts
  const mineF = p.strategy ? p.strategy[me] : null;
  let body;
  if (extra.trigger === 'king-cover') {
    body = 'Keep your king safe: do not push the pawns in front of it any further, and trade off the pieces that attack it.';
  } else if (p.phase === 'opening') {
    const items = [];
    if (!mineF || mineF.home >= 3) items.push('develop your knights and bishops');
    else if (mineF.home > 0) items.push('develop your remaining minor pieces');
    if (!mineF || (!mineF.castled && mineF.canCastle)) items.push('castle');
    items.push('fight for the centre');
    if (mineF && !mineF.canCastle) items.push('keep your king safe behind its pawns');
    const last = items.pop();
    body = `${cap(items.length ? `${items.join(', ')}${items.length > 1 ? ',' : ''} and ${last}` : last)}.`;
    (me === 'w' ? ['d4', 'e4'] : ['d5', 'e5']).forEach((sq) => hl.push({ square: sq, tone: 'key' }));
  } else if (p.phase === 'endgame') {
    if (!mineF) body = 'Bring your king to the middle and push your passed pawns.';
    else if (mineF.passed.length) body = `Bring your king to the middle and push your passed pawn${mineF.passed.length > 1 ? 's' : ''} on ${mineF.passed.join(', ')}.`;
    else body = 'Bring your king to the middle and try to create a passed pawn.';
  } else {
    body = 'Bring every piece into play, keep your king safe, and look for loose enemy pieces.';
  }
  const parts = [body];
  const trade = diff >= 3 ? 'You are ahead in material, so trade pieces.' : diff <= -3 ? 'You are behind in material, so keep pieces on and look for tricks.' : '';
  if (trade) parts.push(trade);
  for (const sentence of strategySentences(p)) {
    if (`${parts.join(' ')} ${sentence}`.length <= MAX_PART) parts.push(sentence);
  }
  const joined = parts.join(' ');
  const strategy = joined.length > MAX_PART ? shorten(joined, MAX_PART) : joined;
  // ---- right now, most important first; a sentence is added only while the whole still fits MAX_PART
  const arrows = [];
  const chess = newChess(p.fen);
  const tac = [];
  const add = (...variants) => {
    for (const v of variants) {
      if (!v) continue;
      if ((tac.length ? `${tac.join(' ')} ${v}` : v).length <= MAX_PART) { tac.push(v); return true; }
    }
    return false;
  };
  if (p.mate > 0 && p.side === me) add(`You have a forced checkmate in ${p.mate}: look at every check and capture.`);
  else if (p.mate > 0) add(`${NAME[p.side]} threatens checkmate in ${p.mate}: look at every check against your king.`);
  if (p.side === me && chess.isCheck()) {
    const ksq = chess.board().flat().find((x) => x && x.type === 'k' && x.color === me).square;
    const checkers = chess.attackers(ksq, other(me)).map((sq) => ({ sq, t: chess.get(sq).type }));
    if (checkers.length === 1) {
      const one = checkers[0];
      const slider = ['b', 'r', 'q'].includes(one.t);
      const nm = `${PIECE_NAME[one.t]} on ${one.sq}`;
      add(`You are in check from the ${nm}: move your king${slider ? ', block the check' : ''} or take the ${PIECE_NAME[one.t]}.`, `You are in check from the ${nm}: get out of check.`);
      hl.unshift({ square: one.sq, tone: 'weak' });
    } else {
      add(`You are in check from the ${checkers.map((x) => `${PIECE_NAME[x.t]} on ${x.sq}`).join(' and the ')}: move your king.`, 'You are in check twice: move your king.');
    }
  }
  if (mine.length) {
    add(`Your ${mine[0].piece} on ${mine[0].square} is attacked and not defended: protect it or move it first.`,
      `Your ${mine[0].piece} on ${mine[0].square} is attacked and loose: save it.`);
    hl.unshift({ square: mine[0].square, tone: 'weak' });
  }
  // a defended piece attacked by a cheaper enemy piece still loses material
  const looseSq = new Set(mine.map((x) => x.square));
  let cheap = null;
  chess.board().flat().forEach((x) => {
    if (!x || x.color !== me || x.type === 'k' || looseSq.has(x.square)) return;
    const low = chess.attackers(x.square, other(me)).map((sq) => ({ sq, type: chess.get(sq).type })).filter((y) => VALUE[y.type] < VALUE[x.type]);
    if (low.length && (!cheap || VALUE[x.type] > VALUE[cheap.x.type])) cheap = { x, by: low.sort((u, v) => VALUE[u.type] - VALUE[v.type])[0] };
  });
  if (cheap) {
    const nm = `${PIECE_NAME[cheap.x.type]} on ${cheap.x.square}`;
    if (add(`Your ${nm} is attacked by a ${PIECE_NAME[cheap.by.type]} on ${cheap.by.sq}: move it, or you lose more than you win.`, `Your ${nm} is attacked by a cheaper piece: move it.`) && !mine.length) hl.unshift({ square: cheap.x.square, tone: 'weak' });
  }
  if (theirs.length) {
    const cmv = p.side === me ? captureMove(p.fen, theirs[0].square) : null;
    const base = `Their ${theirs[0].piece} on ${theirs[0].square} is undefended`;
    if (add(cmv ? `${base}: you can ${plainMoveOf(cmv, 'your')}.` : '', `${base}: attack it.`) && !mine.length) hl.unshift({ square: theirs[0].square, tone: 'target' });
  }
  const tactics = tac.length ? tac.join(' ') : 'Nothing urgent — follow the big plan.';
  return make(strategy, hl, arrows, { strategy, tactics });
}

function whyMoveFallback(p, make) {
  const me = p.userColor;
  const mover = p.mover || other(p.side);
  const moverName = mover === me ? 'you' : NAME[mover];
  const oppName = NAME[p.side];
  const reply = p.reply || null;
  const poss = mover === me ? 'your' : 'their';
  const oppPoss = mover === me ? 'their' : 'your';
  const arrowOf = (m) => (m && m.uci ? [{ from: m.uci.slice(0, 2), to: m.uci.slice(2, 4) }] : []);
  // the move in question in plain words ("moving your knight from c3 to b5 (Nb5)")
  const mv = p.beforeFen ? plainUci(p.beforeFen, p.move.uci, poss, 'ing') : `this move (${p.move.san})`;
  const best = p.best ? (p.beforeFen ? plainUci(p.beforeFen, p.best.uci, poss, 'ing') : `${p.best.san}`) : '';

  // 1. the opponent now has a forced mate
  if (p.mate > 0 && reply) {
    const first = plainUci(p.fen, reply.uci, oppPoss === 'their' ? 'their' : 'your', 'imp');
    return make(`After this, ${oppName} has mate in ${p.mate}. It starts with: ${oppName} can ${first}.`, [], arrowOf(reply));
  }
  if (p.mate === 0) return make(`${cap(mv)} is checkmate.`);
  // 2. material is lost and not won back
  const loss = lostPiece(p);
  if (loss) {
    const take = plainUci(p.fen, loss.uci, oppPoss, 'imp');
    return make(`This loses a ${loss.piece}: ${oppName} can ${take}, and ${mover === me ? 'you cannot' : `${NAME[mover]} cannot`} win it back.`, [{ square: loss.square, tone: 'weak' }], arrowOf(reply));
  }
  // 3. a piece of the mover became undefended
  const was = new Set(((p.hangingBefore || {})[mover] || []).map((h) => h.square));
  const newly = (p.hanging[mover] || []).filter((h) => !was.has(h.square));
  for (const h of newly) {
    const cmv = captureMove(p.fen, h.square);
    if (cmv) {
      return make(`${cap(mv)} leaves ${mover === me ? 'your' : `${NAME[mover]}'s`} ${h.piece} on ${h.square} undefended: ${oppName} can ${plainMoveOf(cmv, oppPoss)}.`, [{ square: h.square, tone: 'weak' }], arrowOf(reply));
    }
  }
  // 4. judge by the engine's numbers
  if (p.best && p.best.uci === p.move.uci) {
    return make(`${cap(mv)} is the engine's top choice here. Good move.`, [], []);
  }
  const drop = p.winBefore !== undefined && p.winAfter !== undefined ? p.winBefore - p.winAfter : 0;
  if (p.best && drop >= 10) {
    return make(`${cap(mv)} lowers ${moverName === 'you' ? 'your' : `${moverName}'s`} winning chances from ${Math.round(p.winBefore)}% to ${Math.round(p.winAfter)}%. The engine prefers ${best}.`, [], arrowOf(p.best));
  }
  if (p.best) return make(`${cap(mv)} is fine. The engine slightly prefers ${best}.`, [], arrowOf(p.best));
  return make(`${cap(mv)} is playable.`);
}

/** The best piece the opponent wins with its reply that the mover cannot win back (within the engine line). */
function lostPiece(p) {
  const reply = p.reply;
  if (!reply || !reply.pvUci || !reply.pvUci.length) return null;
  const c = new Chess(p.fen);
  const mover = p.mover || other(p.side);
  const before = counts(c).m;
  let mv;
  try { mv = playUci(c, reply.pvUci[0]); } catch (_) { return null; }
  if (!mv.captured || mv.captured === 'p') return null; // only pieces get this wording
  let k = 1;
  if (reply.pvUci[1]) { try { playUci(c, reply.pvUci[1]); k = 2; } catch (_) { /* keep */ } }
  const after = counts(c).m;
  const net = (after[mover] - before[mover]) - (after[other(mover)] - before[other(mover)]);
  if (k < 2 && !c.isCheckmate()) return null; // no recapture info: do not claim
  if (net > -2) return null;
  return { piece: PIECE_NAME[mv.captured], uci: reply.pvUci[0], square: mv.to };
}

/** The cheapest capture of the piece on `square` for the side to move in `fen` (chess.js verbose move), or null. */
function captureMove(fen, square) {
  const c = new Chess(fen);
  const caps = c.moves({ verbose: true }).filter((m) => m.to === square && m.captured);
  caps.sort((a, b) => VALUE[a.piece] - VALUE[b.piece]);
  return caps.length ? caps[0] : null;
}

// ================================================================ K4 Coach: cache, cap, errors

const DENIED_CODES = ['not_granted', 'sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed'];

function localDay(ms) {
  const d = new Date(ms);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

function abortError() {
  const e = new Error('cancelled');
  e.name = 'AbortError';
  e.code = 'cancelled';
  return e;
}

export class Coach {
  /**
   * ask: async (prompt, {signal}) => object|string, or null (no Claude). storage: {load(key, fallback), save(key, value)}
   * (storage.js shape; omitted = in memory). now: () => ms (default Date.now).
   */
  constructor({ ask = null, storage = null, now = Date.now } = {}) {
    this.ask = typeof ask === 'function' ? ask : null;
    this.now = now;
    const mem = new Map();
    this.storage = storage || { load: (k, f) => (mem.has(k) ? mem.get(k) : f), save: (k, v) => { mem.set(k, v); return true; } };
    this.denied = false; // latched for the rest of the visit (not persisted)
  }

  setAsk(ask) { this.ask = typeof ask === 'function' ? ask : null; this.denied = false; }

  _state() {
    const s = this.storage.load(STORE_KEY, null);
    const day = localDay(this.now());
    if (!s || typeof s !== 'object' || s.day !== day || !Number.isFinite(s.calls)) return { day, calls: 0 };
    return { day, calls: s.calls };
  }

  /** Claude calls made today (local date). */
  callsToday() { return this._state().calls; }

  _count() {
    const s = this._state();
    this.storage.save(STORE_KEY, { day: s.day, calls: s.calls + 1 });
  }

  _cacheList() {
    const l = this.storage.load(CACHE_KEY, []);
    return Array.isArray(l) ? l.filter((e) => Array.isArray(e) && typeof e[0] === 'string' && e[1] && typeof e[1].text === 'string') : [];
  }

  // plans carry a version: answers cached before M5b have one text only, and must not block a new two-part answer
  static cacheKey(kind, packet) { return `${kind === 'plan' ? `plan${PLAN_VERSION}` : kind}|${packet.fen}|${(packet.move && packet.move.uci) || ''}`; }

  _cacheGet(key) {
    const l = this._cacheList();
    const i = l.findIndex((e) => e[0] === key);
    if (i < 0) return null;
    const [entry] = l.splice(i, 1);
    l.push(entry); // most recently used last
    this.storage.save(CACHE_KEY, l);
    return entry[1];
  }

  _cacheDrop(key) {
    this.storage.save(CACHE_KEY, this._cacheList().filter((e) => e[0] !== key));
  }

  _cachePut(key, answer) {
    const l = this._cacheList().filter((e) => e[0] !== key);
    l.push([key, answer]);
    while (l.length > CACHE_MAX) l.shift();
    this.storage.save(CACHE_KEY, l);
  }

  /**
   * Ask for an explanation / plan. Always resolves with {text, highlights, arrows, fallback, reason?, notice?}
   * (reason: 'no-claude' | 'cap' | 'rate' | 'denied' | 'bad-answer'); rejects only with an AbortError when
   * opts.signal was aborted. extra goes to buildPrompt (and trigger/themes/solutionSan to the fallback).
   */
  async request(kind, packet, { signal, extra = {} } = {}) {
    const fb = (reason, notice) => ({ ...fallback(kind, packet, extra), fallback: true, reason, ...(notice ? { notice } : {}) });
    if (signal && signal.aborted) throw abortError();
    const key = Coach.cacheKey(kind, packet);
    const cached = this._cacheGet(key);
    // storage is untrusted (older versions, hand edits): re-validate before anything is drawn (K3)
    const hit = cached && validateAnswer(cached, packet.fen, { allowFrom: allowFromSquares(packet) });
    if (cached && !hit) this._cacheDrop(key);
    if (hit) return { ...(kind === 'plan' ? asPlan(hit) : hit), fallback: false };
    if (!this.ask) return fb('no-claude');
    if (this.denied) return fb('denied');
    if (this._state().calls >= DAILY_CAP) return fb('cap', NOTICE_CAP);

    let prompt;
    try { prompt = buildPrompt(kind, packet, extra); } catch (_) { return fb('bad-answer'); }
    this._count();
    let raw;
    try {
      raw = await this.ask(prompt, { signal });
    } catch (e) {
      if ((signal && signal.aborted) || (e && (e.code === 'cancelled' || e.name === 'AbortError'))) throw abortError();
      const code = e && e.code;
      if (DENIED_CODES.includes(code)) { this.denied = true; return fb('denied'); }
      if (code === 'rate_limited') return fb('rate', NOTICE_RATE);
      return fb('bad-answer');
    }
    if (signal && signal.aborted) throw abortError();
    let json = raw;
    if (typeof raw === 'string') { try { json = parseJsonText(raw); } catch (_) { return fb('bad-answer'); } }
    const ok = validateAnswer(json, packet.fen, { allowFrom: allowFromSquares(packet) });
    if (!ok) return fb('bad-answer');
    this._cachePut(key, ok); // as validated: an old-shape answer stays valid when read back
    return { ...(kind === 'plan' ? asPlan(ok) : ok), fallback: false };
  }
}

function allowFromSquares(p) {
  const sq = new Set();
  const add = (u) => { if (typeof u === 'string' && u.length >= 4) sq.add(u.slice(0, 2)); };
  add(p.move && p.move.uci);
  add(p.best && p.best.uci);
  (p.pvUci || []).forEach(add);
  if (p.reply) { add(p.reply.uci); (p.reply.pvUci || []).forEach(add); }
  return [...sq];
}
