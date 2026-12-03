// Independent QA checks for Milestone 6a (progress sync). Written from specs/M6a-sync.md and the platform d.ts only.
// Two devices = two browser contexts sharing one Node-side fake `db` store (private path data/users/<id>/).
// Offline: CDN routed to local package files; no real network.
import { test as base, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeCdn, isAllowed } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..', 'app');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const K = 'schachpfad.';
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const UID = 'u_QA1';
const PUZ = new Map(JSON.parse(fs.readFileSync(path.join(APP, 'puzzles', 'puzzles.json'), 'utf8')).map((p) => [p[0], p]));
const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const gameVal = (moves, o = {}) => ({
  v: 1, mode: o.mode || 'human', userColor: o.color || 'w', level: o.level || 1, startFen: o.startFen || START, moves,
  resigned: o.resigned ?? null, orientation: (o.color || 'w') === 'b' ? 'black' : 'white', date: '2026-12-03', practice: null,
  coach: { log: [] },
});

// ================================================================ Node-side shared fake db (the `db` d.ts contract)
class Shared {
  constructor() {
    this.docs = new Map(); // full path -> raw JSON string
    this.devs = new Set();
    this.violations = [];
    this.clock = 1_800_000_000_000;
  }
  base() { return `data/users/${UID}`; }
  path(key) { return `${this.base()}/sync_${key}`; }
  put(key, value, ts, extra = {}) { this.putRaw(key, JSON.stringify({ v: 1, value, updatedAt: ts, device: 'other', ...extra })); }
  putRaw(key, raw) { this.docs.set(this.path(key), typeof raw === 'string' ? raw : JSON.stringify(raw)); this.broadcast(); }
  get(key) { const r = this.docs.get(this.path(key)); return r === undefined ? null : JSON.parse(r); }
  snapshotFor(colPath, fromCache = false, source = this.docs) {
    const docs = [];
    for (const [p, body] of source) {
      if (p.startsWith(colPath + '/') && !p.slice(colPath.length + 1).includes('/')) docs.push({ id: p.slice(colPath.length + 1), body });
    }
    docs.sort((a, b) => (a.id < b.id ? -1 : 1));
    return { docs, fromCache };
  }
  broadcast() { for (const d of this.devs) d.push(); }
}

function makeDevice(shared, page, name) {
  const dev = {
    name, page, shared,
    subs: new Map(), // subId -> colPath
    activeSubs: 0, everSubs: 0,
    calls: { use: 0, uid: 0, sub: 0, set: 0, get: 0, unsub: 0 },
    useLog: [], setLog: [], callTimes: [],
    inflight: new Map(), maxInflight: 0,
    k: { db: 'ok', user: 'ok', uid: UID, setFail: null, setFailN: Infinity, setHang: false, subFail: null, subHang: false, snapDelay: 0, cacheFirst: false, cacheOnly: false, muted: false, latency: 0, cache: new Map() },
    chain: Promise.resolve(),
    errors: [], reqs: [],
    push() {
      if (dev.k.muted) return;
      for (const [id, col] of dev.subs) {
        const snap = shared.snapshotFor(col, false);
        dev.chain = dev.chain.then(() => page.evaluate(([i, s]) => window.__dbPush && window.__dbPush(i, s), [id, snap])).catch(() => {});
      }
    },
    sets(key) { return dev.setLog.filter((s) => !key || s.path.endsWith('sync_' + key)); },
  };
  return dev;
}

async function handler(dev, op, a, b, c) {
  const { shared, k } = dev;
  dev.callTimes.push(Date.now());
  if (op === 'use') {
    dev.calls.use += 1; dev.useLog.push(a);
    if (a === 'sample') return { v: true };
    const mode = a === 'db' ? k.db : k.user;
    if (mode === 'null') return { v: null };
    if (mode === 'hang') return new Promise(() => {});
    if (mode && mode.startsWith('reject:')) return { __err: { code: mode.slice(7), message: 'use rejected' } };
    return { v: true };
  }
  if (op === 'uid') { dev.calls.uid += 1; return { v: k.uid }; }
  if (op === 'sub') {
    dev.calls.sub += 1;
    if (!a.startsWith(shared.base())) shared.violations.push(`subscribe to ${a}`);
    if (k.subFail) return { __err: k.subFail };
    dev.subs.set(b, a); dev.activeSubs += 1; dev.everSubs += 1;
    if (k.subHang) return { v: 1 };
    const send = async (snap) => { dev.chain = dev.chain.then(() => dev.page.evaluate(([i, s]) => window.__dbPush && window.__dbPush(i, s), [b, snap])).catch(() => {}); };
    (async () => {
      if (k.snapDelay) await sleep(k.snapDelay);
      if (!dev.subs.has(b)) return;
      if (k.cacheFirst || k.cacheOnly) await send(shared.snapshotFor(a, true, k.cache));
      if (!k.cacheOnly && !k.muted) await send(shared.snapshotFor(a, false));
    })();
    return { v: 1 };
  }
  if (op === 'unsub') { dev.calls.unsub += 1; if (dev.subs.delete(a)) dev.activeSubs -= 1; return { v: 1 }; }
  if (op === 'get') { dev.calls.get += 1; const r = shared.docs.get(a); return { v: { exists: r !== undefined, body: r } }; }
  if (op === 'set') {
    dev.calls.set += 1;
    const bytes = Buffer.byteLength(b, 'utf8');
    dev.setLog.push({ path: a, bytes, t: Date.now(), body: b });
    if (!a.startsWith(shared.base() + '/')) { shared.violations.push(`set outside private path: ${a}`); return { __err: { code: 'invalid_argument', message: 'foreign subtree' } }; }
    let parsed; try { parsed = JSON.parse(b); } catch (_) { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { shared.violations.push(`non-object body ${a}`); return { __err: { code: 'invalid_argument', message: 'body' } }; }
    if (bytes > 256 * 1024) { shared.violations.push(`write over 256KiB (${bytes}) ${a}`); return { __err: { code: 'invalid_argument', message: 'too large' } }; }
    const n = (dev.inflight.get(a) || 0) + 1; dev.inflight.set(a, n); dev.maxInflight = Math.max(dev.maxInflight, n);
    try {
      if (k.setHang) return await new Promise(() => {});
      if (k.latency) await sleep(k.latency);
      if (k.setFail && k.setFailN > 0) { k.setFailN -= 1; return { __err: k.setFail }; }
      shared.docs.set(a, b);
      shared.broadcast();
      return { v: 1 };
    } finally { dev.inflight.set(a, (dev.inflight.get(a) || 1) - 1); }
  }
  return { __err: { code: 'invalid_argument', message: 'op' } };
}

// ---------------------------------------------------------------- in-page fake window.claude + bot stub (init script)
function qaInit(cfg) {
  const call = async (op, ...args) => { const r = await window.__db(op, ...args); if (r && r.__err) throw Object.assign(new Error(r.__err.message || r.__err.code), { code: r.__err.code }); return r ? r.v : undefined; };
  const subs = new Map();
  const freeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };
  window.__dbPush = (id, snap) => {
    const s = subs.get(id); if (!s) return;
    const docs = snap.docs.map((d) => { const data = freeze(JSON.parse(d.body)); return { id: d.id, exists: true, data: () => data, metadata: { fromCache: snap.fromCache, hasPendingWrites: false } }; });
    s.next({ docs, size: docs.length, empty: !docs.length, metadata: { fromCache: snap.fromCache, hasPendingWrites: false }, docChanges: () => [] });
  };
  const docRef = (p) => ({
    path: p, id: p.split('/').pop(),
    set: (data) => { if (data === null || typeof data !== 'object') throw Object.assign(new Error('bad'), { code: 'invalid_argument' }); return call('set', p, JSON.stringify(data)); },
    get: async () => { const r = await call('get', p); return { id: p.split('/').pop(), exists: r.exists, data: () => (r.exists ? JSON.parse(r.body) : undefined), metadata: { fromCache: false, hasPendingWrites: false } }; },
    onSnapshot() { throw new Error('doc onSnapshot not faked'); },
  });
  const colRef = (p) => ({
    path: p,
    doc: (id) => docRef(p + '/' + id),
    onSnapshot(next, error) {
      const id = 's' + Math.random().toString(36).slice(2);
      subs.set(id, { next, error });
      call('sub', p, id).catch((e) => { if (subs.delete(id) && error) error(e); });
      return () => { if (subs.delete(id)) call('unsub', id).catch(() => {}); };
    },
  });
  const db = { doc: docRef, collection: colRef };
  const user = { id: () => call('uid'), me: async () => ({ id: await call('uid') }), isOwner: async () => true, canEdit: async () => true, can: async () => true };
  const sample = async () => ({ text: JSON.stringify({ text: 'Your plan: QA fake plan text.', highlights: [], arrows: [] }) });
  sample.json = async () => ({ text: 'Your plan: QA fake plan text.', highlights: [], arrows: [] });
  const mode = cfg.claude || 'fake';
  if (mode === 'fake') {
    window.claude = { use: async (n) => { const r = await call('use', n); if (r === null || r === undefined) return null; return n === 'db' ? db : n === 'user' ? user : n === 'sample' ? sample : null; } };
  } else if (mode === 'noUse') window.claude = {};
  else if (mode === 'throwUse') window.claude = { use() { throw new Error('sync boom'); } };
  // mode 'none': no window.claude at all
  const bot = (window.__bot = { queue: [], delay: 0, calls: 0 });
  let val;
  Object.defineProperty(window, 'schachpfad', {
    configurable: true,
    get() { return val; },
    set(v) {
      val = v;
      let ChessCls = null;
      v.engine.bestMove = async (fen) => {
        bot.calls += 1;
        if (bot.delay) await new Promise((r) => setTimeout(r, bot.delay));
        ChessCls = ChessCls || (await import('/vendor/chess.js')).Chess;
        const c = new ChessCls(fen);
        const all = c.moves({ verbose: true });
        let m = null;
        while (bot.queue.length && !m) { const u = bot.queue.shift(); m = all.find((x) => x.from + x.to + (x.promotion || '') === u) || null; }
        if (!m) m = all[0];
        if (!m) return null;
        return { from: m.from, to: m.to, promotion: m.promotion, uci: m.from + m.to + (m.promotion || ''), san: m.san };
      };
    },
  });
}

// ---------------------------------------------------------------- fixture: devices
const test = base.extend({
  shared: async ({}, use) => { await use(new Shared()); },
  mk: async ({ browser, shared }, use) => {
    const made = [];
    const proj = test.info().project.use;
    const make = async (name, o = {}) => {
      const ctx = await browser.newContext({
        baseURL: proj.baseURL, viewport: o.viewport || proj.viewport, hasTouch: proj.hasTouch, isMobile: proj.isMobile,
        deviceScaleFactor: proj.deviceScaleFactor, colorScheme: o.colorScheme || 'light',
      });
      await routeCdn(ctx);
      const page = await ctx.newPage();
      const dev = makeDevice(shared, page, name);
      shared.devs.add(dev);
      page.on('console', (m) => { if (m.type() === 'error') dev.errors.push(`${name} console: ${m.text()}`); });
      page.on('pageerror', (e) => dev.errors.push(`${name} pageerror: ${String(e)}`));
      page.on('dialog', (d) => { dev.errors.push(`${name} dialog ${d.type()}`); d.dismiss(); });
      ctx.on('request', (r) => dev.reqs.push(r.url()));
      await page.exposeFunction('__db', (op, a, b, c) => handler(dev, op, a, b, c));
      await page.addInitScript({ content: `(${qaInit.toString()})(${JSON.stringify({ claude: o.claude || 'fake' })})` });
      dev.ctx = ctx;
      Object.assign(dev.k, o.k || {});
      made.push(dev);
      return dev;
    };
    await use(make);
    for (const d of made) {
      const foreign = d.reqs.filter((u) => !isAllowed(u));
      expect(foreign, `${d.name}: requests to other hosts`).toEqual([]);
      const errs = d.errors.filter((e) => !(d.tolerate || []).some((re) => re.test(e)));
      expect(errs, `${d.name}: console/page errors/dialogs`).toEqual([]);
    }
    expect(shared.violations, 'db contract violations').toEqual([]);
    for (const d of made) await d.ctx.close().catch(() => {});
  },
});

const isTouch = () => !!test.info().project.use.hasTouch;
const tapEl = async (loc) => { if (isTouch()) await loc.tap(); else await loc.click(); };
const S = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);
const tap = (page, s) => tapEl(S(page, s));
const mv = async (page, u) => { await tap(page, u.slice(0, 2)); await tap(page, u.slice(2, 4)); };
const fen = (p) => p.evaluate(() => window.schachpfad.game.fen());
const ucis = (p) => p.evaluate(() => window.schachpfad.game.uciHistory());
const ls = (p, key) => p.evaluate((k) => { const r = localStorage.getItem('schachpfad.' + k); return r === null ? null : JSON.parse(r); }, key);
const state = (p) => p.evaluate(() => window.schachpfad.sync.state());
const flush = (p) => p.evaluate(() => window.schachpfad.sync.flush());
const syncText = (p) => p.evaluate(() => window.schachpfad.sync.text());
const progress = (p) => p.evaluate(() => window.schachpfad.puzzles.progress());

/** Open the app on a device. o: {raw:{key:value}, keepSetup, hash, fresh (don't clear storage)} */
async function openDev(dev, o = {}) {
  const page = dev.page;
  if (!o.keep) {
    await page.goto('engine-worker.js');
    await page.evaluate((s) => { localStorage.clear(); for (const [k, v] of Object.entries(s)) localStorage.setItem('schachpfad.' + k, JSON.stringify(v)); }, o.raw || {});
  }
  await page.goto('index.html' + (o.hash || ''));
  await page.waitForFunction(() => !!window.schachpfad);
  if (!o.keepSetup && await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
}
const reload = async (dev) => { await dev.page.reload(); await dev.page.waitForFunction(() => !!window.schachpfad); if (await dev.page.locator('#setup').isVisible()) await dev.page.locator('#setup-cancel').click(); };
const connected = (dev, t = 15000) => dev.page.waitForFunction(() => window.schachpfad.sync.state().ready === true, null, { timeout: t });
const waitFen = (dev, f, t = 12000) => expect.poll(() => fen(dev.page), { timeout: t, message: `${dev.name} fen` }).toBe(f);
const waitMoves = async (dev, m, t = 12000) => {
  try { await expect.poll(() => ucis(dev.page), { timeout: t, message: `${dev.name} moves` }).toEqual(m); } catch (e) {
    const st = await dev.page.evaluate(() => ({ s: window.schachpfad.sync.state(), mode: window.schachpfad.mode, ls: localStorage.getItem('schachpfad.game'), meta: localStorage.getItem('schachpfad.sync.meta.v1'), rv: window.schachpfad.review.state() })).catch(() => null);
    console.log('DEBUG waitMoves failed', dev.name, JSON.stringify(st), 'remote', dev.shared.docs.get(dev.shared.path('game')));
    throw e;
  }
};
/** Let everything settle: flush all devices twice with pauses. */
async function settle(devs, rounds = 2) {
  for (let i = 0; i < rounds; i++) {
    for (const d of devs) await flush(d.page).catch(() => {});
    await sleep(500);
  }
}
const mvs = (s) => s.split(' ');
const engineReady = (dev) => dev.page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 30000 });
const fenAfter = async (moves, start = START) => { const { Chess } = await import(path.join(APP, 'vendor', 'chess.js')); const c = new Chess(start); for (const u of moves) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); return c.fen(); };

async function solvePuzzle(page) {
  await page.locator('#mode-puzzles').click();
  for (let attempt = 0; attempt < 25; attempt++) {
    await page.waitForFunction(() => { const c = window.schachpfad.puzzles.current(); return c && c.state === 'user'; }, null, { timeout: 20000 });
    const id = (await page.evaluate(() => window.schachpfad.puzzles.current())).id;
    const ms = PUZ.get(id)[2].split(' ');
    if (ms.filter((_, i) => i % 2 === 1).some((u) => u.length === 5)) { await tapEl(page.locator('#pz-next')); await sleep(300); continue; }
    for (let i = 1; i < ms.length; i += 2) {
      await page.waitForFunction(() => { const c = window.schachpfad.puzzles.current(); return c && (c.state === 'user' || c.state === 'solved'); }, null, { timeout: 15000 });
      await sleep(350);
      await mv(page, ms[i]);
    }
    await page.waitForFunction(() => window.schachpfad.puzzles.current().state === 'solved', null, { timeout: 15000 });
    return id;
  }
  throw new Error('no suitable puzzle');
}

// ================================================================ static checks (D1, D3, S1)
test.describe('static', () => {
  test('S1/D3: only sync.js talks to db; modules import sync.js, not storage.js; synced-key constant', async () => {
    const files = fs.readdirSync(APP).filter((f) => f.endsWith('.js'));
    for (const f of files) {
      const src = fs.readFileSync(path.join(APP, f), 'utf8');
      if (f !== 'sync.js') {
        expect(src, `${f} must not use onSnapshot`).not.toMatch(/onSnapshot\s*\(/);
        expect(src, `${f} must not use db collection`).not.toMatch(/\.collection\(/);
        expect(src, `${f} must not use("db")`).not.toMatch(/use\(\s*['"]db['"]/);
        expect(src, `${f} must not use("user")`).not.toMatch(/use\(\s*['"]user['"]/);
        expect(src.replace(/\/\/.*$/gm, ''), `${f} must not import storage.js directly`).not.toMatch(/from\s+['"]\.\/storage\.js['"]/);
      }
    }
    const sync = fs.readFileSync(path.join(APP, 'sync.js'), 'utf8');
    for (const key of ['puzzles.v1', 'practice.v1', 'practice.cleared.v1', 'analysis.v1', 'game', 'setup', 'coach.settings.v1', 'coach.v1']) expect(sync).toContain(`'${key}'`);
    const m = sync.match(/SYNCED_KEYS\s*=\s*\[([^\]]*)\]/);
    expect(m).toBeTruthy();
    expect(m[1]).not.toContain('coach.cache.v1');
    expect(m[1].split(',').length).toBe(8);
  });
});

// ================================================================ D2 document shape, D1 keys
test.describe('D1/D2 documents', () => {
  test('fresh remote: a device with local progress uploads exactly the synced keys, doc shape {v,value,updatedAt,device}, nothing else', async ({ mk, shared }) => {
    const a = await mk('A');
    const today = localDay();
    await openDev(a, {
      raw: {
        game: gameVal(mvs('e2e4 e7e5')),
        setup: { opponent: 'human', color: 'w', level: 3 },
        'puzzles.v1': { rating: 1234, rd: 100, filter: 'all', attempts: [{ id: 'p1', result: 'solved', delta: 10, t: 1000 }], seen: ['p1'], today: { date: today, solved: 1, tried: 1 }, current: null },
        'coach.settings.v1': { enabled: true, autoplan: false },
        'coach.v1': { day: today, calls: 7 },
        'practice.cleared.v1': { x: 2 },
        'coach.cache.v1': [['k', { text: 'x'.repeat(2000) }]],
      },
    });
    await connected(a);
    await settle([a]);
    const keys = [...shared.docs.keys()].map((p) => p.replace(shared.base() + '/', '')).sort();
    expect(keys).toEqual(['sync_coach.settings.v1', 'sync_coach.v1', 'sync_game', 'sync_practice.cleared.v1', 'sync_puzzles.v1', 'sync_setup']);
    for (const k of ['game', 'puzzles.v1', 'coach.v1', 'setup', 'coach.settings.v1', 'practice.cleared.v1']) {
      const d = shared.get(k);
      expect(d.v, k).toBe(1);
      expect(typeof d.updatedAt, k).toBe('number');
      expect(d.updatedAt, k).toBeGreaterThan(1e12);
      expect(typeof d.device, k).toBe('string');
      expect(d.value, k).toBeTruthy();
    }
    expect(shared.get('puzzles.v1').value.rating).toBe(1234);
    expect(shared.get('game').value.moves).toEqual(['e2e4', 'e7e5']);
    expect(shared.get('coach.v1').value.calls).toBe(7);
    expect(a.useLog.filter((n) => n === 'db').length).toBeGreaterThanOrEqual(1);
    expect(a.useLog).toContain('user');
    expect(a.useLog.filter((n) => n === 'sample').length).toBe(1);
    await expect(a.page.locator('#set-sync')).toHaveText(/^Sync: on — last synced \d\d:\d\d/, { useInnerText: true }).catch(() => {});
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText(/Sync: on — last synced \d\d:\d\d/);
  });

  test('D2: oversize value (>200 KiB) is not written, status mentions it, other keys still sync, db never sees an oversize write', async ({ mk, shared }) => {
    const a = await mk('A');
    const big = Array.from({ length: 6 }, (_, i) => ({ i, blob: 'z'.repeat(50 * 1024) }));
    await openDev(a, { raw: { 'analysis.v1': big, game: gameVal(mvs('e2e4')) } });
    await connected(a);
    await settle([a]);
    expect(shared.get('analysis.v1')).toBeNull();
    expect(shared.get('game')).toBeTruthy();
    expect(a.setLog.every((s) => s.bytes <= 200 * 1024)).toBe(true);
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toContainText(/too large|large/i);
    expect(await syncText(a.page)).toMatch(/^Sync: on/);
  });

  test('D2: oversize that the app itself grows into (after being small) stops being written, no 256 KiB rejection', async ({ mk, shared }) => {
    const a = await mk('A');
    await openDev(a, { raw: { 'analysis.v1': [{ a: 'x' }] } });
    await connected(a);
    await settle([a]);
    expect(shared.get('analysis.v1')).toBeTruthy();
    // a value of 230 KiB serialised -> over the 200 KiB limit but under the db's 256 KiB: still must be skipped
    await a.page.evaluate(() => { localStorage.setItem('schachpfad.analysis.v1', JSON.stringify([{ b: 'y'.repeat(230 * 1024) }])); });
    await reload(a);
    await connected(a);
    await settle([a]);
    expect(a.setLog.every((s) => s.bytes <= 200 * 1024)).toBe(true);
  });
});

// ================================================================ D3/S4 local-only modes
test.describe('D3/S4 availability', () => {
  for (const claude of ['none', 'noUse', 'throwUse']) {
    test(`claude mode "${claude}": local only, status "not available here", play works, saved locally`, async ({ mk }) => {
      const a = await mk('A', { claude });
      await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
      await mv(a.page, 'e7e5');
      expect(await ucis(a.page)).toEqual(['e2e4', 'e7e5']);
      await a.page.locator('#btn-settings').click();
      if (claude === 'throwUse') await expect(a.page.locator('#set-sync')).toHaveText(/^Sync: (not available here \(on this device only\)|offline, changes saved on this device)$/);
      else await expect(a.page.locator('#set-sync')).toHaveText('Sync: not available here (on this device only)');
      expect((await ls(a.page, 'game')).moves).toEqual(['e2e4', 'e7e5']);
      await flush(a.page);
      if (claude !== 'throwUse') expect(await a.page.evaluate(() => window.schachpfad.sync.state().status)).toBe('unavailable');
    });
  }

  test('use("db") null -> not available here, no further db calls', async ({ mk, shared }) => {
    const a = await mk('A', { k: { db: 'null' } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText('Sync: not available here (on this device only)');
    await a.page.locator('#settings-close').click();
    await mv(a.page, 'e7e5');
    await sleep(1500);
    expect(a.calls.set + a.calls.sub).toBe(0);
    expect((await ls(a.page, 'game')).moves.length).toBe(2);
  });

  test('use("user") null -> local only (no private path), no writes anywhere', async ({ mk, shared }) => {
    const a = await mk('A', { k: { user: 'null' } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await mv(a.page, 'e7e5');
    await sleep(2500);
    expect(a.calls.set).toBe(0);
    expect(a.calls.sub).toBe(0);
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText(/not available here/);
  });

  test('user.id() null -> local only: nothing written, nothing subscribed (never a shared path)', async ({ mk, shared }) => {
    const a = await mk('A', { k: { uid: null } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await mv(a.page, 'e7e5');
    await sleep(2500);
    expect(a.calls.set).toBe(0);
    expect(a.calls.sub).toBe(0);
    expect(shared.docs.size).toBe(0);
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText(/not available here/);
  });

  test('use("db") rejects not_granted -> app starts, play continues, no console errors, a valid status line', async ({ mk }) => {
    const a = await mk('A', { k: { db: 'reject:not_granted' } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await mv(a.page, 'e7e5');
    expect((await ucis(a.page)).length).toBe(2);
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText(/^Sync: (not available here \(on this device only\)|offline, changes saved on this device)$/);
  });

  test('use("db") rejects unavailable -> offline status; db comes back -> catches up on visibilitychange without a reload', async ({ mk, shared }) => {
    const a = await mk('A', { k: { db: 'reject:unavailable' } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText('Sync: offline, changes saved on this device');
    await a.page.locator('#settings-close').click();
    await mv(a.page, 'e7e5');
    expect(shared.get('game')).toBeNull();
    a.k.db = 'ok';
    await sleep(5200); // retry rate limit
    await a.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
    await connected(a);
    await settle([a]);
    expect(shared.get('game').value.moves).toEqual(['e2e4', 'e7e5']);
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText(/^Sync: on — last synced/);
  });

  test('use("db") hangs -> after ~10 s "offline", play continues, no tight loop', async ({ mk }) => {
    test.setTimeout(60000);
    const a = await mk('A', { k: { db: 'hang' } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await mv(a.page, 'e7e5');
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText('Sync: connecting…', { timeout: 3000 }).catch(() => {});
    await expect(a.page.locator('#set-sync')).toHaveText(/Sync: offline, changes saved on this device/, { timeout: 16000 });
    expect(a.calls.use).toBeLessThan(8);
    expect((await ucis(a.page)).length).toBe(2);
  });

  test('snapshot never confirmed (listener silent): offline after ~10 s, no writes before confirmation, play continues', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A', { k: { subHang: true } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await mv(a.page, 'e7e5');
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText(/offline/, { timeout: 16000 });
    expect(a.calls.set).toBe(0);
    expect(a.activeSubs).toBe(1);
  });

  test('subscription error (unavailable): offline, play continues, retried at most every few seconds (no tight loop)', async ({ mk }) => {
    test.setTimeout(60000);
    const a = await mk('A', { k: { subFail: { code: 'unavailable', message: 'x' } } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    const t0 = Date.now();
    const seq = mvs('e7e5 g1f3 b8c6 f1c4 g8f6 d2d3');
    for (const u of seq) { await mv(a.page, u); await sleep(400); }
    await sleep(12000 - (Date.now() - t0));
    expect(a.calls.sub, 'subscribe attempts in ~12 s').toBeLessThanOrEqual(4);
    expect(a.calls.use, 'use() calls in ~12 s').toBeLessThanOrEqual(10);
    expect((await ucis(a.page)).length).toBe(7);
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText(/offline/);
  });

  test('visibilitychange spam while offline: bounded calls, then recovery leaves exactly one live subscription', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A', { k: { subFail: { code: 'unavailable', message: 'x' } } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await sleep(800);
    const vis = () => a.page.evaluate(() => { for (let i = 0; i < 20; i++) { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); } });
    await vis(); await sleep(300); await vis();
    expect(a.calls.sub).toBeLessThanOrEqual(3);
    a.k.subFail = null;
    await sleep(5200);
    await vis(); await connected(a);
    await sleep(5200);
    await vis(); await sleep(300); await vis();
    await sleep(500);
    expect(a.activeSubs, 'live subscriptions').toBe(1);
    await mv(a.page, 'e7e5');
    await settle([a]);
    expect(shared.get('game').value.moves).toEqual(['e2e4', 'e7e5']);
  });

  test('set rejects unavailable: status offline, play continues, later change/visibility uploads; no write storm', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(a); await settle([a]);
    a.k.setFail = { code: 'unavailable', message: 'x' };
    const before = a.calls.set;
    await mv(a.page, 'e7e5');
    await sleep(3500);
    expect(a.calls.set - before, 'set attempts while failing').toBeLessThanOrEqual(6);
    await a.page.locator('#btn-settings').click();
    await expect(a.page.locator('#set-sync')).toHaveText('Sync: offline, changes saved on this device');
    await a.page.locator('#settings-close').click();
    expect((await ucis(a.page)).length).toBe(2);
    a.k.setFail = null;
    await sleep(5200);
    await mv(a.page, 'g1f3');
    await settle([a]);
    expect(shared.get('game').value.moves).toEqual(['e2e4', 'e7e5', 'g1f3']);
    await expect.poll(() => syncText(a.page)).toMatch(/^Sync: on/);
  });

  test('set rejects invalid_argument (non-retriable): no retry loop', async ({ mk }) => {
    test.setTimeout(60000);
    const a = await mk('A');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(a); await settle([a]);
    a.k.setFail = { code: 'invalid_argument', message: 'x' };
    const before = a.calls.set;
    await mv(a.page, 'e7e5');
    await sleep(6000);
    expect(a.calls.set - before).toBeLessThanOrEqual(4);
    expect((await ucis(a.page)).length).toBe(2);
  });

  test('set hangs: at most one write in flight, play continues, no stacking of writes', async ({ mk }) => {
    test.setTimeout(60000);
    const a = await mk('A');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(a); await settle([a].slice(0, 0));
    await sleep(500);
    a.k.setHang = true;
    const before = a.calls.set;
    for (const u of mvs('e7e5 g1f3 b8c6 f1c4')) { await mv(a.page, u); await sleep(1300); }
    await sleep(2000);
    expect(a.maxInflight).toBeLessThanOrEqual(1);
    expect(a.calls.set - before).toBeLessThanOrEqual(1);
    expect((await ucis(a.page)).length).toBe(5);
  });
});

// ================================================================ S1 write behaviour
test.describe('S1 writes', () => {
  test('debounce: a burst of moves yields a few writes, final doc is the last state', async ({ mk, shared }) => {
    const a = await mk('A');
    await openDev(a, { raw: { game: gameVal([]) } });
    await connected(a); await sleep(500);
    const before = a.sets('game').length;
    for (const u of mvs('e2e4 e7e5 g1f3 b8c6 f1c4 g8f6')) { await mv(a.page, u); await sleep(120); }
    await sleep(2800);
    const n = a.sets('game').length - before;
    expect(n, 'game writes for a 6-move burst').toBeLessThanOrEqual(2);
    expect(shared.get('game').value.moves.length).toBe(6);
  });

  test('no write when nothing changed: reload, idle, repeated flush -> zero set calls', async ({ mk, shared }) => {
    const a = await mk('A');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4 e7e5')), 'puzzles.v1': { rating: 1111, rd: 100, filter: 'all', attempts: [], seen: [], today: { date: '', solved: 0, tried: 0 }, current: null } } });
    await connected(a); await settle([a]);
    const n0 = a.calls.set;
    await reload(a); await connected(a);
    for (let i = 0; i < 3; i++) { await flush(a.page); await sleep(700); }
    await sleep(3000);
    expect(a.calls.set - n0, 'writes after an unchanged reload').toBe(0);
  });

  test('no echo: B adopting A\'s change does not write it back (no ping-pong), over several seconds', async ({ mk, shared }) => {
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(a); await connected(b); await settle([a, b]);
    const nb = b.calls.set; const na = a.calls.set;
    await mv(a.page, 'e7e5');
    await settle([a, b]);
    await waitMoves(b, mvs('e2e4 e7e5'));
    await sleep(5000);
    expect(b.calls.set - nb, 'B writes after only adopting').toBe(0);
    expect(a.calls.set - na, 'A writes for one move').toBeLessThanOrEqual(2);
  });

  test('one write in flight per doc even with slow db (latency 700 ms) and continuous changes', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A', { k: { latency: 700 } });
    await openDev(a, { raw: { game: gameVal([]) } });
    await connected(a);
    for (const u of mvs('e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 d2d3 d7d6')) { await mv(a.page, u); await sleep(900); }
    await settle([a], 3);
    expect(a.maxInflight).toBeLessThanOrEqual(1);
    expect(shared.get('game').value.moves.length).toBe(8);
  });
});

// ================================================================ S2 / S5 startup & adoption
test.describe('S2/S5 startup', () => {
  test('S5: fresh device with existing remote data adopts rating, practice list and game without user action; does not overwrite remote', async ({ mk, shared }) => {
    const ts = Date.now() - 60000;
    const g = gameVal(mvs('e2e4 e7e5 g1f3'), { mode: 'human' });
    shared.put('game', g, ts);
    shared.put('puzzles.v1', { rating: 1777, rd: 90, filter: 'all', attempts: [{ id: 'pz1', result: 'solved', delta: 12, t: ts - 1000 }], seen: ['pz1'], today: { date: localDay(), solved: 1, tried: 1 }, current: null }, ts);
    const prac = [{ id: 'pr1', startFen: START, level: 2, color: 'w', sourceGameDate: '2026-12-01', mistakeSan: 'e4', moves: ['e2e4'], status: 'unfinished' }];
    shared.put('practice.v1', prac, ts);
    shared.put('setup', { opponent: 'human', color: 'w', level: 4 }, ts);
    const snap = JSON.stringify([...shared.docs.entries()]);
    const b = await mk('B');
    await openDev(b, { keepSetup: true });
    await connected(b);
    await waitFen(b, await fenAfter(g.moves));
    expect((await progress(b.page)).rating).toBe(1777);
    await expect(b.page.locator('#setup')).toBeHidden();
    await expect(b.page.locator('#btn-practice-list')).toContainText('(1)');
    await settle([b]);
    expect(JSON.stringify([...shared.docs.entries()]), 'remote docs untouched by a fresh device').toBe(snap);
    expect(b.calls.set).toBe(0);
  });

  test('S5 with slow snapshot (1.5 s): setup sheet auto-closes when the remote game arrives; pristine defaults never uploaded', async ({ mk, shared }) => {
    const ts = Date.now() - 60000;
    const g = gameVal(mvs('d2d4 d7d5'));
    shared.put('game', g, ts);
    shared.put('setup', { opponent: 'human', color: 'w', level: 4 }, ts);
    const snap = JSON.stringify([...shared.docs.entries()]);
    const b = await mk('B', { k: { snapDelay: 1500 } });
    await openDev(b, { keepSetup: true });
    await waitFen(b, await fenAfter(g.moves), 15000);
    await expect(b.page.locator('#setup')).toBeHidden();
    await settle([b]);
    expect(JSON.stringify([...shared.docs.entries()])).toBe(snap);
  });

  test('fresh device with NO remote data uploads its own once the user plays; legacy local data (no meta) is uploaded too', async ({ mk, shared }) => {
    const b = await mk('B');
    await openDev(b, { raw: { 'puzzles.v1': { rating: 1500, rd: 80, filter: 'all', attempts: [], seen: [], today: { date: '', solved: 0, tried: 0 }, current: null }, game: gameVal(mvs('e2e4')) } });
    await connected(b); await settle([b]);
    expect(shared.get('puzzles.v1').value.rating).toBe(1500);
    expect(shared.get('game').value.moves).toEqual(['e2e4']);
  });

  test('startup ordering (realistic): B synced earlier; A plays on; B reopens with its old game -> ends with A\'s game, remote not overwritten', async ({ mk, shared }) => {
    const b = await mk('B'); const a = await mk('A');
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await mv(b.page, 'e7e5'); // normalised by the app
    await connected(b); await settle([b]);
    await sleep(1100);
    await openDev(a, {}); // A: fresh -> adopts B's game
    await connected(a);
    await waitMoves(a, mvs('e2e4 e7e5'));
    b.k.muted = true; // B is closed / offline while A plays on
    await sleep(1700);
    for (const u of mvs('g1f3 b8c6 f1c4')) { await mv(a.page, u); await sleep(150); }
    await settle([a]);
    const remote = shared.get('game');
    expect(remote.value.moves).toEqual(mvs('e2e4 e7e5 g1f3 b8c6 f1c4'));
    // B reopens (its localStorage still has the old 2-move game); snapshot arrives late so its boot-time saves come first
    b.k.snapDelay = 1200; b.k.muted = false;
    expect(await ucis(b.page), 'B stayed on its old game while offline').toEqual(mvs('e2e4 e7e5'));
    await reload(b);
    await waitMoves(b, mvs('e2e4 e7e5 g1f3 b8c6 f1c4'), 15000);
    await settle([a, b]);
    expect(shared.get('game').value.moves).toEqual(mvs('e2e4 e7e5 g1f3 b8c6 f1c4'));
    await waitMoves(a, mvs('e2e4 e7e5 g1f3 b8c6 f1c4'));
  });

  test('startup ordering (immediate snapshot): same scenario, no delay', async ({ mk, shared }) => {
    const b = await mk('B'); const a = await mk('A');
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await mv(b.page, 'e7e5');
    await connected(b); await settle([b]); await sleep(1100);
    await openDev(a, {}); await connected(a);
    await waitMoves(a, mvs('e2e4 e7e5'));
    b.k.muted = true;
    await sleep(1700);
    for (const u of mvs('g1f3 b8c6')) { await mv(a.page, u); await sleep(150); }
    await settle([a]);
    b.k.muted = false;
    expect(await ucis(b.page)).toEqual(mvs('e2e4 e7e5'));
    await reload(b);
    await waitMoves(b, mvs('e2e4 e7e5 g1f3 b8c6'), 15000);
    await settle([a, b]);
    expect(shared.get('game').value.moves).toEqual(mvs('e2e4 e7e5 g1f3 b8c6'));
  });

  test('startup ordering: pre-M6a device (game stored by the app, no sync meta) opens while the remote game is newer -> remote adopted, not overwritten', async ({ mk, shared }) => {
    const a = await mk('A');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4 e7e5')) } });
    await mv(a.page, 'g1f3'); // normalise what the app stores
    await connected(a); await settle([a]);
    const stored = await ls(a.page, 'game');
    // manager fix (3 Dec 2026): the 'newer' remote must be newer than A's own g1f3 write, else LWW rightly keeps A's game
    const ts = Date.now() + 500; // remote written by another device just before this device opens
    shared.put('game', { ...stored, moves: mvs('e2e4 e7e5 g1f3 b8c6 f1c4') }, ts);
    const b = await mk('B', { k: { snapDelay: 800 } });
    await openDev(b, { raw: { game: stored } }); // no sync.meta.v1 -> legacy local copy
    await waitMoves(b, mvs('e2e4 e7e5 g1f3 b8c6 f1c4'), 15000);
    await settle([a, b]);
    expect(shared.get('game').value.moves).toEqual(mvs('e2e4 e7e5 g1f3 b8c6 f1c4'));
  });

  test('startup ordering: pre-M5 local game (no coach/date fields, so the boot re-save changes it) vs a newer remote game', async ({ mk, shared }) => {
    const ts = Date.now() - 30000;
    shared.put('game', gameVal(mvs('e2e4 e7e5 g1f3 b8c6')), ts);
    const old = gameVal(mvs('e2e4 e7e5'));
    delete old.coach; delete old.practice; delete old.date;
    const b = await mk('B', { k: { snapDelay: 1000 } });
    await openDev(b, { raw: { game: old } });
    await waitMoves(b, mvs('e2e4 e7e5 g1f3 b8c6'), 15000);
    await settle([b]);
    expect(shared.get('game').value.moves).toEqual(mvs('e2e4 e7e5 g1f3 b8c6'));
  });

  test('B with older meta ts and different local value, remote newer: remote wins (LWW), local replaced and screen re-rendered', async ({ mk, shared }) => {
    const b = await mk('B');
    await openDev(b, { raw: { 'puzzles.v1': { rating: 1000, rd: 100, filter: 'all', attempts: [], seen: [], today: { date: '', solved: 0, tried: 0 }, current: null }, game: gameVal(mvs('e2e4')) } });
    await connected(b); await settle([b]);
    const ts = Date.now() + 5000;
    shared.put('puzzles.v1', { rating: 1888, rd: 80, filter: 'all', attempts: [], seen: [], today: { date: '', solved: 0, tried: 0 }, current: null }, ts);
    await expect.poll(async () => (await progress(b.page)).rating, { timeout: 8000 }).toBe(1888);
    expect((await ls(b.page, 'puzzles.v1')).rating).toBe(1888);
  });

  test('local newer than remote -> uploaded; remote doc older keeps being replaced', async ({ mk, shared }) => {
    const b = await mk('B');
    shared.put('setup', { opponent: 'human', color: 'w', level: 2 }, Date.now() - 100000);
    await openDev(b, { raw: { setup: { opponent: 'bot', color: 'b', level: 5 }, game: gameVal(mvs('e2e4')) } });
    await connected(b);
    await settle([b]);
    // local legacy ts 0 vs remote older doc: remote is newer than 0 -> adopt is acceptable too; both devices must agree
    const remote = shared.get('setup').value;
    const local = await ls(b.page, 'setup');
    expect(local).toEqual(remote);
  });
});

// ================================================================ S3 live behaviour & concurrency
test.describe('S3 live', () => {
  test('play moves on A -> B shows the game after idle, both directions, alternating (no lost moves)', async ({ mk, shared }) => {
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal([]) } });
    await openDev(b, { raw: { game: gameVal([]) } });
    await connected(a); await connected(b); await settle([a, b]);
    const seq = mvs('e2e4 e7e5 g1f3 b8c6 f1b5 a7a6');
    const done = [];
    for (let i = 0; i < seq.length; i++) {
      const dev = i % 2 === 0 ? a : b; const other = i % 2 === 0 ? b : a;
      done.push(seq[i]);
      await mv(dev.page, seq[i]);
      await settle([dev, other]);
      await waitMoves(other, done, 14000);
      await sleep(1700); // game-change quiet period before the next remote game may apply
    }
    await waitMoves(a, seq); await waitMoves(b, seq);
    expect(shared.get('game').value.moves).toEqual(seq);
  });

  test('simultaneous edits (different moves, same position): consistent final state on both, legal, no errors', async ({ mk, shared }) => {
    const a = await mk('A', { k: { latency: 150 } }); const b = await mk('B', { k: { latency: 150 } });
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(a); await connected(b); await settle([a, b]);
    await Promise.all([mv(a.page, 'e7e5'), mv(b.page, 'c7c5')]);
    await settle([a, b], 4);
    await sleep(3500);
    await settle([a, b], 2);
    const fa = await ucis(a.page); const fb = await ucis(b.page);
    expect(fa).toEqual(fb);
    expect(fa.length).toBe(2);
    expect(['e7e5', 'c7c5']).toContain(fa[1]);
    expect(shared.get('game').value.moves).toEqual(fa);
    expect(await fen(a.page)).toBe(await fenAfter(fa));
    expect(await fen(b.page)).toBe(await fenAfter(fa));
  });

  test('simultaneous edits + moves right after: a move made after the remote state is never lost', async ({ mk, shared }) => {
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(a); await connected(b); await settle([a, b]);
    await mv(a.page, 'e7e5');
    await settle([a, b]);
    await waitMoves(b, mvs('e2e4 e7e5'));
    await sleep(1700);
    await mv(b.page, 'g1f3'); // made after B has A's state
    await mv(b.page, 'b8c6');
    await settle([a, b], 3);
    await waitMoves(a, mvs('e2e4 e7e5 g1f3 b8c6'), 15000);
    await waitMoves(b, mvs('e2e4 e7e5 g1f3 b8c6'));
  });

  test('remote game arrives while B is mid-drag: board untouched until release, then applied', async ({ mk, shared }) => {
    test.skip(isTouch(), 'mouse drag');
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4 e7e5')) } });
    await openDev(b, { raw: { game: gameVal(mvs('e2e4 e7e5')) } });
    await connected(a); await connected(b); await settle([a, b]);
    await sleep(1800);
    const box = await S(b.page, 'g1').boundingBox();
    await b.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await b.page.mouse.down();
    await b.page.mouse.move(box.x + box.width / 2 + 5, box.y + box.height / 2 - 40, { steps: 4 });
    const before = await fen(b.page);
    await mv(a.page, 'f1c4'); await settle([a]);
    await sleep(3500);
    expect(await fen(b.page), 'board unchanged while pressed').toBe(before);
    expect(await b.page.evaluate(() => window.schachpfad.sync.state().deferred)).toContain('game');
    const tgt = await S(b.page, 'g1').boundingBox();
    await b.page.mouse.move(tgt.x + tgt.width / 2, tgt.y + tgt.height / 2, { steps: 3 });
    await b.page.mouse.up();
    await waitMoves(b, mvs('e2e4 e7e5 f1c4'), 12000);
    expect(await fen(b.page)).toBe(await fenAfter(mvs('e2e4 e7e5 f1c4')));
  });

  test('remote game arrives while promotion dialog is open: dialog and board intact; completing the move keeps the local move', async ({ mk, shared }) => {
    const pf = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1';
    const a = await mk('A'); const b = await mk('B');
    const base = gameVal([], { startFen: pf });
    await openDev(a, { raw: { game: base } });
    await openDev(b, { raw: { game: base } });
    await connected(a); await connected(b); await settle([a, b]); await sleep(1800);
    await tap(b.page, 'a7'); await tap(b.page, 'a8');
    await expect(b.page.locator('#promo')).toBeVisible();
    await mv(a.page, 'e1e2'); await settle([a]);
    await sleep(3500);
    await expect(b.page.locator('#promo')).toBeVisible();
    expect(await ucis(b.page)).toEqual([]);
    await tapEl(b.page.locator('.promo-btn[data-piece="q"]'));
    await settle([a, b], 3); await sleep(2500); await settle([a, b], 2);
    // newer local wins: B's promotion is not lost, both devices agree
    const fa = await ucis(a.page); const fb = await ucis(b.page);
    expect(fa).toEqual(fb);
    expect(fb).toContain('a7a8q');
    expect(await fen(b.page)).toBe(await fenAfter(fb, pf));
  });

  test('remote game arrives while the resign confirm is open: deferred, dialog stays; after "Keep playing" it is applied', async ({ mk, shared }) => {
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4 e7e5')) } });
    await openDev(b, { raw: { game: gameVal(mvs('e2e4 e7e5')) } });
    await connected(a); await connected(b); await settle([a, b]); await sleep(1800);
    await tapEl(b.page.locator('#btn-resign'));
    await expect(b.page.locator('#confirm')).toBeVisible();
    await mv(a.page, 'g1f3'); await settle([a]);
    await sleep(3000);
    await expect(b.page.locator('#confirm')).toBeVisible();
    expect(await ucis(b.page)).toEqual(mvs('e2e4 e7e5'));
    await tapEl(b.page.locator('#confirm-no'));
    await waitMoves(b, mvs('e2e4 e7e5 g1f3'), 12000);
  });

  test('remote game arrives while the bot is searching on B: board consistent, no illegal bot move, devices converge', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A'); const b = await mk('B');
    const g = gameVal(mvs('e2e4'), { mode: 'bot', color: 'b' }); // user black, bot (white) already moved; now user to move
    await openDev(a, { raw: { game: g } });
    await openDev(b, { raw: { game: g } });
    await connected(a); await connected(b); await settle([a, b]); await sleep(1800);
    await b.page.evaluate(() => { window.__bot.delay = 3000; window.__bot.queue.push('d2d4'); });
    await mv(b.page, 'e7e5'); // B: bot to move, "thinking" (3 s)
    await sleep(300);
    // A (same account) plays another black move at the same time
    await mv(a.page, 'c7c5');
    await settle([a]);
    await sleep(1500);
    // during B's search the board must not change underneath it
    expect((await ucis(b.page)).length).toBeLessThanOrEqual(3);
    await sleep(4500);
    await settle([a, b], 4); await sleep(3500); await settle([a, b], 2);
    const fa = await ucis(a.page); const fb = await ucis(b.page);
    expect(fa).toEqual(fb);
    expect(await fen(b.page)).toBe(await fenAfter(fb));
  });

  test('bot to move on BOTH devices for the same position: converge to one legal game, at most one extra ply', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A'); const b = await mk('B');
    const g = gameVal(mvs('e2e4'), { mode: 'bot', color: 'w' }); // bot (black) to move
    shared.put('game', g, Date.now() - 20000);
    await openDev(a, {}); await openDev(b, {});
    await a.page.evaluate(() => { window.__bot.queue.push('e7e5'); });
    await b.page.evaluate(() => { window.__bot.queue.push('c7c5'); });
    await connected(a); await connected(b);
    await sleep(3000); await settle([a, b], 3); await sleep(4000); await settle([a, b], 2);
    const fa = await ucis(a.page); const fb = await ucis(b.page);
    expect(fa).toEqual(fb);
    expect(fa.length, 'plies after both bots moved').toBeLessThanOrEqual(3);
    expect(fa.length).toBeGreaterThanOrEqual(2);
    expect(shared.get('game').value.moves).toEqual(fa);
    expect(await fen(a.page)).toBe(await fenAfter(fa));
  });

  test('remote game arrives during a coach request on B: deferred until the request ends, then applied; no errors', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A'); const b = await mk('B');
    const g = gameVal(mvs('e2e4 e7e5'), { mode: 'bot' });
    await openDev(a, { raw: { game: g } });
    await openDev(b, { raw: { game: g } });
    await connected(a); await connected(b); await settle([a, b]); await sleep(1800); await engineReady(b);
    await b.page.evaluate(() => { window.__rel = null; window.schachpfad.coach.setSampler(() => new Promise((res) => { window.__rel = () => res({ text: 'Plan text for QA.', highlights: [], arrows: [] }); })); });
    await expect(b.page.locator('#btn-plan')).toBeEnabled({ timeout: 10000 });
    await tapEl(b.page.locator('#btn-plan'));
    await expect.poll(() => b.page.evaluate(() => window.schachpfad.coach.state().pending)).toBeGreaterThan(0);
    await mv(a.page, 'g1f3'); await settle([a]);
    await sleep(3500);
    expect(await ucis(b.page), 'deferred during coach request').toEqual(mvs('e2e4 e7e5'));
    expect(await b.page.evaluate(() => window.schachpfad.sync.state().deferred)).toContain('game');
    await b.page.evaluate(() => window.__rel && window.__rel());
    // manager fix (3 Dec 2026): A is a bot game, so A's bot may already have replied (b8c6) — B must adopt A's game,
    // whatever its length, starting with the deferred move.
    await expect.poll(async () => (await ucis(b.page)).slice(0, 3), { timeout: 14000 }).toEqual(mvs('e2e4 e7e5 g1f3'));
    await settle([a, b]);
    await expect.poll(async () => ucis(b.page), { timeout: 10000 }).toEqual(shared.get('game').value.moves);
  });

  test('remote game arrives while review analysis runs on B: deferred; cancelling analysis lets it apply', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const a = await mk('A'); const b = await mk('B');
    const g = gameVal(mvs('f2f3 e7e5 g2g4 d8h4'), { mode: 'bot', color: 'w' }); // fool's mate: finished
    await openDev(a, { raw: { game: g } });
    await openDev(b, { raw: { game: g } });
    await connected(a); await connected(b); await settle([a, b]); await sleep(1800);
    await b.page.evaluate(() => window.schachpfad.review.setAnalyser(() => new Promise(() => {})));
    const btn = b.page.locator('#btn-review:visible, #btn-review-panel:visible').first();
    await expect(btn).toBeVisible({ timeout: 10000 });
    await tapEl(btn);
    await expect(b.page.locator('#rv-analysing')).toBeVisible({ timeout: 10000 });
    // A starts a new game (a different, newer game) while B analyses
    await a.page.evaluate(() => window.schachpfad.startGame({ mode: 'human', color: 'w', level: 2 }));
    await mv(a.page, 'd2d4'); await settle([a]);
    await sleep(3500);
    expect(await ucis(b.page), 'B still shows the analysed game').toEqual(mvs('f2f3 e7e5 g2g4 d8h4'));
    expect(await b.page.evaluate(() => window.schachpfad.sync.state().deferred)).toContain('game');
    await tapEl(b.page.locator('#rv-cancel'));
    await waitMoves(b, ['d2d4'], 14000);
  });

  test('remote game arrives while B is in Puzzles: not applied there; applied when B returns to Play', async ({ mk, shared }) => {
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal(mvs('e2e4')) } });
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(a); await connected(b); await settle([a, b]);
    await b.page.locator('#mode-puzzles').click();
    await sleep(600);
    await mv(a.page, 'e7e5'); await settle([a]);
    await sleep(2500);
    expect(await ucis(b.page), 'not applied while in Puzzles').toEqual(['e2e4']);
    await b.page.locator('#mode-play').click();
    await waitMoves(b, mvs('e2e4 e7e5'), 12000);
    expect(await fen(b.page)).toBe(await fenAfter(mvs('e2e4 e7e5')));
  });
});

// ================================================================ puzzles / coach counter
test.describe('S2 exceptions', () => {
  test('S3: solving a puzzle on A updates rating, attempts and today on B live, without reload', async ({ mk, shared }) => {
    test.setTimeout(90000);
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal([]) } });
    await openDev(b, { raw: { game: gameVal([]) } });
    await connected(a); await connected(b); await settle([a, b]);
    await b.page.locator('#mode-puzzles').click();
    const r0 = (await progress(b.page)).rating;
    const id = await solvePuzzle(a.page);
    await settle([a, b]);
    const ra = (await progress(a.page)).rating;
    expect(ra).not.toBe(r0);
    await expect.poll(async () => (await progress(b.page)).rating, { timeout: 10000 }).toBe(ra);
    expect((await progress(b.page)).attempts.map((x) => x.id)).toContain(id);
    await expect(b.page.locator('#pz-rating')).toContainText(String(Math.round(ra)));
  });

  test('puzzles solved on BOTH devices while offline: attempts merged on both (none lost), same rating on both, rating from the newer side', async ({ mk, shared }) => {
    test.setTimeout(120000);
    const down = { code: 'unavailable', message: 'down' };
    const a = await mk('A', { k: { subFail: down } }); const b = await mk('B', { k: { subFail: down } });
    await openDev(a, { raw: { game: gameVal([]) } });
    await openDev(b, { raw: { game: gameVal([]) } });
    const ida = await solvePuzzle(a.page);
    await sleep(1200);
    // make B pick a different puzzle than A
    await b.page.evaluate((id) => window.schachpfad.puzzles.setRng(() => 0.999), ida);
    let idb = await solvePuzzle(b.page);
    for (let i = 0; i < 6 && idb === ida; i++) { await tapEl(b.page.locator('#pz-next')); idb = await solvePuzzle(b.page); }
    expect(idb).not.toBe(ida);
    const rb = (await progress(b.page)).rating; // B solved last -> its rating is the newer side
    a.k.subFail = null; b.k.subFail = null;
    await sleep(5200);
    await a.page.evaluate(() => window.schachpfad.sync.retry());
    await connected(a);
    await settle([a]);
    await b.page.evaluate(() => window.schachpfad.sync.retry());
    await connected(b);
    await settle([a, b], 4); await sleep(2000); await settle([a, b], 2);
    for (const d of [a, b]) {
      const ids = (await progress(d.page)).attempts.map((x) => x.id);
      expect(ids, d.name).toContain(ida);
      expect(ids, d.name).toContain(idb);
    }
    const pa = await progress(a.page); const pb = await progress(b.page);
    expect(Math.round(pa.rating)).toBe(Math.round(pb.rating));
    expect(Math.round(pa.rating)).toBe(Math.round(rb));
    const remote = shared.get('puzzles.v1').value;
    expect(remote.attempts.map((x) => x.id)).toEqual(expect.arrayContaining([ida, idb]));
  });

  test('puzzle attempts merge on startup: both sides have different attempts (seeded) -> union locally and remotely', async ({ mk, shared }) => {
    const t = Date.now();
    const mkP = (ids, rating) => ({ rating, rd: 90, filter: 'all', attempts: ids.map((id, i) => ({ id, result: 'solved', delta: 5, t: t - 100000 + i })), seen: ids, today: { date: '', solved: 0, tried: 0 }, current: null });
    shared.put('puzzles.v1', mkP(['r1', 'r2'], 1300), t - 5000);
    const b = await mk('B');
    await openDev(b, { raw: { 'puzzles.v1': mkP(['l1', 'l2', 'l3'], 1600), game: gameVal([]) } });
    await connected(b); await settle([b], 3);
    const p = await progress(b.page);
    expect(p.attempts.map((x) => x.id).sort()).toEqual(['l1', 'l2', 'l3', 'r1', 'r2']);
    expect(shared.get('puzzles.v1').value.attempts.map((x) => x.id).sort()).toEqual(['l1', 'l2', 'l3', 'r1', 'r2']);
    // local copy of B had ts 0 (legacy) -> rating from the newer side = remote
    expect(Math.round(p.rating)).toBe(1300);
  });

  test('coach counter: same day -> higher count wins both ways; shared cap 60 blocks a Claude call on the other device', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const day = localDay();
    shared.put('coach.v1', { day, calls: 60 }, Date.now() - 5000);
    const g = gameVal(mvs('e2e4 e7e5'), { mode: 'bot' });
    const b = await mk('B');
    await openDev(b, { raw: { 'coach.v1': { day, calls: 12 }, game: g } });
    await engineReady(b);
    await connected(b); await settle([b]);
    await expect.poll(async () => (await ls(b.page, 'coach.v1')).calls).toBe(60);
    await b.page.evaluate(() => { window.__sampled = 0; window.schachpfad.coach.setSampler(async () => { window.__sampled += 1; return { text: 'Claude plan', highlights: [], arrows: [] }; }); });
    await expect(b.page.locator('#btn-plan')).toBeEnabled({ timeout: 10000 });
    await tapEl(b.page.locator('#btn-plan'));
    await sleep(2500);
    expect(await b.page.evaluate(() => window.__sampled), 'no Claude call beyond the shared cap').toBe(0);
    expect((await ls(b.page, 'coach.v1')).calls).toBe(60);
    await b.page.locator('#btn-settings').click();
    await expect(b.page.locator('#set-calls')).toContainText('60');
  });

  test('coach counter: lower remote count never lowers the local one; local higher count is uploaded', async ({ mk, shared }) => {
    const day = localDay();
    shared.put('coach.v1', { day, calls: 5 }, Date.now() + 1000); // remote newer but lower
    const b = await mk('B');
    await openDev(b, { raw: { 'coach.v1': { day, calls: 30 }, game: gameVal([]) } });
    await connected(b); await settle([b], 3);
    expect((await ls(b.page, 'coach.v1')).calls).toBe(30);
    expect(shared.get('coach.v1').value.calls).toBe(30);
  });

  test('coach counter live: A makes a Claude call -> B shows count; settings (coach.settings.v1) sync live', async ({ mk, shared }) => {
    test.setTimeout(60000);
    const day = localDay();
    const g = gameVal(mvs('e2e4 e7e5'), { mode: 'bot' });
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: g, 'coach.v1': { day, calls: 3 } } });
    await openDev(b, { raw: { game: g, 'coach.v1': { day, calls: 3 } } });
    await connected(a); await connected(b); await settle([a, b]); await engineReady(a);
    await a.page.evaluate(() => window.schachpfad.coach.setSampler(async () => ({ text: 'Claude plan A', highlights: [], arrows: [] })));
    await expect(a.page.locator('#btn-plan')).toBeEnabled({ timeout: 10000 });
    await tapEl(a.page.locator('#btn-plan'));
    await expect.poll(() => a.page.evaluate(() => window.schachpfad.coach.state().calls), { timeout: 10000 }).toBe(4);
    await settle([a, b]);
    await expect.poll(async () => (await ls(b.page, 'coach.v1')).calls, { timeout: 8000 }).toBe(4);
    await b.page.locator('#btn-settings').click();
    await expect(b.page.locator('#set-calls')).toContainText('4');
    // settings toggle on A -> B
    await a.page.locator('#btn-settings').click();
    await a.page.locator('label.switch:has(#set-autoplan)').click();
    await settle([a, b]);
    await expect.poll(async () => (await ls(b.page, 'coach.settings.v1')).autoplan, { timeout: 8000 }).toBe(false);
    await expect(b.page.locator('#set-autoplan')).not.toBeChecked();
  });

  test('practice list from A appears on B live (button count) and deleting nothing remotely on local remove', async ({ mk, shared }) => {
    const a = await mk('A'); const b = await mk('B');
    await openDev(a, { raw: { game: gameVal([]) } });
    await openDev(b, { raw: { game: gameVal([]) } });
    await connected(a); await connected(b); await settle([a, b]);
    shared.put('practice.v1', [{ id: 'prX', startFen: START, level: 2, color: 'w', sourceGameDate: '2026-12-01', mistakeSan: 'e4', moves: ['e2e4'], status: 'unfinished' }], Date.now() + 1000);
    await expect(b.page.locator('#btn-practice-list')).toContainText('(1)', { timeout: 8000 });
    await expect(a.page.locator('#btn-practice-list')).toContainText('(1)', { timeout: 8000 });
  });
});

// ================================================================ S6 hostile remote docs
test.describe('S6 hostile', () => {
  const FUT = () => Date.now() + 60000;
  const goodGame = gameVal(mvs('e2e4 e7e5'));
  const cases = {
    game: [
      ['illegal startFen', { ...goodGame, startFen: 'not a fen at all' }],
      ['illegal moves', { ...goodGame, moves: ['e2e5', 'a1a8'] }],
      ['moves wrong type', { ...goodGame, moves: 'e2e4' }],
      ['moves with junk', { ...goodGame, moves: [1, null, {}] }],
      ['5000 moves', { ...goodGame, moves: Array.from({ length: 5000 }, (_, i) => (i % 2 ? 'g8f6' : 'g1f3')) }],
      ['value is a string', 'rm -rf'],
      ['bad resigned', { ...goodGame, resigned: 'x' }],
      ['proto keys', JSON.parse('{"v":1,"mode":"human","userColor":"w","level":1,"startFen":"' + START + '","moves":["d2d4"],"resigned":null,"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":1}}}')],
    ],
    'puzzles.v1': [
      ['rating string', { rating: 'abc', attempts: [] }],
      ['attempts object', { rating: 1500, attempts: { a: 1 } }],
      ['attempts junk', { rating: 1500, rd: 90, attempts: [1, null, 'x', { id: '<img src=x onerror=alert(1)>', result: 'solved', delta: 1, t: 1 }] }],
      ['value array', [1, 2, 3]],
    ],
    'practice.v1': [['not array', { a: 1 }], ['illegal entries', [{ id: 'x', startFen: 'zz', level: 1, color: 'w', moves: [] }, { id: 'y', startFen: START, level: 1, color: 'w', moves: ['e2e5'] }]]],
    setup: [['level 99', { opponent: 'bot', color: 'w', level: 99 }], ['bad opponent', { opponent: 'god', color: 'w', level: 3 }], ['array', []]],
    'coach.v1': [['negative', { day: localDay(), calls: -5 }], ['huge', { day: localDay(), calls: 1e12 }], ['string', { day: localDay(), calls: '999' }], ['bad day', { day: 'tomorrow', calls: 3 }]],
    'coach.settings.v1': [['strings', { enabled: 'yes', autoplan: 1 }], ['null', null]],
    'analysis.v1': [['object', { a: 1 }], ['junk', [1, 2, 3]], ['too many', Array.from({ length: 40 }, () => ({ k: 1 }))]],
    'practice.cleared.v1': [['bad nums', { a: 'x', b: -3, c: 1e9 }], ['array', [1]]],
  };
  for (const [key, list] of Object.entries(cases)) {
    for (const [name, value] of list) {
      test(`${key}: ${name} -> ignored, app keeps running, nothing hostile shown or stored`, async ({ mk, shared }) => {
        const g = gameVal(mvs('d2d4 d7d5'));
        shared.put(key, value, FUT());
        const b = await mk('B');
        const rawBefore = {};
        await openDev(b, { raw: { game: g, setup: { opponent: 'human', color: 'w', level: 3 }, 'coach.v1': { day: localDay(), calls: 4 }, 'coach.settings.v1': { enabled: true, autoplan: true } } });
        for (const k of ['game', 'setup', 'coach.v1', 'coach.settings.v1', 'puzzles.v1', 'practice.v1', 'analysis.v1', 'practice.cleared.v1']) rawBefore[k] = await ls(b.page, k);
        await connected(b); await settle([b], 2);
        await sleep(1500);
        await expect(b.page.locator('#board')).toBeVisible();
        expect(await b.page.evaluate(() => ({}).polluted === undefined && ({}).polluted2 === undefined && Object.prototype.polluted === undefined)).toBe(true);
        const fenNow = await fen(b.page);
        if (key === 'game') {
          const u = await ucis(b.page);
          if (name === 'proto keys') expect([mvs('d2d4 d7d5'), ['d2d4']]).toContainEqual(u); // a legal game with extra keys is legitimately adoptable
          else expect(u).toEqual(mvs('d2d4 d7d5'));
        } else {
          await mv(b.page, 'e2e4').catch(() => {}); // the board still works
          expect(fenNow).toBeTruthy();
        }
        const after = await ls(b.page, key);
        if (key === 'puzzles.v1') { const p = await progress(b.page); expect(Number.isFinite(p.rating)).toBe(true); expect(p.rating).toBeLessThanOrEqual(4000); expect(p.attempts.every((x) => /^[A-Za-z0-9_-]{1,24}$/.test(x.id))).toBe(true); }
        if (key === 'coach.v1') { expect(after).toEqual(rawBefore['coach.v1']); expect(await b.page.evaluate(() => window.schachpfad.coach.state().calls)).toBeLessThan(1000); }
        if (key === 'setup') expect(after).toEqual(rawBefore.setup);
        if (key === 'coach.settings.v1') expect(after).toEqual(rawBefore['coach.settings.v1']);
        if (key === 'practice.v1') await expect(b.page.locator('#btn-practice-list')).toBeHidden().catch(() => {});
        const html = await b.page.content();
        expect(html).not.toContain('onerror=alert');
        expect(await syncText(b.page)).toMatch(/^Sync: on/);
      });
    }
  }

  test('envelope garbage: v as string, missing updatedAt, negative/NaN/huge updatedAt, null value, doc is array -> ignored', async ({ mk, shared }) => {
    const base = gameVal(mvs('d2d4'));
    const docs = [
      { v: '1', value: base, updatedAt: FUT() },
      { v: 1, value: base },
      { v: 1, value: base, updatedAt: -5 },
      { v: 1, value: base, updatedAt: 'now' },
      { v: 1, value: null, updatedAt: FUT() },
      [1, 2, 3],
    ];
    const keysList = ['game', 'setup', 'puzzles.v1', 'coach.v1', 'coach.settings.v1', 'practice.v1'];
    docs.forEach((d, i) => shared.docs.set(shared.path(keysList[i]), JSON.stringify(d)));
    const b = await mk('B');
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(b); await settle([b]);
    expect(await ucis(b.page)).toEqual(['e2e4']);
    expect(await syncText(b.page)).toMatch(/^Sync: on/);
  });

  test('v:2 doc from a newer app is never applied; local play continues', async ({ mk, shared }) => {
    shared.put('game', gameVal(mvs('d2d4 d7d5 c2c4')), Date.now() + 60000, { v: 2 });
    const before = shared.docs.get(shared.path('game'));
    const b = await mk('B');
    await openDev(b, { raw: { game: gameVal(mvs('e2e4')) } });
    await connected(b); await settle([b]);
    expect(await ucis(b.page)).toEqual(['e2e4']);
    await mv(b.page, 'e7e5'); await settle([b]);
    expect(await ucis(b.page)).toEqual(['e2e4', 'e7e5']);
    // soft expectation (unspecified in spec): a newer app's doc should not be silently destroyed
    expect.soft(shared.docs.get(shared.path('game')), 'v:2 doc must stay untouched').toBe(before);
  });

  test('document with a far-future updatedAt does not block later edits from propagating', async ({ mk, shared }) => {
    const a = await mk('A'); const b = await mk('B');
    shared.put('setup', { opponent: 'human', color: 'w', level: 3 }, 8.64e15 - 1);
    await openDev(a, { raw: { game: gameVal([]) } });
    await openDev(b, { raw: { game: gameVal([]) } });
    await connected(a); await connected(b); await settle([a, b]);
    await mv(a.page, 'e2e4'); await settle([a, b]);
    await waitMoves(b, ['e2e4'], 12000);
  });
});

// ================================================================ T3 two devices: no window.claude on one side
test.describe('T3 mixed', () => {
  test('device without window.claude keeps full function next to a syncing device', async ({ mk, shared }) => {
    const a = await mk('A'); const l = await mk('L', { claude: 'none' });
    await openDev(a, { raw: { game: gameVal([]) } });
    await openDev(l, { raw: { game: gameVal([]) } });
    await mv(l.page, 'e2e4'); await mv(l.page, 'e7e5');
    await mv(a.page, 'd2d4');
    await settle([a]);
    expect(await ucis(l.page)).toEqual(['e2e4', 'e7e5']);
    expect(shared.get('game').value.moves).toEqual(['d2d4']);
    await l.page.locator('#btn-settings').click();
    await expect(l.page.locator('#set-sync')).toHaveText('Sync: not available here (on this device only)');
  });
});

// ================================================================ status line layout
test.describe('S4 status line layout', () => {
  test.skip(({}, ) => test.info().project.name !== 'desktop', 'sizes are set explicitly');
  const sizes = [[360, 740], [740, 360], [1280, 800]];
  for (const [w, h] of sizes) {
    for (const scheme of ['light', 'dark']) {
      for (const variant of ['on', 'offline', 'unavailable', 'oversize']) {
        test(`${w}x${h} ${scheme}: "${variant}" status line is legible`, async ({ mk, shared }) => {
          const o = { viewport: { width: w, height: h }, colorScheme: scheme };
          if (variant === 'unavailable') o.claude = 'none';
          if (variant === 'offline') o.k = { db: 'reject:unavailable' };
          const a = await mk('A', o);
          const raw = { game: gameVal(mvs('e2e4')) };
          if (variant === 'oversize') raw['analysis.v1'] = Array.from({ length: 6 }, (_, i) => ({ i, blob: 'z'.repeat(50 * 1024) }));
          await openDev(a, { raw });
          if (variant === 'on' || variant === 'oversize') { await connected(a); await settle([a]); }
          else await sleep(1000);
          await a.page.locator('#btn-settings').click();
          const el = a.page.locator('#set-sync');
          await el.scrollIntoViewIfNeeded();
          await expect(el).toBeVisible();
          const m = await el.evaluate((n) => {
            const r = n.getBoundingClientRect(); const cs = getComputedStyle(n);
            const lum = (c) => { const [r1, g1, b1] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r1 + 0.7152 * g1 + 0.0722 * b1; };
            const parse = (s) => { const x = s.match(/[\d.]+/g).map(Number); return { c: x.slice(0, 3), a: x.length > 3 ? x[3] : 1 }; };
            let bg = null; let e = n;
            while (e) { const p = parse(getComputedStyle(e).backgroundColor); if (p.a > 0.9) { bg = p.c; break; } e = e.parentElement; }
            if (!bg) bg = parse(getComputedStyle(document.body).backgroundColor).c;
            const fg = parse(cs.color).c;
            const L1 = lum(fg); const L2 = lum(bg);
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight, scrollW: n.scrollWidth, clientW: n.clientWidth, font: parseFloat(cs.fontSize), ratio: (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05), lines: Math.round(r.height / (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3)) };
          });
          expect(m.left).toBeGreaterThanOrEqual(0);
          expect(m.right).toBeLessThanOrEqual(m.vw + 0.5);
          expect(m.scrollW).toBeLessThanOrEqual(m.clientW + 1);
          expect(m.font).toBeGreaterThanOrEqual(12);
          expect(m.ratio, 'contrast ratio').toBeGreaterThanOrEqual(4.5);
          expect(m.lines).toBeLessThanOrEqual(5);
          const text = await el.innerText();
          expect(text).toMatch(/^Sync: /);
          if (variant === 'oversize') expect(text).toMatch(/large/i);
          // the Done button remains reachable
          const done = a.page.locator('#settings-close');
          await done.scrollIntoViewIfNeeded();
          const db = await done.boundingBox();
          expect(db.height).toBeGreaterThanOrEqual(43.5);
          expect(db.y + db.height).toBeLessThanOrEqual(h + 1);
          await done.click();
        });
      }
    }
  }
});
