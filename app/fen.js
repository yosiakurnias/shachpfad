// fen.js — strict position validation (no DOM). Used by the game, the engine and saved-game restore.
//
// chess.js accepts some positions that cannot arise in a real game and that crash Stockfish
// (e.g. the side NOT to move is in check). checkFen() rejects those too.

import { Chess, validateFen } from './vendor/chess.js';

/** Returns { ok: true } or { ok: false, error: 'reason' }. */
export function checkFen(fen) {
  if (typeof fen !== 'string' || fen.length > 120) return { ok: false, error: 'not a FEN string' };
  const f = fen.trim().replace(/\s+/g, ' ');
  const syntax = validateFen(f);
  if (!syntax.ok) return { ok: false, error: syntax.error || 'invalid FEN' };

  const [placement, turn] = f.split(' ');
  const rows = placement.split('/');
  const count = {};
  let pawnOnBackRank = false;
  rows.forEach((row, i) => {
    for (const ch of row) {
      if (/\d/.test(ch)) continue;
      count[ch] = (count[ch] || 0) + 1;
      if ((ch === 'p' || ch === 'P') && (i === 0 || i === 7)) pawnOnBackRank = true;
    }
  });
  if ((count.K || 0) !== 1) return { ok: false, error: `White must have exactly one king (has ${count.K || 0})` };
  if ((count.k || 0) !== 1) return { ok: false, error: `Black must have exactly one king (has ${count.k || 0})` };
  if (pawnOnBackRank) return { ok: false, error: 'Pawns cannot stand on the first or last rank' };
  if ((count.P || 0) > 8 || (count.p || 0) > 8) return { ok: false, error: 'More than 8 pawns for one side' };
  const total = (c) => Object.entries(count).filter(([k]) => (c === 'w' ? k === k.toUpperCase() : k === k.toLowerCase())).reduce((a, [, n]) => a + n, 0);
  if (total('w') > 16 || total('b') > 16) return { ok: false, error: 'More than 16 pieces for one side' };

  let chess;
  try {
    chess = new Chess(f);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'invalid FEN' };
  }
  // The side that just moved must not have left its own king in check.
  const other = turn === 'w' ? 'b' : 'w';
  let kingSq = null;
  chess.board().forEach((row) => row.forEach((p) => { if (p && p.type === 'k' && p.color === other) kingSq = p.square; }));
  if (kingSq && chess.isAttacked(kingSq, turn)) {
    return { ok: false, error: `${other === 'w' ? 'White' : 'Black'} is in check but it is not their move` };
  }
  return { ok: true };
}

export function isValidFen(fen) { return checkFen(fen).ok; }

export function isUci(s) { return typeof s === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(s); }
