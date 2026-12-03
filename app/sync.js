// sync.js — progress sync between devices through the claude.ai artifact `db` capability (M6a). No DOM.
//
// Every module keeps the same load/save/remove API but imports it from here instead of storage.js:
//   load(key, fallback)  synchronous, from localStorage (storage.js) exactly as before
//   save(key, value)     writes localStorage at once; for a SYNCED key it also schedules a db write
//   remove(key)          local only (nothing is ever deleted remotely)
//
// Storage location (D2): one document per synced key at `data/users/<id>/sync_<key>` (<id> = user.id(); that
// subtree is private to the person). Body {v: 1, value, updatedAt (ms), device}. The whole `data/users/<id>`
// collection is watched with ONE onSnapshot. The `sync.meta.v1` localStorage key remembers per key the
// updatedAt of the local copy ({v, device, boot, keys: {key: {ts}}}); `ts` 0 means "unknown/legacy".
//
// Merge rule per key (S2): last writer wins by updatedAt (tie: the larger canonical JSON, so every device picks
// the same one). Exceptions: puzzles.v1 (attempts are unioned by id+time, everything else from the newer side)
// and coach.v1 (same day: the higher call count wins). Remote data is untrusted (S6): every value passes a
// validator (the same sanitisers the modules use) before it is adopted; a malformed doc is ignored, a doc with
// `v` > 1 (a newer app) is never touched.
//
// A fresh device's pristine defaults are saved with ts 0 until the first reconcile, so they never overwrite
// existing remote progress (S5).
//
// Local-only mode (D3): no window.claude, use() null / rejecting / hanging -> everything works from localStorage.

import * as local from './storage.js';
import { sanitizeProgress, MAX_ATTEMPTS } from './puzzles.js';
import { sanitizePractice } from './review.js';
import { checkFen, isUci } from './fen.js';
import { Chess } from './vendor/chess.js';

/** D1: the synced storage keys. Everything else (coach.cache.v1, sync.meta.v1) stays on the device. */
export const SYNCED_KEYS = ['puzzles.v1', 'practice.v1', 'practice.cleared.v1', 'analysis.v1', 'game', 'setup', 'coach.settings.v1', 'coach.v1'];
export const META_KEY = 'sync.meta.v1';
export const DOC_PREFIX = 'sync_';
export const MAX_DOC_BYTES = 200 * 1024; // D2 (the db rejects 256 KiB)

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** Canonical JSON (sorted keys): the db may return object keys in another order. */
export function canon(v) {
  // JSON semantics: object values that are undefined / functions / symbols are omitted (as JSON.stringify and a
  // localStorage round trip do), the same in arrays become null. Else an unchanged value would never compare equal.
  if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') v = v.toJSON();
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined || typeof x === 'function' || typeof x === 'symbol' ? 'null' : canon(x))).join(',')}]`;
  if (isObj(v)) {
    const parts = [];
    for (const k of Object.keys(v).sort()) {
      const x = v[k];
      if (x === undefined || typeof x === 'function' || typeof x === 'symbol') continue;
      parts.push(`${JSON.stringify(k)}:${canon(x)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

const byteLength = (s) => (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).length : s.length * 3);

// ---------------------------------------------------------------- validators (S6): value -> cleaned value | undefined

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function validGame(v) {
  if (!isObj(v) || v.v !== 1 || typeof v.startFen !== 'string' || !checkFen(v.startFen).ok) return undefined;
  if (!Array.isArray(v.moves) || v.moves.length > 1500 || !v.moves.every(isUci)) return undefined;
  if (v.resigned !== null && v.resigned !== undefined && v.resigned !== 'w' && v.resigned !== 'b') return undefined;
  try {
    const c = new Chess();
    c.load(v.startFen);
    for (const u of v.moves) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  } catch (_) { return undefined; }
  return v;
}

const VALIDATORS = {
  'puzzles.v1': (v) => (isObj(v) && Number.isFinite(v.rating) && Array.isArray(v.attempts) ? sanitizeProgress(v) : undefined),
  'practice.v1': (v) => (Array.isArray(v) ? sanitizePractice(v) : undefined),
  'practice.cleared.v1': (v) => {
    if (!isObj(v)) return undefined;
    const out = {};
    for (const [k, n] of Object.entries(v)) if (Number.isInteger(n) && n >= 0 && n <= 2000) out[k] = n;
    return out;
  },
  'analysis.v1': (v) => (Array.isArray(v) && v.length <= 10 && v.every(isObj) ? v : undefined),
  game: validGame,
  setup: (v) => (isObj(v) && ['bot', 'human'].includes(v.opponent) && ['w', 'b', 'random'].includes(v.color)
    && Number.isFinite(Number(v.level)) && v.level !== null && v.level !== '' && v.level >= 1 && v.level <= 10
    ? { opponent: v.opponent, color: v.color, level: Number(v.level) } : undefined),
  'coach.settings.v1': (v) => (isObj(v) && typeof v.enabled === 'boolean' && typeof v.autoplan === 'boolean'
    ? { enabled: v.enabled, autoplan: v.autoplan } : undefined),
  'coach.v1': (v) => (isObj(v) && typeof v.day === 'string' && DAY.test(v.day) && Number.isInteger(v.calls) && v.calls >= 0 && v.calls < 1e6
    ? { day: v.day, calls: v.calls } : undefined),
};

// ---------------------------------------------------------------- merge rules (S2): (local, remote, tsL, tsR) -> value

function lww(l, r, tsL, tsR) {
  if (tsR > tsL) return r;
  if (tsL > tsR) return l;
  return canon(r) > canon(l) ? r : l;
}

/** puzzles.v1: attempts from both sides (by puzzle id + time); rating, filter, current from the newer side. */
export function mergePuzzles(l, r, tsL, tsR) {
  const a = sanitizeProgress(l);
  const b = sanitizeProgress(r);
  const newer = lww(a, b, tsL, tsR);
  const older = newer === a ? b : a;
  const all = new Map();
  for (const x of [...older.attempts, ...newer.attempts]) all.set(`${x.id}|${x.t}`, x);
  const attempts = [...all.values()].sort((x, y) => x.t - y.t || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)).slice(-MAX_ATTEMPTS);
  const seen = [...new Set([...newer.seen, ...older.seen])].slice(-5000);
  let today = newer.today;
  if (newer.today.date === older.today.date) today = { date: today.date, solved: Math.max(newer.today.solved, older.today.solved), tried: Math.max(newer.today.tried, older.today.tried) };
  else if (older.today.date > newer.today.date) today = older.today;
  return sanitizeProgress({ ...newer, attempts, seen, today });
}

/** coach.v1 {day, calls}: the same day -> the higher count (the 60/day cap is shared); another day -> newer. */
export function mergeCoachCounter(l, r, tsL, tsR) {
  if (l.day === r.day) return { day: l.day, calls: Math.max(l.calls, r.calls) };
  return lww(l, r, tsL, tsR);
}

const MERGERS = { 'puzzles.v1': mergePuzzles, 'coach.v1': mergeCoachCounter };

const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** S4: the Settings line for a state() object. */
export function statusText(st) {
  if (st.status === 'unavailable') return 'Sync: not available here (on this device only)';
  if (st.status === 'offline') return 'Sync: offline, changes saved on this device';
  if (st.status === 'starting') return 'Sync: connecting…';
  const big = st.oversize && st.oversize.length ? ` (${st.oversize.length === 1 ? 'one item is' : 'some items are'} too large to sync and stays on this device)` : '';
  return `Sync: on — last synced ${st.lastSynced ? hhmm(st.lastSynced) : '--:--'}${big}`;
}

// ---------------------------------------------------------------- the engine

const PERMANENT = new Set(['not_granted', 'capability_disabled', 'capability_removed', 'revoked']);
const REJECTED = new Set(['invalid_argument', 'transform_error', 'quota_exceeded']);

/**
 * opts: storage {load, save, remove} (default storage.js), getClaude() (default window.claude), now, setTimeout,
 * clearTimeout, random, debounceMs (1000), loadTimeoutMs (10000), retryMinMs (5000), pendingMs (1000).
 */
export function createSync(opts = {}) {
  const raw = opts.storage || local;
  const getClaude = opts.getClaude || (() => (typeof window !== 'undefined' ? window.claude : undefined));
  const now = opts.now || (() => Date.now());
  const setT = opts.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = opts.clearTimeout || ((id) => clearTimeout(id));
  const random = opts.random || Math.random;
  const debounceMs = opts.debounceMs ?? 1000;
  const loadTimeoutMs = opts.loadTimeoutMs ?? 10000;
  const retryMinMs = opts.retryMinMs ?? 5000;
  const pendingMs = opts.pendingMs ?? 1000;
  const SYNCED = new Set(SYNCED_KEYS);

  // ---- local metadata
  let meta = (() => {
    const m = raw.load(META_KEY, null);
    if (isObj(m) && m.v === 1 && isObj(m.keys) && typeof m.device === 'string') return m;
    return { v: 1, device: `d${Math.floor(random() * 1e9).toString(36)}${now().toString(36).slice(-4)}`, boot: false, keys: {} };
  })();
  const saveMeta = () => { raw.save(META_KEY, meta); };
  const tsOf = (key) => (meta.keys[key] && Number.isFinite(meta.keys[key].ts) ? meta.keys[key].ts : 0);
  const setTs = (key, ts) => { meta.keys[key] = { ts }; saveMeta(); };

  // ---- state
  let status = 'starting'; // starting | on | offline | unavailable
  let permanent = false; // unavailable for this page load
  let ready = false; // a confirmed snapshot arrived: db reads/writes are in step
  let lastSynced = null;
  let db = null;
  let col = null;
  let unsub = null;
  let connecting = null;
  let started = false;
  let loadTimer = null;
  let lastRetry = 0;
  const dirty = new Set();
  const timers = {};
  const inflight = new Map();
  const again = new Set();
  const oversize = new Set();
  const rejected = new Set();
  const future = new Set(); // keys whose remote doc was written by a newer app version: never overwritten
  const remoteCanon = {}; // canon of the last value known to be in the db
  const seenFp = {}; // last snapshot fingerprint per key
  const gates = {}; // key -> () => boolean (may a remote value be applied now?)
  const pending = new Map(); // key -> {value, ts} remote values waiting for the gate
  let pendingTimer = null;
  let readyWaiters = [];
  const remoteListeners = {}; // key -> Set(fn)
  const statusListeners = new Set();
  const log = [];

  const snapshotState = () => ({
    status, ready, lastSynced, device: meta.device,
    pending: [...dirty], future: [...future], inflight: [...inflight.keys()], oversize: [...oversize], rejected: [...rejected],
    deferred: [...pending.keys()], log: log.slice(-20),
  });
  const note = (s) => { log.push(s); if (log.length > 50) log.shift(); };
  const emitStatus = () => { for (const fn of [...statusListeners]) { try { fn(snapshotState()); } catch (_) { /* ignore */ } } };
  function setStatus(s, perm = false) {
    if (permanent) return;
    if (perm) permanent = true;
    const was = status;
    status = s;
    if (was !== s || perm) emitStatus();
  }

  // ---- local read helpers
  function localEntry(key) {
    const v = raw.load(key, null);
    if (v === null || v === undefined) return null;
    const clean = VALIDATORS[key] ? VALIDATORS[key](v) : v;
    if (clean === undefined) return null;
    return { value: clean, ts: tsOf(key) };
  }

  function parseDoc(key, data) {
    if (!isObj(data)) return null;
    if (typeof data.v === 'number' && data.v > 1) return 'future';
    if (data.v !== 1 || !Number.isFinite(data.updatedAt) || data.updatedAt <= 0 || data.value === undefined || data.value === null) return null;
    const value = VALIDATORS[key](data.value);
    return value === undefined ? null : { value, ts: data.updatedAt };
  }

  // ---------------------------------------------------------------- applying remote values
  function commitRemote(key, entry) {
    const cur = localEntry(key);
    raw.save(key, entry.value);
    setTs(key, entry.ts);
    remoteCanon[key] = canon(entry.value);
    if (cur && canon(cur.value) === canon(entry.value)) return;
    for (const fn of [...(remoteListeners[key] || [])]) { try { fn(entry.value); } catch (_) { /* a listener must not break syncing */ } }
  }

  function applyRemote(key, entry) {
    const gate = gates[key];
    if (gate) {
      let ok = false;
      try { ok = !!gate(); } catch (_) { ok = false; }
      if (!ok) { pending.set(key, entry); armPending(); note(`deferred ${key}`); return false; }
    }
    pending.delete(key);
    commitRemote(key, entry);
    return true;
  }

  function armPending() {
    if (pendingTimer !== null || !pending.size) return;
    pendingTimer = setT(() => { pendingTimer = null; applyPending(); }, pendingMs);
  }

  /** Apply deferred remote values whose gate is open now (the app also calls this when it becomes idle). */
  function applyPending() {
    for (const [key, entry] of [...pending]) {
      const l = localEntry(key);
      // local won in the meantime: newer, or the same stamp and the tie-break (larger canonical JSON, as lww) favours it
      if (l && (l.ts > entry.ts || (l.ts === entry.ts && canon(l.value) >= canon(entry.value)))) { pending.delete(key); continue; }
      if (l && canon(l.value) === canon(entry.value)) { pending.delete(key); continue; }
      let ok = false;
      try { ok = !gates[key] || !!gates[key](); } catch (_) { ok = false; }
      if (ok) { pending.delete(key); commitRemote(key, entry); }
    }
    armPending();
  }

  // ---------------------------------------------------------------- reconcile one key against its remote doc
  function reconcile(key, data, allowUpload) {
    const r = parseDoc(key, data);
    if (r === 'future') { future.add(key); dirty.delete(key); clearT(timers[key]); timers[key] = null; pending.delete(key); note(`ignored ${key}: newer format`); return; }
    future.delete(key);
    const l = localEntry(key);
    if (!r && !l) return;
    if (!r) { if (allowUpload) markDirty(key, 0); return; }
    if (!l) { applyRemote(key, r); return; }
    const merge = MERGERS[key] || lww;
    const merged = merge(l.value, r.value, l.ts, r.ts);
    const cm = canon(merged);
    const eqL = cm === canon(l.value);
    const eqR = cm === canon(r.value);
    remoteCanon[key] = canon(r.value);
    if (eqL && eqR) { if (l.ts < r.ts) setTs(key, r.ts); return; }
    if (eqR) { applyRemote(key, r); return; }
    if (eqL) { if (allowUpload) markDirty(key, 0); return; }
    // a real merge: both sides changed -> the merged value is new on both
    raw.save(key, merged);
    setTs(key, Math.max(now(), l.ts + 1, r.ts + 1));
    for (const fn of [...(remoteListeners[key] || [])]) { try { fn(merged); } catch (_) { /* ignore */ } }
    markDirty(key, 0);
  }

  // ---------------------------------------------------------------- writing
  function markDirty(key, delay = debounceMs) {
    dirty.add(key);
    rejected.delete(key);
    if (!ready) return;
    clearT(timers[key]);
    timers[key] = setT(() => { timers[key] = null; pump(key); }, delay);
  }

  async function setWithRetry(ref, doc) {
    try { await ref.set(doc); } catch (e) {
      if (e && e.code === 'unavailable') {
        await new Promise((res) => setT(res, 300 + Math.floor(random() * 500)));
        await ref.set(doc);
      } else throw e;
    }
  }

  /** One write attempt for `key`; true when nothing is left to retry (written, unchanged, skipped). */
  async function writeOnce(key) {
    if (!ready || !col) return false;
    if (future.has(key)) { dirty.delete(key); return true; } // a newer app owns this doc: keep the change local
    let entry = localEntry(key);
    if (!entry) { dirty.delete(key); return true; }
    if (entry.ts <= 0) { entry = { ...entry, ts: Math.max(1, now()) }; setTs(key, entry.ts); }
    const c = canon(entry.value);
    if (c === remoteCanon[key]) { dirty.delete(key); return true; }
    let value;
    try { value = JSON.parse(JSON.stringify(entry.value)); } catch (_) { dirty.delete(key); return true; }
    const doc = { v: 1, value, updatedAt: entry.ts, device: meta.device };
    if (byteLength(JSON.stringify(doc)) > MAX_DOC_BYTES) { // D2: never send what the db would reject
      if (!oversize.has(key)) { oversize.add(key); note(`too large: ${key}`); emitStatus(); }
      dirty.delete(key);
      return true;
    }
    if (oversize.delete(key)) emitStatus();
    try {
      await setWithRetry(col.doc(DOC_PREFIX + key), doc);
    } catch (e) {
      const code = e && e.code;
      note(`write failed ${key}: ${code || e}`);
      if (PERMANENT.has(code)) { goUnavailable(); return true; }
      if (REJECTED.has(code)) { rejected.add(key); dirty.delete(key); emitStatus(); return true; } // retrying cannot succeed
      setStatus('offline');
      return false; // stays dirty: retried on the next change or when the page becomes visible
    }
    remoteCanon[key] = c;
    seenFp[key] = canon({ v: 1, value, updatedAt: entry.ts });
    lastSynced = now();
    const cur = localEntry(key);
    if (!cur || canon(cur.value) === c) dirty.delete(key);
    if (status !== 'on') status = 'on';
    emitStatus();
    return true;
  }

  function pump(key) {
    if (!ready) return Promise.resolve();
    if (inflight.has(key)) { again.add(key); return inflight.get(key); }
    clearT(timers[key]); timers[key] = null;
    const p = Promise.resolve().then(async () => {
      try {
        let ok;
        do { again.delete(key); ok = await writeOnce(key); } while (ok && again.has(key) && ready);
      } finally { inflight.delete(key); }
    });
    inflight.set(key, p);
    return p;
  }

  // ---------------------------------------------------------------- snapshots
  function fingerprint(data) { return isObj(data) ? canon({ v: data.v, value: data.value, updatedAt: data.updatedAt }) : 'none'; }

  function onSnap(snap) {
    try {
      const docs = new Map();
      for (const d of snap.docs || []) {
        if (typeof d.id === 'string' && d.id.startsWith(DOC_PREFIX) && d.exists !== false) docs.set(d.id.slice(DOC_PREFIX.length), d.data());
      }
      const confirmed = !(snap.metadata && snap.metadata.fromCache);
      if (confirmed) {
        clearT(loadTimer); loadTimer = null;
        const first = !ready;
        ready = true;
        for (const key of SYNCED_KEYS) {
          const data = docs.has(key) ? docs.get(key) : null;
          const fp = fingerprint(data);
          if (!first && seenFp[key] === fp) continue;
          if (!first && data === null) continue;
          seenFp[key] = fp;
          reconcile(key, data, true);
        }
        if (first) { meta.boot = true; saveMeta(); }
        lastSynced = now();
        for (const k of [...dirty]) if (!timers[k]) markDirty(k, 0);
        const w = readyWaiters; readyWaiters = []; w.forEach((f) => f());
        if (status !== 'on') status = 'on';
        emitStatus();
      } else {
        for (const key of SYNCED_KEYS) {
          if (!docs.has(key)) continue;
          const fp = fingerprint(docs.get(key));
          if (seenFp[key] === fp) continue;
          seenFp[key] = fp;
          reconcile(key, docs.get(key), false);
        }
      }
    } catch (e) { note(`snapshot error: ${e && e.message}`); }
  }

  function goUnavailable() {
    ready = false;
    if (unsub) { try { unsub(); } catch (_) { /* ignore */ } unsub = null; }
    clearT(loadTimer); loadTimer = null;
    setStatus('unavailable', true);
  }

  function onSnapError(e) {
    unsub = null;
    ready = false;
    note(`subscription ended: ${e && e.code}`);
    if (e && PERMANENT.has(e.code)) { goUnavailable(); return; }
    setStatus('offline');
  }

  // ---------------------------------------------------------------- connecting (D3, S4)
  async function doConnect() {
    let claude;
    try { claude = getClaude(); } catch (_) { claude = null; }
    if (!claude || typeof claude.use !== 'function') { setStatus('unavailable', true); return; }
    if (status !== 'offline') setStatus('starting');
    clearT(loadTimer);
    loadTimer = setT(() => { loadTimer = null; if (!ready) setStatus('offline'); }, loadTimeoutMs);
    const call = (name) => { try { return Promise.resolve(claude.use(name)); } catch (e) { return Promise.reject(e); } };
    let user;
    try {
      [db, user] = await Promise.all([call('db'), call('user')]);
    } catch (e) {
      db = null;
      if (e && PERMANENT.has(e.code)) { goUnavailable(); return; }
      clearT(loadTimer); loadTimer = null;
      setStatus('offline');
      return;
    }
    if (!db || !user) { goUnavailable(); return; }
    let uid = null;
    try { uid = await user.id(); } catch (_) { uid = null; }
    if (typeof uid !== 'string' || !uid) { goUnavailable(); return; } // no private subtree: stay local
    try {
      col = db.collection(`data/users/${uid}`);
      unsub = col.onSnapshot(onSnap, onSnapError);
    } catch (e) { note(`subscribe failed: ${e && e.message}`); col = null; goUnavailable(); }
  }

  function connect() {
    if (connecting) return connecting;
    lastRetry = now();
    connecting = doConnect().catch((e) => { note(`connect failed: ${e && e.message}`); setStatus('offline'); }).finally(() => { connecting = null; });
    return connecting;
  }

  // ---------------------------------------------------------------- public API
  function load(key, fallback = null) { return raw.load(key, fallback); }

  /** opts.keepStamp: a pure format upgrade of what is stored (no content change): written locally, the stamp stays. */
  function save(key, value, opts) {
    const prev = raw.load(key, null);
    const ok = raw.save(key, value);
    if (!ok || !SYNCED.has(key) || value === null || value === undefined) return ok;
    if (opts && opts.keepStamp && prev !== null && prev !== undefined) return ok;
    if (prev !== null && prev !== undefined && canon(prev) === canon(value)) return ok; // unchanged: nothing to sync
    const pristine = (prev === null || prev === undefined) && !meta.boot && !ready; // a fresh device's defaults never beat remote data
    const ts = pristine ? 0 : Math.max(now(), tsOf(key) + 1);
    setTs(key, ts);
    if (ts > 0) {
      markDirty(key);
      if (started && !ready && !permanent) retry(); // offline: try again on a change (rate limited)
    }
    return ok;
  }

  function remove(key) {
    raw.remove(key);
    if (meta.keys[key]) { delete meta.keys[key]; saveMeta(); }
  }

  /** Begin syncing (once). Safe to call without window.claude. */
  function start() {
    if (started) return connecting || Promise.resolve();
    started = true;
    return connect();
  }

  /** Try again after a failure (page visible again, a change). Rate limited; never loops. */
  function retry(force = false) {
    if (!started || permanent) return;
    const t = now();
    if (!force && t - lastRetry < retryMinMs) return;
    lastRetry = t;
    if (!unsub && !connecting) { connect(); return; }
    if (ready) for (const k of [...dirty]) pump(k);
  }

  /** Write everything pending now and wait for it (tests, and before the page goes away). */
  async function flush() {
    if (connecting) await connecting;
    if (started && !ready && !permanent) { // wait (bounded) for the first confirmed snapshot
      await new Promise((res) => {
        readyWaiters.push(res);
        setT(res, loadTimeoutMs);
      });
    }
    for (let pass = 0; pass < 6 && ready; pass += 1) {
      const keys = [...dirty].filter((k) => !rejected.has(k));
      if (!keys.length && !inflight.size) break;
      for (const k of keys) { clearT(timers[k]); timers[k] = null; }
      await Promise.all([...keys.map((k) => pump(k)), ...inflight.values()]);
      if (status === 'offline') break;
    }
    return snapshotState();
  }

  function onRemote(key, fn) {
    (remoteListeners[key] ||= new Set()).add(fn);
    return () => remoteListeners[key].delete(fn);
  }
  function onStatus(fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); }
  /** The remote value of `key` may only be applied while gate() is true (else it waits; see applyPending). */
  function setGate(key, fn) { gates[key] = fn; }

  return { load, save, remove, start, retry, flush, state: snapshotState, onRemote, onStatus, setGate, applyPending, statusText: () => statusText(snapshotState()) };
}

// ---------------------------------------------------------------- the app's instance
const instance = createSync();
export const { load, save, remove, start, retry, flush, state, onRemote, onStatus, setGate, applyPending } = instance;
