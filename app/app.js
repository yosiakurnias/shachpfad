// app.js — wires the board (input/rendering), the game (rules/state), the engine (bot) and the page UI.

import { Board } from './board.js';
import { Game } from './game.js';
import { Engine } from './engine.js';
import { levelInfo, levelLabel } from './levels.js';
import * as store from './sync.js'; // same load/save API as storage.js; synced keys also go to the db (M6a)
import { statusText as syncStatusText, canon as syncCanon } from './sync.js';
import { checkFen } from './fen.js';
import { createPuzzleUI } from './puzzle-ui.js';
import { createReviewUI } from './review-ui.js';
import { LABEL_SYMBOL } from './review.js';
import { createCoachUI } from './coach-ui.js';

const $ = (id) => document.getElementById(id);
const pieceUrl = (color, type) => `pieces/cburnett/${color}${type.toUpperCase()}.svg`;
const COLOR_NAME = { w: 'White', b: 'Black' };

const game = new Game();
const board = new Board($('board'), { pieceUrl: (p) => pieceUrl(p.color, p.type) });

const ui = {
  status: $('status'),
  statusText: $('status-text'),
  turnDot: $('turn-dot'),
  moves: $('moves'),
  undo: $('btn-undo'),
  resign: $('btn-resign'),
  promo: $('promo'),
  result: $('result'),
  confirm: $('confirm'),
  opponent: $('opponent'),
  engineInfo: $('engine-info'),
  engineMsg: $('engine-msg'),
  setup: $('setup'),
  setupForm: $('setup-form'),
  level: $('level'),
  levelOut: $('level-out'),
  setupEngineMsg: $('setup-engine-msg'),
};

// ---------- session (what kind of game is running) ----------
const DEFAULT_PREFS = { opponent: 'bot', color: 'w', level: 2 };
/** Saved setup choices are untrusted (old versions, manual edits): validate and clamp every field. */
function sanitizePrefs(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  return {
    opponent: p.opponent === 'human' ? 'human' : 'bot',
    color: ['w', 'b', 'random'].includes(p.color) ? p.color : DEFAULT_PREFS.color,
    level: Number.isFinite(Number(p.level)) && p.level !== null && p.level !== '' ? levelInfo(p.level).level : DEFAULT_PREFS.level,
  };
}
let prefs = sanitizePrefs(store.load('setup'));
let session = { mode: 'human', userColor: 'w', level: prefs.level };

let resultDismissed = false;
let promoResolve = null;
let animateNext = false;
let restoring = false;
let batching = false; // several game changes that should render (and animate) once
let botGame = false; // the game on the board was started against the bot (stays true if the bot later fails)
let gameDate = ''; // local date the game started (YYYY-MM-DD), for saved practices
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ---------- mode (Play / Puzzles) ----------
const routeOf = (hash) => (hash === '#puzzles' ? 'puzzles' : 'play'); // #play, #engine-asm, #engine-wasm, anything else = play
let appMode = routeOf(location.hash);
let playOrientation = 'white'; // the Play board's orientation while the board shows a puzzle
document.body.dataset.mode = appMode;

// ---------- engine ----------
const forced = { '#engine-asm': 'asm', '#engine-wasm': 'wasm' }[location.hash] || 'auto';
const engine = new Engine({ mode: forced });
let engineState = 'loading'; // 'loading' | 'ready' | 'failed'
let botToken = 0;
let thinking = false;
let lastGameChangeAt = 0; // ms of the last game change made on this device (M6a: a remote game waits for quiet)
let botHoldUntil = 0; // after adopting a remote game, the originating device's bot gets a head start
let setupAuto = false; // the first-visit setup sheet opened by itself (a remote game may replace it)
let botDelayScale = 1; // tests may shorten the natural delay
let botPaused = null; // bot settings while a crashed bot game continues as two players
const stats = { botMoves: 0, botIllegal: 0, botFailures: 0, botTimes: [], lastError: '' };

// ---------- engine diagnostics (visible on a phone: no devtools needed) ----------
const pageCsp = [];
let bootRetrying = false;
document.addEventListener('securitypolicyviolation', (e) => {
  pageCsp.push({ where: 'page', blockedURI: e.blockedURI, violatedDirective: e.violatedDirective, effectiveDirective: e.effectiveDirective });
  renderEngineDetails();
});
engine.onStatus = (info) => {
  if (info.attempt <= 1) return;
  bootRetrying = true;
  ui.engineInfo.textContent = 'Engine: loading… (trying another way)';
  if (session.mode === 'bot') sync(game.state());
};

function storageState() {
  try { window.localStorage.getItem('x'); return 'ok'; } catch (_) { return 'blocked'; }
}

function engineReport() {
  const d = engine.diagnostics();
  const L = [];
  L.push('Schachpfad engine report');
  L.push(`Result: ${engineState === 'failed' ? 'unavailable' : engineState === 'loading' ? 'loading' : `${d.source} via tier ${({ own: 'A', 'blob-import': 'B', 'blob-inline': 'C' })[d.kind]} (${d.kind})`}`);
  L.push('Attempts:');
  d.attempts.forEach((a, i) => {
    const extra = a.wasmType !== undefined ? ` [worker: typeof WebAssembly=${a.wasmType}, wasm probe=${a.probe}]` : ' [worker never reported]';
    L.push(` ${i + 1}. tier ${a.tier} · ${a.worker} worker · ${a.path} (${a.source}) · ${a.ok ? 'OK' : 'FAILED'} (${a.ms} ms)${a.error ? `: ${a.error}` : ''}${extra}`);
  });
  const csp = [...pageCsp, ...d.cspViolations];
  L.push(`CSP violations: ${csp.length ? '' : 'none seen'}`);
  csp.forEach((v) => L.push(` - ${v.where}: blocked ${v.blockedURI || '?'} · violated ${v.violatedDirective || '?'} · effective ${v.effectiveDirective || '?'}`));
  if (d.crashes) L.push(`Crashes since start: ${d.crashes} (last: ${d.lastCrash})`);
  L.push(`Page: typeof WebAssembly=${typeof WebAssembly}, origin=${self.origin}, secureContext=${self.isSecureContext}, crossOriginIsolated=${self.crossOriginIsolated}, localStorage=${storageState()}`);
  L.push(`Engine files: local ${engine._files('local').wasm} | CDN fallback ${engine.wasmUrl}, ${engine.asmUrl}; worker script ${engine.workerUrl}`);
  L.push(`User agent: ${navigator.userAgent}`);
  return L.join('\n');
}

function renderEngineDetails() {
  const d = engine.diagnostics();
  const show = engineState === 'failed' || d.attempts.some((a) => !a.ok) || d.mode === 'asm' || pageCsp.length > 0 || d.crashes > 0;
  $('engine-details').hidden = !show;
  if (show) $('engine-diag').textContent = engineReport();
}

$('engine-copy').addEventListener('click', async () => {
  const text = engineReport();
  $('engine-diag').textContent = text;
  const status = $('engine-copy-status');
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = 'Copied.';
  } catch (_) {
    // clipboard blocked (sandboxed frame): select the text so it can be copied by hand
    const range = document.createRange();
    range.selectNodeContents($('engine-diag'));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    status.textContent = 'Copy blocked here — the text is selected, copy it by hand.';
  }
});

const engineReady = engine.init().then((info) => {
  engineState = 'ready';
  const path = engine.source || (info.mode === 'wasm' ? 'WASM' : 'JS'); // e.g. "WASM (local)", "JS (CDN)"
  ui.engineInfo.textContent = `Engine: Stockfish 19 lite · ${path}`;
  ui.engineInfo.dataset.mode = info.mode;
  if (info.note) ui.engineInfo.title = info.note;
  refreshSetupEngine();
  renderEngineDetails();
  if (bootRetrying && session.mode === 'bot') sync(game.state());
  rv.refresh();
  maybeBotMove();
  return true;
}).catch((err) => {
  engineState = 'failed';
  ui.engineInfo.textContent = 'Engine: unavailable';
  ui.engineInfo.dataset.mode = 'none';
  ui.engineInfo.title = err && err.message ? err.message : String(err);
  showEngineNotice('The chess bot could not start on this device. You can still play two-player games on one screen.', false);
  if (session.mode === 'bot') {
    // keep the position, continue as a two-player game
    session = { ...session, mode: 'human' };
    thinking = false;
    sync(game.state());
  }
  refreshSetupEngine();
  renderEngineDetails();
  rv.refresh();
  return false;
});

function cancelBot() {
  botToken += 1;
  engine.stop('bot'); // only the bot's requests; analysis (later milestones) is left alone
  thinking = false;
}

function showEngineNotice(text, offerRetry) {
  $('engine-msg-text').textContent = text;
  $('engine-retry').hidden = !offerRetry;
  ui.engineMsg.hidden = false;
}

function hideEngineNotice() { ui.engineMsg.hidden = true; }

/** The engine crashed and its automatic restart/retry failed too: never leave the board locked. */
function botFailed(err) {
  stats.botFailures += 1;
  stats.lastError = err && err.message ? err.message : String(err);
  thinking = false;
  botPaused = { level: session.level, userColor: session.userColor };
  session = { ...session, mode: 'human' }; // continue the same game as two players
  showEngineNotice('The bot stopped working, so this game continues as two players on one screen.', true);
  sync(game.state());
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function maybeBotMove() {
  const st = game.state();
  if (Date.now() < botHoldUntil) { setTimeout(maybeBotMove, botHoldUntil - Date.now() + 25); return; }
  if (appMode !== 'play') return; // the bot only moves while the Play board is showing
  if (rv.botBlocked()) return; // practice: the user's last move is still being checked
  if (session.mode !== 'bot' || st.result || st.turn === session.userColor || thinking) return;
  if (engineState !== 'ready') return; // called again once the engine is ready
  const token = ++botToken;
  const fen = st.fen;
  const lvl = session.level;
  thinking = true;
  sync(game.state());
  const t0 = performance.now();
  let move = null;
  try {
    move = await engine.bestMove(fen, { level: lvl, tag: 'bot' });
  } catch (err) {
    if (token === botToken) botFailed(err);
    return;
  }
  if (token !== botToken) return; // cancelled (undo / new game / resign)
  // natural delay so the reply does not appear instantly (low levels think "longer")
  const minDelay = (lvl <= 6 ? 450 + Math.random() * 350 : 250) * botDelayScale;
  const left = minDelay - (performance.now() - t0);
  if (left > 0) await wait(left);
  if (token !== botToken || game.fen() !== fen) return;
  thinking = false;
  if (!move) { botFailed(new Error('the engine returned no move')); return; }
  animateNext = true;
  stats.botTimes.push(Math.round(performance.now() - t0));
  if (game.move(move)) stats.botMoves += 1;
  else { stats.botIllegal += 1; animateNext = false; sync(game.state()); }
}

// ---------- promotion picker ----------
function askPromotion(color) {
  return new Promise((resolve) => {
    ui.promo.querySelectorAll('.promo-btn').forEach((btn) => {
      btn.querySelector('img').src = pieceUrl(color, btn.dataset.piece);
    });
    promoResolve = resolve;
    ui.promo.hidden = false;
    ui.promo.querySelector('.promo-btn').focus({ preventScroll: true });
  });
}

function closePromotion(choice) {
  ui.promo.hidden = true;
  const r = promoResolve;
  promoResolve = null;
  if (r) r(choice || null);
}

ui.promo.addEventListener('click', (e) => {
  const btn = e.target.closest('.promo-btn');
  if (btn) closePromotion(btn.dataset.piece);
  else if (e.target === ui.promo) closePromotion(null); // tap on backdrop = cancel
});
$('promo-cancel').addEventListener('click', () => closePromotion(null));

// ---------- user moves ----------
// M5: the plan coach (cards, Plan / Why? buttons, settings sheet). It reaches the rest of the app only through these callbacks.
const coachUI = createCoachUI({
  board,
  game,
  engine,
  engineReady,
  engineState: () => engineState,
  session: () => session,
  isBotGame: () => botGame,
  isPlay: () => appMode === 'play',
  ownsBoard: () => rv.ownsBoard(),
  botBlocked: () => rv.botBlocked(),
  saveGame: () => saveGame(),
});

const puzzleUI = createPuzzleUI({ board, askPromotion, closePromotion: () => closePromotion(null), coach: coachUI.puzzle });

const rv = createReviewUI({
  board,
  game,
  engine,
  engineReady,
  askPromotion,
  closePromotion: () => closePromotion(null),
  session: () => session,
  engineState: () => engineState,
  isBotGame: () => botGame,
  isPlay: () => appMode === 'play',
  gameDate: () => gameDate || localDate(),
  resultDismissed: () => resultDismissed,
  render: () => sync(game.state()),
  maybeBotMove: () => maybeBotMove(),
  takeBack: (n) => takeBackPlies(n),
  launchPractice: (entry, st) => launchPractice(entry, st),
  leaveToSetup: () => { startGame({ mode: 'human' }); openSetup(); },
  openSetup: () => openSetup(),
  onScreen: () => applyMode(),
  coach: coachUI,
});

board.onMove(async ({ from, to }) => {
  if (appMode === 'puzzles') return puzzleUI.onMove({ from, to });
  if (rv.ownsBoard()) return rv.onMove({ from, to }); // review / fix-the-mistake screens
  if (!game.isLegal(from, to)) return false;
  if (session.mode === 'bot' && (game.turn() !== session.userColor || thinking)) return false;
  let promotion;
  if (game.needsPromotion(from, to)) {
    promotion = await askPromotion(game.turn());
    if (!promotion) return false; // cancelled: pawn goes back
  }
  return !!game.move({ from, to, promotion });
});

// ---------- rendering ----------
function renderMoves(history) {
  const frag = document.createDocumentFragment();
  for (let i = 0; i < history.length; i += 2) {
    const row = document.createElement('div');
    row.className = 'move-row';
    const num = document.createElement('span');
    num.className = 'move-num';
    num.textContent = `${i / 2 + 1}.`;
    row.appendChild(num);
    for (let j = i; j < i + 2; j++) {
      const ply = document.createElement('span');
      ply.className = 'ply';
      if (j < history.length) {
        ply.textContent = history[j];
        ply.dataset.ply = String(j + 1);
        const mk = rv.mark(j + 1); // practice: inaccuracies / played-on mistakes
        if (mk) { ply.textContent += LABEL_SYMBOL[mk]; ply.classList.add(`lbl-${mk}`); }
        if (j === history.length - 1) ply.classList.add('current');
      }
      row.appendChild(ply);
    }
    frag.appendChild(row);
  }
  ui.moves.replaceChildren(frag);
  if (!history.length) {
    const empty = document.createElement('p');
    empty.className = 'moves-empty';
    empty.textContent = 'No moves yet.';
    ui.moves.appendChild(empty);
  }
  ui.moves.scrollTop = ui.moves.scrollHeight;
}

function botName() { return levelInfo(session.level).name; }

/** Result text adapted to the session (bot games say "You won" / "The bot won" and name the level). */
function describeResult(result) {
  if (session.mode !== 'bot') return { ...result };
  const vs = `vs ${levelLabel(session.level)}`;
  const reasonText = {
    checkmate: 'Checkmate',
    resign: result.winner === session.userColor ? 'The bot resigned' : 'You resigned',
  }[result.reason];
  if (result.winner) {
    const youWon = result.winner === session.userColor;
    const pr = rv.describePractice(result, vs);
    if (pr) return { ...result, ...pr };
    return { ...result, title: youWon ? 'You won!' : 'The bot won', detail: `${reasonText} · ${vs}`, outcome: youWon ? 'win' : 'loss' };
  }
  return { ...result, detail: `${result.detail} · ${vs}`, outcome: 'draw' };
}

function renderResult(result) {
  if (!result) { ui.result.hidden = true; resultDismissed = false; rv.decorateResult(null); return; }
  const r = describeResult(result);
  $('result-score').textContent = r.score;
  $('result-title').textContent = r.title;
  $('result-detail').textContent = r.detail;
  ui.result.dataset.reason = r.reason;
  ui.result.dataset.outcome = r.outcome || '';
  ui.result.hidden = resultDismissed;
  rv.decorateResult(result, resultDismissed);
}

function renderOpponent() {
  const pl = rv.practiceLabel();
  const label = pl ? `${pl.name} — ${pl.meta}` : session.mode === 'bot' ? `vs ${levelLabel(session.level)}` : 'Two players';
  if (ui.opponent.dataset.label === label) return;
  ui.opponent.dataset.label = label; // full text, e.g. "vs 3 · Man-at-Arms ~800"
  ui.opponent.setAttribute('aria-label', label);
  if (session.mode === 'bot') {
    const l = levelInfo(session.level);
    const name = document.createElement('span');
    name.className = 'opp-name';
    name.textContent = pl ? pl.name : `vs ${l.name}`;
    const meta = document.createElement('span');
    meta.className = 'opp-meta';
    meta.textContent = pl ? pl.meta : `Level ${l.level} · ${l.rating}`;
    ui.opponent.replaceChildren(name, meta);
  } else {
    ui.opponent.textContent = label;
  }
}

function canUndo(state) {
  if (game.resigned) return false;
  const n = state.history.length;
  if (session.mode !== 'bot') return n > 0;
  if (state.turn !== session.userColor) return n >= 1; // bot to move / thinking: take back your move
  return n >= 2; // your turn: take back the bot's reply and your move
}

function sync(state) {
  const animate = animateNext;
  animateNext = false;
  const pr = rv.afterSync(state); // practice: status line + hint marks
  if (appMode === 'play' && !rv.ownsBoard()) { // while puzzles / the review screens are showing the shared board is theirs
    board.setPosition(state.fen, { animate });
    board.setDests(game.dests());
    board.setHighlights({ lastMove: state.lastMove || [], check: state.checkSquare, squares: pr.extras.squares });
    board.setArrows(pr.extras.arrows);
    let interactive;
    if (state.result) interactive = 'none';
    else if (session.mode === 'bot') interactive = state.turn === session.userColor && !thinking ? (state.turn === 'w' ? 'white' : 'black') : 'none';
    else interactive = state.turn === 'w' ? 'white' : 'black';
    board.setInteractive(interactive);
  }
  coachUI.refresh(state);

  const side = COLOR_NAME[state.turn];
  ui.turnDot.className = 'turn-dot ' + (state.turn === 'w' ? 'white' : 'black');
  if (state.result) {
    const r = describeResult(state.result);
    ui.statusText.textContent = `${r.title} (${r.score})`;
    ui.status.dataset.state = 'over';
  } else if (session.mode === 'bot' && state.turn !== session.userColor) {
    ui.statusText.textContent = engineState === 'loading'
      ? (bootRetrying ? 'Waking up the bot… (trying another way)' : 'Waking up the bot…')
      : `${botName()} is thinking…`;
    ui.status.dataset.state = 'thinking';
  } else if (session.mode === 'bot') {
    ui.statusText.textContent = state.inCheck ? 'Your move — check!' : 'Your move';
    ui.status.dataset.state = state.inCheck ? 'check' : 'play';
  } else if (state.inCheck) {
    ui.statusText.textContent = `${side} to move — check!`;
    ui.status.dataset.state = 'check';
  } else {
    ui.statusText.textContent = `${side} to move`;
    ui.status.dataset.state = 'play';
  }
  if (pr.status && !state.result) {
    ui.statusText.textContent = pr.status.text;
    ui.status.dataset.state = pr.status.state;
  }
  renderOpponent();
  ui.opponent.dataset.mode = session.mode;
  ui.undo.disabled = !canUndo(state);
  ui.resign.disabled = !!state.result;
  renderMoves(state.history);
  renderResult(state.result);
  saveGame();
}

game.onChange((state) => {
  if (batching) return;
  if (!restoring) lastGameChangeAt = Date.now();
  coachUI.onGameChange(state); // first: cancels a plan that was asked about the previous position
  sync(state);
  rv.afterGameChange(state);
  maybeBotMove();
});

function setPlayOrientation(o) {
  playOrientation = o;
  if (appMode === 'play') board.setOrientation(o);
}

// ---------- persistence (G6) ----------
function saveGame() {
  if (restoring) return;
  const rec = {
    v: 1,
    mode: session.mode,
    userColor: session.userColor,
    level: session.level,
    startFen: game.startFen,
    moves: game.uciHistory(),
    resigned: game.resigned,
    orientation: appMode === 'play' ? board.getOrientation() : playOrientation,
    date: gameDate,
    practice: rv.saveState(),
    coach: coachUI.saveState(),
  };
  // Boot / re-render saves must not look like a user change: an identical record is a no-op (sync.js). A record whose
  // game itself (moves, result, practice progress) is unchanged and differs only in side data (coach plan log, date,
  // orientation, fields an older app did not store) keeps its sync stamp and is not uploaded: a stale game or a
  // finished coach plan must never look newer than the other device's moves.
  const prev = store.load('game');
  if (rec.practice === undefined && prev && typeof prev === 'object' && prev.practice === null) rec.practice = null; // keep the stored form
  store.save('game', rec, { keepStamp: sameGameCore(prev, rec) });
}

const GAME_CORE = ['v', 'mode', 'userColor', 'level', 'startFen', 'moves', 'resigned', 'practice'];
function sameGameCore(prev, next) {
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return false;
  return GAME_CORE.every((k) => syncCanon(prev[k] ?? null) === syncCanon(next[k] ?? null));
}

function restoreGame() {
  const s = store.load('game');
  if (!s || typeof s !== 'object' || s.v !== 1 || typeof s.startFen !== 'string' || !Array.isArray(s.moves)) return false;
  if (!checkFen(s.startFen).ok) return false; // illegal start position -> setup sheet
  restoring = true;
  session = {
    mode: s.mode === 'bot' ? 'bot' : 'human',
    userColor: s.userColor === 'b' ? 'b' : 'w',
    level: Number.isFinite(Number(s.level)) && s.level !== null && s.level !== '' ? levelInfo(s.level).level : prefs.level,
  };
  setPlayOrientation(s.orientation === 'black' ? 'black' : 'white');
  botGame = session.mode === 'bot';
  gameDate = typeof s.date === 'string' ? s.date : localDate();
  const ok = game.loadHistory(s.startFen, s.moves, s.resigned);
  restoring = false;
  if (!ok) { session = { mode: 'human', userColor: 'w', level: prefs.level }; botGame = false; setPlayOrientation('white'); game.reset(); return false; }
  resultDismissed = false;
  const pr = s.practice;
  if (session.mode === 'bot' && pr && typeof pr === 'object' && typeof pr.id === 'string' && pr.id) {
    // a practice game: the saved game holds the moves, the practice record the mistake check state
    rv.attachPractice({
      id: pr.id, startFen: s.startFen, level: session.level, color: session.userColor, sourceGameDate: gameDate,
      mistakeSan: typeof pr.mistakeSan === 'string' ? pr.mistakeSan : '', moves: s.moves, status: 'unfinished',
    }, { cleared: pr.cleared, marks: pr.marks, outcome: pr.outcome });
  }
  coachUI.restore(s.coach);
  sync(game.state());
  rv.afterGameChange(game.state());
  return true;
}

// ---------- starting games ----------
function closeOverlays() {
  closePromotion(null);
  ui.confirm.hidden = true;
}

function startGame({ mode = 'human', color = 'w', level = 2, fen = null } = {}) {
  if (fen !== null && fen !== undefined) {
    const v = checkFen(fen);
    if (!v.ok) return { ok: false, error: v.error }; // illegal position: nothing changes
  }
  closeOverlays();
  hideEngineNotice();
  botPaused = null;
  cancelBot();
  rv.beforeNewGame();
  coachUI.newGame();
  const userColor = color === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : (color === 'b' ? 'b' : 'w');
  session = { mode: mode === 'bot' && engineState !== 'failed' ? 'bot' : 'human', userColor, level: levelInfo(level).level };
  resultDismissed = false;
  botGame = session.mode === 'bot';
  gameDate = localDate();
  setPlayOrientation(session.mode === 'bot' && userColor === 'b' ? 'black' : 'white');
  if (session.mode === 'bot') engine.newGame({ tag: 'bot' }).catch(() => {});
  if (fen) game.load(fen); else game.reset();
  return { ok: true, ...session };
}

/** M4: a practice game from `entry.startFen` (+ moves already played) against the entry's bot level. */
function launchPractice(entry, st = {}) {
  closeOverlays();
  hideEngineNotice();
  botPaused = null;
  cancelBot();
  rv.beforeNewGame();
  coachUI.newGame();
  session = { mode: 'bot', userColor: entry.color, level: levelInfo(entry.level).level };
  botGame = true;
  gameDate = entry.sourceGameDate || localDate();
  resultDismissed = false;
  setPlayOrientation(entry.color === 'b' ? 'black' : 'white');
  engine.newGame({ tag: 'bot' }).catch(() => {});
  rv.attachPractice(entry, st); // before the position loads, so the first bot move already respects the check
  if (!game.loadHistory(entry.startFen, entry.moves)) { rv.beforeNewGame(); game.reset(); }
}

/** M4: take back the last `n` plies without letting the bot answer. */
function takeBackPlies(n) {
  cancelBot();
  batching = true;
  try { for (let i = 0; i < n; i++) game.undo(); } finally { batching = false; }
  animateNext = true;
  coachUI.onGameChange(game.state());
  sync(game.state());
  rv.afterGameChange(game.state());
}

// ---------- setup sheet (G1) ----------
function refreshSetupEngine() {
  const botRadio = ui.setupForm.querySelector('input[name="opponent"][value="bot"]');
  const failed = engineState === 'failed';
  botRadio.disabled = failed;
  ui.setupEngineMsg.hidden = !failed;
  if (failed) {
    ui.setupEngineMsg.textContent = 'The bot is not available on this device right now, so only two-player games can start.';
    ui.setupForm.querySelector('input[name="opponent"][value="human"]').checked = true;
  }
  updateSetupVisibility();
}

function updateSetupVisibility() {
  const bot = ui.setupForm.elements.opponent.value === 'bot';
  $('color-field').hidden = !bot;
  $('level-field').hidden = !bot;
}

function renderLevelOut() {
  ui.levelOut.textContent = levelLabel(ui.level.value);
}

function openSetup() {
  closeOverlays();
  const f = ui.setupForm;
  const opp = engineState === 'failed' ? 'human' : prefs.opponent;
  f.querySelector(`input[name="opponent"][value="${opp === 'human' ? 'human' : 'bot'}"]`).checked = true;
  const col = ['w', 'b', 'random'].includes(prefs.color) ? prefs.color : 'w';
  f.querySelector(`input[name="color"][value="${col}"]`).checked = true;
  ui.level.value = String(levelInfo(prefs.level).level);
  renderLevelOut();
  refreshSetupEngine();
  ui.setup.hidden = false;
  $('setup-start').focus({ preventScroll: true });
}

function closeSetup() { setupAuto = false; ui.setup.hidden = true; }

ui.setupForm.addEventListener('change', () => { setupAuto = false; updateSetupVisibility(); });
ui.level.addEventListener('input', renderLevelOut);
$('level-down').addEventListener('click', () => { ui.level.value = String(Math.max(1, Number(ui.level.value) - 1)); renderLevelOut(); });
$('level-up').addEventListener('click', () => { ui.level.value = String(Math.min(10, Number(ui.level.value) + 1)); renderLevelOut(); });
$('setup-cancel').addEventListener('click', closeSetup);
ui.setup.addEventListener('click', (e) => { if (e.target === ui.setup) closeSetup(); });
ui.setupForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = ui.setupForm.elements;
  prefs = { opponent: f.opponent.value === 'human' ? 'human' : 'bot', color: f.color.value || 'w', level: Number(ui.level.value) };
  store.save('setup', prefs);
  closeSetup();
  startGame({ mode: prefs.opponent === 'bot' ? 'bot' : 'human', color: prefs.color, level: prefs.level });
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (promoResolve) closePromotion(null);
  else if (!ui.confirm.hidden) ui.confirm.hidden = true;
  else if (!ui.setup.hidden) closeSetup();
});

// ---------- controls ----------
function undo() {
  closeOverlays();
  const st = game.state();
  if (!canUndo(st)) return;
  rv.invalidateChecks(); // a running mistake check / hint is void
  if (session.mode === 'bot') {
    cancelBot();
    const plies = st.turn !== session.userColor ? 1 : 2;
    takeBackPlies(plies);
  } else {
    animateNext = true;
    game.undo();
  }
}

function askResign() {
  if (game.result()) return;
  closePromotion(null);
  const bot = session.mode === 'bot';
  $('confirm-title').textContent = bot ? 'Resign this game?' : `${COLOR_NAME[game.turn()]} resigns?`;
  $('confirm-detail').textContent = bot ? `The game ends as a win for ${botName()}.` : `${COLOR_NAME[game.turn() === 'w' ? 'b' : 'w']} will win the game.`;
  ui.confirm.hidden = false;
  $('confirm-no').focus({ preventScroll: true });
}

$('btn-new').addEventListener('click', openSetup);
$('engine-retry').addEventListener('click', () => {
  if (!botPaused) return;
  session = { ...session, mode: 'bot', level: botPaused.level, userColor: botPaused.userColor };
  botPaused = null;
  hideEngineNotice();
  sync(game.state());
  maybeBotMove();
});
$('result-new').addEventListener('click', openSetup);
$('btn-undo').addEventListener('click', undo);
$('btn-flip').addEventListener('click', () => { setPlayOrientation(playOrientation === 'white' ? 'black' : 'white'); saveGame(); });
$('btn-resign').addEventListener('click', askResign);
$('confirm-no').addEventListener('click', () => { ui.confirm.hidden = true; });
$('confirm-yes').addEventListener('click', () => {
  ui.confirm.hidden = true;
  cancelBot();
  game.resign(session.mode === 'bot' ? session.userColor : game.turn());
});
$('result-close').addEventListener('click', () => { resultDismissed = true; ui.result.hidden = true; rv.refresh(); });

// ---------- switching modes (U1, U2) ----------
function setMode(next) {
  if (next === appMode) return;
  coachUI.modeChanged();
  if (next === 'puzzles') {
    // leave Play: nothing of the game is changed, only the bot's search is cancelled
    playOrientation = board.getOrientation();
    cancelBot();
    rv.leave();
    closePromotion(null);
    ui.confirm.hidden = true;
    appMode = 'puzzles';
    applyMode();
    puzzleUI.enter();
  } else {
    puzzleUI.leave();
    appMode = 'play';
    applyMode();
    board.setOrientation(playOrientation);
    board.select(null);
    board.setArrows([]);
    animateNext = false;
    sync(game.state());
    rv.enter();
    maybeBotMove(); // the bot answers if it was its turn
    store.applyPending(); // a remote game that waited for the Play board
  }
}

function applyMode() {
  const puzzles = appMode === 'puzzles';
  document.body.dataset.mode = appMode;
  $('play-panel').hidden = puzzles || rv.ownsPanel();
  $('rv-panel').hidden = puzzles || !rv.ownsPanel();
  $('puzzle-panel').hidden = !puzzles;
  $('opponent').hidden = puzzles;
  const play = $('mode-play');
  const pz = $('mode-puzzles');
  (puzzles ? play : pz).removeAttribute('aria-current');
  (puzzles ? pz : play).setAttribute('aria-current', 'page');
}

// The Play tab keeps a forced-engine hash (#engine-asm / #engine-wasm) so going back keeps the same engine choice.
if (forced !== 'auto') $('mode-play').setAttribute('href', location.hash);
window.addEventListener('hashchange', () => setMode(routeOf(location.hash)));
// Tabs switch at once (the hash then follows; hashchange alone would arrive a task later).
for (const tab of [$('mode-play'), $('mode-puzzles')]) {
  tab.addEventListener('click', (e) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    const href = tab.getAttribute('href');
    if (location.hash !== href) location.hash = href;
    setMode(routeOf(href));
  });
}

// ---------- boot ----------
if (!restoreGame()) {
  sync(game.state());
  setupAuto = true;
  openSetup(); // first visit: choose a game (shown once Play is on screen)
}
applyMode();
if (appMode === 'puzzles') puzzleUI.enter();
maybeBotMove();
coachUI.connect(); // Claude (claude.ai `sample`) lights up when it answers; the app never waits for it

// ---------- M6a: progress sync (sync.js; the db is reached only there) ----------
/** May a game from another device replace the one on screen now? Not during a move, bot search, analysis, coach request, drag or dialog. */
store.setGate('game', () => appMode === 'play' && !thinking && !promoResolve && !board.isPressed() && !rv.busy() && !coachUI.busy()
  && (ui.setup.hidden || setupAuto) && ui.confirm.hidden && Date.now() - lastGameChangeAt > 1500);
store.onRemote('game', () => {
  closeOverlays();
  hideEngineNotice();
  botPaused = null;
  cancelBot();
  rv.beforeNewGame();
  coachUI.newGame();
  botHoldUntil = Date.now() + 4000;
  if (setupAuto) closeSetup();
  restoreGame();
});
store.onRemote('setup', () => { prefs = sanitizePrefs(store.load('setup')); });
const syncLine = $('set-sync');
const showSync = (st) => { syncLine.textContent = syncStatusText(st); };
store.onStatus(showSync);
showSync(store.state());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') store.retry();
  else store.flush().catch(() => {});
});
window.addEventListener('pagehide', () => { store.flush().catch(() => {}); });
store.start();

// Small hook for automated tests and later milestones (not a public API).
window.schachpfad = {
  game,
  board,
  engine,
  engineReady,
  get session() { return { ...session }; },
  get thinking() { return thinking; },
  get mode() { return appMode; },
  puzzles: puzzleUI.hook,
  coach: coachUI.hook,
  sync: { state: () => store.state(), flush: () => store.flush(), retry: () => store.retry(true), text: () => syncLine.textContent },
  review: rv.hook,
  get engineState() { return engineState; },
  loadFen(fen) {
    if (!checkFen(fen).ok) return false;
    closeOverlays(); cancelBot(); resultDismissed = false;
    rv.beforeNewGame();
    coachUI.newGame();
    return game.load(fen);
  },
  startGame,
  stats,
  setBotDelayScale(x) { botDelayScale = Number(x) >= 0 ? Number(x) : 1; },
};
