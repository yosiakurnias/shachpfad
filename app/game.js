// game.js — game state and rules (wraps chess.js). No DOM access here.

import { Chess } from './vendor/chess.js';
import { checkFen, isUci } from './fen.js';

const NAMES = { w: 'White', b: 'Black' };

export class Game {
  constructor(fen) {
    this.chess = new Chess();
    this.startFen = this.chess.fen();
    this.resigned = null; // colour that resigned, if any
    this.listeners = new Set();
    if (fen) this.load(fen);
  }

  onChange(cb) { this.listeners.add(cb); return () => this.listeners.delete(cb); }

  _emit() { const s = this.state(); this.listeners.forEach((cb) => cb(s)); }

  reset() { this.chess.reset(); this.startFen = this.chess.fen(); this.resigned = null; this._emit(); }

  /** Load a FEN. Returns true on success; illegal positions are refused (state unchanged, see lastError). */
  load(fen) {
    const v = checkFen(fen);
    if (!v.ok) { this.lastError = v.error; return false; }
    try {
      this.chess.load(fen);
    } catch (_) {
      return false;
    }
    this.startFen = this.chess.fen();
    this.resigned = null;
    this._emit();
    return true;
  }

  /** Rebuild a game from a start FEN and UCI moves (e.g. after a reload). False if anything is invalid. */
  loadHistory(startFen, uciMoves = [], resigned = null) {
    const v = checkFen(startFen);
    if (!v.ok) { this.lastError = v.error; return false; }
    if (!Array.isArray(uciMoves) || !uciMoves.every(isUci)) { this.lastError = 'bad move list'; return false; }
    const c = new Chess();
    try {
      c.load(startFen);
      for (const u of uciMoves) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    } catch (_) {
      return false;
    }
    this.chess = c;
    this.startFen = startFen;
    this.resigned = resigned === 'w' || resigned === 'b' ? resigned : null;
    this._emit();
    return true;
  }

  /** UCI moves played since the start position. */
  uciHistory() {
    return this.chess.history({ verbose: true }).map((m) => m.from + m.to + (m.promotion || ''));
  }

  /** The side `color` ('w'|'b') resigns. */
  resign(color) {
    if (this.result()) return false;
    this.resigned = color;
    this._emit();
    return true;
  }

  fen() { return this.chess.fen(); }

  turn() { return this.chess.turn(); }

  /** Legal destinations grouped by origin: { e2: [{to:'e4', capture:false}, ...] } */
  dests() {
    const out = {};
    if (this.result()) return out;
    for (const m of this.chess.moves({ verbose: true })) {
      const list = out[m.from] || (out[m.from] = []);
      if (!list.find((d) => d.to === m.to)) {
        list.push({ to: m.to, capture: m.flags.includes('c') || m.flags.includes('e') });
      }
    }
    return out;
  }

  isLegal(from, to) {
    return this.chess.moves({ verbose: true }).some((m) => m.from === from && m.to === to);
  }

  /** True if from->to is a legal pawn move that needs a promotion piece. */
  needsPromotion(from, to) {
    return this.chess.moves({ verbose: true }).some((m) => m.from === from && m.to === to && m.promotion);
  }

  /** Try a move. Returns the chess.js move object or null if illegal (no state change). */
  move({ from, to, promotion }) {
    if (this.result()) return null;
    const legal = this.chess.moves({ verbose: true }).find(
      (m) => m.from === from && m.to === to && (!m.promotion || m.promotion === (promotion || '').toLowerCase()),
    );
    if (!legal) return null;
    let res = null;
    try {
      res = this.chess.move({ from, to, promotion: legal.promotion });
    } catch (_) {
      return null;
    }
    this._emit();
    return res;
  }

  /** Undo one ply. Returns the undone move or null. */
  undo() {
    const m = this.chess.undo();
    this.resigned = null;
    if (m) this._emit();
    return m;
  }

  history() { return this.chess.history(); }

  lastMove() {
    const h = this.chess.history({ verbose: true });
    const m = h[h.length - 1];
    return m ? [m.from, m.to] : null;
  }

  kingSquare(color) {
    const board = this.chess.board();
    for (const row of board) for (const p of row) if (p && p.type === 'k' && p.color === color) return p.square;
    return null;
  }

  /** Result info, or null while the game is running. */
  result() {
    const c = this.chess;
    if (this.resigned) {
      const winner = this.resigned === 'w' ? 'b' : 'w';
      return { reason: 'resign', winner, score: winner === 'w' ? '1-0' : '0-1', title: `${NAMES[this.resigned]} resigned — ${NAMES[winner]} wins`, detail: `${NAMES[this.resigned]} gave up the game.` };
    }
    if (c.isCheckmate()) {
      const winner = c.turn() === 'w' ? 'b' : 'w';
      return { reason: 'checkmate', winner, score: winner === 'w' ? '1-0' : '0-1', title: `Checkmate — ${NAMES[winner]} wins`, detail: `${NAMES[c.turn()]} is in check and has no legal move.` };
    }
    if (c.isStalemate()) {
      return { reason: 'stalemate', winner: null, score: '½-½', title: 'Draw by stalemate', detail: `${NAMES[c.turn()]} is not in check but has no legal move.` };
    }
    if (c.isInsufficientMaterial()) {
      return { reason: 'insufficient', winner: null, score: '½-½', title: 'Draw — insufficient material', detail: 'Neither side has enough pieces left to checkmate.' };
    }
    if (c.isThreefoldRepetition()) {
      return { reason: 'threefold', winner: null, score: '½-½', title: 'Draw by threefold repetition', detail: 'The same position appeared three times.' };
    }
    if (c.isDrawByFiftyMoves()) {
      return { reason: 'fifty-move', winner: null, score: '½-½', title: 'Draw by the fifty-move rule', detail: 'Fifty moves each without a capture or pawn move.' };
    }
    return null;
  }

  state() {
    const turn = this.chess.turn();
    const inCheck = this.chess.inCheck();
    return {
      fen: this.chess.fen(),
      turn,
      inCheck,
      checkSquare: inCheck ? this.kingSquare(turn) : null,
      lastMove: this.lastMove(),
      history: this.history(),
      result: this.result(),
    };
  }
}
