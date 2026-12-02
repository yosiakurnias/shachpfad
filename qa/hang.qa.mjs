import { test, expect } from '@playwright/test';
import { routeCdn } from './cdn.mjs';
test('tier C fetch hangs', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop');
  test.setTimeout(60000);
  const ctx = page.context();
  await routeCdn(ctx);
  await ctx.route('**/engine-worker.js*', async (route) => {
    if (route.request().resourceType() === 'fetch') return; // tier C text fetch never answers
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), 'content-type': 'text/plain', 'x-content-type-options': 'nosniff' } });
  });
  const t0 = Date.now();
  await page.goto('index.html');
  await page.waitForFunction(() => !!window.schachpfad);
  const done = await page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 40000 }).then(() => 'settled', () => 'STILL LOADING');
  const s = await page.evaluate(() => ({ st: window.schachpfad.engineState, label: document.getElementById('engine-info').textContent, att: window.schachpfad.engine.diagnostics().attempts.map((a) => `${a.tier}/${a.path} ${a.ok} ${a.ms} ${a.error.slice(0, 60)}`) }));
  console.log('\nRESULT', done, Date.now() - t0, 'ms', JSON.stringify(s, null, 1));
  expect(done, 'init must settle within the 20 s budget').toBe('settled');
});
