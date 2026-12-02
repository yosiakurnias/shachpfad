// puzzles.js — puzzle rating, selection and per-puzzle state machine. No DOM access here.
//
// Puzzles use the compact format of app/puzzles/puzzles.json: [id, fen, moves, rating, themes]
// (Lichess semantics: fen is the position BEFORE the opponent's move, moves[0] is the opponent's move).

import { Chess } from './vendor/chess.js';
import { checkFen, isUci } from './fen.js';

// ---------------------------------------------------------------- rating (R1)

const Q = Math.LN10 / 400;
const PUZZLE_RD = 80;
export const RATING_START = 800;
export const RD_START = 350;
export const RD_MIN = 60;
export const RD_MAX = 350;

const gOf = (rd) => 1 / Math.sqrt(1 + (3 * Q * Q * rd * rd) / (Math.PI * Math.PI));

/** Glicko-1 single-game update. score: 1 = solved, 0 = failed. Returns {rating, rd} (unrounded). */
export function rate({ rating, rd }, puzzleRating, score) {
  const g = gOf(PUZZLE_RD);
  const e = 1 / (1 + 10 ** (-g * (rating - puzzleRating) / 400));
  const d2 = 1 / (Q * Q * g * g * e * (1 - e));
  const post = 1 / (1 / (rd * rd) + 1 / d2);
  return {
    rating: rating + Q * post * g * (score - e),
    rd: Math.min(RD_MAX, Math.max(RD_MIN, Math.sqrt(post))),
  };
}

// ---------------------------------------------------------------- themes (D4)

export const THEMES = [
  { key: 'all', name: 'Mixed' },
  { key: 'mateIn1', name: 'Mate in 1' },
  { key: 'mateIn2', name: 'Mate in 2' },
  { key: 'backRankMate', name: 'Back-rank mate' },
  { key: 'fork', name: 'Fork' },
  { key: 'pin', name: 'Pin' },
  { key: 'skewer', name: 'Skewer' },
  { key: 'discoveredAttack', name: 'Discovered attack' },
  { key: 'hangingPiece', name: 'Hanging piece' },
  { key: 'trappedPiece', name: 'Trapped piece' },
  { key: 'capturingDefender', name: 'Removing the defender' },
  { key: 'deflection', name: 'Deflection' },
  { key: 'promotion', name: 'Promotion' },
];

const THEME_KEYS = new Set(THEMES.map((t) => t.key));

// ---------------------------------------------------------------- selection (S1)

const inFilter = (p, filter) => filter === 'all' || !filter || String(p[4] || '').split(' ').includes(filter);

/**
 * Next puzzle: unattempted within ±100 of `rating` (widening by 100 until found); when everything in the
 * filter was attempted, the least recently seen one. An empty filter falls back to all puzzles.
 * `attempts` = [{id, t}], `rng` = () => [0,1). Returns null only for an empty puzzle list.
 */
export function pickNext(puzzles, { rating = RATING_START, filter = 'all', attempts = [], rng = Math.random } = {}) {
  if (!Array.isArray(puzzles) || !puzzles.length) return null;
  let pool = puzzles.filter((p) => inFilter(p, filter));
  if (!pool.length) pool = puzzles;
  const lastSeen = new Map();
  for (const a of attempts || []) {
    if (a && typeof a.id === 'string') lastSeen.set(a.id, Math.max(lastSeen.get(a.id) ?? -Infinity, Number.isFinite(a.t) ? a.t : 0));
  }
  const fresh = pool.filter((p) => !lastSeen.has(p[0]));
  const pickFrom = (list) => list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
  if (fresh.length) {
    const far = Math.max(...fresh.map((p) => Math.abs(p[3] - rating)));
    for (let w = 100; ; w += 100) {
      const near = fresh.filter((p) => Math.abs(p[3] - rating) <= w);
      if (near.length) return pickFrom(near);
      if (w > far + 100) return pickFrom(fresh); // unreachable guard (non-numeric ratings)
    }
  }
  let oldest = Infinity;
  for (const p of pool) oldest = Math.min(oldest, lastSeen.get(p[0]));
  return pickFrom(pool.filter((p) => lastSeen.get(p[0]) === oldest));
}

// ---------------------------------------------------------------- one puzzle (P1–P5)

export class PuzzleRun {
  /** Throws if the FEN fails checkFen() or the move list is malformed / illegal. */
  constructor(puzzle) {
    if (!Array.isArray(puzzle)) throw new Error('puzzle must be [id, fen, moves, rating, themes]');
    const [id, fen, movesStr, rating, themes] = puzzle;
    const v = checkFen(fen);
    if (!v.ok) throw new Error(`puzzle ${id}: ${v.error}`);
    const moves = typeof movesStr === 'string' ? movesStr.trim().split(/\s+/) : [];
    if (moves.length < 2 || !moves.every(isUci)) throw new Error(`puzzle ${id}: bad move list`);
    const probe = new Chess(fen);
    for (const u of moves) {
      try {
        probe.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      } catch (_) {
        throw new Error(`puzzle ${id}: illegal move ${u}`);
      }
    }
    this.id = id;
    this.startFen = fen;
    this.rating = rating;
    this.themes = themes;
    this.moves = moves;
    this.color = new Chess(fen).turn() === 'w' ? 'b' : 'w'; // the solver moves after the opponent's first move
    this.reset();
  }

  /** Back to the start: opponent's first move pending, no hint used, nothing played. */
  reset() {
    this.chess = new Chess(this.startFen);
    this.idx = 0;
    this.state = 'opponent'; // 'opponent' | 'user' | 'solved' | 'failed'
    this.hintUsed = false;
    this.hintStep = 0;
    this.userMoves = 0; // correct user moves played so far
    this.wrongMove = null; // uci of the move that failed the puzzle (position stays before it)
  }

  fen() { return this.chess.fen(); }

  /** Plays and returns the next opponent move (uci), or null if it is not the opponent's turn. */
  opponentMove() {
    if (this.state !== 'opponent') return null;
    const u = this.moves[this.idx];
    this.chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    this.idx += 1;
    this.hintStep = 0;
    this.state = this.idx >= this.moves.length ? 'solved' : 'user';
    return u;
  }

  /**
   * The user plays `uci`. 'correct' (more to come), 'solved' (last move or checkmate), 'wrong' (puzzle
   * failed; position left unchanged), or null if ignored (not the user's turn, malformed or illegal move).
   */
  tryMove(uci) {
    if (this.state !== 'user' || !isUci(uci)) return null;
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promo = uci[4] || '';
    const legal = this.chess.moves({ verbose: true }).some((m) => m.from === from && m.to === to && (m.promotion || '') === promo);
    if (!legal) return null;
    const exact = uci === this.moves[this.idx];
    this.chess.move({ from, to, promotion: promo || undefined });
    if (!exact && !this.chess.isCheckmate()) {
      this.chess.undo();
      this.state = 'failed';
      this.wrongMove = uci;
      return 'wrong';
    }
    this.idx += 1;
    this.userMoves += 1;
    this.hintStep = 0;
    if (this.chess.isCheckmate() || this.idx >= this.moves.length) {
      this.state = 'solved';
      return 'solved';
    }
    this.state = 'opponent';
    return 'correct';
  }

  /** Step 1 shows the from-square, step 2 the whole move. Any call marks hintUsed. Null unless it is the user's turn. */
  hint() {
    if (this.state !== 'user') return null;
    this.hintUsed = true;
    this.hintStep = Math.min(2, this.hintStep + 1);
    const u = this.moves[this.idx];
    return { step: this.hintStep, from: u.slice(0, 2), to: u.slice(2, 4) };
  }

  /** Remaining solution moves (uci) from the current position; includes the opponent's replies. */
  solutionRemaining() { return this.state === 'solved' ? [] : this.moves.slice(this.idx); }
}

// ---------------------------------------------------------------- persistence (V1)

export const STORAGE_KEY = 'puzzles.v1'; // storage.js prefixes it: schachpfad.puzzles.v1
export const MAX_ATTEMPTS = 1000;
const MAX_SEEN = 5000;

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const num = (x, dflt) => (typeof x === 'number' && Number.isFinite(x) ? x : dflt);
const count = (x) => (Number.isInteger(x) && x >= 0 && x < 1e6 ? x : 0);
const goodId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(s);

/**
 * Anything → a safe progress object:
 * {rating, rd, filter, attempts:[{id,result,delta,t}], seen:[id], today:{date,solved,tried}, current:null|{id,rated}}
 */
export function sanitizeProgress(raw) {
  const r = isObj(raw) ? raw : {};
  const attempts = (Array.isArray(r.attempts) ? r.attempts : [])
    .filter((a) => isObj(a) && goodId(a.id) && (a.result === 'solved' || a.result === 'failed') && Number.isFinite(a.delta) && Number.isFinite(a.t))
    .map((a) => ({ id: a.id, result: a.result, delta: a.delta, t: a.t }))
    .slice(-MAX_ATTEMPTS);
  const seen = [...new Set((Array.isArray(r.seen) ? r.seen : []).filter(goodId))].slice(-MAX_SEEN);
  const t = isObj(r.today) ? r.today : {};
  const today = /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? { date: t.date, solved: count(t.solved), tried: count(t.tried) } : { date: '', solved: 0, tried: 0 };
  if (today.solved > today.tried) today.solved = today.tried;
  const c = isObj(r.current) && goodId(r.current.id) ? { id: r.current.id, rated: r.current.rated === true } : null;
  return {
    rating: clamp(num(r.rating, RATING_START), 0, 4000),
    rd: clamp(num(r.rd, RD_START), RD_MIN, RD_MAX),
    filter: THEME_KEYS.has(r.filter) ? r.filter : 'all',
    attempts,
    seen,
    today,
    current: c,
  };
}
