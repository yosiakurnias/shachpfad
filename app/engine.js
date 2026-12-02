// engine.js — Stockfish in a Web Worker behind a small promise API (no DOM).
//
//   const engine = new Engine({ mode: 'auto' })   // 'auto' | 'wasm' | 'asm'
//   await engine.init()                           // -> { mode: 'wasm'|'asm', note }; rejects on failure/timeout
//   await engine.bestMove(fen, { level, tag })    // -> { from, to, promotion, san, uci } | null (no move / cancelled)
//   await engine.analyse(fen, { depth | movetime, multipv, tag })
//                                                 // -> [{ move, san, scoreCp | mate, depth, pv: [uci...] }] | null
//   engine.stop(tag?)                             // cancel requests with this tag (all requests if no tag)
//   await engine.newGame({ tag })
//   engine.terminate()
//
// Requests are queued and run one at a time; a stopped search's late "bestmove" is consumed by its own
// job, so responses never cross over. Tags ('bot', 'analysis', …) let several callers share one engine:
// stop('bot') leaves 'analysis' requests alone. Scores are from the side to move's view.
//
// Crashes: a worker error, a Stockfish exit, or no "bestmove" within movetime + 5 s (watchdog) rejects the
// running search with an EngineCrash. The engine then restarts (WASM -> JS fallback if WASM will not come
// back) and retries the request once. If that fails too the promise rejects; the app shows a notice.
// Invalid positions are rejected before they reach Stockfish (they can crash it).

import { Chess } from './vendor/chess.js';
import { levelInfo, lineScore, pickHumanMove } from './levels.js';
import { checkFen } from './fen.js';

// Engine files: bundled with the app (vendor/stockfish/, unmodified from npm stockfish@19.0.1) and loaded
// first. The unpkg CDN (same version, byte-identical) is only a fallback when the local files fail.
// (jsDelivr refuses this package: "Package size exceeded the configured limit of 150 MB".)
export const LOCAL_DIR = 'vendor/stockfish/'; // relative to engine-worker.js / the page
export const ENGINE_CDN = 'https://unpkg.com/stockfish@19.0.1/bin/';
const WASM_FILE = 'stockfish-19-lite-single.wasm';
const ASM_FILE = 'stockfish-19-asm.js';
export const WASM_URL = `${ENGINE_CDN}${WASM_FILE}`; // CDN fallback URLs
export const ASM_URL = `${ENGINE_CDN}${ASM_FILE}`;
const WORKER_URL = 'engine-worker.js';
// Boot time limits. Real failures (CSP block, network error, 404) arrive as events within milliseconds;
// these limits only catch a download that hangs. All attempts together stay within BOOT_BUDGET.
const BOOT_TIMEOUT = { wasm: 8000, asm: 12000 };
const BOOT_BUDGET = 20000;
// Booting again after a crash (often on a busy CPU): more time for the JS build, separate budget.
const RESTART_TIMEOUT = { wasm: 8000, asm: 25000 };
const RESTART_BUDGET = 45000;
const TIER = { own: 'A', 'blob-import': 'B', 'blob-inline': 'C' };
const WATCHDOG_GRACE = 5000; // ms on top of movetime
// Liveness. engine-worker.js posts {type:'alive'} every second, also during a search.
//  - Short searches (movetime <= 2 s, i.e. every bot move): dead = no output AND no heartbeat for 2.5 s.
//  - Longer or depth-only searches: dead = no heartbeat for 8 s. Output silence is NOT used there: one
//    depth iteration on the JS build or a starved CPU can be silent for 6+ s while the worker is fine.
//    Depth-only searches have no hard time limit (the heartbeat proves the engine is alive).
const SILENCE_SHORT = 2500;
const HEARTBEAT_DEAD = 8000;

export class EngineCrash extends Error {
  constructor(message) { super(message); this.name = 'EngineCrash'; }
}

function uciToMove(uci) {
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.length > 4 ? uci[4] : undefined };
}

function sanFor(fen, uci) {
  try {
    const c = new Chess(fen);
    return c.move(uciToMove(uci)).san;
  } catch (_) {
    return undefined;
  }
}

function parseInfo(line) {
  // info depth 7 seldepth 9 multipv 2 score cp -31 nodes ... pv e2e4 e7e5 ...
  if (!line.startsWith('info ') || line.includes(' lowerbound') || line.includes(' upperbound')) return null;
  const t = line.split(' ');
  const out = { multipv: 1 };
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': out.depth = Number(t[++i]); break;
      case 'multipv': out.multipv = Number(t[++i]); break;
      case 'score':
        if (t[i + 1] === 'cp') out.scoreCp = Number(t[i + 2]);
        else if (t[i + 1] === 'mate') out.mate = Number(t[i + 2]);
        i += 2;
        break;
      case 'pv': out.pv = t.slice(i + 1); i = t.length; break;
      default: break;
    }
  }
  if (!out.pv || !out.pv.length || out.depth === undefined) return null;
  out.move = out.pv[0];
  return out;
}

/** Plies played so far, from the FEN move counter (for "opening" behaviour). */
function plyFromFen(fen) {
  const parts = fen.split(' ');
  const full = Number(parts[5]) || 1;
  return (full - 1) * 2 + (parts[1] === 'b' ? 1 : 0);
}

export class Engine {
  constructor({ mode = 'auto', workerUrl = WORKER_URL, asmUrl = ASM_URL, initTimeout = null, allowFallback = true } = {}) {
    this.requestedMode = mode;
    this.workerUrl = workerUrl;
    this.asmUrl = asmUrl;
    this.source = '';
    this.initTimeout = initTimeout;
    this.allowFallback = allowFallback;
    this.mode = null; // 'wasm' | 'asm' once ready
    this.note = '';
    this.worker = null;
    this.ready = null;
    this.lineHandler = null;
    this.queue = Promise.resolve();
    this.current = null; // running job
    this.pending = new Set(); // queued + running jobs
    this.crashes = 0;
    this.wasmCrashStreak = 0; // consecutive WASM crashes without a successful search in between
    this.restarts = 0;
    this.lastCrash = '';
    this.terminated = false;
    this.validate = true; // reject invalid FENs before they reach Stockfish (tests may switch this off)
    this.watchdogGrace = WATCHDOG_GRACE;
    this.wasmUrl = WASM_URL;
    this.kind = null; // worker kind that booted last: 'own' | 'blob-import' | 'blob-inline'
    this.blobUrl = null;
    this.attempts = [];
    this.workerInfo = null;
    this.cspViolations = [];
    this.onStatus = null; // (info) => void, called before each boot attempt
  }

  // ---------- lifecycle ----------
  /**
   * Boot the engine, trying several ways until one works (each failure is detected within milliseconds
   * when the browser blocks something; a hang is cut off by a per-attempt limit, all within ~20 s):
   *   A  own-file worker (engine-worker.js)                       -> wasm, then asm
   *   B  blob: worker that importScripts(engine-worker.js)       -> wasm, then asm
   *      (a blob worker gets the PAGE's CSP, not the CSP header of engine-worker.js)
   *   C  blob: worker built from the fetched TEXT of engine-worker.js -> asm
   * Every attempt is recorded in this.attempts for the "Engine details" panel.
   */
  init() {
    if (this.terminated) return Promise.reject(new Error('engine terminated'));
    if (!this.ready) {
      const p = this._bootAll();
      this.ready = p;
      p.catch(() => { if (this.ready === p) this.ready = null; }); // allow a later retry
    }
    return this.ready;
  }

  /** Boot limits: first start vs. restart after a crash. */
  _bootLimits() {
    const restart = this.crashes > 0;
    return { budget: restart ? RESTART_BUDGET : BOOT_BUDGET, timeout: restart ? RESTART_TIMEOUT : BOOT_TIMEOUT };
  }

  async _bootAll() {
    const t0 = Date.now();
    const limits = this._bootLimits();
    const forced = this.requestedMode === 'wasm' || this.requestedMode === 'asm' ? this.requestedMode : null;
    // WASM crashed twice in a row (no successful search between): use the JS build this time.
    const avoidWasm = !forced && this.wasmCrashStreak >= 2;
    // Within each kind of worker: WASM (local, then CDN) before the slower JS build (local, then CDN).
    // After a crash, start with the worker kind and file source that worked last time
    // (WASM stays preferred over the JS build unless it keeps crashing).
    const modes = forced ? [forced] : avoidWasm ? ['asm'] : ['wasm', 'asm'];
    const sources = this.last && this.last.source === 'cdn' ? ['cdn', 'local'] : ['local', 'cdn'];
    const candidates = modes.flatMap((m) => sources.map((src) => [m, src]));
    const kinds = ['own', 'blob-import', 'blob-inline'];
    if (this.last) kinds.sort((x, y) => (x === this.last.kind ? -1 : y === this.last.kind ? 1 : 0));
    const errors = [];
    for (const kind of kinds) {
      let wasmBlocked = false; // this kind of worker cannot compile WebAssembly: skip its WASM attempts
      for (const [mode, source] of candidates) {
        if (mode === 'wasm' && wasmBlocked) continue;
        const left = limits.budget - (Date.now() - t0);
        if (left < 500) break;
        if (this.onStatus) this.onStatus({ attempt: this.attempts.length + 1, kind, mode, source });
        const att = { tier: TIER[kind], worker: kind === 'own' ? 'own-file' : kind, path: mode, source, ok: false, error: '', ms: 0 };
        this.attempts.push(att);
        const ts = Date.now();
        try {
          const r = await this._boot(mode, kind, Math.min(left, this.initTimeout || limits.timeout[mode]), att, source);
          att.ok = true;
          att.ms = Date.now() - ts;
          this.kind = kind;
          this.last = { kind, mode: r.mode, source };
          this.source = `${r.mode === 'wasm' ? 'WASM' : 'JS'} (${source === 'local' ? 'local' : 'CDN'})`;
          this.note = errors.length ? `fallback after: ${errors.join(' | ')}` : '';
          return { ...r, kind, source, note: this.note };
        } catch (err) {
          att.ms = Date.now() - ts;
          att.error = err && err.message ? err.message : String(err);
          errors.push(`${att.tier}/${mode}/${source}: ${att.error}`);
          if (att.probe && att.probe !== 'ok') wasmBlocked = true;
          if (!this.allowFallback) break;
        }
      }
      if (!this.allowFallback) break;
    }
    throw new Error(`Engine could not start (${errors.join(' | ') || 'no attempt possible'})`);
  }

  /** Worker script URL (without hash), absolute. */
  _scriptUrl() {
    return new URL(this.workerUrl.split('#')[0], globalThis.location.href).href;
  }

  /** Absolute URLs of the engine files for a source ('local' | 'cdn'). */
  _files(source) {
    if (source === 'local') {
      const base = new URL(LOCAL_DIR, this._scriptUrl());
      return { wasm: new URL(WASM_FILE, base).href, asm: new URL(ASM_FILE, base).href };
    }
    return { wasm: this.wasmUrl, asm: this.asmUrl };
  }

  /** Create the worker; everything here (incl. the tier-C fetch) is bounded by `limit` ms. */
  async _makeWorker(kind, limit, wasmUrl) {
    const hash = `#${encodeURIComponent(wasmUrl)}`;
    if (kind === 'own') return { worker: new Worker(this._scriptUrl() + hash), blobUrl: null };
    let code;
    if (kind === 'blob-import') {
      code = `importScripts(${JSON.stringify(this._scriptUrl())});`;
    } else {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let timer = null;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`fetch of engine-worker.js got no answer within ${Math.round(limit / 1000)} s`);
          reject(err); // settle the race first, then cancel the request
          if (ctrl) ctrl.abort(err);
        }, limit);
      });
      try {
        const res = await Promise.race([fetch(this._scriptUrl(), { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }), timeout]);
        if (!res.ok) throw new Error(`fetch engine-worker.js: HTTP ${res.status}`);
        code = `${await Promise.race([res.text(), timeout])}\n//# sourceURL=engine-worker-inline.js`;
      } finally {
        clearTimeout(timer);
      }
    }
    const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    try {
      return { worker: new Worker(blobUrl + hash), blobUrl };
    } catch (err) {
      URL.revokeObjectURL(blobUrl);
      throw err;
    }
  }

  async _boot(mode, kind, limit, att, source = 'cdn') {
    this._killWorker();
    const files = this._files(source);
    const started = Date.now();
    let made;
    try {
      made = await this._makeWorker(kind, limit, files.wasm);
    } catch (err) {
      throw new Error(`could not create ${kind} worker: ${err && err.message ? err.message : err}`);
    }
    const w = made.worker;
    this.worker = w;
    this.blobUrl = made.blobUrl;
    return new Promise((resolve, reject) => {
      let settled = false;
      let booted = null;
      const fail = (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.worker === w) this._killWorker();
        reject(new Error(msg));
      };
      const rest = Math.max(200, limit - (Date.now() - started));
      const timer = setTimeout(() => fail(`no answer within ${Math.round(limit / 1000)} s`), rest);
      const crash = (msg) => { if (!settled) fail(msg); else if (this.worker === w) this._crash(msg); };
      w.onerror = (ev) => {
        if (ev && ev.preventDefault) ev.preventDefault(); // handled here; keep the console clean
        crash((ev && ev.message) || 'worker script failed to load or threw');
      };
      w.onmessageerror = () => crash('engine message error');
      w.onmessage = (ev) => {
        if (this.worker !== w) return; // a replaced worker
        const d = ev.data;
        if (d && typeof d === 'object') {
          if (d.type === 'alive') {
            this.lastAlive = Date.now();
          } else if (d.type === 'probe') {
            this.workerInfo = { kind, wasmType: d.wasmType, probe: d.probe };
            if (att) { att.wasmType = d.wasmType; att.probe = d.probe.ok ? 'ok' : d.probe.why; }
          } else if (d.type === 'csp') {
            this.cspViolations.push({ where: `worker (${kind})`, blockedURI: d.blockedURI, violatedDirective: d.violatedDirective, effectiveDirective: d.effectiveDirective });
          } else if (d.type === 'boot') {
            booted = d;
            w.postMessage('uci');
          } else if (d.type === 'boot-error' || d.type === 'fatal') {
            crash(d.error || 'engine failed');
          }
          return; // download progress objects etc.
        }
        if (typeof d !== 'string') return;
        this.lastAlive = Date.now(); // any output also proves life
        if (!settled) {
          if (!booted) return;
          if (d === 'uciok') w.postMessage('isready');
          else if (d === 'readyok') {
            settled = true;
            clearTimeout(timer);
            this.mode = booted.mode;
            this.note = booted.note || '';
            resolve({ mode: this.mode, note: this.note });
          }
          return;
        }
        if (this.lineHandler) this.lineHandler(d);
      };
      w.postMessage({ type: 'boot', mode, asmUrl: files.asm, baseUrl: this._scriptUrl() });
    });
  }

  /** Plain-text report of how the engine was loaded (for the "Engine details" panel). */
  diagnostics() {
    return {
      mode: this.mode,
      source: this.mode ? this.source : 'unavailable',
      kind: this.kind || null,
      attempts: this.attempts.map((a) => ({ ...a })),
      workerInfo: this.workerInfo,
      cspViolations: this.cspViolations.slice(),
      crashes: this.crashes,
      wasmCrashStreak: this.wasmCrashStreak,
      lastCrash: this.lastCrash,
    };
  }

  _killWorker() {
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      try { w.terminate(); } catch (_) { /* ignore */ }
    }
    if (this.blobUrl) { URL.revokeObjectURL(this.blobUrl); this.blobUrl = null; }
  }

  /** The worker died or stopped answering: drop it and fail whatever is waiting on it. */
  _crash(msg) {
    this.crashes += 1;
    if (this.mode === 'wasm') this.wasmCrashStreak += 1;
    this.lastCrash = msg;
    this._killWorker();
    this.ready = null; // next request boots a fresh worker
    const h = this.lineHandler;
    this.lineHandler = null;
    if (h) h(new EngineCrash(msg));
  }

  terminate() {
    this.stop();
    this.terminated = true;
    this._killWorker();
    this.ready = null;
  }

  _send(cmd) { if (this.worker) this.worker.postMessage(cmd); }

  // ---------- queue ----------
  _enqueue(tag, run) {
    const job = { tag, cancelled: false, searching: false };
    this.pending.add(job);
    const p = this.queue.then(async () => {
      if (job.cancelled || this.terminated) return null; // stopped before it started
      this.current = job;
      try {
        return await this._withRestart(job, run);
      } finally {
        this.current = null;
      }
    }).finally(() => this.pending.delete(job));
    this.queue = p.catch(() => {});
    return p;
  }

  /** Run a job; after a crash restart the engine once and retry. */
  async _withRestart(job, run) {
    try {
      await this.init();
      return await run(job);
    } catch (err) {
      if (!(err instanceof EngineCrash) || job.cancelled || this.terminated) {
        if (job.cancelled) return null;
        throw err;
      }
      this.restarts += 1;
      await this.init(); // fresh worker (falls back to the JS build if WASM will not start)
      if (job.cancelled) return null;
      return run(job); // a second crash rejects to the caller
    }
  }

  /** Waits for a line matching `done` (consuming everything before it); `onLine` sees every line. */
  /**
   * Waits for a line matching `done` (consuming everything before it); `onLine` sees every line.
   * timeoutMs: hard limit for the whole wait (0 = none).
   * live: { silenceMs } -> dead when neither output nor heartbeat for silenceMs (short searches), or
   *       { heartbeatMs } -> dead when no heartbeat for heartbeatMs (long / depth-only searches).
   * Any limit hit treats the worker as crashed.
   */
  _until(done, onLine, timeoutMs, live = null) {
    return new Promise((resolve, reject) => {
      let timer = null;
      let check = null;
      let lastLine = Date.now();
      const finish = () => { clearTimeout(timer); clearInterval(check); this.lineHandler = null; this._startLiveness = null; };
      this.lineHandler = (line) => {
        if (line instanceof Error) { finish(); reject(line); return; }
        lastLine = Date.now();
        if (onLine) onLine(line);
        if (done(line)) { finish(); resolve(line); }
      };
      if (timeoutMs) {
        timer = setTimeout(() => this._crash(`no answer from the engine within ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
      }
      // started by the caller right after "go"
      this._startLiveness = () => {
        if (!live) return;
        const since = Date.now();
        lastLine = since;
        this.lastAlive = Math.max(this.lastAlive || 0, since);
        check = setInterval(() => {
          const now = Date.now();
          if (live.silenceMs) {
            const quiet = now - Math.max(lastLine, this.lastAlive || 0);
            if (quiet > live.silenceMs) this._crash(`no answer from the engine: silent for ${(live.silenceMs / 1000).toFixed(1)} s during a search`);
          } else if (live.heartbeatMs && now - (this.lastAlive || since) > live.heartbeatMs) {
            this._crash(`no answer from the engine: no heartbeat for ${Math.round(live.heartbeatMs / 1000)} s`);
          }
        }, 250);
      };
    });
  }

  async _isReady() {
    const p = this._until((l) => l === 'readyok', null, this.watchdogGrace);
    this._send('isready');
    await p;
  }

  /** Runs one search; returns {bestmove, lines} (lines = deepest iteration that filled every MultiPV slot). */
  async _search(job, fen, { depth, movetime, multipv = 1, skill = 20 }) {
    this._send(`setoption name MultiPV value ${multipv}`);
    this._send(`setoption name Skill Level value ${skill}`);
    await this._isReady();
    const byDepth = new Map(); // depth -> Map(multipv -> info)
    const short = movetime && movetime <= 2000;
    const watchdog = movetime ? movetime + this.watchdogGrace : 0; // depth-only: heartbeat only
    const live = this.silenceMs ? { silenceMs: this.silenceMs }
      : short ? { silenceMs: SILENCE_SHORT } : { heartbeatMs: this.heartbeatMs || HEARTBEAT_DEAD };
    const p = this._until((l) => l.startsWith('bestmove'), (l) => {
      const info = parseInfo(l);
      if (!info) return;
      if (!byDepth.has(info.depth)) byDepth.set(info.depth, new Map());
      byDepth.get(info.depth).set(info.multipv, info);
    }, watchdog, live);
    this._send(`position fen ${fen}`);
    const parts = ['go'];
    if (depth) parts.push('depth', String(depth));
    if (movetime) parts.push('movetime', String(movetime));
    if (parts.length === 1) parts.push('depth', '10');
    job.searching = true;
    this._send(parts.join(' '));
    if (this._startLiveness) this._startLiveness(); // liveness check from "go" on

    let last;
    try {
      last = await p;
    } finally {
      job.searching = false;
    }
    this.wasmCrashStreak = 0; // a completed search: the current build works
    const bm = last.split(' ')[1];
    const slots = Math.max(0, ...[...byDepth.values()].map((m) => m.size));
    const depths = [...byDepth.keys()].sort((x, y) => y - x);
    const full = depths.find((d) => byDepth.get(d).size === slots);
    const lines = full === undefined ? [] : [...byDepth.get(full).values()];
    return { bestmove: bm && bm !== '(none)' ? bm : null, lines };
  }

  _checkFen(fen) {
    if (!this.validate) return;
    const v = checkFen(fen);
    if (!v.ok) throw new Error(`Invalid position: ${v.error}`);
  }

  // ---------- public API ----------
  /** Cancel requests with `tag` (or all requests when no tag is given). Their promises resolve to null. */
  stop(tag) {
    for (const job of this.pending) {
      if (tag !== undefined && job.tag !== tag) continue;
      job.cancelled = true;
      if (job === this.current && job.searching) this._send('stop');
    }
  }

  newGame({ tag = 'default' } = {}) {
    return this._enqueue(tag, async () => {
      this._send('ucinewgame');
      await this._isReady();
      return true;
    });
  }

  bestMove(fen, { level = 1, tag = 'bot', ply } = {}) {
    try { this._checkFen(fen); } catch (err) { return Promise.reject(err); }
    const cfg = levelInfo(level);
    const plies = Number.isFinite(ply) ? ply : plyFromFen(fen);
    return this._enqueue(tag, async (job) => {
      let uci = null;
      if (cfg.skill === undefined) {
        let r;
        if (cfg.opening && plies < cfg.opening.plies) {
          // Opening: beginners still play "normal-looking" moves — choose among the engine's top few,
          // no blunders. Mistakes come later, in the middlegame.
          r = await this._search(job, fen, { depth: cfg.opening.depth, movetime: cfg.movetime, multipv: cfg.opening.multipv, skill: 20 });
          if (job.cancelled) return null;
          const best = Math.max(...r.lines.map(lineScore));
          const sane = r.lines.filter((l) => lineScore(l) >= best - cfg.opening.window);
          const pick = pickHumanMove(sane.length ? sane : r.lines, { level: cfg.level, temp: cfg.opening.temp, blunder: 0 });
          uci = pick ? pick.move : r.bestmove;
        } else {
          // human-like levels: score many candidates, then choose like a person would
          r = await this._search(job, fen, { depth: cfg.depth, movetime: cfg.movetime, multipv: cfg.multipv, skill: 20 });
          if (job.cancelled) return null;
          const top = r.lines.reduce((m, l) => Math.max(m, lineScore(l)), -Infinity);
          if (cfg.convertDepth && top >= 500) {
            // clearly winning: look deeper (few lines) so the win gets converted
            r = await this._search(job, fen, { depth: cfg.convertDepth, movetime: cfg.movetime, multipv: 4, skill: 20 });
            if (job.cancelled) return null;
          }
          const pick = pickHumanMove(r.lines, cfg);
          uci = pick ? pick.move : r.bestmove;
        }
      } else {
        const r = await this._search(job, fen, { depth: cfg.depth || undefined, movetime: cfg.movetime, multipv: 1, skill: cfg.skill });
        if (job.cancelled) return null;
        uci = r.bestmove;
      }
      if (!uci) return null;
      return { ...uciToMove(uci), uci, san: sanFor(fen, uci) };
    });
  }

  analyse(fen, { depth, movetime, multipv = 1, tag = 'analysis' } = {}) {
    try { this._checkFen(fen); } catch (err) { return Promise.reject(err); }
    return this._enqueue(tag, async (job) => {
      const r = await this._search(job, fen, { depth: depth || (movetime ? undefined : 12), movetime, multipv, skill: 20 });
      if (job.cancelled) return null;
      return r.lines
        .sort((a, b) => a.multipv - b.multipv)
        .map((l) => ({
          move: l.move,
          san: sanFor(fen, l.move),
          ...(l.mate !== undefined ? { mate: l.mate } : { scoreCp: l.scoreCp }),
          depth: l.depth,
          pv: l.pv,
        }));
    });
  }
}
