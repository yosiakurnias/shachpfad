// Try to make the liveness check (silence -> crash) fire falsely: slow CPU + JS build + long searches.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeCdn } from './cdn.mjs';
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'm2-report');

for (const [hash, rate, budget] of [['#engine-asm', 1, 400000], ['#engine-asm', 6, 2400000], ['', 1, 400000]]) {
  test(`liveness: ${hash || 'wasm'} cpu x${rate}`, async ({ page }) => {
    test.skip(test.info().project.name !== 'desktop', 'desktop only');
    test.setTimeout(budget); // x6 = 12 busy workers on 2 cores: passed with 0 crashes in ~1700 s
    await routeCdn(page.context());
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto('index.html' + hash);
    await page.waitForFunction(() => window.schachpfad && window.schachpfad.engineState !== 'loading', null, { timeout: 60000 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    // CDP CPU throttling does not reach Web Workers, so also starve the CPU with busy workers
    const cores = (await import('node:os')).cpus().length;
    await page.evaluate((n) => {
      const src = URL.createObjectURL(new Blob(['for(;;){}'], { type: 'text/javascript' }));
      window.__hogs = Array.from({ length: n }, () => new Worker(src));
    }, rate > 1 ? cores * rate : 0);
    const r = await page.evaluate(async () => {
      const e = window.schachpfad.engine;
      const lines = [];
      const FENS = ['r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4', 'r2q1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 9', '8/5pk1/6p1/3P4/5P2/6P1/1r5P/3R2K1 w - - 0 40'];
      const out = { moves: [], analyse: [] };
      for (const lv of [1, 3, 6, 8, 9, 10, 10, 10]) {
        const t = performance.now();
        let m; try { m = await e.bestMove(FENS[lv % 3], { level: lv }); } catch (x) { m = { err: x.message }; }
        out.moves.push({ lv, ms: Math.round(performance.now() - t), m: m && (m.san || m.err) });
      }
      for (const opts of [{ depth: 18, multipv: 3 }, { movetime: 8000, multipv: 3 }, { depth: 22 }]) {
        const t = performance.now();
        let a; try { a = await e.analyse(FENS[1], opts); } catch (x) { a = { err: x.message }; }
        out.analyse.push({ opts, ms: Math.round(performance.now() - t), res: a && (a.err || `${a.length} lines, depth ${a[0] && a[0].depth}`) });
      }
      // speed probe: nps from a 1 s search
      const nps = await new Promise((res) => {
        let last = 0;
        const w = e.worker; if (!w) { res('no worker'); return; } const prev = w.onmessage;
        w.onmessage = (ev) => { if (typeof ev.data === 'string') { const m = ev.data.match(/ nps (\d+)/); if (m) last = Number(m[1]); } prev(ev); };
        e.analyse(FENS[0], { movetime: 1000 }).then(() => { w.onmessage = prev; res(last); }, (x) => res('ERR ' + x.message));
      });
      const d = e.diagnostics();
      (window.__hogs || []).forEach((w) => w.terminate());
      return { ...out, nps, crashes: d.crashes, lastCrash: d.lastCrash, restarts: e.restarts, mode: d.mode };
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    fs.writeFileSync(path.join(OUT, `liveness-${(hash || '#wasm').slice(1)}-x${rate}.json`), JSON.stringify(r, null, 1));
    console.log(`\n### ${hash || 'wasm'} x${rate}: crashes=${r.crashes} restarts=${r.restarts} nps=${r.nps} last=${r.lastCrash}\n moves=${JSON.stringify(r.moves)}\n analyse=${JSON.stringify(r.analyse)}`);
    expect(errors).toEqual([]);
    expect(r.crashes, r.lastCrash).toBe(0);
  });
}
