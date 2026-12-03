// review-ui.js — DOM wiring for the review loop (M4): result-card "Review game", analysis progress, the review
// screen, the "fix your first mistake" step, practice games (with a mistake check between the user's move and the
// bot's reply) and the unfinished-practice list. Rules/maths live in review.js (no DOM there); the shared Board,
// Game and bot machinery are handed in by app.js.
//
// Race safety: everything asynchronous (analysis, move checks, hints, take-back timers, auto-start) captures the
// `epoch` number when it starts and gives up when it changed. invalidate() bumps it (undo, leaving Play, a new
// game, Cancel). The practice gate itself is derived from the game state (botBlocked()), never from a flag that a
// late answer could forget to reset: the bot may only move when the user's last move is "cleared".

import { Chess } from './vendor/chess.js';
import { Game } from './game.js';
import * as store from './sync.js'; // same load/save API as storage.js; synced keys also go to the db (M6a)
import { checkFen, isUci } from './fen.js';
import { levelInfo } from './levels.js';
import {
  winPct, moveLoss, label as labelOf, LABEL_SYMBOL, classifyGame, firstMistake, analyseGame,
  sanitizePractice, PRACTICE_KEY, MAX_PRACTICE,
} from './review.js';

const $ = (id) => document.getElementById(id);
const MOVETIME = 300; // ms per position (A1)
const RETRY_DELAY = 600; // F2: a bad try stays visible this long
const START_DELAY = 1500; // F4: "Now win the game from here!" before the practice game starts
const CACHE_KEY = 'analysis.v1';
const CLEARED_KEY = 'practice.cleared.v1'; // {practice id: plies already decided}; kept apart so the list schema stays exactly G5's
const MAX_CACHE = 3;
const ARROW_THREAT = 'rgba(176, 28, 20, .92)';
const ARROW_BEST = 'rgba(14, 84, 160, .92)';
const ARROW_BETTER = 'rgba(20, 110, 50, .92)';
const LABEL_WORD = { blunder: 'a blunder', mistake: 'a mistake', inaccuracy: 'an inaccuracy' };
const SVG_NS = 'http://www.w3.org/2000/svg';

const sq2 = (uci) => [uci.slice(0, 2), uci.slice(2, 4)];
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function playUci(chess, uci) {
  return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
}
function sanOf(fen, uci) {
  try { return playUci(new Chess(fen), uci).san; } catch (_) { return uci; }
}
/** FENs of every position of a game (N moves -> N+1 fens), or null when a move is illegal. */
function fensOf(startFen, ucis) {
  try {
    const c = new Chess(startFen);
    const out = [c.fen()];
    for (const u of ucis) { playUci(c, u); out.push(c.fen()); }
    return out;
  } catch (_) { return null; }
}
/** The same position with the other side to move (for "what does the opponent threaten?"). */
function flipTurn(fen) {
  const f = fen.split(' ');
  f[1] = f[1] === 'w' ? 'b' : 'w';
  f[3] = '-';
  return f.join(' ');
}
const whiteMoves = (fen) => fen.split(' ')[1] !== 'b';
/** White's win chance (0..100) in a position whose score is from the side to move. */
function whitePct(fen, score) {
  const p = winPct(score);
  return whiteMoves(fen) ? p : 100 - p;
}
function terminalEval(fen) {
  try {
    const c = new Chess(fen);
    if (c.isCheckmate()) return { score: { mate: 0 }, best: null };
    if (c.isGameOver()) return { score: { scoreCp: 0 }, best: null };
  } catch (_) { /* not a legal position: the engine call will fail */ }
  return null;
}
/** Anything an analyser returns -> {score:{scoreCp}|{mate}, best:{uci,san}|null} (or null = "stopped"). */
function normEval(fen, r) {
  if (!r || typeof r !== 'object') return null;
  const s = isObj(r.score) ? r.score : r;
  const score = s.mate !== undefined && s.mate !== null && Number.isFinite(Number(s.mate))
    ? { mate: Number(s.mate) }
    : { scoreCp: Number.isFinite(Number(s.scoreCp)) ? Number(s.scoreCp) : 0 };
  let best = r.best;
  if (typeof best === 'string') best = { uci: best };
  if (best && isUci(best.uci)) {
    let san = null;
    try { san = playUci(new Chess(fen), best.uci).san; } catch (_) { san = null; }
    best = san ? { uci: best.uci, san } : null; // an illegal "best move" is dropped
  } else best = null;
  return { score, best };
}
/** Full-move number text for the move at 1-based `ply` of a game that started at `startFen`: "12." / "12..." */
function moveNumberText(startFen, ply) {
  const f = startFen.split(' ');
  const full = Number(f[5]) || 1;
  const offset = (f[1] === 'b' ? 1 : 0) + ply - 1; // plies since White's move `full`
  const n = full + Math.floor(offset / 2);
  return offset % 2 === 0 ? `${n}.` : `${n}...`;
}
/** The move number of the user's mistake, derived from the practice start (the position AFTER the good move). */
function mistakeNumber(entry) {
  const full = Number(String(entry.startFen).split(' ')[5]) || 1;
  return Math.max(1, entry.color === 'w' ? full : full - 1);
}

export function createReviewUI(ctx) {
  const { board, game } = ctx;
  const el = {
    resultReview: $('btn-review'),
    resultNote: $('review-note'),
    resultRetry: $('result-retry'),
    resultQuit: $('result-quit'),
    resultNew: $('result-new'),
    resultClose: $('result-close'),
    panelReview: $('btn-review-panel'),
    listBtn: $('btn-practice-list'),
    panel: $('rv-panel'),
    status: $('rv-status'),
    statusBox: $('rv-statusbox'),
    dot: $('rv-dot'),
    back: $('rv-back'),
    analysing: $('rv-analysing'),
    bar: $('rv-bar'),
    barFill: $('rv-bar-fill'),
    progress: $('rv-progress'),
    cancel: $('rv-cancel'),
    review: $('rv-review'),
    prev: $('rv-prev'),
    next: $('rv-next'),
    fixBtn: $('rv-fix'),
    newBtn: $('rv-new'),
    ok: $('rv-ok'),
    counts: $('rv-counts'),
    graph: $('rv-graph'),
    moves: $('rv-moves'),
    fixSec: $('rv-fixsec'),
    fixActions: $('rv-fix-actions'),
    ret: $('rv-return'),
    start: $('rv-start'),
    hint: $('rv-hint'),
    bar2: $('practice-bar'),
    barActions: $('practice-actions'),
    plabel: $('practice-label'),
    quit: $('rv-quit'),
    card: $('mistake-card'),
    cardTitle: $('mc-title'),
    cardDetail: $('mc-detail'),
    takeback: $('mc-takeback'),
    playon: $('mc-playon'),
    sheet: $('practice-sheet'),
    sheetList: $('practice-list'),
    sheetEmpty: $('practice-empty'),
    sheetClose: $('practice-close'),
  };

  const view = new Game(); // legal moves / check square for positions the review screens show

  let screen = 'none'; // 'none' | 'analysing' | 'review' | 'fix'
  let customAnalyser = null; // tests: (fen, {movetime, signal}) -> {score, best} | Promise | null
  let epoch = 0; // bumped whenever pending async work must be ignored
  let timers = [];
  let evalMap = new Map(); // fen -> Promise<eval|null> (per-move checks and hints)
  let analysis = null; // {ac, done, total}
  let rvw = null; // the review in view
  let fix = null; // the fix step in view
  let practice = null; // the practice game in play
  let lastError = ''; // why the last analysis failed (shown on the result card)
  let checkTimeout = 10000; // ms before an unanswered mistake check is given up
  let inflight = 0; // our own engine requests that are running (so stopping never touches anybody else's)

  /** Stop our pending engine work, and only ours. */
  function stopEngine() {
    if (!inflight) return;
    try { ctx.engine.stop('analysis'); } catch (_) { /* ignore */ }
  }

  // ---------- small helpers ----------
  function after(ms, fn) {
    const e = epoch;
    const id = setTimeout(() => {
      timers = timers.filter((t) => t !== id);
      if (e !== epoch) return;
      fn();
    }, ms);
    timers.push(id);
  }

  function invalidate() {
    epoch += 1;
    timers.forEach(clearTimeout);
    timers = [];
    evalMap = new Map();
    stopEngine();
    ctx.closePromotion();
  }

  const session = () => ctx.session();
  const userColor = () => session().userColor;
  const orientationOf = (c) => (c === 'b' ? 'black' : 'white');

  function setScreen(next) {
    screen = next;
    document.body.dataset.rv = screen;
    ctx.onScreen();
    renderChrome();
  }

  /** The review/fix screens own the board; practice games and normal games are drawn by app.js. */
  function ownsBoard() { return ctx.isPlay() && (screen === 'review' || screen === 'fix'); }
  function ownsPanel() { return screen !== 'none'; }
  function practiceActive() { return !!practice && session().mode === 'bot'; }

  // ---------- evaluation (real engine or the injected analyser) ----------
  async function rawEval(fen, signal) {
    if (customAnalyser) return normEval(fen, await customAnalyser(fen, { movetime: MOVETIME, signal }));
    await ctx.engineReady;
    if (ctx.engineState() !== 'ready') throw new Error('The chess engine is not available.');
    inflight += 1;
    let lines;
    try { lines = await ctx.engine.analyse(fen, { movetime: MOVETIME, tag: 'analysis' }); } finally { inflight -= 1; }
    if (!lines || !lines.length) return null;
    const top = lines[0];
    return normEval(fen, {
      score: top.mate !== undefined && top.mate !== null ? { mate: top.mate } : { scoreCp: top.scoreCp },
      best: top.move ? { uci: top.move } : null,
    });
  }

  /** What analyseGame() sees as "the engine". */
  function makeAdapter(signal) {
    return {
      async analyse(fen) {
        const r = await rawEval(fen, signal);
        if (!r) return null;
        return [{ move: r.best ? r.best.uci : undefined, san: r.best ? r.best.san : undefined, ...r.score }];
      },
      stop() { stopEngine(); },
    };
  }

  /** Cached evaluation of one position for per-move checks and hints. Resolves null when stopped. */
  function evalFen(fen) {
    const term = terminalEval(fen);
    if (term) return Promise.resolve(term);
    let p = evalMap.get(fen);
    if (!p) {
      const map = evalMap;
      p = rawEval(fen).then(
        (r) => { if (!r) map.delete(fen); return r; },
        (err) => { map.delete(fen); throw err; },
      );
      if (map.size > 200) map.clear();
      map.set(fen, p);
    }
    return p;
  }

  // ---------- cache of finished analyses (A3: only complete ones) ----------
  const cacheKey = (src) => `${src.startFen}|${src.moves.join(' ')}`;

  function loadCache(src) {
    const raw = store.load(CACHE_KEY);
    if (!Array.isArray(raw)) return null;
    const entry = raw.find((e) => isObj(e) && e.key === cacheKey(src) && e.complete === true && Array.isArray(e.plies));
    if (!entry) return null;
    const fens = fensOf(src.startFen, src.moves);
    if (!fens || entry.plies.length !== fens.length) return null;
    const plies = [];
    for (let i = 0; i < fens.length; i += 1) {
      const p = entry.plies[i];
      if (!isObj(p)) return null;
      const r = normEval(fens[i], { score: p.score, best: p.best });
      if (!r || !isObj(p.score)) return null;
      plies.push({ fen: fens[i], score: r.score, best: r.best, uci: i < src.moves.length ? src.moves[i] : null });
    }
    return plies;
  }

  function saveCache(src, plies) {
    const raw = store.load(CACHE_KEY);
    const list = (Array.isArray(raw) ? raw : []).filter((e) => isObj(e) && e.key !== cacheKey(src)).slice(0, MAX_CACHE - 1);
    list.unshift({ key: cacheKey(src), complete: true, plies: plies.map((p) => ({ score: p.score, best: p.best })) });
    store.save(CACHE_KEY, list);
  }

  // ---------- result card ----------
  function reviewDisabledReason() {
    if (customAnalyser) return '';
    const st = ctx.engineState();
    if (st === 'failed') return 'The chess engine is not available on this device.';
    if (st === 'loading') return 'Waiting for the chess engine to start…';
    return '';
  }

  /** Called while the result card (or the panel) is rendered. */
  function decorateResult(result, dismissed = false) {
    const bot = ctx.isBotGame() && !!result;
    const reason = bot ? reviewDisabledReason() : '';
    for (const b of [el.resultReview, el.panelReview]) {
      b.hidden = !bot || (b === el.panelReview && !dismissed);
      b.disabled = !!reason;
      b.title = reason;
    }
    el.resultNote.hidden = !(bot && (reason || lastError));
    el.resultNote.textContent = reason || lastError;
    const pr = practiceActive() && !!result;
    const won = pr && result.winner === practice.entry.color;
    el.resultRetry.hidden = !(pr && !won);
    el.resultQuit.hidden = !(pr && !won);
    el.resultNew.hidden = pr && !won;
  }

  /** {title, detail, outcome} overrides for the result of a practice game, or null. */
  function describePractice(result, vs) {
    if (!practiceActive() || !result) return null;
    const youWon = result.winner === practice.entry.color;
    if (!youWon) return null;
    return { title: 'You won from your mistake!', detail: `${result.reason === 'checkmate' ? 'Checkmate' : 'The bot resigned'} · ${vs}`, outcome: 'win' };
  }

  // ---------- panels ----------
  function placeHint(container) { if (el.hint.parentElement !== container) container.prepend(el.hint); }

  function renderChrome() {
    el.panel.hidden = !ownsPanel() || !ctx.isPlay();
    el.analysing.hidden = screen !== 'analysing';
    el.review.hidden = screen !== 'review';
    el.fixSec.hidden = screen !== 'fix';
    el.back.hidden = screen === 'analysing' || screen === 'none';
    el.back.textContent = 'Back';
    el.back.setAttribute('aria-label', screen === 'fix' ? 'Back to the review' : 'Back to the result');
    if (screen === 'fix') placeHint(el.fixActions); else placeHint(el.barActions);
    ctx.coach.review.place(screen);
  }

  function setStatus(text, state = 'play', dot = '') {
    el.status.textContent = text;
    el.statusBox.dataset.state = state;
    el.dot.className = `turn-dot ${dot}`;
  }

  // ================================================================ analysis (A1-A4)
  function openReview() {
    if (screen !== 'none' || !ctx.isBotGame() || !game.result() || !ctx.isPlay()) return;
    if (reviewDisabledReason()) return;
    const src = { startFen: game.startFen, moves: game.uciHistory(), userColor: userColor(), level: session().level };
    if (!checkFen(src.startFen).ok || !fensOf(src.startFen, src.moves)) return;
    lastError = '';
    const cached = loadCache(src);
    if (cached) { enterReview(src, cached); return; }
    runAnalysis(src);
  }

  async function runAnalysis(src) {
    invalidate();
    const e = epoch;
    const ac = new AbortController();
    const total = src.moves.length + 1;
    analysis = { ac, done: 0, total };
    setScreen('analysing');
    renderProgress();
    let res = null;
    let failure = null;
    try {
      res = await analyseGame(makeAdapter(ac.signal), src.startFen, src.moves, {
        movetime: MOVETIME,
        signal: ac.signal,
        onProgress(done, t) {
          if (e !== epoch || !analysis) return;
          analysis.done = done;
          analysis.total = t;
          renderProgress();
        },
      });
    } catch (err) {
      failure = err;
    }
    if (e !== epoch) return; // cancelled, left Play or a new game started
    analysis = null;
    if (!res || !res.complete) {
      lastError = failure ? 'The analysis could not be finished. Please try again.' : '';
      setScreen('none');
      ctx.render();
      return;
    }
    saveCache(src, res.plies);
    enterReview(src, res.plies);
  }

  function renderProgress() {
    if (!analysis) return;
    const n = analysis.total - 1; // moves in the game
    const x = Math.min(analysis.done + 1, Math.max(n, 1));
    el.progress.textContent = n > 0 ? `Analysing move ${x} of ${n}` : 'Analysing the position…';
    const pct = Math.round((analysis.done / analysis.total) * 100);
    el.barFill.style.width = `${pct}%`;
    el.bar.setAttribute('aria-valuenow', String(pct));
    setStatus('Analysing your game…', 'thinking');
  }

  function cancelAnalysis() {
    if (screen !== 'analysing') return;
    if (analysis) analysis.ac.abort();
    analysis = null;
    invalidate();
    setScreen('none');
    ctx.render();
  }

  // ================================================================ review screen (V2-V4)
  function enterReview(src, plies, index) {
    const classified = classifyGame(plies, src.userColor);
    const first = firstMistake(classified);
    rvw = { src, plies, classified, first, index: index !== undefined ? index : (first ? first.ply : 0), built: false };
    setScreen('review');
    buildReview();
    renderReview();
  }

  function counts() {
    const c = { inaccuracy: 0, mistake: 0, blunder: 0 };
    for (const m of rvw.classified) if (m.label) c[m.label] += 1;
    return c;
  }

  function buildReview() {
    const { src, classified } = rvw;
    const frag = document.createDocumentFragment();
    if (!classified.length) {
      const p = document.createElement('p');
      p.className = 'moves-empty';
      p.textContent = 'No moves were played in this game.';
      frag.appendChild(p);
    }
    let row = null;
    classified.forEach((m, i) => {
      const white = m.color === 'w';
      if (!row || white) {
        row = document.createElement('div');
        row.className = 'rv-row';
        const num = document.createElement('span');
        num.className = 'move-num';
        num.textContent = moveNumberText(src.startFen, i + 1).replace('...', '…');
        row.appendChild(num);
        if (!white) row.appendChild(document.createElement('span')); // game starts with Black to move
        frag.appendChild(row);
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'rv-ply';
      b.dataset.ply = String(m.ply);
      b.textContent = m.san + (m.label ? LABEL_SYMBOL[m.label] : '');
      if (m.label) b.classList.add(`lbl-${m.label}`);
      if (m.color !== src.userColor) b.classList.add('bot');
      b.setAttribute('aria-label', `${moveNumberText(src.startFen, m.ply)} ${m.san}${m.label ? `, ${m.label}` : ''}`);
      row.appendChild(b);
    });
    el.moves.replaceChildren(frag);
    el.counts.dataset.built = '1';
  }

  function stepText(i) {
    const { src, classified } = rvw;
    if (i === 0) return classified.length ? 'Start of the game' : 'No moves were played.';
    const m = classified[i - 1];
    const num = moveNumberText(src.startFen, i);
    const mine = m.color === src.userColor;
    let t = `${num} ${m.san}${m.label ? LABEL_SYMBOL[m.label] : ''}`;
    if (m.label) {
      t += ` — ${m.label}.`;
      if (m.best && m.best.uci !== m.uci) t += ` Better: ${m.best.san}.`;
    } else t += mine ? ' — your move' : ' — the bot';
    return t;
  }

  function renderReview() {
    if (!rvw) return;
    const { classified, first, plies } = rvw;
    const n = classified.length;
    rvw.index = Math.max(0, Math.min(n, rvw.index));
    const c = counts();
    el.counts.textContent = `Inaccuracies ${c.inaccuracy} · Mistakes ${c.mistake} · Blunders ${c.blunder}`;
    el.prev.disabled = rvw.index <= 0;
    el.next.disabled = rvw.index >= n;
    el.fixBtn.hidden = !first;
    el.newBtn.hidden = !!first;
    el.ok.hidden = !!first;
    setStatus(stepText(rvw.index), first && rvw.index === first.ply ? 'check' : 'play', whiteMoves(plies[rvw.index].fen) ? 'white' : 'black');
    el.moves.querySelectorAll('.rv-ply').forEach((b) => {
      const cur = Number(b.dataset.ply) === rvw.index;
      b.classList.toggle('current', cur);
      if (cur) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
    });
    scrollToCurrent();
    renderGraph();
    drawReviewBoard();
    // M5 R1: "Why?" explains the selected labelled move of the user's
    const sel = rvw.index > 0 ? classified[rvw.index - 1] : null;
    ctx.coach.review.target(sel && sel.label && sel.color === rvw.src.userColor
      ? { key: `review:${rvw.index}`, fen: plies[rvw.index].fen, beforeFen: plies[rvw.index - 1].fen, uci: sel.uci, userColor: rvw.src.userColor, ply: sel.ply }
      : null);
  }

  function scrollToCurrent() {
    const cur = el.moves.querySelector('.rv-ply.current');
    const box = el.moves;
    if (!cur) { box.scrollTop = 0; return; }
    const top = cur.offsetTop;
    const bottom = top + cur.offsetHeight;
    if (top < box.scrollTop) box.scrollTop = Math.max(0, top - 4);
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight + 4;
  }

  function drawReviewBoard(animate = false) {
    if (!rvw || !ctx.isPlay() || screen !== 'review') return;
    const { classified, plies, src } = rvw;
    const i = rvw.index;
    const fen = plies[i].fen;
    view.load(fen);
    const st = view.state();
    const m = i > 0 ? classified[i - 1] : null;
    const arrows = [];
    if (m && m.label && m.best && m.best.uci !== m.uci) arrows.push({ from: m.best.uci.slice(0, 2), to: m.best.uci.slice(2, 4), color: ARROW_BETTER });
    board.setOrientation(orientationOf(src.userColor));
    board.select(null);
    board.setPosition(fen, { animate });
    board.setDests({});
    board.setHighlights({ lastMove: m ? sq2(m.uci) : [], check: st.checkSquare });
    board.setArrows(arrows);
    board.setInteractive('none');
  }

  function goTo(i) {
    if (!rvw || screen !== 'review') return;
    const target = Math.max(0, Math.min(rvw.classified.length, i));
    const delta = target - rvw.index;
    rvw.index = target;
    renderReview();
    if (Math.abs(delta) === 1) drawReviewBoard(true);
  }

  function renderGraph() {
    const svg = el.graph;
    const { plies, classified } = rvw;
    const N = plies.length;
    const W = Math.max(120, Math.round(svg.getBoundingClientRect().width) || 300);
    const H = 56;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.replaceChildren();
    const mk = (tag, attrs) => {
      const e = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
      return e;
    };
    const xs = (i) => (N > 1 ? 5 + (i / (N - 1)) * (W - 10) : W / 2);
    const ys = (i) => {
      const p = whitePct(plies[i].fen, plies[i].score);
      return Math.max(2, Math.min(H - 2, H - (p / 100) * H));
    };
    svg.appendChild(mk('rect', { class: 'g-bg', x: 0, y: 0, width: W, height: H }));
    const y0 = ys(0).toFixed(1); const yN = ys(N - 1).toFixed(1);
    const pts = plies.map((_, i) => `${xs(i).toFixed(1)},${ys(i).toFixed(1)}`);
    if (N > 1) svg.appendChild(mk('polygon', { class: 'g-area', points: `0,${H} 0,${y0} ${pts.join(' ')} ${W},${yN} ${W},${H}` }));
    else svg.appendChild(mk('rect', { class: 'g-area', x: 0, y: ys(0), width: W, height: H - ys(0) }));
    svg.appendChild(mk('line', { class: 'g-mid', x1: 0, y1: H / 2, x2: W, y2: H / 2 }));
    if (N > 1) svg.appendChild(mk('polyline', { class: 'g-line', points: `0,${y0} ${pts.join(' ')} ${W},${yN}`, fill: 'none' }));
    classified.forEach((m) => {
      if (!m.label) return;
      svg.appendChild(mk('circle', { class: `g-dot lbl-${m.label}`, cx: xs(m.ply).toFixed(1), cy: ys(m.ply).toFixed(1), r: 3.5 }));
    });
    svg.appendChild(mk('line', { class: 'g-cur', x1: xs(rvw.index).toFixed(1), y1: 0, x2: xs(rvw.index).toFixed(1), y2: H }));
    const c = whitePct(plies[rvw.index].fen, plies[rvw.index].score);
    svg.setAttribute('aria-label', `White's chance of winning over the game; now ${Math.round(c)} percent. Tap to jump to a move.`);
  }

  el.graph.addEventListener('click', (e) => {
    if (!rvw || screen !== 'review') return;
    const r = el.graph.getBoundingClientRect();
    const N = rvw.plies.length;
    if (N <= 1 || r.width <= 0) return;
    const frac = (e.clientX - r.left - 5) / (r.width - 10);
    goTo(Math.round(Math.max(0, Math.min(1, frac)) * (N - 1)));
  });
  window.addEventListener('resize', () => { if (screen === 'review' && rvw) renderGraph(); });

  el.moves.addEventListener('click', (e) => {
    const b = e.target.closest('.rv-ply');
    if (b) goTo(Number(b.dataset.ply));
  });
  el.prev.addEventListener('click', () => goTo(rvw ? rvw.index - 1 : 0));
  el.next.addEventListener('click', () => goTo(rvw ? rvw.index + 1 : 0));
  document.addEventListener('keydown', (e) => {
    if (screen !== 'review' || !ctx.isPlay() || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const t = e.target;
    if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
    if (!$('setup').hidden || !$('confirm').hidden || !el.sheet.hidden) return;
    e.preventDefault();
    goTo(rvw.index + (e.key === 'ArrowRight' ? 1 : -1));
  });

  // ================================================================ fix the mistake (F1-F4)
  function startFix() {
    if (screen !== 'review' || !rvw || !rvw.first) return;
    invalidate();
    const m = rvw.first;
    const before = rvw.plies[m.ply - 1];
    const afterPly = rvw.plies[m.ply];
    const g = new Game();
    if (!g.load(before.fen)) return;
    const reply = afterPly && afterPly.best ? afterPly.best : null;
    const steps = [];
    if (reply) steps.push({ type: 'threat', best: reply });
    if (before.best) { steps.push({ type: 'piece', best: before.best }); steps.push({ type: 'move', best: before.best }); }
    fix = {
      m, before, afterFen: afterPly.fen, reply, steps, game: g, last: [], hintStep: 0, peek: false, busy: false,
      solved: null, msg: '', mark: null, color: rvw.src.userColor, src: rvw.src,
    };
    fix.msg = `You played ${m.san} here (${m.label}). Find a better move.`;
    setScreen('fix');
    renderFix();
    // M5 R2: "Why?" in the fix step explains the mistake being fixed
    ctx.coach.review.target({ key: `fix:${m.ply}`, fen: afterPly.fen, beforeFen: before.fen, uci: m.uci, userColor: rvw.src.userColor, ply: m.ply });
  }

  function hintVisuals(step) {
    const squares = {}; const arrows = [];
    if (!step) return { squares, arrows };
    const [from, to] = sq2(step.best.uci);
    if (step.type === 'threat') arrows.push({ from, to, color: ARROW_THREAT });
    else if (step.type === 'piece') squares[from] = 'hint';
    else { squares[from] = 'hint'; arrows.push({ from, to, color: ARROW_BEST }); }
    return { squares, arrows };
  }

  function hintText(step, n, total, san) {
    if (step.type === 'threat') {
      return san
        ? `Hint ${n}/${total} — what did ${san} allow? The red arrow is the opponent's best reply.`
        : `Hint ${n}/${total} — what is the opponent threatening? The red arrow is their best move.`;
    }
    if (step.type === 'piece') return `Hint ${n}/${total} — move the highlighted piece.`;
    return `Hint ${n}/${total} — play the blue arrow: ${step.best.san}.`;
  }

  function renderFix() {
    if (!fix || screen !== 'fix') return;
    const f = fix;
    const step = f.hintStep ? f.steps[f.hintStep - 1] : null;
    const busy = f.busy || !!f.solved;
    el.ret.hidden = !(f.peek && !f.solved);
    el.start.hidden = !f.solved;
    el.hint.disabled = busy || !f.steps.length;
    el.hint.textContent = f.hintStep ? `Hint (${f.hintStep}/${f.steps.length})` : 'Hint';
    setStatus(f.msg, f.solved ? 'over' : (f.mark === 'bad' ? 'check' : 'play'), f.color === 'w' ? 'white' : 'black');
    if (!ownsBoard()) return;
    let fen = f.game.fen();
    let last = f.last;
    let vis = hintVisuals(step);
    let interactive = !busy && !f.peek;
    if (f.peek && step && step.type === 'threat') {
      fen = f.afterFen;
      last = sq2(f.m.uci);
    }
    const squares = { ...vis.squares };
    if (f.mark === 'bad' && f.last.length) squares[f.last[1]] = 'wrong';
    if (f.solved && f.last.length) squares[f.last[1]] = 'right';
    if (f.solved || f.mark === 'bad') vis = { ...vis, arrows: [] };
    if (f.peek) view.load(fen);
    const st = (f.peek ? view : f.game).state();
    board.setOrientation(orientationOf(f.color));
    board.select(null);
    board.setPosition(fen, { animate: false });
    board.setDests(interactive ? f.game.dests() : {});
    board.setHighlights({ lastMove: last, check: st.checkSquare, squares });
    board.setArrows(vis.arrows);
    board.setInteractive(interactive ? orientationOf(f.color) : 'none');
  }

  async function fixMove({ from, to }) {
    const f = fix;
    if (!f || screen !== 'fix' || f.busy || f.peek || f.solved) return false;
    const g = f.game;
    if (!g.isLegal(from, to)) return false;
    const e = epoch;
    let promotion;
    if (g.needsPromotion(from, to)) {
      promotion = await ctx.askPromotion(g.turn());
      if (!promotion) return false;
    }
    if (e !== epoch || fix !== f || f.busy || f.solved) return false;
    const mv = g.move({ from, to, promotion });
    if (!mv) return false;
    const uci = from + to + (mv.promotion || '');
    const afterFen = g.fen();
    f.busy = true;
    f.mark = null;
    f.last = [from, to];
    f.msg = 'Checking your move…';
    renderFix();
    let good = false; let lab = null;
    try {
      if (g.chess.isCheckmate() || (f.before.best && f.before.best.uci === uci)) good = true;
      else {
        const a = await evalFen(afterFen);
        if (e !== epoch || fix !== f) return true;
        if (!a) throw new Error('stopped');
        const loss = moveLoss(f.before.score, a.score);
        lab = labelOf(loss);
        good = loss < 10; // F2: not even an inaccuracy
      }
    } catch (_) {
      if (e !== epoch || fix !== f) return true;
      f.msg = 'Could not check that move. Try again.';
      f.mark = 'bad';
      renderFix();
      after(RETRY_DELAY, () => takeBackTry());
      return true;
    }
    if (good) {
      f.solved = { fen: afterFen, uci };
      f.mark = null;
      f.hintStep = 0;
      f.peek = false;
      f.msg = 'Good move! Now win the game from here!';
      f.busy = false;
      renderFix();
      after(START_DELAY, () => startPracticeFromFix());
      return true;
    }
    f.mark = 'bad';
    f.msg = `Not quite — try again${lab ? ` (${mv.san}${LABEL_SYMBOL[lab]} is ${LABEL_WORD[lab]})` : ''}`;
    renderFix();
    after(RETRY_DELAY, () => takeBackTry());
    return true;
  }

  function takeBackTry() {
    const f = fix;
    if (!f || screen !== 'fix' || f.solved) return;
    f.game.undo();
    f.last = [];
    f.busy = false;
    f.mark = null; // the message stays until the next action
    renderFix();
  }

  function fixHint() {
    const f = fix;
    if (!f || screen !== 'fix' || f.busy || f.solved || !f.steps.length) return;
    if (f.hintStep < f.steps.length) f.hintStep += 1;
    const step = f.steps[f.hintStep - 1];
    f.peek = step.type === 'threat';
    f.msg = hintText(step, f.hintStep, f.steps.length, f.m.san);
    renderFix();
  }

  function fixReturn() {
    if (!fix || !fix.peek) return;
    fix.peek = false;
    renderFix();
  }

  function startPracticeFromFix() {
    const f = fix;
    if (!f || !f.solved || screen !== 'fix') return;
    const entry = {
      id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      startFen: f.solved.fen,
      level: f.src.level,
      color: f.color,
      sourceGameDate: ctx.gameDate(),
      mistakeSan: f.m.san,
      moves: [],
      status: 'unfinished',
    };
    ctx.launchPractice(entry, { cleared: 0, marks: {}, outcome: null });
  }

  // ================================================================ practice games (G1-G5)
  const loadList = () => sanitizePractice(store.load(PRACTICE_KEY));
  function saveList(list) {
    store.save(PRACTICE_KEY, list.slice(0, MAX_PRACTICE));
    renderListButton();
  }

  function upsertActive(moves) {
    if (!practice || practice.outcome === 'won') return;
    const list = loadList();
    const e = { ...practice.entry, moves: moves || game.uciHistory(), status: 'unfinished' };
    saveCleared(e.id, practice.cleared);
    practice.entry = e;
    const i = list.findIndex((p) => p.id === e.id);
    if (i >= 0) list[i] = e; else list.unshift(e);
    saveList(list);
  }

  function removeFromList(id) {
    saveList(loadList().filter((p) => p.id !== id));
  }

  function loadCleared() {
    const raw = store.load(CLEARED_KEY);
    return isObj(raw) ? raw : {};
  }
  function saveCleared(id, n) {
    const m = loadCleared();
    m[id] = n;
    const live = new Set(loadList().map((p) => p.id).concat(id)); // forget practices that left the list
    for (const k of Object.keys(m)) if (!live.has(k)) delete m[k];
    store.save(CLEARED_KEY, m);
  }

  function defaultCleared(entry) {
    const c0 = Object.hasOwn(loadCleared(), entry.id) ? loadCleared()[entry.id] : null;
    if (Number.isInteger(c0) && c0 >= 0 && c0 <= entry.moves.length) return c0;
    try {
      const c = new Chess(entry.startFen);
      for (const u of entry.moves) playUci(c, u);
      const n = entry.moves.length;
      return n && c.turn() !== entry.color ? n - 1 : n; // the user's last move may not have been checked yet
    } catch (_) { return 0; }
  }

  /** app.js calls this right after it set the session, just before it loads the practice position. */
  function attachPractice(entry, st = {}) {
    invalidate();
    rvw = null; fix = null; analysis = null;
    const marks = {};
    if (isObj(st.marks)) for (const [k, v] of Object.entries(st.marks)) if (/^\d+$/.test(k) && typeof v === 'string' && Object.hasOwn(LABEL_SYMBOL, v)) marks[k] = v;
    practice = {
      entry,
      cleared: Number.isInteger(st.cleared) && st.cleared >= 0 ? st.cleared : defaultCleared(entry),
      marks,
      check: null,
      hint: null,
      outcome: st.outcome === 'won' ? 'won' : null,
    };
    lastError = '';
    setScreen('none');
    upsertActive(entry.moves);
  }

  const botBlocked = () => blockedNow();
  /** M6a: something is running that a remote game must not interrupt (analysis, a review screen, a mistake check, a hint). */
  const busy = () => screen !== 'none' || !!analysis || !!(practice && ((practice.check && (practice.check.status === 'running' || practice.check.status === 'card')) || (practice.hint && practice.hint.loading)));
  function blockedNow() {
    if (!practiceActive() || game.result()) return false;
    const n = game.history().length;
    return game.turn() !== practice.entry.color && n > Math.min(practice.cleared, n);
  }

  function dropCheck() {
    if (!practice) return;
    practice.check = null;
    epoch += 1; // late answers are ignored
    evalMap = new Map();
    stopEngine();
  }

  function clearMove(label2) {
    const n = game.history().length;
    if (label2) practice.marks[n] = label2;
    practice.cleared = n;
    practice.check = null;
    upsertActive();
    ctx.render();
    ctx.maybeBotMove();
  }

  function startCheck() {
    const hist = game.uciHistory();
    const n = hist.length;
    const fens = fensOf(game.startFen, hist);
    if (!fens || n < 1) return;
    const e = epoch;
    const before = fens[n - 1];
    const afterFen = fens[n];
    const uci = hist[n - 1];
    const p = practice;
    p.check = { ply: n, fen: afterFen, status: 'running', before, uci };
    ctx.render();
    // a check that never answers must not hold the game up for ever: after a while the move counts as unchecked
    after(checkTimeout, () => {
      if (practice === p && p.check && p.check.status === 'running' && p.check.fen === afterFen && game.fen() === afterFen) clearMove(null);
    });
    const stale = () => e !== epoch || practice !== p || !p.check || p.check.fen !== afterFen || game.fen() !== afterFen || !!game.result();
    Promise.all([evalFen(before), evalFen(afterFen)]).then(([b, a]) => {
      if (stale()) return;
      if (!b || !a) { clearMove(null); return; } // stopped from outside: do not hold the game up
      const loss = moveLoss(b.score, a.score);
      const lab = labelOf(loss);
      if (lab === 'mistake' || lab === 'blunder') {
        p.check = {
          ply: n, fen: afterFen, status: 'card', label: lab, loss, san: game.history()[n - 1], before, uci,
          better: b.best && b.best.uci !== uci ? b.best.san : null,
        };
        ctx.render();
        return;
      }
      clearMove(lab === 'inaccuracy' ? lab : null);
    }, () => {
      if (stale()) return;
      clearMove(null); // the engine failed: never leave the game stuck behind a check
    });
  }

  /** app.js: after every change of the game (a move, undo, load). */
  function afterGameChange(state) {
    if (!practiceActive()) return;
    const p = practice;
    const n = state.history.length;
    p.cleared = Math.min(p.cleared, n);
    for (const k of Object.keys(p.marks)) if (Number(k) > n) delete p.marks[k];
    if (p.hint && p.hint.fen !== state.fen) p.hint = null;
    if (p.check && p.check.fen !== state.fen) dropCheck();
    if (!state.result && p.outcome) p.outcome = null; // the finishing move was taken back
    upsertActive();
    if (state.result) {
      if (p.check) dropCheck();
      if (!p.outcome) {
        if (state.result.winner === p.entry.color) { p.outcome = 'won'; removeFromList(p.entry.id); } else p.outcome = 'lost';
      }
      return;
    }
    if (blockedNow() && !p.check) startCheck();
  }

  /** app.js sync(): the practice status line and the hint/arrows drawn on the board. */
  function afterSync(state) {
    renderPractice(state);
    if (!practiceActive()) return { status: null, extras: { squares: {}, arrows: [] } };
    const p = practice;
    let status = null;
    if (p.check && p.check.status === 'running') status = { text: 'Checking your move…', state: 'thinking' };
    else if (p.check && p.check.status === 'card') status = { text: `Your move was ${LABEL_WORD[p.check.label]} — take it back or play on.`, state: 'check' };
    else if (p.hint && p.hint.steps && p.hint.step > 0) status = { text: p.hint.text, state: 'play' };
    let extras = { squares: {}, arrows: [] };
    if (p.hint && p.hint.steps && p.hint.step > 0 && !state.result) extras = hintVisuals(p.hint.steps[p.hint.step - 1]);
    // look one move ahead while the user thinks: the check then needs only the position after the move
    if (!state.result && state.turn === p.entry.color && !p.check && ctx.isPlay()) evalFen(state.fen).catch(() => {});
    return { status, extras };
  }

  function renderPractice(state) {
    const on = practiceActive();
    el.bar2.hidden = !on;
    if (on) {
      const l = levelInfo(practice.entry.level);
      el.plabel.textContent = `Practice vs ${l.name} — from your mistake in move ${mistakeNumber(practice.entry)}`;
      const st = state || game.state();
      const mine = st.turn === practice.entry.color && !st.result && !practice.check;
      el.hint.disabled = !mine || !!(practice.hint && practice.hint.loading);
      el.hint.textContent = practice.hint && practice.hint.steps && practice.hint.step ? `Hint (${practice.hint.step}/${practice.hint.steps.length})` : 'Hint';
    }
    const card = on && practice.check && practice.check.status === 'card' ? practice.check : null;
    el.card.hidden = !card;
    document.body.dataset.card = card ? '1' : '';
    ctx.coach.mistake.target(card
      ? { key: `mc:${card.ply}:${card.fen}`, fen: card.fen, beforeFen: card.before, uci: card.uci, userColor: practice.entry.color, ply: card.ply }
      : null);
    if (card) {
      el.cardTitle.textContent = card.label === 'blunder' ? 'That\'s a blunder (??)' : 'That\'s a mistake (?)';
      el.cardDetail.textContent = `${card.san} lost a lot.${card.better ? ` A better move was ${card.better}.` : ''}`;
    }
  }

  function practiceLabel() {
    if (!practiceActive()) return null;
    const l = levelInfo(practice.entry.level);
    return { name: `Practice vs ${l.name}`, meta: `from your mistake in move ${mistakeNumber(practice.entry)}` };
  }

  async function practiceHint() {
    if (!practiceActive() || game.result() || game.turn() !== practice.entry.color || practice.check) return;
    const p = practice;
    const fen = game.fen();
    if (!p.hint || p.hint.fen !== fen) p.hint = { fen, step: 0, steps: null, loading: false, text: '' };
    const h = p.hint;
    if (h.loading) return;
    if (!h.steps) {
      const e = epoch;
      h.loading = true;
      renderPractice();
      try {
        const flipped = flipTurn(fen);
        const threatP = checkFen(flipped).ok ? evalFen(flipped).then((r) => (r && r.best ? r.best : null), () => null) : Promise.resolve(null);
        const [best, threat] = await Promise.all([evalFen(fen), threatP]);
        if (e !== epoch || practice !== p || p.hint !== h || game.fen() !== fen) return;
        const steps = [];
        if (best && best.best) {
          if (threat) steps.push({ type: 'threat', best: threat });
          steps.push({ type: 'piece', best: best.best });
          steps.push({ type: 'move', best: best.best });
        }
        h.steps = steps;
        h.loading = false;
        if (!steps.length) { h.steps = null; p.hint = null; ctx.render(); return; }
      } catch (_) {
        if (e !== epoch || practice !== p || p.hint !== h) return;
        p.hint = null;
        ctx.render();
        return;
      }
    }
    if (h.step < h.steps.length) h.step += 1;
    const step = h.steps[h.step - 1];
    h.text = hintText(step, h.step, h.steps.length, null);
    ctx.render();
  }

  function takeBack() {
    if (!practice || !practice.check || practice.check.status !== 'card') return;
    dropCheck();
    ctx.takeBack(1);
  }

  function playOn() {
    if (!practice || !practice.check || practice.check.status !== 'card') return;
    clearMove(practice.check.label);
  }

  function retryPractice() {
    if (!practiceActive()) return;
    const entry = { ...practice.entry, moves: [], status: 'unfinished' };
    ctx.launchPractice(entry, { cleared: 0, marks: {}, outcome: null });
  }

  function quitPractice() {
    if (!practice) return;
    upsertActive();
    practice = null;
    invalidate();
    ctx.leaveToSetup();
  }

  // ---------- unfinished list (G5) ----------
  function renderListButton() {
    const n = loadList().length;
    el.listBtn.hidden = n === 0;
    el.listBtn.textContent = `Unfinished practice (${n})`;
  }

  function openSheet() {
    renderSheet();
    el.sheet.hidden = false;
    el.sheetClose.focus({ preventScroll: true });
  }
  function closeSheet() { el.sheet.hidden = true; }

  function renderSheet() {
    const list = loadList();
    const frag = document.createDocumentFragment();
    for (const e of list) {
      const li = document.createElement('li');
      li.className = 'pr-row';
      li.dataset.id = e.id;
      const text = document.createElement('div');
      text.className = 'pr-text';
      const t = document.createElement('strong');
      t.textContent = `vs ${levelInfo(e.level).name} — from move ${mistakeNumber(e)}`;
      const sub = document.createElement('span');
      const active = practice && practice.entry.id === e.id && practiceActive();
      sub.textContent = `${e.mistakeSan ? `You played ${e.mistakeSan}. ` : ''}${e.sourceGameDate || ''}${active ? ' · in progress' : ''}`.trim();
      text.append(t, sub);
      const resume = document.createElement('button');
      resume.type = 'button';
      resume.className = 'btn btn-primary pr-resume';
      resume.textContent = active ? 'Continue' : 'Resume';
      resume.addEventListener('click', () => resumeEntry(e.id));
      li.append(text, resume);
      if (!active) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'btn pr-remove';
        rm.textContent = 'Remove';
        rm.setAttribute('aria-label', `Remove practice from move ${mistakeNumber(e)}`);
        rm.addEventListener('click', () => { removeFromList(e.id); renderSheet(); });
        li.appendChild(rm);
      }
      frag.appendChild(li);
    }
    el.sheetList.replaceChildren(frag);
    el.sheetEmpty.hidden = list.length > 0;
  }

  function resumeEntry(id) {
    const entry = loadList().find((p) => p.id === id);
    closeSheet();
    if (!entry) return;
    if (practice && practice.entry.id === id && practiceActive()) return;
    ctx.launchPractice(entry, {});
  }

  // ================================================================ lifecycle
  /** Anything that replaces the game (New game, a loaded position, resume): drop every review state. */
  function beforeNewGame() {
    invalidate();
    if (analysis) analysis.ac.abort();
    analysis = null; rvw = null; fix = null; practice = null; lastError = '';
    el.card.hidden = true;
    document.body.dataset.card = '';
    ctx.coach.mistake.target(null);
    closeSheet();
    setScreen('none');
  }

  /** Undo / take back: pending checks and hints are void. */
  function invalidateChecks() {
    if (practice) { practice.check = null; practice.hint = null; }
    invalidate();
  }

  function leave() { // switching to Puzzles
    if (screen === 'analysing') { if (analysis) analysis.ac.abort(); analysis = null; invalidate(); screen = 'none'; document.body.dataset.rv = 'none'; }
    else invalidate();
    if (fix && fix.busy && !fix.solved) { fix.game.undo(); fix.busy = false; fix.last = []; fix.mark = null; fix.msg = 'Find a better move.'; }
    if (practice) { practice.check = null; if (practice.hint) practice.hint.loading = false; }
    closeSheet();
    renderChrome();
  }

  function enter() { // back on the Play board
    renderChrome();
    if (screen === 'review') { renderReview(); }
    else if (screen === 'fix' && fix) {
      renderFix();
      if (fix.solved) after(START_DELAY, () => startPracticeFromFix());
    }
    if (practiceActive()) { afterGameChange(game.state()); ctx.render(); }
  }

  function saveState() {
    if (!practice) return undefined;
    return {
      id: practice.entry.id, mistakeSan: practice.entry.mistakeSan, date: practice.entry.sourceGameDate,
      cleared: practice.cleared, marks: practice.marks, outcome: practice.outcome,
    };
  }

  function mark(ply) {
    return practiceActive() && practice.marks[ply] ? practice.marks[ply] : null;
  }

  /** The engine became ready / failed: the result card's Review button follows. */
  function refresh() {
    decorateResult(game.result(), ctx.resultDismissed());
  }

  // ---------- wiring ----------
  el.resultReview.addEventListener('click', openReview);
  el.panelReview.addEventListener('click', openReview);
  el.cancel.addEventListener('click', cancelAnalysis);
  el.back.addEventListener('click', () => {
    if (screen === 'fix') {
      invalidate();
      fix = null;
      setScreen('review');
      renderReview();
    } else if (screen === 'review') {
      invalidate();
      rvw = null;
      setScreen('none');
      ctx.render();
    }
  });
  el.fixBtn.addEventListener('click', startFix);
  el.newBtn.addEventListener('click', () => { ctx.openSetup(); });
  el.hint.addEventListener('click', () => { if (screen === 'fix') fixHint(); else practiceHint(); });
  el.ret.addEventListener('click', fixReturn);
  el.start.addEventListener('click', startPracticeFromFix);
  el.takeback.addEventListener('click', takeBack);
  el.playon.addEventListener('click', playOn);
  el.quit.addEventListener('click', quitPractice);
  el.resultRetry.addEventListener('click', retryPractice);
  el.resultQuit.addEventListener('click', quitPractice);
  el.listBtn.addEventListener('click', openSheet);
  el.sheetClose.addEventListener('click', closeSheet);
  el.sheet.addEventListener('click', (e) => { if (e.target === el.sheet) closeSheet(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.sheet.hidden) closeSheet(); });
  renderListButton();
  renderChrome();
  // M6a: the practice list changed on another device
  store.onRemote(PRACTICE_KEY, () => { renderListButton(); if (!el.sheet.hidden) renderSheet(); });

  const hook = {
    setCheckTimeout(ms) { checkTimeout = Number(ms) > 0 ? Number(ms) : 10000; },
    setAnalyser(fn) {
      customAnalyser = typeof fn === 'function' ? fn : null;
      evalMap = new Map(); // earlier answers came from the other analyser
      refresh();
      if (practiceActive()) ctx.render();
    },
    state() {
      const active = practiceActive();
      const out = { screen: screen === 'none' && active ? 'practice' : screen };
      if (analysis) out.analysing = { done: analysis.done, total: analysis.total };
      if (rvw) {
        const c = counts();
        out.review = {
          index: rvw.index, moves: rvw.classified.length, counts: c,
          labels: rvw.classified.map((m) => m.label),
          first: rvw.first ? { ply: rvw.first.ply, san: rvw.first.san, label: rvw.first.label } : null,
        };
      }
      if (fix) out.fix = { ply: fix.m.ply, hintStep: fix.hintStep, steps: fix.steps.length, solved: !!fix.solved, busy: fix.busy, peek: fix.peek };
      if (practice) {
        out.practice = {
          id: practice.entry.id, active, cleared: practice.cleared, marks: { ...practice.marks }, outcome: practice.outcome,
          check: practice.check ? practice.check.status : null, checkLabel: practice.check ? practice.check.label || null : null, checkLoss: practice.check && practice.check.loss !== undefined ? Math.round(practice.check.loss * 10) / 10 : null, hintStep: practice.hint ? practice.hint.step : 0,
        };
      }
      return out;
    },
  };

  return {
    hook,
    ownsBoard,
    ownsPanel,
    botBlocked,
    busy,
    afterGameChange,
    afterSync,
    decorateResult,
    describePractice,
    practiceLabel,
    mark,
    onMove({ from, to }) { return screen === 'fix' ? fixMove({ from, to }) : false; },
    beforeNewGame,
    invalidateChecks,
    attachPractice,
    saveState,
    leave,
    enter,
    refresh,
    renderChrome,
    openSheetRender: renderListButton,
  };
}
