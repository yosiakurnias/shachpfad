// review.js — game review core: win chance, move classification, whole-game analysis, practice storage model.
// No DOM access here. Scores are always {scoreCp} or {mate} from the SIDE TO MOVE's view (engine.js convention).
//
// Conventions:
//   - A game of N moves has N+1 positions. plies[i] describes position i (before move i+1).
//   - `ply` of a classified move is 1-based (the first move of the game is ply 1; White's moves are odd
//     when the game starts from the standard position).
//   - A terminal position is scored without the engine: checkmate = {mate: 0} (the side to move IS mated),
//     stalemate / other draw = {scoreCp: 0}.

import { Chess } from './vendor/chess.js';
import { checkFen, isUci } from './fen.js';

export const PRACTICE_KEY = 'practice.v1'; // storage.js key (storage.js adds the "schachpfad." prefix)
export const MAX_PRACTICE = 5;
export const LABEL_SYMBOL = { blunder: '??', mistake: '?', inaccuracy: '?!' };

// ---------------------------------------------------------------- C1 / C2 classification

const MATE_CP = 1000;

/** Win chance (0..100) of the side to move for an engine score. Mate counts as +-1000 cp; mate 0 = mated. */
export function winPct(score) {
  let cp = 0;
  if (score && score.mate !== undefined && score.mate !== null) cp = score.mate > 0 ? MATE_CP : -MATE_CP;
  else if (score && Number.isFinite(score.scoreCp)) cp = score.scoreCp;
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

/** Loss (in win-chance points) of a move. before: mover to move; after: opponent to move. May be negative. */
export function moveLoss(beforeScore, afterScore) {
  return winPct(beforeScore) - (100 - winPct(afterScore));
}

/** 'blunder' (>= 30) | 'mistake' (>= 20) | 'inaccuracy' (>= 10) | null */
export function label(loss) {
  if (loss >= 30) return 'blunder';
  if (loss >= 20) return 'mistake';
  if (loss >= 10) return 'inaccuracy';
  return null;
}

const sideOf = (fen) => (fen.split(' ')[1] === 'b' ? 'b' : 'w');

/**
 * Classifies every move of a game. plies = analyseGame().plies (each position carries `uci`, the move played
 * from it, null for the last one). Returns [{ply, san, uci, color, loss, label, best}] for ALL moves; only the
 * user's moves get a label. `best` = the engine's best move in the position BEFORE the move ({uci, san}|null).
 */
export function classifyGame(plies, userColor) {
  const out = [];
  if (!Array.isArray(plies)) return out;
  for (let i = 0; i + 1 < plies.length; i += 1) {
    const before = plies[i];
    const after = plies[i + 1];
    if (!before || !after || !before.uci) continue;
    const chess = new Chess(before.fen);
    const mv = chess.move({ from: before.uci.slice(0, 2), to: before.uci.slice(2, 4), promotion: before.uci[4] });
    const color = sideOf(before.fen);
    const loss = moveLoss(before.score, after.score);
    const mine = color === userColor;
    out.push({
      ply: i + 1,
      san: mv.san,
      uci: before.uci,
      color,
      loss,
      label: mine && !chess.isCheckmate() ? label(loss) : null,
      best: before.best || null,
    });
  }
  return out;
}

/** The first user move labelled mistake or blunder, or null. */
export function firstMistake(classified) {
  return (classified || []).find((m) => m.label === 'mistake' || m.label === 'blunder') || null;
}

// ---------------------------------------------------------------- A1 analysis

function terminalScore(chess) {
  if (chess.isCheckmate()) return { mate: 0 };
  if (chess.isGameOver()) return { scoreCp: 0 }; // stalemate, insufficient material, repetition, 50 moves
  return null;
}

/**
 * Analyses every position of a game with `engine.analyse(fen, {movetime, tag:'analysis'})`.
 * Returns {plies:[{fen, score, best:{uci,san}|null, uci}], complete:true}, or null when cancelled (signal
 * aborted, or the engine's search was stopped from outside). On abort the engine is told engine.stop('analysis')
 * at once, so it is never left busy. Bad input (invalid FEN, illegal move) and engine errors reject.
 * onProgress(done, total) is called after each position (total = N + 1).
 */
export async function analyseGame(engine, startFen, uciMoves, { movetime = 300, onProgress, signal } = {}) {
  const v = checkFen(startFen);
  if (!v.ok) throw new Error(`Invalid position: ${v.error}`);
  // Replay first: an illegal move rejects before any engine time is spent.
  const chess = new Chess(startFen);
  const list = [{ fen: chess.fen(), terminal: terminalScore(chess), uci: null }];
  for (const u of uciMoves || []) {
    if (!isUci(u)) throw new Error(`Bad move: ${u}`);
    chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); // throws when illegal
    list[list.length - 1].uci = u;
    list.push({ fen: chess.fen(), terminal: terminalScore(chess), uci: null });
  }

  const onAbort = () => { try { engine.stop('analysis'); } catch (_) { /* ignore */ } };
  if (signal) {
    if (signal.aborted) return null;
    signal.addEventListener('abort', onAbort);
  }
  try {
    const plies = [];
    for (let i = 0; i < list.length; i += 1) {
      if (signal && signal.aborted) { onAbort(); return null; }
      const pos = list[i];
      if (pos.terminal) {
        plies.push({ fen: pos.fen, score: pos.terminal, best: null, uci: pos.uci });
      } else {
        const lines = await engine.analyse(pos.fen, { movetime, tag: 'analysis' });
        if (signal && signal.aborted) { onAbort(); return null; }
        if (lines === null || lines === undefined) return null; // stopped from outside: never a half result
        const top = lines[0];
        const score = top && top.mate !== undefined && top.mate !== null ? { mate: top.mate }
          : { scoreCp: top && Number.isFinite(top.scoreCp) ? top.scoreCp : 0 };
        const best = top && top.move ? { uci: top.move, san: top.san || top.move } : null;
        plies.push({ fen: pos.fen, score, best, uci: pos.uci });
      }
      if (onProgress) onProgress(i + 1, list.length);
    }
    if (signal && signal.aborted) { onAbort(); return null; }
    return { plies, complete: true };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------- G5 practice storage model

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * Cleans whatever was in storage under PRACTICE_KEY: an array (newest first) of at most 5 valid, unfinished
 * practices {id, startFen, level, color, sourceGameDate, mistakeSan, moves:[uci], status:'unfinished'}.
 * Invalid entries are dropped, completed ones removed, duplicate ids keep the first, the oldest beyond 5 go.
 */
export function sanitizePractice(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const ids = new Set();
  for (const p of raw) {
    if (out.length >= MAX_PRACTICE) break;
    if (!isObj(p)) continue;
    if (typeof p.id !== 'string' || !p.id || ids.has(p.id)) continue;
    if (p.status === 'completed' || p.status === 'complete') continue;
    if (!checkFen(p.startFen).ok) continue;
    if (p.color !== 'w' && p.color !== 'b') continue;
    if (!(typeof p.level === 'number' || (typeof p.level === 'string' && p.level.trim() !== '')) || !Number.isFinite(Number(p.level))) continue;
    if (!Array.isArray(p.moves) || !p.moves.every(isUci)) continue;
    let legal = true;
    try {
      const c = new Chess(p.startFen);
      for (const u of p.moves) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    } catch (_) { legal = false; }
    if (!legal) continue;
    if (p.mistakeSan !== undefined && typeof p.mistakeSan !== 'string') continue;
    ids.add(p.id);
    out.push({
      id: p.id,
      startFen: p.startFen,
      level: Math.min(10, Math.max(1, Math.round(Number(p.level)))),
      color: p.color,
      sourceGameDate: typeof p.sourceGameDate === 'string' ? p.sourceGameDate : '',
      mistakeSan: typeof p.mistakeSan === 'string' ? p.mistakeSan : '',
      moves: p.moves.slice(),
      status: 'unfinished',
    });
  }
  return out;
}
