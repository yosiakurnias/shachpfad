// puzzle-ui.js — DOM wiring for puzzle mode. Rules/rating/selection live in puzzles.js (no DOM there);
// the shared Board and the promotion picker are handed in by app.js.
//
// Every delayed action (opponent move, auto-reply, wrong-move take-back, solution playback) goes through
// after(), which is tied to a run token: Next / Retry / leaving puzzle mode bump the token, so a stale
// timer or an answer that arrives late never touches the board.

import { Chess } from './vendor/chess.js';
import { Game } from './game.js';
import * as store from './sync.js'; // same load/save API as storage.js; synced keys also go to the db (M6a)
import {
  PuzzleRun, THEMES, pickNext, rate, sanitizeProgress, STORAGE_KEY, MAX_ATTEMPTS,
} from './puzzles.js';

const $ = (id) => document.getElementById(id);
const PUZZLE_URL = 'puzzles/puzzles.json'; // relative: works under a GitHub Pages subpath
const COLOR_NAME = { w: 'White', b: 'Black' };
const OPPONENT_DELAY = 500; // P1
const REPLY_DELAY = 400; // P1
const WRONG_DELAY = 900; // P3: how long the wrong move stays visible
const SOLUTION_DELAY = 700; // P3

const ARROW_COLOR = 'rgba(14, 84, 160, .88)';

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const sq2 = (uci) => [uci.slice(0, 2), uci.slice(2, 4)];
const GENERIC_THEMES = new Set(['short', 'long', 'veryLong', 'oneMove', 'advantage', 'crushing', 'equality', 'master', 'masterVsMaster', 'superGM', 'opening', 'middlegame', 'endgame']);
const themeWords = (themes) => String(themes || '').split(' ').filter((t) => t && !GENERIC_THEMES.has(t))
  .map((t) => (THEMES.find((x) => x.key === t) || { name: t.replace(/([A-Z])/g, ' $1').toLowerCase() }).name.toLowerCase());

export function createPuzzleUI({ board, askPromotion, closePromotion, coach = { target() {} } }) {
  const el = {
    panel: $('puzzle-panel'),
    rating: $('pz-rating'),
    last: $('pz-last'),
    filter: $('pz-filter'),
    filterNote: $('pz-filter-note'),
    statusBox: $('pz-statusbox'),
    status: $('pz-status'),
    dot: $('pz-dot'),
    hint: $('pz-hint'),
    solution: $('pz-solution'),
    retry: $('pz-retry'),
    next: $('pz-next'),
    today: $('pz-today'),
    error: $('pz-error'),
    errorRetry: $('pz-error-retry'),
    actions: $('pz-actions'),
  };

  let progress = sanitizeProgress(store.load(STORAGE_KEY));
  let puzzles = null; // array once loaded
  let loadPromise = null;
  let loadFailed = false;
  let active = false; // puzzle mode is the visible mode
  let token = 0; // bumped whenever pending timers / answers must be ignored
  let timers = [];
  let run = null; // PuzzleRun
  let solution = null; // null | 'playing' | 'done'
  let replaySolution = false; // left Puzzles while the solution was playing
  let wrongShown = false; // the wrong move is on the board for a moment
  let lastMove = []; // [from, to] highlighted
  let marks = {}; // {square: 'hint' | 'wrong' | 'right'}
  let arrows = [];
  let note = ''; // status override (e.g. "Correct!")
  let rng = Math.random;
  const view = new Game(); // legal moves / check square for the position on the board

  // ---------- small helpers ----------
  function persist() { store.save(STORAGE_KEY, progress); }

  function after(ms, fn) {
    const tok = token;
    const id = setTimeout(() => {
      timers = timers.filter((t) => t !== id);
      if (tok !== token || !active) return;
      fn();
    }, ms);
    timers.push(id);
  }

  function invalidate() {
    token += 1;
    timers.forEach(clearTimeout);
    timers = [];
    closePromotion();
  }

  const solverName = () => (run ? COLOR_NAME[run.color] : '');
  const orientationOf = (r) => (r.color === 'w' ? 'white' : 'black');

  function todayCounts() {
    const t = progress.today;
    return t.date === localDate() ? t : { date: localDate(), solved: 0, tried: 0 };
  }

  function currentAttempt() {
    if (!run) return null;
    for (let i = progress.attempts.length - 1; i >= 0; i--) if (progress.attempts[i].id === run.id) return progress.attempts[i];
    return null;
  }

  // ---------- board drawing ----------
  /** Put `fen` on the board. `userTurn`: the solver may move now. */
  function draw(fen, { animate = false, userTurn = false } = {}) {
    view.load(fen);
    const st = view.state();
    board.setPosition(fen, { animate });
    board.setDests(userTurn ? view.dests() : {});
    board.setHighlights({ lastMove, check: st.checkSquare, squares: marks });
    board.setArrows(arrows);
    board.setInteractive(userTurn ? (run.color === 'w' ? 'white' : 'black') : 'none');
  }

  function redraw() {
    if (!run) return;
    const userTurn = run.state === 'user' && !solution && !wrongShown;
    draw(run.fen(), { userTurn });
  }

  // ---------- panel ----------
  function formatRating() {
    return `${Math.round(progress.rating)}${progress.rd > 110 ? '?' : ''}`;
  }

  function renderPanel() {
    el.rating.textContent = formatRating();
    el.rating.title = progress.rd > 110 ? 'Still getting to know your level' : '';
    el.filter.value = progress.filter;
    const t = todayCounts();
    el.today.textContent = `Today: ${t.solved} solved / ${t.tried} tried`;

    const ready = !!run && !loadFailed && !!puzzles;
    el.error.hidden = !loadFailed;
    el.actions.hidden = loadFailed;
    const att = currentAttempt();
    if (ready && run && progress.current && progress.current.rated && att) {
      const d = att.delta;
      const sign = d > 0 ? '+' : d < 0 ? '−' : '±';
      el.last.textContent = `${sign}${Math.abs(d)} · puzzle ${run.rating}`;
      el.last.dataset.delta = String(d);
    } else {
      el.last.textContent = '';
      delete el.last.dataset.delta;
    }

    let text; let state = 'play'; let dot = run ? (run.color === 'w' ? 'white' : 'black') : '';
    if (loadFailed) { text = 'The puzzles could not be loaded.'; state = 'check'; dot = ''; }
    else if (!ready) { text = 'Loading puzzles…'; state = 'thinking'; dot = ''; }
    else if (solution === 'playing') text = 'Here is the solution…';
    else if (solution === 'done') text = 'Solution shown — try again or go to the next puzzle.';
    else if (run.state === 'solved') { text = run.hintUsed ? 'Solved with help' : 'Solved!'; state = 'over'; }
    else if (run.state === 'failed') { text = wrongShown ? 'That is not the move…' : 'Not the best move — puzzle failed.'; state = 'check'; }
    else if (run.state === 'opponent') { text = note || 'Opponent is moving…'; state = 'thinking'; }
    else text = note ? `${note} Your turn.` : `Your turn — find the best move for ${solverName()}`;
    // P1 wording stays exact on the user's turn
    if (ready && run.state === 'user' && !solution) text = `Your turn — find the best move for ${solverName()}`;
    el.status.textContent = text;
    el.statusBox.dataset.state = state;
    el.dot.className = 'turn-dot ' + dot;

    const canRetry = ready && (run.state === 'failed' || run.state === 'solved' || !!solution || run.userMoves > 0 || run.hintUsed);
    el.hint.disabled = !(ready && run.state === 'user' && !solution);
    el.solution.disabled = !(ready && (run.state === 'user' || run.state === 'failed') && !solution);
    el.retry.disabled = !canRetry;
    el.next.disabled = !ready;
    el.filter.disabled = !puzzles;

    // M5 R3: "Why does it work?" only once the puzzle is over (solved, failed or the solution was shown)
    const over = ready && (run.state === 'solved' || run.state === 'failed' || solution === 'done');
    coach.target(over ? { key: `${run.id}:${run.state}:${solution || ''}`, build: whyInfo } : null);
  }

  /** Facts for the coach: the position the solver starts from, and the whole solution in SAN. */
  function whyInfo() {
    const c = new Chess(run.startFen);
    const play = (u) => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san;
    play(run.moves[0]); // the opponent's first move
    const fen = c.fen();
    const solutionSan = run.moves.slice(1).map(play);
    return { fen, userColor: run.color, themes: themeWords(run.themes), solutionSan };
  }

  // ---------- rating (P6: once per puzzle) ----------
  function rateOnce(score) {
    if (!run || (progress.current && progress.current.rated)) return;
    const before = Math.round(progress.rating);
    const next = rate({ rating: progress.rating, rd: progress.rd }, run.rating, score);
    progress.rating = next.rating;
    progress.rd = next.rd;
    const delta = Math.round(next.rating) - before;
    progress.attempts.push({ id: run.id, result: score ? 'solved' : 'failed', delta, t: Date.now() });
    progress.attempts = progress.attempts.slice(-MAX_ATTEMPTS);
    const date = localDate();
    if (progress.today.date !== date) progress.today = { date, solved: 0, tried: 0 };
    progress.today.tried += 1;
    if (score) progress.today.solved += 1;
    if (!progress.seen.includes(run.id)) progress.seen.push(run.id);
    progress.current = { id: run.id, rated: true };
    persist();
  }

  // ---------- loading ----------
  function parsePuzzles(data) {
    if (!Array.isArray(data)) throw new Error('puzzle file is not a list');
    const ok = data.filter((p) => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string'
      && typeof p[2] === 'string' && Number.isFinite(p[3]) && typeof p[4] === 'string');
    if (!ok.length) throw new Error('puzzle file is empty');
    return ok;
  }

  function loadPuzzles() {
    if (puzzles && puzzles.length) return Promise.resolve(true);
    if (!loadPromise) {
      loadPromise = fetch(PUZZLE_URL)
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then((data) => { puzzles = parsePuzzles(data); loadFailed = false; return true; })
        .catch(() => { loadFailed = true; return false; })
        .finally(() => { loadPromise = null; });
    }
    return loadPromise;
  }

  // ---------- choosing and starting puzzles ----------
  function attemptList() {
    const list = progress.attempts.map((a) => ({ id: a.id, t: a.t }));
    const have = new Set(list.map((a) => a.id));
    // shown-but-never-rated puzzles count as "seen" too (older than any rated attempt)
    progress.seen.forEach((id, i) => { if (!have.has(id)) list.push({ id, t: i }); });
    return list;
  }

  /** A fresh PuzzleRun; puzzles that fail validation are dropped from the list. */
  function pickRun() {
    for (let tries = 0; tries < 50 && puzzles.length; tries++) {
      const p = pickNext(puzzles, { rating: progress.rating, filter: progress.filter, attempts: attemptList(), rng });
      if (!p) break;
      try { return new PuzzleRun(p); } catch (_) { puzzles = puzzles.filter((x) => x !== p); }
    }
    return null;
  }

  function resumeRun() {
    const cur = progress.current;
    if (!cur) return null;
    const p = puzzles.find((x) => x[0] === cur.id);
    if (!p) return null; // no longer in the file: fresh start
    try { return new PuzzleRun(p); } catch (_) { return null; }
  }

  /** Show a run from its start and play the opponent's first move. */
  function begin(newRun, rated) {
    invalidate();
    run = newRun;
    solution = null; replaySolution = false; wrongShown = false; lastMove = []; marks = {}; arrows = []; note = '';
    progress.current = { id: run.id, rated: !!rated };
    if (!progress.seen.includes(run.id)) progress.seen.push(run.id);
    progress.seen = progress.seen.slice(-5000);
    persist();
    board.setOrientation(orientationOf(run));
    board.select(null);
    draw(run.fen());
    el.filterNote.hidden = true;
    renderPanel();
    after(OPPONENT_DELAY, opponentMove);
  }

  function opponentMove() {
    if (!run || run.state !== 'opponent') return;
    const u = run.opponentMove();
    if (!u) return;
    lastMove = sq2(u);
    note = '';
    marks = {}; arrows = [];
    const userTurn = run.state === 'user';
    draw(run.fen(), { animate: true, userTurn });
    if (run.state === 'solved') finishSolved();
    renderPanel();
  }

  function finishSolved() {
    const [, to] = lastMove.length ? lastMove : [null, null];
    marks = to ? { [to]: 'right' } : {};
    arrows = [];
    rateOnce(1); // no-op after a hint (already rated as a miss)
    draw(run.fen());
    renderPanel();
  }

  // ---------- user moves ----------
  async function onMove({ from, to }) {
    if (!run || run.state !== 'user' || solution || wrongShown) return false;
    const tok = token;
    view.load(run.fen());
    if (!view.isLegal(from, to)) return false;
    let promo = '';
    if (view.needsPromotion(from, to)) {
      const choice = await askPromotion(run.color);
      if (!choice) return false;
      promo = choice;
    }
    if (tok !== token || !run || run.state !== 'user') return false; // Next / Retry / mode switch while the picker was open
    const uci = from + to + promo;
    const before = run.fen();
    const res = run.tryMove(uci);
    if (res === null) return false;
    marks = {}; arrows = []; note = '';
    if (res === 'wrong') {
      rateOnce(0);
      view.load(before);
      view.move({ from, to, promotion: promo || undefined });
      lastMove = [from, to];
      marks = { [to]: 'wrong' };
      wrongShown = true;
      board.setPosition(view.fen());
      board.setDests({});
      board.setHighlights({ lastMove, check: null, squares: marks });
      board.setArrows([]);
      board.setInteractive('none');
      renderPanel();
      after(WRONG_DELAY, () => {
        wrongShown = false;
        lastMove = [];
        marks = { [to]: 'wrong' }; // the red mark stays on the square until Retry / Next
        draw(run.fen());
        renderPanel();
      });
      return true;
    }
    lastMove = [from, to];
    if (res === 'solved') {
      draw(run.fen());
      finishSolved();
      return true;
    }
    note = 'Correct!';
    draw(run.fen());
    renderPanel();
    after(REPLY_DELAY, opponentMove);
    return true;
  }

  // ---------- buttons ----------
  function onHint() {
    if (!run || solution) return;
    const h = run.hint();
    if (!h) return;
    rateOnce(0); // any hint use counts as a miss (P5), once
    marks = { [h.from]: 'hint' };
    arrows = h.step >= 2 ? [{ from: h.from, to: h.to, color: ARROW_COLOR }] : [];
    note = '';
    redraw();
    renderPanel();
  }

  function onShowSolution() {
    if (!run || solution || (run.state !== 'user' && run.state !== 'failed')) return;
    rateOnce(0);
    invalidate();
    const moves = run.solutionRemaining();
    solution = 'playing';
    marks = {}; arrows = []; wrongShown = false; lastMove = [];
    draw(run.fen());
    renderPanel();
    let i = 0;
    const step = () => {
      if (i >= moves.length) { solution = 'done'; renderPanel(); return; }
      const [from, to] = sq2(moves[i]);
      const promotion = moves[i][4] || undefined;
      if (!view.move({ from, to, promotion })) { solution = 'done'; renderPanel(); return; }
      i += 1;
      lastMove = [from, to];
      draw(view.fen(), { animate: true });
      if (i >= moves.length) { solution = 'done'; renderPanel(); return; }
      after(SOLUTION_DELAY, step);
    };
    after(SOLUTION_DELAY, step);
  }

  function onRetry() {
    if (!run) return;
    const rated = !!(progress.current && progress.current.rated);
    run.reset();
    begin(run, rated);
  }

  function onNext() {
    if (!puzzles) return;
    const r = pickRun();
    if (!r) { loadFailed = true; renderPanel(); return; }
    begin(r, false);
  }

  /** S2: the filter changes immediately, unless the current puzzle is mid-attempt and unrated. */
  function onFilter() {
    progress.filter = el.filter.value;
    persist();
    const midAttempt = run && !(progress.current && progress.current.rated) && run.userMoves > 0
      && run.state !== 'solved' && run.state !== 'failed';
    if (midAttempt) {
      el.filterNote.hidden = false;
      el.filterNote.textContent = 'The new theme applies from the next puzzle.';
      renderPanel();
      return;
    }
    onNext();
  }

  // ---------- entering / leaving ----------
  async function enter() {
    active = true;
    const tok = ++token;
    renderPanel();
    if (!puzzles || !puzzles.length) {
      const ok = await loadPuzzles();
      if (tok !== token || !active) return;
      if (!ok) { renderPanel(); return; }
    }
    loadFailed = false;
    if (!run) {
      const resumed = resumeRun();
      const rated = !!(progress.current && progress.current.rated);
      const r = resumed || pickRun();
      if (!r) { puzzles = null; loadFailed = true; renderPanel(); return; } // nothing playable: Try again re-fetches
      begin(r, resumed ? rated : false);
      return;
    }
    // coming back from Play: show the same puzzle again
    board.setOrientation(orientationOf(run));
    board.select(null);
    wrongShown = false;
    if (replaySolution) {
      // the solution was still playing when the user left: show it again from the start
      replaySolution = false;
      solution = null;
      onShowSolution();
      return;
    }
    if (run.state === 'failed' || run.state === 'solved' || solution) {
      // keep the position the puzzle was left in: failed -> before the wrong move
      draw(run.fen());
    } else {
      redraw();
      if (run.state === 'opponent') after(OPPONENT_DELAY, opponentMove);
    }
    renderPanel();
  }

  function leave() {
    active = false;
    invalidate();
    wrongShown = false;
    if (solution === 'playing') replaySolution = true;
  }

  // ---------- wiring ----------
  for (const t of THEMES) {
    const o = document.createElement('option');
    o.value = t.key;
    o.textContent = t.name;
    el.filter.appendChild(o);
  }
  el.hint.addEventListener('click', onHint);
  el.solution.addEventListener('click', onShowSolution);
  el.retry.addEventListener('click', onRetry);
  el.next.addEventListener('click', onNext);
  el.filter.addEventListener('change', onFilter);
  el.errorRetry.addEventListener('click', async () => {
    loadFailed = false;
    renderPanel();
    const ok = await loadPuzzles();
    if (!active) return;
    if (!ok) { renderPanel(); return; }
    enter();
  });
  renderPanel();

  // M6a: the rating / attempts changed on another device. The puzzle on screen keeps its own "current" record.
  store.onRemote(STORAGE_KEY, () => {
    const cur = progress.current;
    progress = sanitizeProgress(store.load(STORAGE_KEY));
    if (run && cur && cur.id === run.id) progress.current = cur;
    renderPanel();
  });

  return {
    enter,
    leave,
    onMove,
    hook: {
      current() { return run ? { id: run.id, state: run.state, rated: !!(progress.current && progress.current.rated), hintUsed: run.hintUsed, solution } : null; },
      progress() { return JSON.parse(JSON.stringify(progress)); },
      setRng(fn) { rng = typeof fn === 'function' ? fn : Math.random; },
    },
  };
}
