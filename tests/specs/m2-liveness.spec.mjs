// Liveness without false crashes: heartbeat for long / depth-only searches, longer restart limits.
import { test as base, expect } from '@playwright/test';
import { routeCdn } from './helpers.mjs';

const FEN = 'r2q1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 9';

const test = base.extend({
  open: async ({ page }, use) => {
    await routeCdn(page);
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await use(async (url = 'index.html') => {
      await page.goto(url);
      await page.waitForFunction(() => !!window.schachpfad);
      if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
      await page.waitForFunction(() => window.schachpfad.engineState === 'ready', null, { timeout: 30000 });
      return page;
    });
    expect(errors, 'console / page errors').toEqual([]);
  },
});

/** In the page: hide all "info" output of the current worker (a long silent iteration), keep heartbeats. */
const SILENCE_INFO = () => {
  const { engine } = window.schachpfad;
  const w = engine.worker;
  const orig = w.onmessage;
  w.onmessage = (ev) => { if (typeof ev.data === 'string' && ev.data.startsWith('info')) return; orig(ev); };
};

test('L1 long analysis with 9 s of output silence is NOT treated as a crash (heartbeat keeps it alive)', async ({ open }) => {
  test.setTimeout(60000);
  const page = await open();
  const r = await page.evaluate(async ({ fen, silence }) => {
    const { engine } = window.schachpfad;
    // eslint-disable-next-line no-new-func
    new Function(`(${silence})()`)();
    const t0 = performance.now();
    const timed = await engine.analyse(fen, { movetime: 9000, multipv: 3 });
    return { ms: performance.now() - t0, crashes: engine.crashes, ok: Array.isArray(timed) };
  }, { fen: FEN, silence: SILENCE_INFO.toString() });
  expect(r.crashes).toBe(0);
  expect(r.ok).toBe(true);
  expect(r.ms).toBeGreaterThan(8500);
});

test('L1 depth-only analysis with silent iterations completes without a false crash', async ({ open }) => {
  test.setTimeout(90000);
  const page = await open();
  const r = await page.evaluate(async ({ fen, silence }) => {
    const { engine } = window.schachpfad;
    new Function(`(${silence})()`)();
    const t0 = performance.now();
    const lines = await engine.analyse(fen, { depth: 22, multipv: 3 });
    return { ms: performance.now() - t0, crashes: engine.crashes, ok: Array.isArray(lines) };
  }, { fen: FEN, silence: SILENCE_INFO.toString() });
  test.info().annotations.push({ type: 'depth-22 ms', description: String(Math.round(r.ms)) });
  expect(r.crashes).toBe(0);
  expect(r.ok).toBe(true);
});

test('L2 a worker that dies during a long analysis is found by the missing heartbeat (~8 s)', async ({ open }) => {
  test.setTimeout(60000);
  const page = await open();
  const r = await page.evaluate(async (fen) => {
    const { engine } = window.schachpfad;
    const p = engine.analyse(fen, { depth: 60, multipv: 1 });
    while (!(engine.current && engine.current.searching)) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 500));
    engine.worker.terminate();
    const t0 = performance.now();
    while (engine.crashes === 0 && performance.now() - t0 < 20000) await new Promise((res) => setTimeout(res, 50));
    const ms = performance.now() - t0;
    const last = engine.lastCrash;
    engine.stop('analysis'); // end the retried endless search
    const result = await p;
    return { ms, last, crashes: engine.crashes, result };
  }, FEN);
  expect(r.crashes).toBe(1);
  expect(r.last).toContain('no heartbeat for 8 s');
  expect(r.ms).toBeGreaterThan(7000);
  expect(r.ms).toBeLessThan(10000);
  expect(r.result).toBeNull();
});

test('L3 after a crash the JS build gets a longer boot limit (slow restart still succeeds)', async ({ open, page }, info) => {
  test.skip(info.project.name !== 'desktop', 'slow boot simulated once');
  test.setTimeout(90000);
  await open('index.html#engine-asm');
  const before = await page.evaluate(() => window.schachpfad.engine._bootLimits());
  expect(before).toEqual({ budget: 20000, timeout: { wasm: 8000, asm: 12000 } });
  // from now on the JS build takes 14 s to download (more than the first-start limit of 12 s)
  await page.route('**/vendor/stockfish/stockfish-19-asm.js', async (route) => {
    await new Promise((res) => setTimeout(res, 14000));
    await route.continue();
  });
  const r = await page.evaluate(async (fen) => {
    const { engine } = window.schachpfad;
    const p = engine.bestMove(fen, { level: 3 });
    while (!(engine.current && engine.current.searching)) await new Promise((res) => setTimeout(res, 10));
    engine.worker.terminate();
    const t0 = performance.now();
    const m = await p;
    return { m, ms: performance.now() - t0, crashes: engine.crashes, mode: engine.mode, limits: engine._bootLimits(), attempts: engine.diagnostics().attempts.map((a) => `${a.path}/${a.source}:${a.ok}`) };
  }, FEN);
  expect(r.crashes).toBe(1);
  expect(r.limits).toEqual({ budget: 45000, timeout: { wasm: 8000, asm: 25000 } });
  expect(r.m && r.m.from).toMatch(/^[a-h][1-8]$/);
  expect(r.mode).toBe('asm');
  expect(r.ms).toBeGreaterThan(14000);
  expect(r.attempts.at(-1)).toBe('asm/local:true');
});

for (const [name, hash] of [['WASM', 'index.html'], ['asm.js', 'index.html#engine-asm']]) {
  test(`L0 heartbeat pings keep arriving DURING a long search (${name})`, async ({ open }, info) => {
    test.skip(info.project.name !== 'desktop', 'measured once');
    test.setTimeout(150000);
    const page = await open(hash);
    const r = await page.evaluate(async (fen) => {
      const { engine } = window.schachpfad;
      const pings = [];
      let infoCount = 0;
      engine.worker.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'alive') pings.push(performance.now());
        else if (typeof ev.data === 'string' && ev.data.startsWith('info')) infoCount++;
      });
      const t0 = performance.now();
      const lines = await engine.analyse(fen, { depth: 20, multipv: 3 });
      const t1 = performance.now();
      const inside = pings.filter((t) => t >= t0 && t <= t1);
      let maxGap = 0;
      const pts = [t0, ...inside, t1];
      for (let i = 1; i < pts.length; i++) maxGap = Math.max(maxGap, pts[i] - pts[i - 1]);
      return { mode: engine.mode, ms: t1 - t0, pingsDuring: inside.length, maxGap, infoCount, crashes: engine.crashes, ok: Array.isArray(lines) };
    }, FEN);
    info.annotations.push({ type: `${name} depth-20 pings`, description: JSON.stringify(r) });
    console.log(`PINGS ${name}: ${JSON.stringify(r)}`);
    expect(r.crashes).toBe(0);
    expect(r.ok).toBe(true);
    expect(r.pingsDuring).toBeGreaterThanOrEqual(Math.floor(r.ms / 1000) - 1);
    expect(r.maxGap).toBeLessThan(3000);
  });
}
