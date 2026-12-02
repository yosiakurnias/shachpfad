import { test, expect } from '@playwright/test';
import { routeCdn } from './cdn.mjs';
test('liveness false positive proof: asm depth-18 analyse completes when silence limit is lifted', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop', 'desktop only');
  test.setTimeout(300000);
  await routeCdn(page.context());
  await page.goto('index.html#engine-asm');
  await page.waitForFunction(() => window.schachpfad && window.schachpfad.engineState === 'ready', null, { timeout: 60000 });
  const r = await page.evaluate(async () => {
    const e = window.schachpfad.engine;
    const F = 'r2q1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 9';
    // record the longest gap between engine lines
    let lastT = 0, maxGap = 0; const w = e.worker; const prev = w.onmessage;
    w.onmessage = (ev) => { if (typeof ev.data === 'string') { const t = performance.now(); if (lastT) maxGap = Math.max(maxGap, t - lastT); lastT = t; } prev(ev); };
    e.silenceMs = 120000;
    const t0 = performance.now();
    const a = await e.analyse(F, { depth: 18, multipv: 3 }).catch((x) => ({ err: x.message }));
    const lifted = { ms: Math.round(performance.now() - t0), maxGapMs: Math.round(maxGap), res: a.err || `${a.length} lines depth ${a[0].depth}`, crashes: e.diagnostics().crashes };
    e.silenceMs = 0;
    const t1 = performance.now();
    const b = await e.analyse(F, { depth: 18, multipv: 3 }).catch((x) => ({ err: x.message }));
    const defaults = { ms: Math.round(performance.now() - t1), res: b.err || `${b.length} lines depth ${b[0].depth}`, crashes: e.diagnostics().crashes };
    return { lifted, defaults };
  });
  console.log('\nPROOF', JSON.stringify(r));
  expect(r.lifted.res).toMatch(/3 lines depth 18/);
  expect(r.lifted.maxGapMs, 'a healthy engine was silent longer than the 5 s liveness limit').toBeLessThan(5000);
  expect(r.defaults.crashes, 'default liveness limit declares a healthy engine crashed').toBe(0);
});
