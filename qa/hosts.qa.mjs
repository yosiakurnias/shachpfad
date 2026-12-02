// Host simulations for the engine start-up tiers (M2 hotfix). Desktop project only.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeCdn, CDN_URLS, isAllowed } from './cdn.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'm2-report');
const ORIGIN = 'http://127.0.0.1:4199/';
const HOSTLIKE = "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net/npm/ https://unpkg.com; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'";

/**
 * scenario: { pageCsp, workerCsp, allCsp, workerMime, acao, wasmHang, cdnHang, frame }
 */
async function run(page, sc) {
  const ctx = page.context();
  const foreign = [];
  const errors = [];
  ctx.on('request', (r) => { if (!isAllowed(r.url())) foreign.push(r.url()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  // CDN (optionally hanging). Later routes take precedence in Playwright.
  await routeCdn(ctx);
  if (sc.wasmHang || sc.cdnHang) await ctx.route(CDN_URLS[0], () => { /* never answer */ });
  if (sc.cdnHang) await ctx.route(CDN_URLS[1], () => { /* never answer */ });
  // own files with extra headers
  await ctx.route(/^http:\/\/127\.0\.0\.1:4199\/.*/, async (route) => {
    const url = route.request().url();
    if (url.endsWith('/qa-host.html')) {
      return route.fulfill({ status: 200, contentType: 'text/html', body: `<!DOCTYPE html><title>host</title><iframe id="f" sandbox="${sc.frame}" src="index.html" style="width:360px;height:740px;border:0"></iframe>` });
    }
    const res = await route.fetch();
    const headers = { ...res.headers() };
    const isWorker = /engine-worker\.js/.test(url);
    const isHtml = /index\.html|\/$/.test(new URL(url).pathname);
    if (sc.allCsp) headers['content-security-policy'] = sc.allCsp;
    if (sc.pageCsp && isHtml) headers['content-security-policy'] = sc.pageCsp;
    if (sc.workerCsp && isWorker) headers['content-security-policy'] = sc.workerCsp;
    if (sc.workerMime && isWorker) { headers['content-type'] = sc.workerMime; headers['x-content-type-options'] = 'nosniff'; }
    if (sc.acao) headers['access-control-allow-origin'] = '*';
    return route.fulfill({ response: res, headers });
  });
  const t0 = Date.now();
  await page.goto(sc.frame !== undefined ? 'qa-host.html' : 'index.html');
  let target = page;
  if (sc.frame !== undefined) {
    await page.waitForTimeout(500);
    target = page.frames().find((f) => f !== page.mainFrame());
  }
  let loaded = true;
  try { await target.waitForFunction(() => !!window.schachpfad, null, { timeout: 8000 }); } catch (_) { loaded = false; }
  if (!loaded) return { loaded, errors, foreign, ms: Date.now() - t0 };
  await target.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 40000 });
  const ms = Date.now() - t0;
  const info = await target.evaluate(async () => {
    const s = window.schachpfad;
    const d = s.engine.diagnostics();
    let move = null;
    if (s.engineState === 'ready') {
      const t = performance.now();
      const m = await s.engine.bestMove('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', { level: 5 });
      move = m && `${m.san} in ${Math.round(performance.now() - t)} ms`;
    }
    return {
      state: s.engineState, label: document.getElementById('engine-info').textContent,
      detailsShown: !document.getElementById('engine-details').hidden,
      attempts: d.attempts.map((a) => `${a.tier}/${a.path} ${a.ok ? 'OK' : 'FAIL'} ${a.ms}ms ${a.error ? '- ' + a.error.slice(0, 90) : ''}`),
      kind: d.kind, mode: d.mode, csp: d.cspViolations.length, move,
      msg: document.getElementById('engine-msg').hidden ? null : document.getElementById('engine-msg').textContent,
    };
  });
  return { loaded, ms, ...info, errors, foreign };
}

const SCENARIOS = {
  baseline: {},
  workerFileCsp_selfOnly: { workerCsp: "script-src 'self'; connect-src 'self'" },
  pageCsp_noWasmEval_workerFileOpen: { pageCsp: "script-src 'self' https://unpkg.com; worker-src 'self' blob:; connect-src 'self' https://unpkg.com" },
  allCsp_noWasmEval: { allCsp: "script-src 'self' https://unpkg.com; worker-src 'self' blob:; connect-src 'self' https://unpkg.com" },
  allCsp_noBlobWorkers_selfOnly: { allCsp: "script-src 'self'; worker-src 'self'; connect-src 'self'" },
  hostlike_connectSelf: { allCsp: HOSTLIKE },
  hostlike_plusWasmEval: { allCsp: HOSTLIKE.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'") },
  hostlike_plusWasmEval_connectUnpkg: { allCsp: HOSTLIKE.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'").replace("connect-src 'self'", "connect-src 'self' https://unpkg.com") },
  workerWrongMime: { workerMime: 'text/plain' },
  wasmDownloadHangs: { wasmHang: true },
  cdnHangsCompletely: { cdnHang: true },
  sandboxIframe_noCors: { frame: 'allow-scripts' },
  sandboxIframe_withCors: { frame: 'allow-scripts', acao: true },
  sandboxIframe_sameOrigin: { frame: 'allow-scripts allow-same-origin' },
};

for (const [name, sc] of Object.entries(SCENARIOS)) {
  test(`host: ${name}`, async ({ page }) => {
    test.skip(test.info().project.name !== 'desktop', 'desktop only');
    test.setTimeout(90000);
    const r = await run(page, sc);
    fs.writeFileSync(path.join(OUT, `host-${name}.json`), JSON.stringify(r, null, 1));
    console.log(`\n### ${name}: loaded=${r.loaded} ${r.ms}ms state=${r.state} kind=${r.kind} mode=${r.mode} label="${r.label}" move=${r.move}\n  ${(r.attempts || []).join('\n  ')}\n  errors=${JSON.stringify(r.errors)} foreign=${JSON.stringify(r.foreign)}`);
    expect(r.foreign).toEqual([]);
    if (r.loaded) expect(r.ms).toBeLessThan(25000);
  });
}

test('diagnostics panel at 360px + Copy details (granted / denied)', async ({ browser }) => {
  test.skip(test.info().project.name !== 'desktop', 'desktop only');
  for (const grant of [true, false]) {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, permissions: grant ? ['clipboard-read', 'clipboard-write'] : [] });
    await routeCdn(ctx);
    // force a fallback so the panel shows: worker file CSP blocks the CDN
    await ctx.route('**/engine-worker.js*', async (route) => { const res = await route.fetch(); await route.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': "script-src 'self'; connect-src 'self'" } }); });
    const page = await ctx.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto('http://127.0.0.1:4199/index.html');
    await page.waitForFunction(() => window.schachpfad && window.schachpfad.engineState !== 'loading', null, { timeout: 40000 });
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await expect(page.locator('#engine-details')).toBeVisible();
    await page.locator('#engine-details summary').click();
    await page.locator('#engine-copy').scrollIntoViewIfNeeded();
    const pre = await page.locator('#engine-diag').evaluate((el) => {
      const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
      return { w: r.width, scrollW: el.scrollWidth, clientW: el.clientWidth, font: cs.fontSize, ws: cs.whiteSpace, overflowX: cs.overflowX, pageSW: document.documentElement.scrollWidth };
    });
    const btn = await page.locator('#engine-copy').boundingBox();
    await page.locator('#engine-copy').click();
    await page.waitForTimeout(300);
    const status = await page.locator('#engine-copy-status').textContent();
    let clip = null;
    if (grant) clip = await page.evaluate(() => navigator.clipboard.readText()).catch((e) => 'readText failed: ' + e.message);
    const sel = await page.evaluate(() => String(window.getSelection()).length);
    await page.screenshot({ path: path.join(HERE, 'shots', `m2-diag-360-${grant ? 'granted' : 'denied'}.png`), fullPage: true });
    fs.writeFileSync(path.join(OUT, `diag-panel-${grant ? 'granted' : 'denied'}.json`), JSON.stringify({ pre, btn, status, clipStart: clip && clip.slice(0, 80), selLen: sel, errs }, null, 1));
    expect(pre.pageSW).toBeLessThanOrEqual(360);
    expect(btn.height).toBeGreaterThanOrEqual(44);
    expect(status).toBeTruthy();
    if (grant) expect(clip).toContain('Schachpfad engine report'); else expect(sel).toBeGreaterThan(50);
    expect(errs).toEqual([]);
    await ctx.close();
  }
});
