// levels.js — bot levels (no DOM). Ratings are rough guides, not measured Elo.
//
// Levels 1–6 ("human-like"): Stockfish at full skill scores MANY candidate moves (MultiPV) at a shallow
// depth, then we pick one with a softmax over the scores (temperature in centipawns) plus a blunder
// chance that picks a clearly bad move. Levels 7–10: Stockfish's own "Skill Level" + depth / time limits.
//
// Opening (levels 1–4, first `opening.plies` plies): pick among the engine's top few moves within a small
// score window, no blunders — beginners usually play normal-looking first moves (e4, d4, Nf3, …).
//
// Levels 1–3 get a deeper "finish the job" search once clearly winning (convertDepth), so a beginner bot
// can still checkmate a lone king instead of drifting into a draw.
//
// movetime caps every search so the slow asm.js fallback still answers in time (it just reaches a lower depth).

const OPENING = { plies: 8, depth: 10, multipv: 4, window: 60, temp: 25 };

export const LEVELS = [
  { level: 1, name: 'Squire', rating: '~400', depth: 1, multipv: 60, temp: 160, blunder: 0.3, movetime: 600, convertDepth: 6, opening: OPENING },
  { level: 2, name: 'Archer', rating: '~600', depth: 2, multipv: 60, temp: 120, blunder: 0.2, movetime: 600, convertDepth: 7, opening: OPENING },
  { level: 3, name: 'Man-at-Arms', rating: '~800', depth: 3, multipv: 40, temp: 80, blunder: 0.13, movetime: 700, convertDepth: 8, opening: OPENING },
  { level: 4, name: 'Knight', rating: '~1000', depth: 4, multipv: 20, temp: 50, blunder: 0.08, movetime: 800, opening: OPENING },
  { level: 5, name: 'Captain', rating: '~1200', depth: 5, multipv: 10, temp: 30, blunder: 0.04, movetime: 900 },
  { level: 6, name: 'Baron', rating: '~1400', depth: 6, multipv: 6, temp: 25, blunder: 0.03, movetime: 1000 },
  { level: 7, name: 'Earl', rating: '~1700', depth: 10, skill: 11, movetime: 1200 },
  { level: 8, name: 'Duke', rating: '~2000', depth: 14, skill: 16, movetime: 1200 },
  { level: 9, name: 'Prince', rating: '~2300', depth: 18, skill: 18, movetime: 1400 },
  { level: 10, name: 'King', rating: '~2700+', depth: 0, skill: 20, movetime: 1600 },
];

export function levelInfo(n) {
  const i = Math.min(10, Math.max(1, Math.round(Number(n) || 1)));
  return LEVELS[i - 1];
}

/** "3 · Man-at-Arms ~800" */
export function levelLabel(n) {
  const l = levelInfo(n);
  return `${l.level} · ${l.name} ${l.rating}`;
}

/** Score in centipawns from the side to move's view; mates mapped to big numbers (sooner = bigger). */
export function lineScore(line) {
  if (line.mate !== undefined && line.mate !== null) {
    return line.mate > 0 ? 100000 - line.mate * 100 : -100000 - line.mate * 100;
  }
  return line.scoreCp ?? 0;
}

/**
 * Pick a move from MultiPV lines for a human-like level.
 * lines: [{move, scoreCp|mate}] (any order); cfg: level entry; rng: () => [0,1).
 * Returns the chosen line.
 */
export function pickHumanMove(lines, cfg, rng = Math.random) {
  if (!lines.length) return null;
  const scored = lines.map((l) => ({ l, s: lineScore(l) })).sort((a, b) => b.s - a.s);
  const best = scored[0].s;
  // Never miss a mate in one at levels >= 3 (keeps them from looking silly), but level 1–2 may.
  if (cfg.level >= 3 && scored[0].l.mate === 1) return scored[0].l;
  if (rng() < (cfg.blunder || 0)) {
    // A clearly worse move (hangs material / misses something). When already winning big, the bot is
    // sloppy but does not throw the win away (no stalemates or moves that give it all back).
    const bad = best >= 300
      ? scored.filter((x) => x.s < best - 150 && x.s >= 150)
      : scored.filter((x) => x.s < best - 150);
    if (bad.length) return bad[Math.floor(rng() * bad.length)].l;
  }
  const temp = Math.max(1, cfg.temp || 1);
  const weights = scored.map((x) => Math.exp(Math.max(-50, (x.s - best) / temp)));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < scored.length; i++) {
    r -= weights[i];
    if (r <= 0) return scored[i].l;
  }
  return scored[0].l;
}
