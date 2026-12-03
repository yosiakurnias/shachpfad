// coach-ui.js — the plan coach on screen (M5): one coach card component reused in the play panel, review, fix
// step, practice mistake card and puzzle panel; the settings sheet; and the wiring that asks coach.js (no DOM)
// for plans and "Why?" explanations. app.js, review-ui.js and puzzle-ui.js call the small APIs returned here.
//
// Rules this file keeps (X1, Review Focus 2-4):
//  - Every request has its own AbortController AND a generation number ("position token"). Anything that changes
//    the position it was asked about (a move, undo, a new game, a mode switch, review navigation) cancels the
//    slot; an answer that still arrives is dropped and never drawn. AbortErrors are swallowed silently.
//  - A request never blocks anything: it runs in the background, the bot never waits for it, and the only engine
//    call this file makes is stop('coach'); the bot's and the review's searches are never cancelled from here.
//  - No window.claude / use() missing / resolving null / rejecting: the app starts and the coach answers with
//    engine-only text (coach.js fallback). Nothing here throws.
//  - Board marks go through board.setOverlay(): added on top of the last-move / check / review marks, and
//    dropped when the pieces on the board are not the ones the answer is about.

import {
  Coach, fallback, factPacket, keyMoment, afterPlan, makeAsk, validateAnswer, DAILY_CAP, MAX_TEXT, MAX_PART, STORE_KEY,
} from './coach.js';
import * as store from './sync.js'; // same load/save API as storage.js; synced keys also go to the db (M6a)
import { checkFen } from './fen.js';

const $ = (id) => document.getElementById(id);
const SETTINGS_KEY = 'coach.settings.v1';
const SQUARE_RE = /^[a-h][1-8]$/;
const TONES = ['target', 'weak', 'key'];
const TRIGGERS = ['opening-end', 'queen-trade', 'material', 'endgame', 'king-cover'];
const MAX_LOG = 8; // plans kept with a game
const MAX_AUTO_RETRIES = 2; // automatic plans given up for a trigger after this many cancelled attempts
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const abortError = () => { const e = new Error('cancelled'); e.name = 'AbortError'; return e; };
const isAbort = (e) => !!e && (e.name === 'AbortError' || e.code === 'cancelled');
const placementOf = (fen) => String(fen).split(' ')[0];

const PHASE_PLAN = {
  opening: 'develop your knights and bishops, castle, and fight for the centre',
  middlegame: 'bring every piece into play, keep your king safe, and look for loose enemy pieces',
  endgame: 'bring your king to the middle and push your passed pawns',
};

function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'hidden') e.hidden = !!v;
    else e.setAttribute(k, v);
  }
  kids.forEach((c) => e.append(c));
  return e;
}

/** What may be stored with a game: validated, because a saved game is untrusted input. */
function cleanPlan(p) {
  if (!isObj(p)) return null;
  // two parts (M5b) or the old single text (M5, cached / saved before): the old text is the big plan
  const strategy = typeof p.strategy === 'string' ? p.strategy : p.text;
  const tactics = typeof p.tactics === 'string' ? p.tactics : '';
  if (typeof strategy !== 'string' || !strategy.trim() || strategy.length > MAX_TEXT + 10 || tactics.length > MAX_PART + 10) return null;
  return {
    text: strategy,
    strategy,
    tactics,
    highlights: (Array.isArray(p.highlights) ? p.highlights : [])
      .filter((x) => isObj(x) && SQUARE_RE.test(x.square) && TONES.includes(x.tone)).slice(0, 3)
      .map((x) => ({ square: x.square, tone: x.tone })),
    arrows: (Array.isArray(p.arrows) ? p.arrows : [])
      .filter((x) => isObj(x) && SQUARE_RE.test(x.from) && SQUARE_RE.test(x.to) && x.from !== x.to).slice(0, 2)
      .map((x) => ({ from: x.from, to: x.to })),
    fallback: p.fallback === true,
    why: typeof p.why === 'string' ? p.why.slice(0, 200) : '',
    trigger: TRIGGERS.includes(p.trigger) ? p.trigger : '',
  };
}
function cleanPrev(p) {
  const x = isObj(p) ? p : {};
  const out = {};
  if (Number.isInteger(x.lastPlanPly) && x.lastPlanPly >= 0) out.lastPlanPly = x.lastPlanPly;
  if (Number.isFinite(x.lastPlanDiff)) out.lastPlanDiff = x.lastPlanDiff;
  out.done = (Array.isArray(x.done) ? x.done : []).filter((t) => TRIGGERS.includes(t));
  return out;
}
function cleanLog(raw, maxPly) {
  const out = [];
  for (const e of (Array.isArray(raw) ? raw : []).slice(-MAX_LOG)) {
    if (!isObj(e) || !Number.isInteger(e.ply) || e.ply < 0 || e.ply > maxPly) continue;
    const plan = cleanPlan(e.plan);
    if (!plan) continue;
    const fen = typeof e.fen === 'string' && checkFen(e.fen).ok ? e.fen : '';
    // a saved game is untrusted: visuals must fit the position they were made for, else they are dropped (K3)
    const v = fen ? validateAnswer({ text: plan.strategy, highlights: plan.highlights, arrows: plan.arrows }, fen) : null;
    plan.highlights = v ? v.highlights : [];
    plan.arrows = v ? v.arrows : [];
    out.push({ ply: e.ply, fen, prev: cleanPrev(e.prev), plan });
  }
  return out;
}

export function createCoachUI(ctx) {
  const { board, game, engine } = ctx;
  const coach = new Coach({ ask: null, storage: { load: store.load, save: store.save } });
  const saved = store.load(SETTINGS_KEY);
  const settings = { enabled: !isObj(saved) || saved.enabled !== false, autoplan: !isObj(saved) || saved.autoplan !== false };
  let injected = false; // a test sampler replaced Claude
  let inEngine = 0; // our own engine requests that are running (so stopping never touches anybody else's)
  const slots = [];

  // ================================================================ the card component
  /** A coach card inside `host`. ids: `${prefix}-card|title|badge|why-now|text|notice`. */
  function mountCard(host, prefix, title) {
    const titleEl = h('span', { class: 'coach-title', id: `${prefix}-title` }, title);
    const badge = h('span', { class: 'coach-badge', id: `${prefix}-badge`, hidden: true, title: 'This text was written from engine facts, not by Claude' }, 'Engine tip');
    const whyNow = h('p', { class: 'coach-why-now', id: `${prefix}-why-now`, hidden: true });
    const text = h('p', { class: 'coach-text', id: `${prefix}-text` });
    const tactics = h('p', { class: 'coach-text coach-tactics', id: `${prefix}-tactics` });
    const labelBig = h('span', { class: 'coach-label', id: `${prefix}-label-big` }, 'Big plan');
    const labelNow = h('span', { class: 'coach-label', id: `${prefix}-label-now` }, 'Right now');
    const bigPart = h('div', { class: 'coach-part', id: `${prefix}-part-big` }, labelBig, text);
    const nowPart = h('div', { class: 'coach-part', id: `${prefix}-part-now`, hidden: true }, labelNow, tactics);
    const help = h('button', { type: 'button', class: 'coach-help', id: `${prefix}-help` }, 'How to read moves');
    help.addEventListener('click', () => openHelp(help));
    const notice = h('p', { class: 'coach-notice', id: `${prefix}-notice`, hidden: true });
    const root = h('section', { class: 'coach-card coach-ui', id: `${prefix}-card`, 'aria-live': 'polite', hidden: true },
      h('div', { class: 'coach-head' }, titleEl, badge), whyNow, bigPart, nowPart, notice, help);
    host.appendChild(root);
    let last = null;
    const api = {
      root,
      get shown() { return last; },
      show(res, { heading = title, why = '' } = {}) {
        last = { res, heading, why };
        root.hidden = false;
        root.dataset.state = 'done';
        root.dataset.source = res.fallback ? 'engine' : 'claude';
        root.removeAttribute('aria-busy');
        titleEl.textContent = heading;
        // a plan has two parts with headings; every other answer is one plain text
        const parts = typeof res.strategy === 'string';
        root.dataset.parts = parts ? '2' : '1';
        labelBig.hidden = !parts;
        text.textContent = parts ? res.strategy : res.text;
        tactics.textContent = parts ? res.tactics || '' : '';
        nowPart.hidden = !parts || !res.tactics;
        badge.hidden = !res.fallback;
        whyNow.hidden = !why;
        whyNow.textContent = why;
        notice.hidden = !res.notice;
        notice.textContent = res.notice || '';
      },
      thinking(heading = title) {
        root.hidden = false;
        root.dataset.state = 'thinking';
        root.setAttribute('aria-busy', 'true');
        titleEl.textContent = heading;
        text.textContent = 'Thinking…';
        root.dataset.parts = '1';
        labelBig.hidden = true;
        nowPart.hidden = true;
        badge.hidden = true;
        whyNow.hidden = true;
        notice.hidden = true;
      },
      /** A request was cancelled: back to what the card showed before, or gone. */
      settle() { if (last) api.show(last.res, last); else api.hide(); },
      hide() { last = null; root.hidden = true; root.dataset.state = 'idle'; root.removeAttribute('aria-busy'); },
    };
    root.dataset.state = 'idle';
    return api;
  }

  // ================================================================ board marks
  const marks = { fen: '' };
  function clearVisuals() { marks.fen = ''; board.setOverlay(null); }
  /** Draw the answer's highlights and arrows, but only on the position the answer is about. */
  function showVisuals(res, fen) {
    if (!settings.enabled || !res || !fen || board.placement() !== placementOf(fen)) return false;
    const squares = {};
    (res.highlights || []).forEach((x) => { squares[x.square] = x.tone; });
    board.setOverlay({ squares, arrows: res.arrows || [] });
    marks.fen = fen;
    return true;
  }

  // ================================================================ requests
  const STUB_ENGINE = { analyse: async () => null }; // no engine: facts without analysis
  const CANCELLED = new Error('engine request cancelled');
  /** The engine as factPacket sees it: tagged by engine.js ('coach'), and a cancelled search is an error. */
  const coachEngine = {
    async analyse(fen, opts) {
      inEngine += 1;
      try {
        const r = await engine.analyse(fen, opts);
        if (r === null || r === undefined) throw CANCELLED; // stopped (a game-over position never gets here)
        return r;
      } finally { inEngine -= 1; }
    },
  };

  async function buildPacket(args, signal) {
    await ctx.engineReady; // never rejects (true / false)
    if (signal.aborted) throw abortError();
    const live = ctx.engineState() === 'ready';
    const opts = { userColor: args.userColor, moveUci: args.moveUci, beforeFen: args.beforeFen };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await factPacket(live ? coachEngine : STUB_ENGINE, args.fen, opts);
      } catch (e) {
        if (signal.aborted) throw abortError();
        if (e === CANCELLED) continue; // another slot's stop('coach') caught our search: ask again
        if (!live) throw e;
        break;
      }
    }
    return factPacket(STUB_ENGINE, args.fen, opts); // engine trouble: the facts alone still give a tip
  }

  function makeSlot(name, card) {
    const s = { name, card, gen: 0, ac: null, busy: false };
    slots.push(s);
    return s;
  }

  /** Cancel what the slot is doing (if anything) and invalidate every answer still on its way. */
  function cancelSlot(s) {
    s.gen += 1;
    const wasBusy = s.busy;
    if (s.ac) s.ac.abort();
    s.ac = null;
    s.busy = false;
    if (wasBusy) {
      s.card.settle();
      if (inEngine > 0) { try { engine.stop('coach'); } catch (_) { /* ignore */ } }
    }
  }

  /**
   * Ask the coach. spec: {kind, args (factPacket arguments), extra (object | packet => object), heading, why,
   * stale() => true when the position is no longer the one asked about, done(res, packet) => void}.
   * Resolves true when the answer was delivered, false when it was dropped / cancelled.
   */
  async function run(slot, spec) {
    if (!settings.enabled) return false;
    // the same question is already on its way: wait for it instead of paying for it twice (K4)
    const key = `${spec.kind}|${spec.args.fen}|${spec.args.moveUci || ''}`;
    if (slot.busy && slot.key === key && slot.promise && !(spec.stale && spec.stale())) return slot.promise;
    cancelSlot(slot);
    slot.key = key;
    return (slot.promise = runNow(slot, spec));
  }

  async function runNow(slot, spec) {
    const gen = slot.gen;
    const ac = new AbortController();
    slot.ac = ac;
    slot.busy = true;
    slot.card.thinking(spec.heading);
    const dead = () => gen !== slot.gen || ac.signal.aborted || !!(spec.stale && spec.stale());
    const finish = () => { if (gen === slot.gen) { slot.busy = false; slot.ac = null; } };
    let res;
    let packet = null;
    try {
      packet = await buildPacket(spec.args, ac.signal);
      if (dead()) { finish(); if (gen === slot.gen) slot.card.settle(); return false; }
      const extra = typeof spec.extra === 'function' ? spec.extra(packet) : (spec.extra || {});
      res = await coach.request(spec.kind, packet, { signal: ac.signal, extra });
    } catch (e) {
      if (dead() || isAbort(e)) { finish(); if (gen === slot.gen) slot.card.settle(); return false; }
      res = { text: 'The coach could not look at this position. Try again in a moment.', ...(spec.kind === 'plan' ? { strategy: 'The coach could not look at this position. Try again in a moment.', tactics: '' } : {}), highlights: [], arrows: [], fallback: true, reason: 'bad-answer' };
    }
    if (dead()) { finish(); if (gen === slot.gen) slot.card.settle(); return false; }
    finish();
    // the card must never stay on "Thinking…": when the answer cannot be shown, say so in plain words
    let shown = false;
    try { shown = spec.done(res, packet) !== false; } catch (_) { shown = false; }
    if (!shown) {
      const text = 'The coach could not put this into words. Try again in a moment.';
      slot.card.show(spec.kind === 'plan' ? { text, strategy: text, tactics: '', highlights: [], arrows: [], fallback: true } : { text, highlights: [], arrows: [], fallback: true }, { heading: spec.heading });
    }
    renderCalls();
    return true;
  }

  // ================================================================ plans in the play panel
  const play = { slot: null, card: null, log: [], retries: {} };
  const playHost = $('coach-slot');
  play.card = mountCard(playHost, 'coach', 'Coach');
  play.slot = makeSlot('play', play.card);
  const planBtn = $('btn-plan');

  const currentPrev = () => (play.log.length ? play.log[play.log.length - 1].prev : null);
  const gameDesc = (st) => ({ startFen: game.startFen, history: st.history, userColor: ctx.session().userColor });

  function renderPlayCard() {
    const last = play.log[play.log.length - 1];
    if (last) play.card.show({ ...last.plan }, { heading: 'Coach', why: last.plan.why });
    else play.card.hide();
  }

  function planAllowed(st) {
    return settings.enabled && ctx.session().mode === 'bot' && ctx.isBotGame() && ctx.isPlay() && !ctx.ownsBoard() && !st.result;
  }

  /** moment = the key moment that triggered it, or null for the Plan button. */
  function requestPlan(moment) {
    const st = game.state();
    if (!planAllowed(st)) return Promise.resolve(false);
    const fen = st.fen;
    const ply = st.history.length;
    const userColor = ctx.session().userColor;
    const stale = () => game.fen() !== fen || !ctx.isPlay() || ctx.ownsBoard() || !settings.enabled;
    const p = run(play.slot, {
      kind: 'plan',
      args: { fen, userColor },
      extra: moment ? { why: moment.why, trigger: moment.trigger } : {},
      heading: 'Coach',
      why: moment ? moment.why : '',
      stale,
      done(res0, packet) {
        let res = res0;
        const why = moment ? moment.why : '';
        const trigger = moment ? moment.trigger : '';
        let plan = cleanPlan({ ...res, why, trigger });
        if (!plan) { // an unusable answer: the engine-only text is always short enough
          res = { ...fallback('plan', packet, moment ? { trigger: moment.trigger } : {}) };
          plan = cleanPlan({ ...res, why, trigger });
        }
        if (!plan) return false;
        const prev = afterPlan(currentPrev(), gameDesc(st), moment);
        play.log.push({ ply, fen, prev, plan });
        while (play.log.length > MAX_LOG) play.log.shift();
        if (moment) play.retries[moment.trigger] = 0;
        play.card.show({ ...res }, { heading: 'Coach', why: plan.why });
        showVisuals(res, packet.fen);
        ctx.saveGame();
      },
    });
    return p.then((ok) => {
      if (!ok && moment) play.retries[moment.trigger] = (play.retries[moment.trigger] || 0) + 1;
      return ok;
    });
  }

  function maybeAutoPlan(st) {
    if (!settings.autoplan || !planAllowed(st)) return;
    if (st.turn !== ctx.session().userColor || ctx.engineState() !== 'ready' || ctx.botBlocked()) return;
    const moment = keyMoment(currentPrev(), gameDesc(st));
    if (!moment || (play.retries[moment.trigger] || 0) >= MAX_AUTO_RETRIES) return;
    requestPlan(moment);
  }

  /** app.js: the game changed (a move by anybody, undo, load, resign). */
  function onGameChange(st) {
    cancelSlot(play.slot);
    clearVisuals();
    const ply = st.history.length;
    const before = play.log.length;
    while (play.log.length && play.log[play.log.length - 1].ply > ply) play.log.pop(); // taken back past a plan
    if (play.log.length !== before || play.card.shown === null) renderPlayCard();
    maybeAutoPlan(st);
  }

  /** app.js: a different game replaces the one on the board. */
  function newGame() {
    cancelSlot(play.slot);
    clearVisuals();
    play.log = [];
    play.retries = {};
    play.card.hide();
    reviewApi.summary(false);
  }

  /** app.js: switching between Play and Puzzles. */
  function modeChanged() {
    slots.forEach((x) => cancelSlot(x));
    clearVisuals();
  }

  function refresh(st) {
    const mine = ctx.session().mode === 'bot' && ctx.isBotGame();
    planBtn.hidden = !settings.enabled || !mine;
    planBtn.disabled = !planAllowed(st) || st.turn !== ctx.session().userColor;
    planBtn.title = planBtn.disabled && mine && !st.result ? 'You can ask for a plan on your turn' : 'Ask the coach for a plan';
  }

  function saveState() {
    return { log: play.log.map((e) => ({ ply: e.ply, fen: e.fen, prev: e.prev, plan: e.plan })) };
  }

  /** app.js restoreGame(): the plans saved with the game. */
  function restore(rec) {
    cancelSlot(play.slot);
    play.log = cleanLog(rec && rec.log, game.history().length);
    play.retries = {};
    renderPlayCard();
    const last = play.log[play.log.length - 1];
    if (last && last.fen && last.fen === game.fen() && ctx.isPlay() && !ctx.ownsBoard()) showVisuals(last.plan, last.fen);
    reviewApi.summary(false);
  }

  planBtn.addEventListener('click', () => { requestPlan(null); });

  const planAt = (ply) => {
    let found = null;
    for (const e of play.log) if (e.ply <= ply) found = e;
    return found ? found.plan.strategy : null;
  };

  // ================================================================ "Why?" buttons (review, fix step, mistake card, puzzle)
  /**
   * One Why-controller: a button, a card and the thing it explains (`target`, set by the screen that owns it).
   * target = {key, args, kind, extra, heading, visuals: bool}; a new key cancels and hides the old answer.
   */
  function makeWhy(name, { btn, host, heading, hideWhenNone = false }) {
    const card = mountCard(host, `${name}-coach`, heading);
    const slot = makeSlot(name, card);
    let target = null;
    const renderBtn = () => {
      btn.disabled = !target;
      if (hideWhenNone) btn.hidden = !target || !settings.enabled;
    };
    const api = {
      slot,
      card,
      set(t) {
        const same = (t ? t.key : null) === (target ? target.key : null);
        target = t;
        if (!same) { cancelSlot(slot); card.hide(); if (marks.fen) clearVisuals(); }
        renderBtn();
      },
      cancel() { cancelSlot(slot); card.hide(); },
      renderBtn,
    };
    btn.addEventListener('click', () => {
      const t = target;
      if (!t) return;
      run(slot, {
        kind: t.kind,
        args: typeof t.args === 'function' ? t.args() : t.args,
        extra: t.extra,
        heading: t.heading || heading,
        stale: () => target === null || target.key !== t.key || !settings.enabled,
        done(res, packet) {
          card.show(res, { heading: t.heading || heading });
          if (t.visuals !== false) showVisuals(res, packet.fen);
        },
      });
    });
    renderBtn();
    return api;
  }

  const phasePlanOf = (packet) => PHASE_PLAN[packet && packet.phase] || PHASE_PLAN.middlegame;

  // ---- review + fix step (shared panel; the row moves between the two sections)
  const rvRow = $('rv-coach');
  const rvWhy = makeWhy('rv', { btn: $('btn-why'), host: $('rv-coach-card-host'), heading: 'Why this move?' });
  const planCard = mountCard($('rv-plan-host'), 'rv-plan', 'Latest plan');
  const reviewApi = {
    /** review-ui renderChrome(): which screen the review panel shows. */
    place(screen) {
      const on = screen === 'review' || screen === 'fix';
      rvRow.hidden = !on;
      if (screen === 'review' && rvRow.parentElement !== $('rv-review')) $('rv-nav').after(rvRow);
      if (screen === 'fix' && rvRow.parentElement !== $('rv-fixsec')) $('rv-fixsec').append(rvRow);
      if (!on) rvWhy.set(null);
      reviewApi.summary(on && screen === 'review');
    },
    /** The selected move (review) or the mistake being fixed (fix step); null when "Why?" has nothing to explain. */
    target(t) {
      if (!t) { rvWhy.set(null); return; }
      rvWhy.set({
        key: t.key,
        kind: 'why-move',
        args: { fen: t.fen, beforeFen: t.beforeFen, moveUci: t.uci, userColor: t.userColor },
        extra: (packet) => ({ plan: planAt(t.ply - 1) || phasePlanOf(packet) }),
        heading: 'Why this move?',
      });
    },
    /** P3: the latest plan of this game, shown in the review. */
    summary(visible = true) {
      const last = play.log[play.log.length - 1];
      if (visible && last && settings.enabled) planCard.show({ ...last.plan }, { heading: 'Latest plan', why: last.plan.why });
      else planCard.hide();
    },
  };

  // ---- practice mistake card
  const mcWhy = makeWhy('mc', { btn: $('mc-why'), host: $('mc-coach-host'), heading: 'Why was it a mistake?' });
  const mistakeApi = {
    target(t) {
      if (!t) { mcWhy.set(null); return; }
      mcWhy.set({
        key: t.key,
        kind: 'why-move',
        args: { fen: t.fen, beforeFen: t.beforeFen, moveUci: t.uci, userColor: t.userColor },
        extra: (packet) => ({ plan: planAt(t.ply - 1) || phasePlanOf(packet) }),
        heading: 'Why was it a mistake?',
      });
    },
  };

  // ---- puzzles (only after the puzzle is finished: no spoilers)
  const pzWhy = makeWhy('pz', { btn: $('pz-why'), host: $('pz-coach-host'), heading: 'Why does it work?', hideWhenNone: true });
  const puzzleApi = {
    /** t = {key, build() => {fen, userColor, themes:[string], solutionSan:[string]}} | null (not finished) */
    target(t) {
      if (!t) { pzWhy.set(null); return; }
      let info = null;
      const get = () => info || (info = t.build());
      pzWhy.set({
        key: t.key,
        kind: 'why-puzzle',
        args: () => { const i = get(); return { fen: i.fen, userColor: i.userColor }; },
        extra: () => { const i = get(); return { themes: i.themes, solutionSan: i.solutionSan }; },
        heading: 'Why does it work?',
      });
    },
  };

  // ================================================================ settings sheet
  const sheet = $('settings-sheet');
  const setCoach = $('set-coach');
  const setAuto = $('set-autoplan');
  const setCalls = $('set-calls');
  const setSource = $('set-source');
  let sourceText = 'Checking whether Claude is available here…';

  function renderCalls() {
    setCalls.textContent = `Coach calls today: ${coach.callsToday()} / ${DAILY_CAP}`;
  }
  function renderSettings() {
    setCoach.checked = settings.enabled;
    setAuto.checked = settings.autoplan;
    setAuto.disabled = !settings.enabled;
    document.body.dataset.coach = settings.enabled ? 'on' : 'off';
    setSource.textContent = settings.enabled ? sourceText : 'The coach is off.';
    renderCalls();
  }
  function applySettings(persist = true) {
    if (persist) store.save(SETTINGS_KEY, { enabled: settings.enabled, autoplan: settings.autoplan });
    if (!settings.enabled) {
      slots.forEach((s) => { cancelSlot(s); });
      clearVisuals();
    }
    renderSettings();
    pzWhy.renderBtn();
    refresh(game.state());
    reviewApi.summary(!$('rv-review').hidden);
  }
  function openSettings() {
    renderSettings();
    sheet.hidden = false;
    $('settings-close').focus({ preventScroll: true });
  }
  function closeSettings() { sheet.hidden = true; $('btn-settings').focus({ preventScroll: true }); }

  $('btn-settings').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', closeSettings);
  sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSettings(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sheet.hidden) closeSettings(); });
  setCoach.addEventListener('change', () => { settings.enabled = setCoach.checked; applySettings(); });
  setAuto.addEventListener('change', () => { settings.autoplan = setAuto.checked; applySettings(); });

  // ================================================================ "How to read moves" help sheet (S5)
  const helpSheet = $('help-sheet');
  let helpOpener = null;
  function openHelp(opener) {
    helpOpener = opener || null;
    helpSheet.hidden = false;
    $('help-close').focus({ preventScroll: true });
  }
  function closeHelp() {
    helpSheet.hidden = true;
    const back = helpOpener && document.contains(helpOpener) && !helpOpener.closest('[hidden]') ? helpOpener : null;
    if (back) back.focus({ preventScroll: true });
    helpOpener = null;
  }
  $('set-help').addEventListener('click', () => openHelp($('set-help')));
  $('help-close').addEventListener('click', closeHelp);
  helpSheet.addEventListener('click', (e) => { if (e.target === helpSheet) closeHelp(); });
  // Escape closes the sheet on top (the help sheet lies over the settings sheet)
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !helpSheet.hidden) { e.stopImmediatePropagation(); closeHelp(); } }, true);

  // ================================================================ Claude (claude.ai `sample` capability)
  /** Never throws and never blocks start-up: the app is already running when this resolves. */
  async function connect() {
    let ask = null;
    try {
      const sample = await window.claude?.use?.('sample');
      ask = makeAsk(sample);
    } catch (_) { ask = null; }
    if (injected) return;
    if (ask) { coach.setAsk(ask); sourceText = 'Claude is connected. Plans and explanations use your Claude usage; each costs one call.'; }
    else sourceText = 'Claude is not available here, so the coach gives engine tips written from the engine\'s facts.';
    renderSettings();
  }

  renderSettings();

  // M6a: another device changed the coach switches or the daily call counter
  store.onRemote(SETTINGS_KEY, (v) => {
    if (!isObj(v)) return;
    settings.enabled = v.enabled !== false;
    settings.autoplan = v.autoplan !== false;
    applySettings(false);
  });
  store.onRemote(STORE_KEY, () => renderCalls());

  const hook = {
    /** Tests: replace Claude with fn(prompt, {signal}) -> object | JSON text (or null for none). */
    setSampler(fn) {
      injected = true;
      coach.setAsk(typeof fn === 'function' ? fn : null);
      sourceText = typeof fn === 'function' ? 'Claude is connected (test sampler).' : 'Claude is not available here.';
      renderSettings();
    },
    state() {
      const last = play.log[play.log.length - 1] || null;
      return {
        enabled: settings.enabled,
        autoplan: settings.autoplan,
        hasAsk: !!coach.ask,
        denied: coach.denied,
        calls: coach.callsToday(),
        plan: last ? { ply: last.ply, text: last.plan.text, strategy: last.plan.strategy, tactics: last.plan.tactics, trigger: last.plan.trigger, fallback: last.plan.fallback, why: last.plan.why } : null,
        plans: play.log.length,
        busy: Object.fromEntries(slots.map((s) => [s.name, s.busy])),
        marks: { fen: marks.fen },
        pending: slots.filter((s) => s.busy).length,
      };
    },
  };

  return {
    hook, connect, busy: () => slots.some((s) => s.busy), onGameChange, newGame, modeChanged, refresh, saveState, restore,
    review: reviewApi, mistake: mistakeApi, puzzle: puzzleApi, clearVisuals,
  };
}
