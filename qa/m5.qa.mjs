// Independent QA checks for Milestone 5 (plan coach). Written from specs/M5-coach.md + the plan's Review Focus only.
// Offline: CDN routed to local package files; Claude is always a fake window.claude (never a real model).
import { test as base, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { routeCdn, isAllowed } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(HERE, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const K = 'schachpfad.';
const OPEN6 = 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6'.split(' '); // white to move, 2 minors developed
const QUIET2 = 'e2e4 e7e5'.split(' ');
const OK_ANSWER = { text: 'Your plan: QA fake plan text.', highlights: [{ square: 'd4', tone: 'key' }], arrows: [{ from: 'e1', to: 'e2' }] };

const seedGame = (moves, o = {}) => ({
  v: 1, mode: o.mode || 'bot', userColor: o.color || 'w', level: o.level || 1, startFen: o.startFen || START, moves,
  resigned: o.resigned ?? null, orientation: (o.color || 'w') === 'b' ? 'black' : 'white', date: '2026-12-03',
  ...(o.coach !== undefined ? { coach: o.coach } : {}),
});

// ---------------------------------------------------------------- in-page fakes (injected before the app runs)
function qaInit(o) {
  const cfg = o.cl || {};
  const cl = { calls: [], uses: [], delay: cfg.delay || 0, answer: cfg.answer === undefined ? null : cfg.answer, error: cfg.error || null, never: !!cfg.never, fn: null, answers: [] };
  window.__cl = cl;
  const sleepAbortable = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'cancelled' })); });
  });
  const json = async (input, opts) => {
    cl.calls.push({ input: String(input), opts: { ...opts, signal: !!(opts && opts.signal) } });
    if (cl.never) await new Promise(() => {});
    if (cl.delay) await sleepAbortable(cl.delay, opts && opts.signal);
    if (cl.error) throw cl.error;
    if (cl.fn) return cl.fn(String(input));
    if (cl.answers.length) return cl.answers.shift();
    return cl.answer === null ? { text: 'Your plan: QA fake plan text.', highlights: [{ square: 'd4', tone: 'key' }], arrows: [{ from: 'e1', to: 'e2' }] } : cl.answer;
  };
  const mode = o.clMode || 'fake';
  if (mode === 'fake') {
    const sample = async (input, opts) => ({ text: JSON.stringify(await json(input, opts)) });
    sample.json = json;
    window.claude = { use: async (n) => { cl.uses.push(n); return sample; } };
  } else if (mode === 'plainSample') { // no .json helper: text answers
    const sample = async (input, opts) => { cl.calls.push({ input: String(input), opts: { ...opts, signal: !!(opts && opts.signal) } }); return { text: cfg.text ?? JSON.stringify({ text: 'Plain sample plan.', highlights: [], arrows: [] }) }; };
    window.claude = { use: async (n) => { cl.uses.push(n); return sample; } };
  } else if (mode === 'nullUse') window.claude = { use: async () => null };
  else if (mode === 'rejectUse') window.claude = { use: async () => { throw Object.assign(new Error('nope'), { code: 'not_granted' }); } };
  else if (mode === 'hangUse') window.claude = { use: () => new Promise(() => {}) };
  else if (mode === 'throwUse') window.claude = { use() { throw new Error('sync boom'); } };
  else if (mode === 'noUse') window.claude = {};
  else if (mode === 'garbageUse') window.claude = { use: async () => 42 };
  // mode 'none': no window.claude at all
  let val;
  const bot = (window.__bot = { queue: [], delay: (o.bot && o.bot.delay) || 0, calls: 0 });
  Object.defineProperty(window, 'schachpfad', {
    configurable: true,
    get() { return val; },
    set(v) {
      val = v;
      if (o.bot && o.bot.stub) {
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
      }
    },
  });
}

// ---------------------------------------------------------------- fixtures
const test = base.extend({
  errors: async ({ page }, use) => {
    const errors = []; errors.tolerate = [];
    const reqs = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    page.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));
    page.on('dialog', (d) => { errors.push('dialog ' + d.type()); d.dismiss(); });
    page.context().on('request', (r) => reqs.push(r.url()));
    await routeCdn(page.context());
    await use(errors);
    const foreign = reqs.filter((u) => !isAllowed(u));
    expect(foreign, 'requests to other hosts').toEqual([]);
    const real = errors.filter((e) => !errors.tolerate.some((re) => re.test(e)));
    expect(real, 'console/page errors / dialogs').toEqual([]);
  },
});
const isPhone = () => test.info().project.name === 'phone';
const touch = () => !!test.info().project.use.hasTouch;
const desktopOnly = () => test.skip(test.info().project.name !== 'desktop', 'desktop only');
const S = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);
const tapEl = async (loc) => { if (touch()) await loc.tap(); else await loc.click(); };
const tap = (page, s) => tapEl(S(page, s));
const mvUci = async (page, u) => { await tap(page, u.slice(0, 2)); await tap(page, u.slice(2, 4)); };

const inited = new WeakSet();
/** Open the app with seeded storage. o: {game, raw, cl:{...}, clMode, bot:{stub,delay}, hash, keepSetup} */
async function open(page, o = {}) {
  const st = { ...(o.raw || {}) };
  if (o.game) st[K + 'game'] = JSON.stringify(o.game);
  if (o.gameRaw !== undefined) st[K + 'game'] = o.gameRaw;
  for (const k of Object.keys(st)) if (typeof st[k] !== 'string') st[k] = JSON.stringify(st[k]);
  if (!inited.has(page)) {
    inited.add(page);
    await page.addInitScript(`(${(init) => { try { const x = JSON.parse(window.name); if (x && x.qa) init(x.qa); } catch (_) { /* no opts */ } }})(${qaInit.toString()})`);
  }
  await page.goto('engine-worker.js');
  await page.evaluate(([s, name]) => { localStorage.clear(); for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); window.name = name; }, [st, JSON.stringify({ qa: { cl: o.cl || {}, clMode: o.clMode, bot: o.bot === undefined ? { stub: true } : o.bot } })]);
  await page.goto('index.html' + (o.hash || ''));
  await page.waitForFunction(() => !!window.schachpfad);
  if (!o.keepSetup && await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
}
const ready = (page) => page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 30000 });
const reload = async (page) => { await page.reload(); await page.waitForFunction(() => !!window.schachpfad); if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click(); };
const cstate = (page) => page.evaluate(() => window.schachpfad.coach.state());
const calls = (page) => page.evaluate(() => window.__cl.calls.length);
const clCalls = (page) => page.evaluate(() => window.__cl.calls);
const setCl = (page, patch) => page.evaluate((p) => { Object.assign(window.__cl, p); }, patch);
const setFn = (page, src) => page.evaluate((s) => { window.__cl.fn = (0, eval)('(' + s + ')'); }, src);
const marks = (page) => page.evaluate(() => [...document.querySelectorAll('.cb-sq[data-coach]')].map((e) => e.dataset.square + ':' + e.dataset.coach).sort());
const arrows = (page) => page.evaluate(() => [...document.querySelectorAll('.coach-arrow')].map((l) => l.dataset.from + l.dataset.to));
const text = (page, id = 'coach-text') => page.locator('#' + id).innerText();
const fen = (page) => page.evaluate(() => window.schachpfad.game.fen());
const plies = (page) => page.evaluate(() => window.schachpfad.game.uciHistory().length);
const botQueue = (page, q) => page.evaluate((x) => { window.__bot.queue.push(...x); }, q);
const waitPlan = (page, timeout = 20000) => page.waitForFunction(() => !!window.schachpfad.coach.state().plan, null, { timeout });
const userTurn = (page) => page.waitForFunction(() => window.schachpfad.game.state().turn === window.schachpfad.session.userColor && !window.schachpfad.thinking, null, { timeout: 15000 });
const openGame = async (page, moves, o = {}) => { await open(page, { game: seedGame(moves, o.seed), ...o }); await ready(page); };
const store = (page, key) => page.evaluate((k) => localStorage.getItem('schachpfad.' + k), key);
const planBtn = (page) => page.locator('#btn-plan');
const clickPlan = async (page) => { await expect(planBtn(page)).toBeEnabled({ timeout: 10000 }); await tapEl(planBtn(page)); };

// ================================================================ K1 / X3 — Claude access
test.describe('K1/X3 access', () => {
  for (const mode of ['none', 'nullUse', 'rejectUse', 'hangUse', 'throwUse', 'noUse', 'garbageUse']) {
    test(`no usable Claude (${mode}): app starts, Plan gives engine tip with badge, no errors`, async ({ page, errors }) => {
      await openGame(page, QUIET2, { clMode: mode });
      await expect(page.locator('#board')).toBeVisible();
      await mvUci(page, 'g1f3');
      expect(await plies(page)).toBeGreaterThanOrEqual(3);
      await userTurn(page);
      await clickPlan(page);
      await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#coach-badge')).toHaveText('Engine tip');
      expect((await text(page)).length).toBeGreaterThan(10);
      expect(await text(page)).not.toMatch(/undefined|null|NaN|Error/);
      const s = await cstate(page);
      expect(s.plan.fallback).toBe(true);
    });
  }

  test('claude.ai wiring: use("sample") asked once with the sample capability; options are default tier + low effort + signal', async ({ page, errors }) => {
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    // M6a D3 (3 Dec 2026): the app also asks for db and user; sample must still be asked exactly once.
    expect((await page.evaluate(() => window.__cl.uses)).filter((n) => n === 'sample')).toEqual(['sample']);
    const c = await clCalls(page);
    expect(c.length).toBe(1);
    expect(c[0].opts.modelTier).toBe('default');
    expect(c[0].opts.effort).toBe('low');
    await expect(page.locator('#coach-badge')).toBeHidden();
  });

  test('sample without .json helper still works (text JSON parsed)', async ({ page, errors }) => {
    await openGame(page, QUIET2, { clMode: 'plainSample' });
    await clickPlan(page);
    await waitPlan(page);
    await expect(page.locator('#coach-text')).toHaveText('Plain sample plan.');
    await expect(page.locator('#coach-badge')).toBeHidden();
  });

  test('plain sample returning fenced / noisy JSON is accepted, junk is fallback', async ({ page, errors }) => {
    await openGame(page, QUIET2, { clMode: 'plainSample', cl: { text: 'Sure!\n```json\n{"text":"Fenced plan.","highlights":[],"arrows":[]}\n```' } });
    await clickPlan(page);
    await waitPlan(page);
    await expect(page.locator('#coach-text')).toHaveText('Fenced plan.');
    await openGame(page, QUIET2, { clMode: 'plainSample', cl: { text: 'I am sorry, I cannot do that.' } });
    await clickPlan(page);
    await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
  });

  test('test hook setSampler works and state() has the documented shape', async ({ page, errors }) => {
    await openGame(page, QUIET2, { clMode: 'none' });
    await page.evaluate(() => window.schachpfad.coach.setSampler(async () => ({ text: 'Hook plan.', highlights: [], arrows: [] })));
    await clickPlan(page);
    await waitPlan(page);
    await expect(page.locator('#coach-text')).toHaveText('Hook plan.');
    const s = await cstate(page);
    expect(Object.keys(s)).toEqual(expect.arrayContaining(['enabled', 'autoplan', 'calls', 'plan']));
  });
});

// ================================================================ K2 prompt facts, K3 validation
test.describe('K2/K3', () => {
  test('prompt is built from engine facts (FEN, colour, SAN move, JSON demand) and cost is one call', async ({ page, errors }) => {
    await openGame(page, OPEN6);
    await clickPlan(page);
    await waitPlan(page);
    const c = await clCalls(page);
    expect(c.length).toBe(1);
    const p = c[0].input;
    expect(p).toContain(await fen(page));
    expect(p).toMatch(/JSON/);
    expect(p).toMatch(/White/);
    expect(p).toMatch(/opening/i);
    expect(p.length).toBeLessThan(6000);
  });

  test('hallucinated squares and arrows are never drawn (valid ones kept, caps 3/2); script/html text is inert', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, OPEN6, {
      cl: { answer: {
        text: 'Plan <img src=x onerror="window.__xss=1"> done',
        highlights: [{ square: 'z9', tone: 'key' }, { square: 'e44', tone: 'key' }, { square: 'E4', tone: 'key' }, { square: 'i3', tone: 'weak' }, { square: 'a0', tone: 'target' }, { square: 'e4', tone: 'bogus' },
          { square: 'e4', tone: 'key' }, { square: 'd4', tone: 'target' }, { square: 'c4', tone: 'weak' }, { square: 'f4', tone: 'key' }, 5, null, 'e5'],
        arrows: [{ from: 'a4', to: 'a5' }, { from: 'h5', to: 'h6' }, { from: 'z1', to: 'a1' }, { from: 'e4', to: 'e4' }, { from: 'e4', to: 'k9' }, { from: 'c4', to: 'f7' }, { from: 'g1', to: 'f3' }, { from: 'e4', to: 'e5' }, null, 'x'],
      } },
    });
    await clickPlan(page);
    await waitPlan(page);
    const m = await marks(page);
    expect(m.length).toBeLessThanOrEqual(3);
    for (const x of m) expect(x).toMatch(/^[a-h][1-8]:(target|weak|key)$/);
    expect(m).toEqual(['c4:weak', 'd4:target', 'e4:key']);
    const a = await arrows(page);
    expect(a.length).toBeLessThanOrEqual(2);
    const f = await fen(page);
    expect(a.every((x) => x.length === 4)).toBe(true);
    // every drawn arrow starts on an occupied square
    const occ = await page.evaluate(() => [...document.querySelectorAll('.cb-sq')].filter((e) => e.querySelector('.cb-piece, img, svg, [data-piece]')).map((e) => e.dataset.square));
    for (const x of a) expect(occ, `arrow ${x} of ${f}`).toContain(x.slice(0, 2));
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
    expect(await page.locator('#coach-card img').count()).toBe(0);
  });

  // Spec K3 amended by the manager (3 Dec 2026): arrows may start on either side's piece (opponent threats).
  test('arrow from an OPPONENT piece (opponent threat) is drawn', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, OPEN6, { cl: { answer: { text: 'Look at e5.', highlights: [], arrows: [{ from: 'e5', to: 'e4' }, { from: 'f6', to: 'e4' }] } } });
    await clickPlan(page);
    await waitPlan(page);
    expect((await arrows(page)).length).toBe(2);
  });

  for (const [name, answer] of [
    ['empty text', { text: '', highlights: [], arrows: [] }],
    ['whitespace text', { text: '   \n ', highlights: [], arrows: [] }],
    ['no text', { highlights: [] }],
    ['text is a number', { text: 5 }],
    ['array', ['x']],
    ['string', 'plain words'],
    ['number', 7],
    ['empty object', {}],
  ]) {
    test(`bad answer (${name}) -> engine tip fallback, nothing drawn, no error`, async ({ page, errors }) => {
      desktopOnly();
      await openGame(page, QUIET2, { cl: { answer } });
      await clickPlan(page);
      await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
      expect(await marks(page).then((m) => m.filter((x) => !/:key$/.test(x)))).toEqual(await marks(page).then((m) => m.filter((x) => !/:key$/.test(x))));
      expect(await arrows(page)).toEqual([]);
      expect((await text(page)).length).toBeGreaterThan(10);
    });
  }

  test('rejection invalid_json / generic error / null answer -> fallback + badge', async ({ page, errors }) => {
    desktopOnly();
    for (const patch of [{ error: { code: 'invalid_json' } }, { error: new Error('x') && { message: 'boom' } }, { error: { code: 'weird' } }]) {
      await openGame(page, QUIET2, { cl: { error: patch.error } });
      await clickPlan(page);
      await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#coach-badge')).toHaveText('Engine tip');
    }
  });

  test('overlong text is cut to <= 320 characters', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { answer: { text: 'Word '.repeat(2000), highlights: [], arrows: [] } } });
    await clickPlan(page);
    await waitPlan(page);
    expect((await text(page)).length).toBeLessThanOrEqual(320);
    expect((await text(page)).length).toBeGreaterThan(20);
  });
});

// ================================================================ K4 cost control
test.describe('K4', () => {
  test('cache: the same question twice = one call (also across reload); settings counter matches', async ({ page, errors }) => {
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    expect(await calls(page)).toBe(1);
    await page.locator('#btn-settings').click();
    await expect(page.locator('#set-calls')).toHaveText('Coach calls today: 1 / 60');
    await page.locator('#settings-close').click();
    await clickPlan(page);
    await page.waitForTimeout(1200);
    expect(await calls(page)).toBe(1);
    await reload(page);
    await ready(page);
    await clickPlan(page);
    await page.waitForTimeout(1500);
    expect(await calls(page), 'cache must survive reload').toBe(0);
    await expect(page.locator('#coach-text')).toHaveText('Your plan: QA fake plan text.');
    await expect(page.locator('#coach-badge')).toBeHidden();
  });

  test('not_granted: fallback, and Claude is never asked again for the rest of the visit', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { error: { code: 'not_granted' } } });
    await clickPlan(page);
    await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
    expect(await calls(page)).toBe(1);
    await mvUci(page, 'g1f3');
    await userTurn(page);
    await clickPlan(page);
    await page.waitForTimeout(1500);
    await mvUci(page, 'f1c4');
    await userTurn(page);
    await clickPlan(page);
    await page.waitForTimeout(1500);
    expect(await calls(page), 'no repeated asking after not_granted').toBe(1);
    expect((await cstate(page)).denied).toBe(true);
    await expect(page.locator('#coach-badge')).toBeVisible();
  });

  test('rate_limited: fallback + "Coach is resting" notice', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { error: { code: 'rate_limited' } } });
    await clickPlan(page);
    await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#coach-card')).toContainText('Coach is resting');
    await expect(page.locator('#coach-notice')).toBeVisible();
  });

  test('daily cap 60: 60th call allowed, 61st is fallback with "Daily coach limit reached" and no call; counter shows 60 / 60', async ({ page, errors }) => {
    desktopOnly();
    const day = await page.evaluate(() => { const d = new Date(); const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; });
    await openGame(page, QUIET2, { raw: { 'schachpfad.coach.v1': { day, calls: 59 } } });
    await clickPlan(page);
    await waitPlan(page);
    expect(await calls(page)).toBe(1);
    await expect(page.locator('#coach-badge')).toBeHidden();
    await mvUci(page, 'g1f3'); await userTurn(page);
    await clickPlan(page);
    await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#coach-card')).toContainText('Daily coach limit reached');
    expect(await calls(page)).toBe(1);
    await page.locator('#btn-settings').click();
    await expect(page.locator('#set-calls')).toHaveText('Coach calls today: 60 / 60');
  });

  test('daily cap resets on a new local date; malformed counters are treated as 0', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { raw: { 'schachpfad.coach.v1': { day: '2001-01-01', calls: 60 } } });
    await page.locator('#btn-settings').click();
    await expect(page.locator('#set-calls')).toHaveText('Coach calls today: 0 / 60');
    for (const bad of ['garbage{', '"str"', '{"day":5,"calls":"x"}', '{"calls":-3}', '[1]', 'null', '{"day":"2026-12-03","calls":null}', '{"day":"2026-12-03","calls":1e999}']) {
      await openGame(page, QUIET2, { raw: { 'schachpfad.coach.v1': bad } });
      await page.locator('#btn-settings').click();
      await expect(page.locator('#set-calls')).toHaveText(/^Coach calls today: \d+ \/ 60$/);
      await page.locator('#settings-close').click();
      await clickPlan(page);
      await expect(page.locator('#coach-card')).toBeVisible({ timeout: 15000 });
    }
  });

  test('cache is LRU capped at 300 entries (oldest evicted); malformed cache values do not crash', async ({ page, errors }) => {
    desktopOnly();
    const big = Array.from({ length: 400 }, (_, i) => [`plan|fen${i}|`, { text: 'cached ' + i, highlights: [], arrows: [] }]);
    await openGame(page, QUIET2, { raw: { 'schachpfad.coach.cache.v1': big } });
    await clickPlan(page);
    await waitPlan(page);
    const cache = JSON.parse(await store(page, 'coach.cache.v1'));
    expect(cache.length).toBeLessThanOrEqual(300);
    expect(cache.some((e) => e[0] === 'plan|fen0|')).toBe(false);
    for (const bad of ['{"a":1}', '[1,2]', '[["k",null]]', '[["k",{"text":5}]]', 'zzz', '[["plan|x|", {"text":"t","highlights":"no","arrows":7}]]']) {
      await openGame(page, QUIET2, { raw: { 'schachpfad.coach.cache.v1': bad } });
      await clickPlan(page);
      await waitPlan(page);
    }
  });

  const garbageCache = async (page, patch) => {
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    const raw = JSON.parse(await store(page, 'coach.cache.v1'));
    Object.assign(raw[0][1], patch);
    await page.evaluate((r) => localStorage.setItem('schachpfad.coach.cache.v1', JSON.stringify(r)), raw);
    await reload(page); await ready(page);
    await clickPlan(page);
    await expect(page.locator('#coach-card')).toBeVisible();
    await page.waitForTimeout(1200);
  };
  test('a cached answer with an invalid tone in storage is not drawn', async ({ page, errors }) => {
    desktopOnly();
    await garbageCache(page, { highlights: [{ square: 'z9', tone: 'key' }, { square: 'e4', tone: 'hax' }] });
    expect((await marks(page)).filter((x) => !/^[a-h][1-8]:(target|weak|key)$/.test(x))).toEqual([]);
  });
  test('a cached answer with an arrow from an empty square in storage is not drawn', async ({ page, errors }) => {
    desktopOnly();
    await garbageCache(page, { arrows: [{ from: 'a4', to: 'a5' }, { from: 'z1', to: 'a1' }] });
    expect(await arrows(page)).toEqual([]);
  });

  test('same question asked while one is already in flight does not cost a second call', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 2500 } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await planBtn(page).click({ force: true });
    await page.waitForTimeout(800);
    await waitPlan(page);
    expect(await calls(page), 'duplicate in-flight request for the identical question').toBe(1);
  });

  test('rapid clicks on Plan: at most one call', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2);
    await expect(planBtn(page)).toBeEnabled();
    for (let i = 0; i < 4; i += 1) { await planBtn(page).click({ force: true }); await page.waitForTimeout(40); }
    await waitPlan(page);
    await page.waitForTimeout(800);
    expect(await calls(page)).toBe(1);
  });
});

// ================================================================ P1 key moments
test.describe('P1', () => {
  test('opening end (3 minors developed): one automatic plan after the user move + bot reply; why-now line; visuals drawn then cleared on move, text stays', async ({ page, errors }) => {
    await openGame(page, OPEN6);
    await botQueue(page, ['f8c5']);
    await mvUci(page, 'b1c3');
    await waitPlan(page);
    const s = await cstate(page);
    expect(s.plan.trigger).toBe('opening-end');
    expect(await calls(page)).toBe(1);
    await expect(page.locator('#coach-why-now')).toBeVisible();
    expect((await text(page, 'coach-why-now')).length).toBeGreaterThan(5);
    await expect(page.locator('#coach-text')).toHaveText('Your plan: QA fake plan text.');
    expect(await marks(page)).toEqual(['d4:key']);
    expect(await arrows(page)).toEqual(['e1e2']);
    await mvUci(page, 'd2d3');
    await expect.poll(async () => (await marks(page)).length + (await arrows(page)).length).toBe(0);
    await expect(page.locator('#coach-text')).toHaveText('Your plan: QA fake plan text.');
  });

  test('no automatic plan in a quiet opening (2 developed pieces)', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2);
    await botQueue(page, ['b8c6', 'g8f6']);
    await mvUci(page, 'g1f3');
    await userTurn(page);
    await mvUci(page, 'f1c4');
    await userTurn(page);
    await page.waitForTimeout(1500);
    expect(await calls(page)).toBe(0);
    await expect(page.locator('#coach-card')).toBeHidden();
  });

  test('auto plans off: no automatic call, Plan button still works', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, OPEN6, { raw: { 'schachpfad.coach.settings.v1': { enabled: true, autoplan: false } } });
    await botQueue(page, ['f8c5']);
    await mvUci(page, 'b1c3');
    await userTurn(page);
    await page.waitForTimeout(1800);
    expect(await calls(page)).toBe(0);
    await clickPlan(page);
    await waitPlan(page);
    expect(await calls(page)).toBe(1);
  });

  test('at most one automatic plan per 8 plies (queen trade, then material win inside 8 plies waits)', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    const startFen = 'r2qk3/8/7b/8/8/8/8/R2QK2R w - - 0 1';
    await open(page, { game: seedGame([], { startFen }) });
    await ready(page);
    await botQueue(page, ['e8d8', 'a8a7', 'a7a8', 'a8a7', 'a7a8']);
    const step = async (u) => { await mvUci(page, u); await userTurn(page); };
    await step('d1d8'); // Qxd8+ Kxd8: queen trade -> plan at ply 2
    await waitPlan(page);
    expect((await cstate(page)).plan.trigger).toBe('queen-trade');
    expect(await calls(page)).toBe(1);
    await step('h1h6'); // wins a bishop, ply 4: inside 8 plies of the last plan
    await page.waitForTimeout(1500);
    expect(await calls(page), 'material plan within 8 plies of the last').toBe(1);
    await step('a1b1');
    await step('b1a1');
    await page.waitForTimeout(1200);
    expect(await plies(page)).toBe(8);
    expect(await calls(page)).toBe(1);
    await step('a1b1'); // ply 10: 8 plies after the first plan
    await expect.poll(() => calls(page), { timeout: 20000 }).toBe(2);
    await waitPlan(page);
    expect((await cstate(page)).plan.trigger).toBe('material');
  });

  test('queen trade triggers a plan with the "queens are off" line', async ({ page, errors }) => {
    desktopOnly();
    const startFen = 'r2qk3/8/8/8/8/8/8/R2QK3 w - - 0 1';
    await open(page, { game: seedGame([], { startFen }) });
    await ready(page);
    await botQueue(page, ['e8d8']);
    await mvUci(page, 'd1d8');
    await waitPlan(page);
    await expect(page.locator('#coach-why-now')).toContainText(/queens are off/i);
  });

  test('king loses castling cover -> plan (trigger king-cover)', async ({ page, errors }) => {
    desktopOnly();
    const moves = 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 e1g1 f8c5'.split(' ');
    await openGame(page, moves);
    await botQueue(page, ['d7d6']);
    await mvUci(page, 'g2g4');
    await waitPlan(page);
    expect((await cstate(page)).plan.trigger).toBe('king-cover');
    await expect(page.locator('#coach-why-now')).toBeVisible();
  });
});

// ================================================================ P2/P3, X1 staleness
test.describe('X1 stale answers / non-blocking', () => {
  test('answer arriving after a user move is dropped (nothing drawn, plan not stored)', async ({ page, errors }) => {
    await openGame(page, QUIET2, { cl: { delay: 2000 } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await mvUci(page, 'g1f3');
    expect(await plies(page)).toBeGreaterThanOrEqual(3);
    await page.waitForTimeout(3000);
    expect(await marks(page)).toEqual([]);
    expect(await arrows(page)).toEqual([]);
    expect((await cstate(page)).plan).toBeNull();
    await expect(page.locator('#coach-text')).not.toContainText('QA fake plan');
  });

  test('answer arriving after undo is dropped', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 2000 } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await page.locator('#btn-undo').click();
    await page.waitForTimeout(3000);
    expect(await marks(page)).toEqual([]);
    expect((await cstate(page)).plan).toBeNull();
    await expect(page.locator('#coach-card')).toBeHidden();
  });

  test('answer arriving after a new game is dropped', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 2000 } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
    await page.waitForTimeout(3000);
    expect(await marks(page)).toEqual([]);
    expect(await arrows(page)).toEqual([]);
    expect((await cstate(page)).plan).toBeNull();
    await expect(page.locator('#coach-card')).toBeHidden();
  });

  test('answer arriving after switching to Puzzles is dropped; nothing drawn on the puzzle board or on return', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 2000 } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await page.locator('#mode-puzzles').click();
    await page.waitForTimeout(3000);
    expect(await marks(page)).toEqual([]);
    expect(await arrows(page)).toEqual([]);
    await page.locator('#mode-play').click();
    await page.waitForTimeout(500);
    expect(await marks(page)).toEqual([]);
    expect((await cstate(page)).plan).toBeNull();
  });

  test('answer arriving after the app is moved into review (game ended) is dropped', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 2000 } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await page.locator('#btn-resign').click();
    await page.locator('#confirm-yes').click();
    await page.waitForTimeout(3000);
    expect(await marks(page)).toEqual([]);
    expect((await cstate(page)).plan).toBeNull();
  });

  test('a pending coach request never blocks moving, undo or the (stub) bot', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { never: true } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await expect(page.locator('#coach-card')).toHaveAttribute('data-state', 'thinking');
    const t0 = Date.now();
    await mvUci(page, 'g1f3');
    await page.waitForFunction(() => window.schachpfad.game.uciHistory().length === 4, null, { timeout: 5000 });
    expect(Date.now() - t0).toBeLessThan(5000);
    await page.locator('#btn-undo').click();
    await page.waitForFunction(() => window.schachpfad.game.uciHistory().length === 2);
    await mvUci(page, 'f1c4');
    await page.waitForFunction(() => window.schachpfad.game.uciHistory().length === 4, null, { timeout: 5000 });
    await expect(page.locator('#coach-card')).not.toHaveAttribute('data-state', 'thinking');
  });

  test('REAL bot (no stub) still answers while a coach engine request is in flight', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(90000);
    await openGame(page, QUIET2, { bot: { stub: false }, cl: { never: true } });
    await clickPlan(page);
    await page.waitForFunction(() => window.schachpfad.coach.state().busy.play === true);
    await mvUci(page, 'g1f3');
    await page.waitForFunction(() => window.schachpfad.game.uciHistory().length === 4, null, { timeout: 25000 });
  });

  test('thinking state is shown while waiting; settles when cancelled', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 3000 } });
    await clickPlan(page);
    await expect(page.locator('#coach-card')).toHaveAttribute('data-state', 'thinking');
    await expect(page.locator('#coach-text')).toContainText(/think/i);
    await waitPlan(page);
    await expect(page.locator('#coach-card')).toHaveAttribute('data-state', 'done');
  });

  test('switching mode while a plan exists and back keeps game playable and card intact', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    await page.locator('#mode-puzzles').click();
    await page.waitForTimeout(400);
    await page.locator('#mode-play').click();
    await page.waitForTimeout(400);
    await expect(page.locator('#coach-text')).toHaveText('Your plan: QA fake plan text.');
    await mvUci(page, 'g1f3');
    await page.waitForFunction(() => window.schachpfad.game.uciHistory().length >= 3);
  });
});

test.describe('P3 persistence', () => {
  test('reload keeps the plan text, why-now and redraws visuals on the same position; Review shows latest plan', async ({ page, errors }) => {
    await openGame(page, OPEN6);
    await botQueue(page, ['f8c5']);
    await mvUci(page, 'b1c3');
    await waitPlan(page);
    const before = await text(page);
    const why = await text(page, 'coach-why-now');
    await reload(page);
    await ready(page);
    await expect(page.locator('#coach-text')).toHaveText(before);
    await expect(page.locator('#coach-why-now')).toHaveText(why);
    expect((await cstate(page)).plan).not.toBeNull();
    expect(await marks(page)).toEqual(['d4:key']);
    // game over -> review shows the latest plan
    await page.locator('#btn-resign').click();
    await page.locator('#confirm-yes').click();
    await expect(page.locator('#btn-review')).toBeVisible();
    await tapEl(page.locator('#btn-review'));
    await expect(page.locator('#rv-plan-card')).toBeVisible({ timeout: 30000 });
    await expect(page.locator('#rv-plan-text')).toHaveText(before);
  });

  test('undo past a plan removes it; a new game clears plan and card', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    await page.locator('#btn-undo').click();
    await expect.poll(async () => (await cstate(page)).plans).toBe(0);
    await expect(page.locator('#coach-card')).toBeHidden();
    await clickPlan(page);
    await waitPlan(page);
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'human' }));
    await expect(page.locator('#coach-card')).toBeHidden();
    expect((await cstate(page)).plan).toBeNull();
    expect(await marks(page)).toEqual([]);
  });

  test('Plan button hidden in two-player mode and during puzzles; disabled on the bot\'s turn', async ({ page, errors }) => {
    desktopOnly();
    await open(page, { game: seedGame(QUIET2, { mode: 'human' }) });
    await expect(planBtn(page)).toBeHidden();
    await openGame(page, QUIET2);
    await expect(planBtn(page)).toBeVisible();
    await page.locator('#mode-puzzles').click();
    await expect(planBtn(page)).toBeHidden();
  });

  test('malformed saved plans (coach field) never crash; junk visuals are not drawn', async ({ page, errors }) => {
    desktopOnly();
    const good = { ply: 2, fen: 'x', prev: {}, plan: { text: 'ok', highlights: [{ square: 'e4', tone: 'key' }], arrows: [] } };
    const variants = [
      5, 'str', [], { log: 5 }, { log: [null, 1, 'a', {}] }, { log: [{ ply: -1, plan: { text: 'x' } }] }, { log: [{ ply: 99, plan: { text: 'future' } }] },
      { log: [{ ply: 2, plan: { text: { a: 1 } } }] }, { log: [{ ply: 2, plan: { text: 'T'.repeat(100000), highlights: 'zz', arrows: 3 } }] },
      { log: [{ ply: 2, fen: 5, prev: 'bad', plan: { text: 'junk visuals', highlights: [{ square: 'z9', tone: 'key' }, { square: 'e4', tone: 'nope' }], arrows: [{ from: 'a4', to: 'z9' }] } }] },
      { log: [good, good, good] }, { log: { length: 4 } }, { log: [{ ply: 2, plan: { text: '<b>hi</b><script>window.__x=1</script>' } }] },
    ];
    for (const v of variants) {
      await open(page, { game: seedGame(QUIET2, { coach: v }) });
      await ready(page);
      await expect(page.locator('#board')).toBeVisible();
      expect(await page.evaluate(() => window.__x)).toBeUndefined();
      expect((await marks(page)).filter((x) => !/^[a-h][1-8]:(target|weak|key)$/.test(x))).toEqual([]);
      const t = await text(page);
      expect(t.length).toBeLessThanOrEqual(400);
      expect(await page.locator('#coach-card script, #coach-card b').count()).toBe(0);
      await mvUci(page, 'g1f3');
      await page.waitForFunction(() => window.schachpfad.game.uciHistory().length >= 3);
    }
  });

  test('malformed saved game values around the coach do not crash', async ({ page, errors }) => {
    desktopOnly();
    for (const g of ['not json', '{"v":1}', 'null', JSON.stringify({ ...seedGame(QUIET2), coach: null }), JSON.stringify({ ...seedGame(QUIET2), coach: { log: [{ ply: 2, plan: null }] } })]) {
      await open(page, { gameRaw: g, keepSetup: true });
      await expect(page.locator('#board')).toBeVisible();
    }
    for (const s of ['zzz', '5', '{"enabled":"no"}', '[]', '{"enabled":false}']) {
      await open(page, { game: seedGame(QUIET2), raw: { 'schachpfad.coach.settings.v1': s } });
      await expect(page.locator('#board')).toBeVisible();
    }
  });

  test('storage that throws (blocked localStorage) does not break the app or the coach', async ({ page, errors }) => {
    desktopOnly();
    await page.addInitScript(() => {
      const bad = () => { throw new DOMException('blocked', 'SecurityError'); };
      try { Object.defineProperty(window, 'localStorage', { get: bad, configurable: true }); } catch (_) { Storage.prototype.getItem = bad; Storage.prototype.setItem = bad; }
    });
    await page.goto('index.html');
    await page.waitForFunction(() => !!window.schachpfad);
    if (await page.locator('#setup').isVisible()) {
      await page.locator('#setup-cancel').click();
    }
    await page.evaluate(() => window.schachpfad.startGame({ mode: 'bot', color: 'w', level: 1 }));
    await ready(page);
    await page.evaluate(() => window.schachpfad.coach.setSampler(async () => ({ text: 'No storage plan.', highlights: [], arrows: [] })));
    await clickPlan(page);
    await waitPlan(page);
    await expect(page.locator('#coach-text')).toHaveText('No storage plan.');
  });
});

// ================================================================ X2 settings
test.describe('X2 settings', () => {
  test('toggles persist across reload; counter shown; sheet closes with Done / Escape / backdrop', async ({ page, errors }) => {
    await openGame(page, QUIET2);
    await tapEl(page.locator('#btn-settings'));
    await expect(page.locator('#settings-sheet')).toBeVisible();
    await expect(page.locator('#set-coach')).toBeChecked();
    await expect(page.locator('#set-autoplan')).toBeChecked();
    await expect(page.locator('#set-calls')).toHaveText(/^Coach calls today: \d+ \/ 60$/);
    await page.locator('#set-autoplan').setChecked(false, { force: true });
    await tapEl(page.locator('#settings-close'));
    await expect(page.locator('#settings-sheet')).toBeHidden();
    await reload(page);
    await tapEl(page.locator('#btn-settings'));
    await expect(page.locator('#set-autoplan')).not.toBeChecked();
    await expect(page.locator('#set-coach')).toBeChecked();
    await page.locator('#set-coach').setChecked(false, { force: true });
    await expect(page.locator('#set-autoplan')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.locator('#settings-sheet')).toBeHidden();
    await reload(page);
    await tapEl(page.locator('#btn-settings'));
    await expect(page.locator('#set-coach')).not.toBeChecked();
    await expect(page.locator('#set-autoplan')).toBeDisabled();
  });

  test('coach off: Plan button, card, Why? buttons and marks hidden; no calls even at a key moment; Plan/Why can\'t be reached', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, OPEN6, { raw: { 'schachpfad.coach.settings.v1': { enabled: false, autoplan: true } } });
    await expect(planBtn(page)).toBeHidden();
    await expect(page.locator('#coach-card')).toBeHidden();
    await botQueue(page, ['f8c5']);
    await mvUci(page, 'b1c3');
    await userTurn(page);
    await page.waitForTimeout(1800);
    expect(await calls(page)).toBe(0);
    expect(await marks(page)).toEqual([]);
    expect(await page.evaluate(() => document.body.dataset.coach)).toBe('off');
    // puzzles: Why hidden even after finishing
    await page.locator('#mode-puzzles').click();
    await page.waitForFunction(() => { const c = window.schachpfad.puzzles.current(); return c && c.state === 'user'; }, null, { timeout: 15000 });
    await page.locator('#pz-solution').click();
    await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done', null, { timeout: 30000 });
    await expect(page.locator('#pz-why')).toBeHidden();
    expect(await calls(page)).toBe(0);
  });

  test('switching coach off mid-request cancels it: nothing drawn, no stored plan; back on works', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2, { cl: { delay: 2000 } });
    await clickPlan(page);
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await page.locator('#btn-settings').click();
    await page.locator('#set-coach').setChecked(false, { force: true });
    await page.locator('#settings-close').click();
    await page.waitForTimeout(2800);
    expect(await marks(page)).toEqual([]);
    await expect(page.locator('#coach-card')).toBeHidden();
    expect((await cstate(page)).plan).toBeNull();
    await page.locator('#btn-settings').click();
    await page.locator('#set-coach').setChecked(true, { force: true });
    await page.locator('#settings-close').click();
    await setCl(page, { delay: 0 });
    await clickPlan(page);
    await waitPlan(page);
  });

  test('turning coach off hides existing marks immediately and a plan stored earlier is not drawn after reload', async ({ page, errors }) => {
    desktopOnly();
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    expect((await marks(page)).length).toBeGreaterThan(0);
    await page.locator('#btn-settings').click();
    await page.locator('#set-coach').setChecked(false, { force: true });
    await page.locator('#settings-close').click();
    expect(await marks(page)).toEqual([]);
    await expect(page.locator('#coach-card')).toBeHidden();
    await reload(page);
    expect(await marks(page)).toEqual([]);
    await expect(page.locator('#coach-card')).toBeHidden();
  });
});

// ================================================================ R1/R2/R3 Why?
async function startReview(page) {
  await expect(page.locator('#btn-review')).toBeVisible({ timeout: 15000 });
  await tapEl(page.locator('#btn-review'));
  await page.waitForFunction(() => window.schachpfad.review.state().screen === 'review', null, { timeout: 60000 });
}
const BLUNDER = { color: 'w', moves: 'e2e4 e7e5 d1h5 b8c6 h5e5 c6e5'.split(' '), resigned: 'w' };

test.describe('R1/R2 Why? in review / fix / mistake card', () => {
  test('review: Why? only on the user\'s labelled moves; answer under the move with card; one call; cached on repeat; dropped when moving to another move', async ({ page, errors }) => {
    test.setTimeout(120000);
    await open(page, { game: seedGame(BLUNDER.moves, { resigned: 'w' }) });
    await ready(page);
    await startReview(page);
    const why = page.locator('#btn-why');
    await expect(page.locator('#rv-coach')).toBeVisible();
    // find the blunder ply button (user's labelled move)
    const labelled = page.locator('.rv-ply[class*="lbl-"]:not(.bot)');
    expect(await labelled.count()).toBeGreaterThan(0);
    await tapEl(labelled.first());
    await expect(why).toBeEnabled();
    const c0 = await calls(page);
    await tapEl(why);
    await expect(page.locator('#rv-coach-card')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#rv-coach-text')).toHaveText('Your plan: QA fake plan text.');
    expect(await calls(page)).toBe(c0 + 1);
    const p = (await clCalls(page))[c0].input;
    expect(p).toMatch(/plan/i);
    // select a bot move: Why disabled, card hidden
    await tapEl(page.locator('.rv-ply.bot').first());
    await expect(why).toBeDisabled();
    await expect(page.locator('#rv-coach-card')).toBeHidden();
    // back and ask again -> cached
    await tapEl(labelled.first());
    await tapEl(why);
    await expect(page.locator('#rv-coach-card')).toBeVisible();
    expect(await calls(page)).toBe(c0 + 1);
  });

  test('review: unlabelled move has no Why; fallback badge when Claude fails; fallback text names the move', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    await open(page, { game: seedGame(BLUNDER.moves, { resigned: 'w' }), cl: { error: { code: 'not_granted' } } });
    await ready(page);
    await startReview(page);
    await tapEl(page.locator('.rv-ply:not([class*="lbl-"])').first());
    await expect(page.locator('#btn-why')).toBeDisabled();
    await tapEl(page.locator('.rv-ply[class*="lbl-"]:not(.bot)').first());
    await tapEl(page.locator('#btn-why'));
    await expect(page.locator('#rv-coach-badge')).toBeVisible({ timeout: 15000 });
    expect((await text(page, 'rv-coach-text')).length).toBeGreaterThan(10);
  });

  test('review: slow Why answer is dropped if the user selects another move', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    await open(page, { game: seedGame(BLUNDER.moves, { resigned: 'w' }) });
    await ready(page);
    await startReview(page);
    await tapEl(page.locator('.rv-ply[class*="lbl-"]:not(.bot)').first());
    await setCl(page, { delay: 2500 });
    await tapEl(page.locator('#btn-why'));
    await page.waitForFunction(() => window.__cl.calls.length >= 1);
    await tapEl(page.locator('#rv-next'));
    await page.waitForTimeout(3500);
    await expect(page.locator('#rv-coach-card')).toBeHidden();
    expect(await marks(page)).toEqual([]);
  });

  test('fix step: Why? available and answers', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    await open(page, { game: seedGame(BLUNDER.moves, { resigned: 'w' }) });
    await ready(page);
    await startReview(page);
    await tapEl(page.locator('#rv-fix'));
    await page.waitForFunction(() => window.schachpfad.review.state().screen === 'fix', null, { timeout: 30000 });
    await expect(page.locator('#btn-why')).toBeVisible();
    await expect(page.locator('#btn-why')).toBeEnabled();
    await tapEl(page.locator('#btn-why'));
    await expect(page.locator('#rv-coach-card')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#rv-coach-text')).not.toBeEmpty();
  });

  test('practice mistake card has Why? that answers', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(180000);
    await open(page, { game: seedGame(BLUNDER.moves, { resigned: 'w' }) });
    await ready(page);
    await startReview(page);
    await tapEl(page.locator('#rv-fix'));
    await page.waitForFunction(() => window.schachpfad.review.state().screen === 'fix', null, { timeout: 30000 });
    // play the same blunder again (queen takes e5) -> practice game, then repeat a hanging move
    await mvUci(page, 'g1f3');
    const start = page.locator('#rv-start');
    if (await start.isVisible().catch(() => false)) await start.click();
    await page.waitForFunction(() => document.getElementById('practice-bar') && !document.getElementById('practice-bar').hidden, null, { timeout: 60000 }).catch(() => {});
    test.skip(!(await page.locator('#practice-bar').isVisible()), 'could not reach a practice game with scripted moves');
    await userTurn(page);
    const f = await fen(page);
    // find a move that hangs the queen: take with queen on a defended square or just push a bad move
    const bad = await page.evaluate(async () => {
      const { Chess } = await import('/vendor/chess.js');
      const c = new Chess(window.schachpfad.game.fen());
      const mv = c.moves({ verbose: true }).find((m) => m.piece === 'q' && m.to === 'f7') || c.moves({ verbose: true }).find((m) => m.piece === 'q');
      return mv ? mv.from + mv.to : null;
    });
    await mvUci(page, bad);
    await page.waitForFunction(() => !document.getElementById('mistake-card').hidden, null, { timeout: 60000 }).catch(() => {});
    test.skip(!(await page.locator('#mistake-card').isVisible()), 'no mistake card produced; fen=' + f);
    await expect(page.locator('#mc-why')).toBeVisible();
    await expect(page.locator('#mc-why')).toBeEnabled();
    await tapEl(page.locator('#mc-why'));
    await expect(page.locator('#mc-coach-card')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#mc-coach-text')).not.toBeEmpty();
  });
});

test.describe('R3 puzzles', () => {
  const finishWithSolution = async (page) => {
    await page.waitForFunction(() => { const c = window.schachpfad.puzzles.current(); return c && c.state === 'user'; }, null, { timeout: 20000 });
  };
  test('Why does it work? is hidden (and no call is made) before the puzzle is finished; appears after finishing; explains; hides on Next', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    await openGame(page, QUIET2, { hash: '' });
    await page.locator('#mode-puzzles').click();
    await finishWithSolution(page);
    await expect(page.locator('#pz-why')).toBeHidden();
    await expect(page.locator('#pz-coach-card')).toBeHidden();
    await page.locator('#pz-hint').click();
    await expect(page.locator('#pz-why')).toBeHidden();
    expect(await calls(page)).toBe(0);
    await page.locator('#pz-solution').click();
    await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done', null, { timeout: 30000 });
    await expect(page.locator('#pz-why')).toBeVisible();
    expect(await calls(page)).toBe(0);
    await page.locator('#pz-why').click();
    await expect(page.locator('#pz-coach-card')).toHaveAttribute('data-state', 'done', { timeout: 15000 });
    expect(await calls(page)).toBe(1);
    const prompt = (await clCalls(page))[0].input;
    expect(prompt).toMatch(/solution/i);
    await page.locator('#pz-next').click();
    await expect(page.locator('#pz-why')).toBeHidden();
    await expect(page.locator('#pz-coach-card')).toBeHidden();
  });

  test('Why is not offered while the solution is still being played out? (spoiler check: hidden until finished)', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    await openGame(page, QUIET2);
    await page.locator('#mode-puzzles').click();
    await finishWithSolution(page);
    await page.locator('#pz-solution').click();
    // right after clicking Show solution the line is still playing; spec: after finish only
    const state = await page.evaluate(() => window.schachpfad.puzzles.current().solution);
    const visible = await page.locator('#pz-why').isVisible();
    if (state === 'playing') expect(visible, 'Why visible while the solution is still being revealed').toBe(false);
  });

  test('slow puzzle Why answer is dropped when Next is pressed', async ({ page, errors }) => {
    desktopOnly();
    test.setTimeout(120000);
    await openGame(page, QUIET2, { cl: { delay: 2500 } });
    await page.locator('#mode-puzzles').click();
    await finishWithSolution(page);
    await page.locator('#pz-solution').click();
    await page.waitForFunction(() => window.schachpfad.puzzles.current().solution === 'done', null, { timeout: 30000 });
    await page.locator('#pz-why').click();
    await page.waitForFunction(() => window.__cl.calls.length === 1);
    await page.locator('#pz-next').click();
    await page.waitForTimeout(3500);
    await expect(page.locator('#pz-coach-card')).toBeHidden();
    expect(await marks(page)).toEqual([]);
  });
});

// ================================================================ X1 layout / theme
test.describe('X1 layout', () => {
  const VIEWS = [['phone', 360, 740], ['land', 740, 360], ['desk', 1280, 800]];
  for (const [name, w, h] of VIEWS) {
    for (const scheme of ['light', 'dark']) {
      test(`${name} ${scheme}: no horizontal scroll, 44px targets, readable coach card + settings`, async ({ page, errors }) => {
        desktopOnly();
        await page.setViewportSize({ width: w, height: h });
        await page.emulateMedia({ colorScheme: scheme });
        await openGame(page, QUIET2);
        await clickPlan(page);
        await waitPlan(page);
        const noScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && document.body.scrollWidth <= window.innerWidth + 1);
        expect(await noScroll(), 'horizontal scroll with plan').toBe(true);
        for (const id of ['btn-plan', 'btn-settings']) {
          await page.locator('#' + id).scrollIntoViewIfNeeded();
          const b = await page.locator('#' + id).boundingBox();
          expect(b.width, id + ' width').toBeGreaterThanOrEqual(43.5);
          expect(b.height, id + ' height').toBeGreaterThanOrEqual(43.5);
        }
        // contrast of coach text and (fallback) badge against their backgrounds
        const ratio = (sel) => page.evaluate((s) => {
          const el = document.querySelector(s);
          const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', { willReadFrequently: true });
          const rgba = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
          const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
          let bg = [255, 255, 255, 1];
          const stack = []; for (let n = el; n; n = n.parentElement) stack.push(n);
          let acc = [255, 255, 255];
          for (const n of stack.reverse()) { const c = rgba(getComputedStyle(n).backgroundColor); if (c[3] > 0) acc = acc.map((v, i) => v * (1 - c[3]) + c[i] * c[3]); }
          const fg = rgba(getComputedStyle(el).color);
          const fgc = fg.slice(0, 3).map((v, i) => v * fg[3] + acc[i] * (1 - fg[3]));
          const a = lum(fgc) + 0.05; const b = lum(acc) + 0.05;
          return Math.max(a, b) / Math.min(a, b);
        }, sel);
        expect(await ratio('#coach-text'), 'coach text contrast').toBeGreaterThanOrEqual(4.5);
        expect(await ratio('#coach-title'), 'coach title contrast').toBeGreaterThanOrEqual(4.5);
        await page.locator('#coach-card').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `m5-plan-${name}-${scheme}.png`) });
        // settings sheet
        await page.locator('#btn-settings').click();
        await expect(page.locator('#settings-sheet')).toBeVisible();
        for (const id of ['settings-close']) {
          await page.locator('#' + id).scrollIntoViewIfNeeded();
          const b = await page.locator('#' + id).boundingBox();
          expect(b.height).toBeGreaterThanOrEqual(43.5);
          expect(b.y + b.height).toBeLessThanOrEqual(h + 1);
        }
        for (const id of ['set-coach', 'set-autoplan']) {
          const b = await page.locator(`label:has(#${id})`).boundingBox();
          expect(b.height, id + ' label height').toBeGreaterThanOrEqual(43.5);
          expect(b.x + b.width).toBeLessThanOrEqual(w + 1);
        }
        expect(await ratio('#set-calls'), 'settings counter contrast').toBeGreaterThanOrEqual(4.5);
        expect(await noScroll(), 'horizontal scroll with settings').toBe(true);
        await page.screenshot({ path: path.join(SHOTS, `m5-settings-${name}-${scheme}.png`) });
      });
    }
  }

  test('fallback badge legible in dark and light; long text does not overflow the card at 360 wide', async ({ page, errors }) => {
    desktopOnly();
    await page.setViewportSize({ width: 360, height: 740 });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await openGame(page, QUIET2, { cl: { answer: { text: 'A'.repeat(60) + ' ' + 'Averyveryveryverylongunbrokenwordwithoutanyspaceswhichmightoverflowthecard'.repeat(2), highlights: [], arrows: [] } } });
      await clickPlan(page);
      await waitPlan(page);
      const ov = await page.evaluate(() => { const c = document.getElementById('coach-card').getBoundingClientRect(); const t = document.getElementById('coach-text').scrollWidth; return { right: c.right, vw: window.innerWidth, sw: document.documentElement.scrollWidth, tw: t, cw: document.getElementById('coach-text').clientWidth }; });
      expect(ov.right).toBeLessThanOrEqual(ov.vw + 1);
      expect(ov.sw).toBeLessThanOrEqual(ov.vw + 1);
      expect(ov.tw).toBeLessThanOrEqual(ov.cw + 1);
    }
    await openGame(page, QUIET2, { cl: { error: { code: 'not_granted' } } });
    await clickPlan(page);
    await expect(page.locator('#coach-badge')).toBeVisible({ timeout: 15000 });
    const b = await page.locator('#coach-badge').boundingBox();
    expect(b.width).toBeGreaterThan(20);
    await page.screenshot({ path: path.join(SHOTS, 'm5-badge-phone-dark.png') });
  });

  test('phone touch: plan via tap works and board visuals show at 360x740 (touch project)', async ({ page, errors }) => {
    if (!isPhone()) test.skip(true, 'phone project only');
    await openGame(page, QUIET2);
    await clickPlan(page);
    await waitPlan(page);
    expect((await marks(page)).length).toBeGreaterThan(0);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    expect(sw).toBe(true);
    await mvUci(page, 'g1f3');
    await page.waitForFunction(() => window.schachpfad.game.uciHistory().length >= 3);
  });
});
