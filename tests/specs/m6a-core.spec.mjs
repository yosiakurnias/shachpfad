// M6a — sync.js core (T2): debounce / one write in flight, unchanged values, last-writer-wins both ways,
// puzzle attempt merge, coach counter rule, oversize values, a rejecting db, untrusted remote data, status texts.
// Pure Node: a fake db shared by several fake "devices", a fake clock, in-memory storage. No browser, no network.
import { test, expect } from '@playwright/test';
import { createSync, statusText, mergePuzzles, mergeCoachCounter, canon, SYNCED_KEYS, MAX_DOC_BYTES, DOC_PREFIX } from '../../app/sync.js';

test.beforeEach(({}, testInfo) => { // eslint-disable-line no-empty-pattern
  test.skip(testInfo.project.name !== 'desktop', 'node-only tests run once');
});

const settle = () => new Promise((r) => setImmediate(r));
const T0 = 1_800_000_000_000;
const UID = 'U1';
const COL = `data/users/${UID}`;
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function clock() {
  let t = T0; let id = 0; const q = new Map();
  return {
    now: () => t,
    setTimeout: (f, ms) => { id += 1; q.set(id, { at: t + ms, f }); return id; },
    clearTimeout: (i) => { q.delete(i); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await settle();
        const next = [...q.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        t = Math.max(t, next[1].at);
        q.delete(next[0]);
        next[1].f();
      }
      t = end;
      await settle();
    },
    tick(ms) { t += ms; },
  };
}

function memStorage(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    load: (k, f = null) => (m.has(k) ? JSON.parse(m.get(k)) : f),
    save: (k, v) => { m.set(k, JSON.stringify(v)); return true; },
    remove: (k) => { m.delete(k); },
    raw: m,
  };
}

/** The shared fake db: one collection `data/users/U1` seen by every device. */
function backend() {
  const b = {
    docs: new Map(), subs: new Set(), sets: [], active: 0, maxActive: 0, paths: new Set(),
    snap(fromCache = false) {
      return { docs: [...b.docs].map(([id, data]) => ({ id, exists: true, data: () => structuredClone(data), metadata: { fromCache: false } })), metadata: { fromCache, hasPendingWrites: false } };
    },
    emit() { for (const s of [...b.subs]) s.next(b.snap()); },
    put(key, data) { b.docs.set(DOC_PREFIX + key, structuredClone(data)); },
    doc: (key) => b.docs.get(DOC_PREFIX + key),
  };
  return b;
}

/** One fake device: its own storage, db handle (with failure switches) and sync instance. */
function device(b, ck, { storage = memStorage(), claude, opts = {} } = {}) {
  const sw = { failSet: null, hold: null, snapDelay: false, errorCb: null };
  const db = {
    collection(p) {
      b.paths.add(p);
      return {
        doc(id) {
          return {
            async set(data) {
              b.active += 1; b.maxActive = Math.max(b.maxActive, b.active);
              try {
                if (sw.hold) await sw.hold;
                if (sw.failSet) throw sw.failSet;
                b.sets.push({ id, data: structuredClone(data) });
                b.docs.set(id, structuredClone(data));
                queueMicrotask(() => b.emit());
              } finally { b.active -= 1; }
            },
          };
        },
        onSnapshot(next, err) {
          const sub = { next, err };
          b.subs.add(sub);
          sw.errorCb = err;
          setImmediate(() => { if (b.subs.has(sub)) next(b.snap(sw.cached === true)); });
          return () => b.subs.delete(sub);
        },
      };
    },
  };
  const getClaude = claude || (() => ({ use: async (n) => (n === 'db' ? db : n === 'user' ? { id: async () => UID } : null) }));
  const sync = createSync({ storage, getClaude, now: ck.now, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout, random: () => 0.5, ...opts });
  return { sync, storage, sw, db };
}

const prog = (o = {}) => ({ rating: 900, rd: 200, filter: 'all', attempts: [], seen: [], today: { date: '', solved: 0, tried: 0 }, current: null, ...o });
const att = (id, t, o = {}) => ({ id, result: 'solved', delta: 10, t, ...o });
const game = (moves = [], extra = {}) => ({ v: 1, mode: 'human', userColor: 'w', level: 2, startFen: START, moves, resigned: null, orientation: 'white', date: '2026-12-03', ...extra });

async function boot(d) { await d.sync.start(); await settle(); await settle(); }

// ---------------------------------------------------------------- layout of the data (D1, D2)

test('D1/D2: one doc per synced key under data/users/<id>/, shape {v, value, updatedAt, device}; coach.cache stays local', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  expect(a.sync.state()).toMatchObject({ status: 'on', ready: true });
  expect([...b.paths]).toEqual([COL]);
  expect(SYNCED_KEYS).toEqual(['puzzles.v1', 'practice.v1', 'practice.cleared.v1', 'analysis.v1', 'game', 'setup', 'coach.settings.v1', 'coach.v1']);
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 3 });
  a.sync.save('coach.cache.v1', [['k', { text: 'x' }]]);
  await ck.advance(1000);
  expect(b.sets.map((s) => s.id)).toEqual(['sync_setup']);
  expect(b.sets[0].data).toEqual({ v: 1, value: { opponent: 'bot', color: 'w', level: 3 }, updatedAt: T0, device: expect.any(String) });
  expect(b.doc('coach.cache.v1')).toBeUndefined();
});

// ---------------------------------------------------------------- S1: debounce, one in flight, unchanged

test('S1: a burst of saves is one write (~1 s after the last), with the last value; load stays synchronous', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  a.sync.save('puzzles.v1', prog({ rating: 801 }));
  expect(a.sync.load('puzzles.v1').rating).toBe(801); // at once, from localStorage
  await ck.advance(600);
  a.sync.save('puzzles.v1', prog({ rating: 802 }));
  await ck.advance(600);
  expect(b.sets).toHaveLength(0); // the debounce restarted
  a.sync.save('puzzles.v1', prog({ rating: 803 }));
  await ck.advance(999);
  expect(b.sets).toHaveLength(0);
  await ck.advance(2);
  expect(b.sets).toHaveLength(1);
  expect(b.sets[0].data.value.rating).toBe(803);
});

test('S1: at most one write in flight per doc; a change during a write follows after it', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  let release; a.sw.hold = new Promise((r) => { release = r; });
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 1 });
  await ck.advance(1000);
  expect(a.sync.state().inflight).toEqual(['setup']);
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 2 });
  await ck.advance(1000); // the debounce fires while the first write is still pending
  expect(b.sets).toHaveLength(0);
  a.sw.hold = null; release();
  await ck.advance(10);
  expect(b.sets.map((s) => s.data.value.level)).toEqual([1, 2]);
  expect(b.maxActive).toBe(1);
});

test('S1: a value that did not change is neither stamped nor written', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  a.sync.save('setup', { opponent: 'bot', color: 'b', level: 4 });
  await ck.advance(1000);
  expect(b.sets).toHaveLength(1);
  const ts = a.storage.load('sync.meta.v1').keys.setup.ts;
  ck.tick(5000);
  a.sync.save('setup', { level: 4, color: 'b', opponent: 'bot' }); // same content, other key order
  await ck.advance(3000);
  expect(b.sets).toHaveLength(1);
  expect(a.storage.load('sync.meta.v1').keys.setup.ts).toBe(ts);
  // changed and changed back before the write: nothing to send
  a.sync.save('setup', { opponent: 'bot', color: 'b', level: 5 });
  a.sync.save('setup', { opponent: 'bot', color: 'b', level: 4 });
  await ck.advance(1500);
  expect(b.sets).toHaveLength(1);
});

// ---------------------------------------------------------------- S2: last writer wins

test('S2: remote newer replaces the local value and notifies; remote older is not applied but uploads the local one', async () => {
  const b = backend(); const ck = clock();
  // device A has an old local value
  const st = memStorage({ setup: { opponent: 'bot', color: 'w', level: 1 }, 'sync.meta.v1': { v: 1, device: 'dA', boot: true, keys: { setup: { ts: T0 - 5000 } } } });
  const a = device(b, ck, { storage: st });
  const seen = []; a.sync.onRemote('setup', (v) => seen.push(v));
  b.put('setup', { v: 1, value: { opponent: 'human', color: 'b', level: 7 }, updatedAt: T0 - 1000, device: 'dB' });
  await boot(a);
  expect(a.sync.load('setup')).toEqual({ opponent: 'human', color: 'b', level: 7 });
  expect(seen).toEqual([{ opponent: 'human', color: 'b', level: 7 }]);
  expect(b.sets).toHaveLength(0);
  // now the other way: local newer
  const b2 = backend(); const a2 = device(b2, ck, { storage: memStorage({ setup: { opponent: 'bot', color: 'w', level: 9 }, 'sync.meta.v1': { v: 1, device: 'dA', boot: true, keys: { setup: { ts: T0 - 10 } } } }) });
  b2.put('setup', { v: 1, value: { opponent: 'human', color: 'b', level: 2 }, updatedAt: T0 - 9000, device: 'dB' });
  await boot(a2); await ck.advance(10);
  expect(a2.sync.load('setup').level).toBe(9);
  expect(b2.doc('setup')).toMatchObject({ value: { level: 9 }, updatedAt: T0 - 10 });
});

test('S2: two devices editing the same key converge on the later one, in either arrival order', async () => {
  const b = backend(); const ck = clock();
  const a = device(b, ck); const c = device(b, ck);
  await boot(a); await boot(c);
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 3 });
  ck.tick(50);
  c.sync.save('setup', { opponent: 'bot', color: 'b', level: 8 }); // later
  await ck.advance(1500); await ck.advance(1500);
  expect(a.sync.load('setup')).toEqual({ opponent: 'bot', color: 'b', level: 8 });
  expect(c.sync.load('setup')).toEqual({ opponent: 'bot', color: 'b', level: 8 });
  expect(b.doc('setup').value.level).toBe(8);
  const n = b.sets.length;
  await ck.advance(5000);
  expect(b.sets.length).toBe(n); // settled: no ping-pong
});

test('S2: a tie on updatedAt picks the same value on every device', async () => {
  const b = backend(); const ck = clock();
  const mk = (level) => memStorage({ setup: { opponent: 'bot', color: 'w', level }, 'sync.meta.v1': { v: 1, device: `d${level}`, boot: true, keys: { setup: { ts: T0 } } } });
  const a = device(b, ck, { storage: mk(2) }); const c = device(b, ck, { storage: mk(6) });
  await boot(a); await boot(c); await ck.advance(3000);
  expect(a.sync.load('setup')).toEqual(c.sync.load('setup'));
});

// ---------------------------------------------------------------- S2 exceptions

test('S2 puzzles: attempts from both devices are kept (by id + time); rating from the newer side; no duplicates', () => {
  const l = prog({ rating: 1000, attempts: [att('a', 1), att('b', 2)], seen: ['a', 'b'] });
  const r = prog({ rating: 1100, attempts: [att('b', 2), att('c', 3)], seen: ['b', 'c'] });
  const m = mergePuzzles(l, r, 100, 200); // remote newer
  expect(m.rating).toBe(1100);
  expect(m.attempts.map((x) => x.id)).toEqual(['a', 'b', 'c']);
  expect(new Set(m.seen)).toEqual(new Set(['a', 'b', 'c']));
  const m2 = mergePuzzles(l, r, 300, 200); // local newer
  expect(m2.rating).toBe(1000);
  expect(m2.attempts.map((x) => x.id)).toEqual(['a', 'b', 'c']);
  // the same puzzle solved twice at different times stays two attempts
  expect(mergePuzzles(prog({ attempts: [att('a', 1)] }), prog({ attempts: [att('a', 9)] }), 1, 2).attempts).toHaveLength(2);
  // commutative on the content
  expect(canon(mergePuzzles(r, l, 200, 100).attempts)).toBe(canon(m.attempts));
});

test('S2 puzzles: solving on two devices while apart loses nothing, and both end with the same data', async () => {
  const b = backend(); const ck = clock();
  const a = device(b, ck); const c = device(b, ck);
  await boot(a); await boot(c);
  a.sync.save('puzzles.v1', prog({ rating: 950, attempts: [att('p1', T0)] }));
  c.sync.save('puzzles.v1', prog({ rating: 870, attempts: [att('p2', T0 + 5)] }));
  await ck.advance(2000); await ck.advance(2000); await ck.advance(2000);
  const pa = a.sync.load('puzzles.v1'); const pc = c.sync.load('puzzles.v1');
  expect(pa.attempts.map((x) => x.id).sort()).toEqual(['p1', 'p2']);
  expect(canon(pa)).toBe(canon(pc));
  expect(canon(sanitizedRemote(b))).toBe(canon(pa));
  const n = b.sets.length;
  await ck.advance(10000);
  expect(b.sets.length).toBe(n);
});
const sanitizedRemote = (b) => b.doc('puzzles.v1').value;

test('S2 coach.v1: the same day -> the higher count wins on both sides; another day -> the newer one', async () => {
  expect(mergeCoachCounter({ day: '2026-12-03', calls: 5 }, { day: '2026-12-03', calls: 9 }, 999, 1)).toEqual({ day: '2026-12-03', calls: 9 });
  expect(mergeCoachCounter({ day: '2026-12-03', calls: 12 }, { day: '2026-12-03', calls: 9 }, 1, 999)).toEqual({ day: '2026-12-03', calls: 12 });
  expect(mergeCoachCounter({ day: '2026-12-02', calls: 50 }, { day: '2026-12-03', calls: 1 }, 1, 2)).toEqual({ day: '2026-12-03', calls: 1 });
  const b = backend(); const ck = clock();
  const a = device(b, ck, { storage: memStorage({ 'coach.v1': { day: '2026-12-03', calls: 4 }, 'sync.meta.v1': { v: 1, device: 'dA', boot: true, keys: { 'coach.v1': { ts: T0 - 100 } } } }) });
  b.put('coach.v1', { v: 1, value: { day: '2026-12-03', calls: 7 }, updatedAt: T0 - 5000, device: 'dB' }); // older, but the count is higher
  await boot(a);
  expect(a.sync.load('coach.v1')).toEqual({ day: '2026-12-03', calls: 7 });
  const a2 = device(b, ck, { storage: memStorage({ 'coach.v1': { day: '2026-12-03', calls: 20 }, 'sync.meta.v1': { v: 1, device: 'dC', boot: true, keys: { 'coach.v1': { ts: T0 - 9000 } } } }) });
  await boot(a2); await ck.advance(10);
  expect(b.doc('coach.v1').value.calls).toBe(20); // local older but higher -> uploaded
});

// ---------------------------------------------------------------- D2: oversize

test('D2: a value over 200 KiB is not sent, stays local, is reported; a smaller value later syncs', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  const big = [{ key: 'x', complete: true, plies: [{ blob: 'y'.repeat(MAX_DOC_BYTES + 10) }] }];
  a.sync.save('analysis.v1', big);
  await ck.advance(1500);
  expect(b.sets).toHaveLength(0);
  expect(a.sync.state().oversize).toEqual(['analysis.v1']);
  expect(a.sync.load('analysis.v1')).toEqual(big);
  expect(statusText(a.sync.state())).toMatch(/too large/);
  a.sync.save('analysis.v1', [{ key: 'x', complete: true, plies: [] }]);
  await ck.advance(1500);
  expect(b.sets.map((s) => s.id)).toEqual(['sync_analysis.v1']);
  expect(a.sync.state().oversize).toEqual([]);
});

// ---------------------------------------------------------------- D3 / S4: availability and failures

test('D3: no window.claude / use() null / missing use -> local only, no errors, saving still works', async () => {
  for (const claude of [() => undefined, () => ({}), () => ({ use: async () => null }), () => ({ use: () => { throw new Error('boom'); } })]) {
    const b = backend(); const ck = clock(); const a = device(b, ck, { claude });
    await boot(a);
    const st = a.sync.state();
    expect(['unavailable', 'offline']).toContain(st.status);
    a.sync.save('setup', { opponent: 'bot', color: 'w', level: 5 });
    await ck.advance(2000);
    expect(a.sync.load('setup').level).toBe(5);
    expect(b.sets).toHaveLength(0);
  }
  const b = backend(); const ck = clock();
  const none = device(b, ck, { claude: () => undefined }); await boot(none);
  expect(none.sync.state().status).toBe('unavailable');
  const nul = device(b, ck, { claude: () => ({ use: async () => null }) }); await boot(nul);
  expect(nul.sync.state().status).toBe('unavailable');
  const noid = device(b, ck, { claude: () => ({ use: async (n) => (n === 'user' ? { id: async () => null } : { collection: () => { throw new Error('no'); } }) }) }); await boot(noid);
  expect(noid.sync.state().status).toBe('unavailable'); // no id -> no private subtree -> never a shared path
  expect(b.paths.size).toBe(0);
});

test('S4: use("db") rejecting (not granted) -> not available; other rejections -> offline, retried later (rate limited)', async () => {
  const b = backend(); const ck = clock();
  const denied = device(b, ck, { claude: () => ({ use: async () => { throw Object.assign(new Error('x'), { code: 'not_granted' }); } }) });
  await boot(denied);
  expect(denied.sync.state().status).toBe('unavailable');
  let fail = true; let calls = 0;
  const flaky = device(b, ck, { claude: () => ({ use: async (n) => { calls += 1; if (fail) throw new Error('network'); return n === 'user' ? { id: async () => UID } : flakyDb; } }) });
  const flakyDb = flaky.db;
  await boot(flaky);
  expect(flaky.sync.state().status).toBe('offline');
  const before = calls;
  flaky.sync.retry(); flaky.sync.retry(); flaky.sync.retry();
  await settle();
  expect(calls).toBe(before); // too soon: rate limited
  fail = false; await ck.advance(6000);
  flaky.sync.retry(); await settle(); await settle();
  expect(flaky.sync.state().status).toBe('on');
});

test('S4: a hanging use() ends as "offline" after ~10 s, never an error', async () => {
  const b = backend(); const ck = clock();
  const a = device(b, ck, { claude: () => ({ use: () => new Promise(() => {}) }) });
  a.sync.start();
  await settle();
  expect(a.sync.state().status).toBe('starting');
  await ck.advance(10_001);
  expect(a.sync.state().status).toBe('offline');
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 6 });
  expect(a.sync.load('setup').level).toBe(6);
});

test('S4: writes that fail -> offline, the data stays local and dirty; the next change catches up', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  a.sw.failSet = { code: 'resource_exhausted', message: 'slow down' };
  a.sync.save('puzzles.v1', prog({ rating: 777, attempts: [att('z', 1)] }));
  await ck.advance(1100);
  expect(a.sync.state()).toMatchObject({ status: 'offline', pending: ['puzzles.v1'] });
  expect(statusText(a.sync.state())).toBe('Sync: offline, changes saved on this device');
  expect(a.sync.load('puzzles.v1').rating).toBe(777);
  await ck.advance(30000); // no timer loop: still exactly the one failed attempt
  expect(a.sync.state().status).toBe('offline');
  a.sw.failSet = null;
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 2 }); // any next change retries everything pending
  await ck.advance(1100);
  expect(a.sync.state()).toMatchObject({ status: 'on', pending: [] });
  expect(b.doc('puzzles.v1').value.rating).toBe(777);
});

test('S4: "unavailable" (transient) is retried once after a short delay', async () => {
  const b = backend(); const ck = clock();
  let n = 0;
  // a fresh device whose db fails the first set with a transient `unavailable`
  const c = device(b, ck); const dbc = c.db; const baseCol = dbc.collection;
  dbc.collection = (p) => { const col = baseCol(p); const d = col.doc; col.doc = (id) => { const r = d(id); const s = r.set; r.set = async (x) => { n += 1; if (n === 1) throw { code: 'unavailable', message: 't' }; return s(x); }; return r; }; return col; };
  await boot(c);
  c.sync.save('setup', { opponent: 'bot', color: 'w', level: 8 });
  await ck.advance(1000); await ck.advance(1000);
  expect(c.sync.state().status).toBe('on');
  expect(b.doc('setup').value.level).toBe(8);
});

test('S4: invalid_argument is not retried (retrying cannot succeed) and does not take the sync offline', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  a.sw.failSet = { code: 'invalid_argument', message: 'bad' };
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 8 });
  await ck.advance(1100);
  expect(a.sync.state()).toMatchObject({ status: 'on', rejected: ['setup'], pending: [] });
  a.sw.failSet = null;
  await ck.advance(20000);
  expect(b.sets).toHaveLength(0);
});

test('S4: a dead subscription (error callback) -> offline; retry() subscribes again and reconciles', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  b.subs.forEach((s) => s.err({ code: 'unavailable', message: 'host stopped' }));
  b.subs.clear();
  expect(a.sync.state()).toMatchObject({ status: 'offline', ready: false });
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 9 });
  await ck.advance(1500);
  expect(b.sets).toHaveLength(0); // nothing sent while not subscribed
  await ck.advance(5000);
  a.sync.retry(); await settle(); await settle();
  expect(a.sync.state()).toMatchObject({ status: 'on', ready: true });
  await ck.advance(100);
  expect(b.doc('setup').value.level).toBe(9);
  // revoked is final for this page load
  b.subs.forEach((s) => s.err({ code: 'revoked', message: 'gone' }));
  expect(a.sync.state().status).toBe('unavailable');
});

test('S4: status texts', () => {
  const at = new Date(2026, 11, 3, 9, 5).getTime();
  expect(statusText({ status: 'on', lastSynced: at, oversize: [] })).toBe('Sync: on — last synced 09:05');
  expect(statusText({ status: 'offline' })).toBe('Sync: offline, changes saved on this device');
  expect(statusText({ status: 'unavailable' })).toBe('Sync: not available here (on this device only)');
});

// ---------------------------------------------------------------- S3 / S5 / S6

test('S5: a new device adopts the remote progress; its own pristine defaults never beat it', async () => {
  const b = backend(); const ck = clock();
  const phone = device(b, ck);
  await boot(phone);
  phone.sync.save('puzzles.v1', prog({ rating: 1234, attempts: [att('q1', T0)] }));
  phone.sync.save('practice.v1', []);
  phone.sync.save('game', game(['e2e4', 'e7e5']));
  await ck.advance(1500);
  // the laptop opens: the app saves its default game right away (before the db answers), then the db answers
  ck.tick(60_000);
  const laptop = device(b, ck);
  laptop.sync.save('game', game([])); // pristine default
  laptop.sync.save('setup', { opponent: 'bot', color: 'w', level: 2 });
  const got = []; laptop.sync.onRemote('puzzles.v1', (v) => got.push(v)); laptop.sync.onRemote('game', (v) => got.push(v));
  await boot(laptop);
  expect(laptop.sync.load('puzzles.v1').rating).toBe(1234);
  expect(laptop.sync.load('game').moves).toEqual(['e2e4', 'e7e5']);
  expect(got).toHaveLength(2);
  expect(b.doc('game').value.moves).toEqual(['e2e4', 'e7e5']); // the remote game was not overwritten
});

test('S3: a remote game waits while the gate is closed; a newer local move wins; applied once idle', async () => {
  const b = backend(); const ck = clock();
  const a = device(b, ck); const c = device(b, ck);
  let idle = false;
  c.sync.setGate('game', () => idle);
  await boot(a); await boot(c);
  const applied = []; c.sync.onRemote('game', (v) => applied.push(v.moves.length));
  a.sync.save('game', game(['e2e4']));
  await ck.advance(1200);
  expect(c.sync.load('game')).toBeNull();
  expect(c.sync.state().deferred).toEqual(['game']);
  await ck.advance(3000);
  expect(applied).toEqual([]);
  idle = true;
  await ck.advance(1100); // the pending timer notices
  expect(applied).toEqual([1]);
  expect(c.sync.load('game').moves).toEqual(['e2e4']);
  // newer local wins over a deferred remote one
  idle = false;
  a.sync.save('game', game(['e2e4', 'e7e5']));
  await ck.advance(1200);
  expect(c.sync.state().deferred).toEqual(['game']);
  ck.tick(10);
  c.sync.save('game', game(['e2e4', 'c7c5'])); // local move made after the remote one
  idle = true;
  await ck.advance(3000); await ck.advance(3000);
  expect(applied).toEqual([1]); // the stale remote game was never applied
  expect(c.sync.load('game').moves).toEqual(['e2e4', 'c7c5']);
  expect(a.sync.load('game').moves).toEqual(['e2e4', 'c7c5']); // and the other device follows
});

test('S3: puzzles / settings are applied immediately (no gate)', async () => {
  const b = backend(); const ck = clock();
  const a = device(b, ck); const c = device(b, ck);
  await boot(a); await boot(c);
  const seen = []; c.sync.onRemote('puzzles.v1', (v) => seen.push(v.rating));
  a.sync.save('puzzles.v1', prog({ rating: 1010, attempts: [att('r', T0)] }));
  await ck.advance(1200);
  expect(seen).toEqual([1010]);
});

test('S6: malformed or hostile remote docs are ignored, and the local value survives', async () => {
  const b = backend(); const ck = clock();
  const st = memStorage({ setup: { opponent: 'bot', color: 'w', level: 3 }, game: game(['e2e4']), 'puzzles.v1': prog({ rating: 1500, attempts: [att('k', 1)] }) });
  const a = device(b, ck, { storage: st });
  b.put('setup', { v: 1, value: { opponent: 'evil<script>', color: 'x', level: 99 }, updatedAt: T0 + 1e6, device: 'x' });
  b.put('game', { v: 1, value: game(['e2e5']), updatedAt: T0 + 1e6, device: 'x' }); // illegal move
  b.put('puzzles.v1', { v: 1, value: 'not an object', updatedAt: T0 + 1e6, device: 'x' });
  b.put('practice.v1', { v: 1, value: { not: 'an array' }, updatedAt: T0 + 1e6, device: 'x' });
  b.put('coach.v1', { v: 1, value: { day: 'today', calls: -3 }, updatedAt: T0 + 1e6, device: 'x' });
  b.put('analysis.v1', 'garbage');
  b.put('coach.settings.v1', null);
  const events = []; for (const k of SYNCED_KEYS) a.sync.onRemote(k, () => events.push(k));
  await boot(a);
  expect(events).toEqual([]);
  expect(a.sync.load('setup')).toEqual({ opponent: 'bot', color: 'w', level: 3 });
  expect(a.sync.load('game').moves).toEqual(['e2e4']);
  expect(a.sync.load('puzzles.v1').rating).toBe(1500);
  expect(a.sync.state().status).toBe('on');
});

test('S6: remote values are cleaned by the same sanitisers (junk entries dropped, bad FEN practice removed)', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  b.put('puzzles.v1', { v: 1, updatedAt: T0, device: 'x', value: { rating: 1111, rd: 99999, attempts: [att('good', 5), { id: '<img onerror>', result: 'solved', delta: 1, t: 1 }, 'junk'], seen: ['ok', { x: 1 }] } });
  b.put('practice.v1', { v: 1, updatedAt: T0, device: 'x', value: [{ id: 'p1', startFen: 'not a fen', level: 2, color: 'w', moves: [] }] });
  await boot(a);
  const p = a.sync.load('puzzles.v1');
  expect(p.attempts.map((x) => x.id)).toEqual(['good']);
  expect(p.rd).toBeLessThanOrEqual(350);
  expect(p.seen).toEqual(['ok']);
  expect(a.sync.load('practice.v1')).toEqual([]);
});

test('S6: a doc written by a newer app (v > 1) is never overwritten', async () => {
  const b = backend(); const ck = clock();
  const a = device(b, ck, { storage: memStorage({ setup: { opponent: 'bot', color: 'w', level: 3 } }) });
  b.put('setup', { v: 2, value: { shape: 'new' }, updatedAt: T0 + 5, device: 'x' });
  await boot(a); await ck.advance(2000);
  expect(b.sets).toHaveLength(0);
  expect(b.doc('setup').v).toBe(2);
});

test('remote deletion of a doc is ignored; remove() stays local', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 5 });
  await ck.advance(1200);
  b.docs.delete('sync_setup'); b.emit(); await ck.advance(100);
  expect(a.sync.load('setup').level).toBe(5);
  a.sync.remove('setup');
  expect(a.sync.load('setup')).toBeNull();
});

// ---------------------------------------------------------------- regressions from QA
test('canon follows JSON semantics: undefined object values are omitted, undefined in arrays is null', () => {
  expect(canon({ a: 1, practice: undefined })).toBe(canon({ a: 1 }));
  expect(canon({ a: 1, f() {} })).toBe(canon({ a: 1 }));
  expect(canon([undefined, 1])).toBe('[null,1]');
  expect(canon({ b: { x: undefined, y: [undefined] } })).toBe(canon(JSON.parse(JSON.stringify({ b: { x: undefined, y: [undefined] } }))));
});

test('an unchanged re-save (value with an undefined member) never bumps updatedAt or marks dirty', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  await boot(a);
  const g = game(['e2e4'], { practice: undefined, coach: { log: [] } });
  a.sync.save('game', g);
  await ck.advance(1000);
  await a.sync.flush();
  const ts = b.doc('game').updatedAt;
  const sets = b.sets.length;
  ck.tick(5000);
  a.sync.save('game', { ...g });
  expect(a.sync.state().pending).toEqual([]);
  await ck.advance(3000);
  await a.sync.flush();
  expect(b.sets).toHaveLength(sets);
  expect(JSON.parse(a.storage.raw.get('sync.meta.v1')).keys.game.ts).toBe(ts);
});

test('a device holding a STALE game does not overwrite the other device\'s newer game after re-saving it (QA: boot re-save)', async () => {
  const b = backend(); const ck = clock();
  const A = device(b, ck); const B = device(b, ck);
  await boot(A); await boot(B);
  A.sync.save('game', game(['e2e4'], { practice: undefined }));
  await ck.advance(1000); await A.sync.flush();
  await B.sync.flush(); await ck.advance(100);
  expect(B.sync.load('game').moves).toEqual(['e2e4']);
  // B goes away (its page is closed: a copy of its storage is all that is left); A plays on
  const bStore = memStorage();
  for (const [k, v] of B.storage.raw) bStore.raw.set(k, v);
  b.subs.delete([...b.subs][1]); // B's old page is gone: it no longer follows the db
  ck.tick(60_000);
  A.sync.save('game', game(['e2e4', 'e7e5', 'g1f3'], { practice: undefined }));
  await ck.advance(1000); await A.sync.flush();
  // B reopens: a new sync instance on B's storage; the app re-saves the same (stale) game, as saveGame() does at boot
  ck.tick(60_000);
  const B2 = device(b, ck, { storage: bStore });
  B2.sync.save('game', game(['e2e4'], { practice: undefined }));
  await boot(B2);
  await ck.advance(2000); await B2.sync.flush();
  expect(B2.sync.load('game').moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
  expect(b.doc('game').value.moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
  expect(b.doc('game').device).toBe(A.sync.state().device);
});

test('a deferred remote game survives a no-change re-save and is applied when the gate opens (not dropped)', async () => {
  const b = backend(); const ck = clock();
  const A = device(b, ck); const B = device(b, ck);
  await boot(A); await boot(B);
  let open = false;
  B.sync.setGate('game', () => open);
  B.sync.save('game', game(['e2e4'], { practice: undefined }));
  await ck.advance(1000); await B.sync.flush();
  A.sync.save('game', game(['e2e4', 'e7e5'])); // A is later
  ck.tick(5000);
  A.sync.save('game', game(['e2e4', 'e7e5']));
  await ck.advance(1000); await A.sync.flush(); await ck.advance(100);
  expect(B.sync.state().deferred).toContain('game');
  B.sync.save('game', game(['e2e4'], { practice: undefined })); // the app re-saves unchanged content while busy
  open = true;
  await ck.advance(2000);
  expect(B.sync.load('game').moves).toEqual(['e2e4', 'e7e5']);
});

test('a remote doc from a newer app version (v > 1) is never overwritten: the change stays local', async () => {
  const b = backend(); const ck = clock(); const a = device(b, ck);
  const future = { v: 2, value: { rating: 1, shape: 'new' }, updatedAt: T0 - 1000, device: 'newer-app' };
  b.put('setup', future);
  await boot(a);
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 4 });
  await ck.advance(1500);
  await a.sync.flush();
  expect(b.doc('setup')).toEqual(future);
  expect(b.sets.filter((s) => s.id === 'sync_setup')).toEqual([]);
  expect(a.sync.load('setup').level).toBe(4); // kept locally
  expect(a.sync.state().pending).not.toContain('setup');
  a.sync.save('setup', { opponent: 'bot', color: 'w', level: 5 });
  await ck.advance(1500); await a.sync.flush();
  expect(b.doc('setup')).toEqual(future);
});

test('save with keepStamp (side data only, e.g. a finished coach plan) neither bumps updatedAt nor uploads, so a newer remote game still applies', async () => {
  const b = backend(); const ck = clock();
  const A = device(b, ck); const B = device(b, ck);
  await boot(A); await boot(B);
  let open = false;
  B.sync.setGate('game', () => open);
  B.sync.save('game', game(['e2e4'], { coach: { log: [] } }));
  await ck.advance(1000); await B.sync.flush(); await A.sync.flush();
  ck.tick(60_000);
  A.sync.save('game', game(['e2e4', 'e7e5']));
  await ck.advance(1000); await A.sync.flush(); await ck.advance(100);
  expect(B.sync.state().deferred).toContain('game');
  const ts = JSON.parse(B.storage.raw.get('sync.meta.v1')).keys.game.ts;
  ck.tick(5000);
  B.sync.save('game', game(['e2e4'], { coach: { log: [{ ply: 1 }] } }), { keepStamp: true }); // the plan finished
  expect(JSON.parse(B.storage.raw.get('sync.meta.v1')).keys.game.ts).toBe(ts);
  expect(B.sync.state().pending).toEqual([]);
  open = true;
  await ck.advance(2000);
  expect(B.sync.load('game').moves).toEqual(['e2e4', 'e7e5']);
  expect(b.doc('game').value.moves).toEqual(['e2e4', 'e7e5']);
});

test('two devices move at the very same millisecond: the deferred loser still applies the tie-break winner and both converge', async () => {
  const b = backend(); const ck = clock();
  const A = device(b, ck); const B = device(b, ck);
  await boot(A); await boot(B);
  A.sync.save('game', game(['e2e4'])); // shared start
  await ck.advance(1000); await A.sync.flush(); await B.sync.flush(); await ck.advance(100);
  let open = false;
  A.sync.setGate('game', () => open); B.sync.setGate('game', () => open);
  ck.tick(5000); // both play now: identical updatedAt, different moves
  A.sync.save('game', game(['e2e4', 'e7e5']));
  B.sync.save('game', game(['e2e4', 'c7c5']));
  await ck.advance(3000);
  await A.sync.flush(); await B.sync.flush(); await ck.advance(1000);
  open = true;
  await ck.advance(5000);
  await A.sync.flush(); await B.sync.flush(); await ck.advance(5000);
  const ga = A.sync.load('game').moves; const gb = B.sync.load('game').moves;
  expect(ga).toEqual(gb);
  expect(b.doc('game').value.moves).toEqual(ga);
});
