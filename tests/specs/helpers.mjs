import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect } from '@playwright/test';

// The engine's big files load from the CDN at runtime. Tests serve them from the identical npm package
// in tests/node_modules (stockfish@19.0.1) so runs are offline and deterministic.
export const CDN_PREFIX = 'https://unpkg.com/stockfish@19.0.1/bin/';
const SF_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'stockfish', 'bin');
export async function routeCdn(page) {
  await page.route(`${CDN_PREFIX}**`, async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    let body;
    try { body = fs.readFileSync(path.join(SF_BIN, path.basename(name))); } catch { return route.fulfill({ status: 404, body: 'not found' }); }
    return route.fulfill({
      status: 200,
      body,
      headers: { 'content-type': name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8', 'access-control-allow-origin': '*' },
    });
  });
}

// Fixture: open the app and fail the test on any console error / page error.
export const test = base.extend({
  app: async ({ page }, use) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push(`unexpected dialog: ${d.type()}`); d.dismiss(); });
    page.on('requestfailed', (r) => errors.push(`request failed: ${r.url()}`));
    await routeCdn(page);
    await page.goto('index.html');
    await page.waitForFunction(() => !!window.schachpfad);
    // M2: a first visit opens the "New game" sheet; M1-style tests play the two-player board behind it.
    if (await page.locator('#setup').isVisible()) await page.locator('#setup-cancel').click();
    await use(page);
    expect(errors, 'console / page errors').toEqual([]);
  },
});
export { expect };

export const sq = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);

export const isTouch = (testInfo) => !!testInfo.project.use.hasTouch;

/** Tap (touch projects) or click (desktop) a square. */
export async function press(page, s) {
  const loc = sq(page, s);
  if (isTouch(test.info())) await loc.tap();
  else await loc.click();
}

/** Tap-to-move: select `from`, then tap `to`. */
export async function play(page, from, to) {
  await press(page, from);
  await press(page, to);
}

export async function playAll(page, moves) {
  for (const m of moves) await play(page, m.slice(0, 2), m.slice(2, 4));
}

async function center(page, s) {
  const b = await sq(page, s).boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** Drag with the mouse (pointerType "mouse"). */
export async function mouseDrag(page, from, to) {
  const a = await center(page, from);
  const b = await center(page, to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(a.x + 3, a.y + 3, { steps: 2 });
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.mouse.up();
}

/** Drag with a real touch pointer (Chromium CDP touch events -> pointerType "touch"). */
export async function touchDrag(page, from, to) {
  const a = await center(page, from);
  const b = await center(page, to);
  const client = await page.context().newCDPSession(page);
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y }] });
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    const x = a.x + ((b.x - a.x) * i) / steps;
    const y = a.y + ((b.y - a.y) * i) / steps;
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
  }
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await client.detach();
}

/** Drag using whichever pointer the project represents. */
export async function drag(page, from, to) {
  if (isTouch(test.info())) await touchDrag(page, from, to);
  else await mouseDrag(page, from, to);
}

export const fen = (page) => page.evaluate(() => window.schachpfad.game.fen());
export const loadFen = (page, f) => page.evaluate((x) => window.schachpfad.loadFen(x), f);
export const pieceOn = (page, s) => sq(page, s).getAttribute('data-piece');
export const movesText = (page) => page.locator('#moves').evaluate((el) =>
  [...el.querySelectorAll('.move-row')].map((r) => [...r.children].map((c) => c.textContent).filter(Boolean).join(' ')).join(' '));

/** Play SAN moves through the game API (for setting up long histories quickly). */
export async function playSan(page, sans) {
  await page.evaluate((list) => {
    const { game } = window.schachpfad;
    for (const san of list) {
      const m = game.chess.moves({ verbose: true }).find((x) => x.san === san);
      if (!m) throw new Error('illegal SAN in test setup: ' + san);
      game.move({ from: m.from, to: m.to, promotion: m.promotion });
    }
  }, sans);
}

/** M2: "New game" opens the setup sheet; start a two-player game from it. */
export async function newTwoPlayerGame(page) {
  await page.locator('#btn-new').click();
  await page.locator('#setup input[name="opponent"][value="human"] + span').click();
  await page.locator('#setup-start').click();
  await expect(page.locator('#setup')).toBeHidden();
}

/** Make the bundled big engine files (local .wasm and asm.js) return 404, as on a host without them. */
export async function blockLocalEngine(page, which = ['stockfish-19-lite-single.wasm', 'stockfish-19-asm.js']) {
  for (const f of which) await page.route(`**/vendor/stockfish/${f}`, (r) => r.fulfill({ status: 404, body: 'not found' }));
}
