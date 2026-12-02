// Independent QA checks for Milestone 1 (not written by the builder).
import { test as base, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeCdn, isAllowed } from './cdn.mjs';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'shots');

const test = base.extend({
  app: async ({ page }, use) => {
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.type() + ': ' + m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('dialog', (d) => { errors.push('dialog ' + d.type()); d.dismiss(); });
    page.context().on('request', (r) => { if (!isAllowed(r.url())) errors.push('foreign request ' + r.url()); });
    await routeCdn(page.context());
    await page.goto('index.html');
    await page.waitForFunction(() => !!window.schachpfad);
    // M2: first visit opens the setup sheet; M1 checks run as a two-player game.
    if (await page.locator('#setup').isVisible()) {
      await page.locator('input[name="opponent"][value="human"]').check({ force: true });
      await page.locator('#setup-start').click();
    }
    await expect(page.locator('#setup')).toBeHidden();
    expect(await page.evaluate(() => window.schachpfad.session.mode)).toBe('human');
    await use(page);
    expect(errors, 'console/page errors').toEqual([]);
  },
});

const S = (page, s) => page.locator(`.cb-sq[data-square="${s}"]`);
const touch = () => !!test.info().project.use.hasTouch;
const tap = async (page, s) => { if (touch()) await S(page, s).tap(); else await S(page, s).click(); };
const tapMove = async (page, a, b) => { await tap(page, a); await tap(page, b); };
const fen = (page) => page.evaluate(() => window.schachpfad.game.fen());
const load = (page, f) => page.evaluate((x) => window.schachpfad.loadFen(x), f);
const piece = (page, s) => S(page, s).getAttribute('data-piece');
const hist = (page) => page.evaluate(() => window.schachpfad.game.history());
async function center(page, s) { const b = await S(page, s).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }
async function dragXY(page, a, b) {
  if (touch()) {
    const c = await page.context().newCDPSession(page);
    await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y }] });
    for (let i = 1; i <= 10; i++) await c.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x + (b.x - a.x) * i / 10, y: a.y + (b.y - a.y) * i / 10 }] });
    await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await c.detach();
  } else {
    await page.mouse.move(a.x, a.y); await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 10 }); await page.mouse.up();
  }
}
const drag = async (page, a, b) => dragXY(page, await center(page, a), await center(page, b));
const sanPlay = (page, list) => page.evaluate((l) => {
  const g = window.schachpfad.game;
  for (const san of l) { const m = g.chess.moves({ verbose: true }).find((x) => x.san === san); if (!m) throw new Error('bad ' + san); g.move({ from: m.from, to: m.to, promotion: m.promotion }); }
}, list);

// ---------- board colours ----------
test('square colours: a1 and h8 dark, h1 and a8 light (chess convention)', async ({ app: page }) => {
  for (const [s, c] of [['a1', 'dark'], ['h8', 'dark'], ['h1', 'light'], ['a8', 'light'], ['e1', 'dark'], ['d1', 'light']]) {
    await expect(S(page, s), s).toHaveClass(new RegExp(`\\b${c}\\b`));
  }
});

// ---------- promotion ----------
const PROMO_CAP = '1n2k3/1P6/8/8/8/8/8/4K3 w - - 0 1'; // b7 can push b8? b8 occupied by knight -> only capture? b7xa8 not possible (a8 empty). use rook on a8
const PROMO = 'rn2k3/1P6/8/8/8/8/8/4K3 w - - 0 1';
for (const how of ['tap', 'drag']) {
  test(`promotion with capture bxa8=Q by ${how}`, async ({ app: page }) => {
    await load(page, PROMO);
    if (how === 'tap') await tapMove(page, 'b7', 'a8'); else await drag(page, 'b7', 'a8');
    await expect(page.locator('#promo')).toBeVisible();
    await page.locator('.promo-btn[data-piece="q"]').click();
    await expect(page.locator('#promo')).toBeHidden();
    expect(await piece(page, 'a8')).toBe('wq');
    expect(await hist(page)).toEqual(['bxa8=Q']);
    expect(await fen(page)).toBe('Qn2k3/8/8/8/8/8/8/4K3 b - - 0 1');
  });
}

test('promotion picker: black on flipped board, fits on screen', async ({ app: page }) => {
  await load(page, '4k3/8/8/8/8/8/6p1/4K2R b - - 0 1');
  await page.locator('#btn-flip').click();
  await drag(page, 'g2', 'h1');
  await expect(page.locator('#promo')).toBeVisible();
  const vp = page.viewportSize();
  for (const btn of await page.locator('.promo-btn, #promo-cancel').all()) {
    const b = await btn.boundingBox();
    expect(b.x).toBeGreaterThanOrEqual(0); expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(vp.width); expect(b.y + b.height).toBeLessThanOrEqual(vp.height);
    expect(b.height).toBeGreaterThanOrEqual(44);
  }
  const srcs = await page.locator('.promo-btn img').evaluateAll((els) => els.map((e) => e.getAttribute('src')));
  expect(srcs.every((s) => s.includes('/b'))).toBe(true);
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-promo-flipped-black.png`) });
  await page.locator('.promo-btn[data-piece="n"]').click();
  expect(await hist(page)).toEqual(['gxh1=N']);
  expect(await page.locator('.cb-sq[data-square="h1"]').getAttribute('data-piece')).toBe('bn');
});

test('undo while promotion picker open restores cleanly', async ({ app: page }) => {
  await load(page, 'rn2k3/1P6/8/8/8/8/8/3K4 w - - 0 1');
  await sanPlay(page, ['Ke1', 'Kd8', 'Kd1'.replace('Kd1','Ke2'), 'Ke8']);
  const before = await fen(page);
  await tapMove(page, 'b7', 'a8');
  await expect(page.locator('#promo')).toBeVisible();
  await page.locator('#btn-flip').click({ force: true }).catch(() => {});
  await page.locator('#btn-undo').click({ force: true });
  await expect(page.locator('#promo')).toBeHidden();
  // undo should undo the last real ply (...Ke8) and drop the pending promotion
  expect((await hist(page)).length).toBe(3);
  expect(await piece(page, 'b7')).toBe('wp');
  expect(await piece(page, 'a8')).toBe('br');
  await expect(page.locator('.cb-sq[data-piece="wp"]')).toHaveCount(1);
});

// ---------- castling ----------
test('castling by dragging king two squares, both colours', async ({ app: page }) => {
  await load(page, 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
  await drag(page, 'e1', 'g1');
  await drag(page, 'e8', 'c8');
  expect(await hist(page)).toEqual(['O-O', 'O-O-O']);
  expect(await piece(page, 'f1')).toBe('wr');
  expect(await piece(page, 'd8')).toBe('br');
});

test('king onto own rook square (tap and drag) does not break', async ({ app: page }) => {
  const F = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
  await load(page, F);
  await tapMove(page, 'e1', 'h1');
  // either castles or switches selection to rook; must not corrupt state
  const f1 = await fen(page);
  expect([F, 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R4RK1 b kq - 1 1']).toContain(f1);
  await load(page, F);
  await drag(page, 'e1', 'a1');
  const f2 = await fen(page);
  expect([F, 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/2KR3R b kq - 1 1']).toContain(f2);
  expect(await piece(page, 'e1')).toBe(f2 === F ? 'wk' : null);
  expect(await piece(page, 'a1')).toBe(f2 === F ? 'wr' : null);
  await expect(page.locator('.cb-ghost')).toHaveCount(0);
  // board still works
  await tapMove(page, 'e1', 'g1');
  expect((await hist(page)).at(-1)).toBe('O-O');
});

// ---------- en passant ----------
test('en passant for both colours (UI)', async ({ app: page }) => {
  await load(page, '4k3/3p4/8/4P3/8/8/5P2/4K3 b - - 0 1');
  await tapMove(page, 'd7', 'd5');
  await tapMove(page, 'e5', 'd6');
  expect(await piece(page, 'd5')).toBeNull();
  expect(await hist(page)).toEqual(['d5', 'exd6']);
  await load(page, '4k3/8/8/8/4p3/8/3P4/4K3 w - - 0 1');
  await tapMove(page, 'd2', 'd4');
  await tap(page, 'e4');
  await expect(S(page, 'd3')).toHaveClass(/dest-capture/);
  await tap(page, 'd3');
  expect(await piece(page, 'd4')).toBeNull();
  expect(await piece(page, 'd3')).toBe('bp');
  expect(await hist(page)).toEqual(['d4', 'exd3']);
});

// ---------- undo exactness ----------
test('undo restores exact FEN after promotion, castling, en passant, game end', async ({ app: page }) => {
  const cases = [
    ['rn2k3/1P6/8/8/8/8/8/4K3 w - - 0 1', async () => { await tapMove(page, 'b7', 'a8'); await page.locator('.promo-btn[data-piece="r"]').click(); }],
    ['r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1', async () => { await tapMove(page, 'e1', 'c1'); }],
    ['4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2', async () => { await tapMove(page, 'e5', 'd6'); }],
    ['rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2', async () => { await tapMove(page, 'd8', 'h4'); }],
  ];
  for (const [F, act] of cases) {
    await load(page, F);
    const before = await fen(page);
    await act();
    expect(await hist(page)).toHaveLength(1);
    await page.locator('#btn-undo').click({ force: true });
    expect(await fen(page)).toBe(before);
    await expect(page.locator('#result')).toBeHidden();
    await expect(page.locator('.cb-sq.check')).toHaveCount(0);
    await expect(page.locator('.cb-sq.last-move')).toHaveCount(0);
    await expect(page.locator('#btn-undo')).toBeDisabled();
  }
});

test('undo after game end via UI restores play and highlights (scholar)', async ({ app: page }) => {
  await sanPlay(page, ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6']);
  const before = await fen(page);
  await tapMove(page, 'h5', 'f7');
  await expect(page.locator('#result')).toBeVisible();
  await page.locator('#result-close').click();
  await page.locator('#btn-undo').click();
  expect(await fen(page)).toBe(before);
  await expect(S(page, 'h5')).toHaveClass(/movable/);
  await tapMove(page, 'h5', 'f7');
  await expect(page.locator('#result')).toBeVisible(); // banner shows again after re-mate
});

// ---------- input robustness ----------
test('rapid double-taps on piece and destination', async ({ app: page }) => {
  if (touch()) { await S(page, 'e2').tap(); await S(page, 'e2').tap(); } else await S(page, 'e2').dblclick();
  await expect(page.locator('.cb-sq.selected')).toHaveCount(0);
  await tap(page, 'e2');
  if (touch()) { await S(page, 'e4').tap(); await S(page, 'e4').tap(); } else await S(page, 'e4').dblclick();
  expect(await hist(page)).toEqual(['e4']);
  await expect(page.locator('.cb-sq.selected')).toHaveCount(0);
  await tapMove(page, 'e7', 'e5');
  expect(await hist(page)).toEqual(['e4', 'e5']);
});

test('drag released off-board snaps back, then tap completes move', async ({ app: page }) => {
  const a = await center(page, 'g1');
  const bb = await page.locator('.cb-board').boundingBox();
  const vp = page.viewportSize();
  const off = { x: Math.min(vp.width - 2, bb.x + bb.width + 20), y: bb.y + bb.height / 2 };
  const off2 = { x: bb.x + bb.width / 2, y: Math.max(2, bb.y - 20) };
  await dragXY(page, a, bb.x + bb.width + 20 < vp.width ? off : off2);
  await expect(page.locator('.cb-ghost')).toHaveCount(0);
  expect(await piece(page, 'g1')).toBe('wn');
  expect(await hist(page)).toEqual([]);
  await expect(page.locator('.cb-sq.drag-over')).toHaveCount(0);
  // then: drag then tap
  await drag(page, 'e2', 'e4');
  await tapMove(page, 'g8', 'f6');
  await tapMove(page, 'g1', 'f3');
  expect(await hist(page)).toEqual(['e4', 'Nf6', 'Nf3']);
});

test('drag onto illegal square snaps back, no state change', async ({ app: page }) => {
  const F = await fen(page);
  await drag(page, 'e2', 'e5');
  await drag(page, 'd1', 'd4');
  await drag(page, 'e8', 'e6');
  expect(await fen(page)).toBe(F);
  expect(await piece(page, 'e2')).toBe('wp');
  expect(await piece(page, 'e5')).toBeNull();
});

test('board API: setInteractive("both") still allows tap-capture', async ({ app: page }) => {
  await sanPlay(page, ['e4', 'd5']);
  await page.evaluate(() => window.schachpfad.board.setInteractive('both'));
  await tapMove(page, 'e4', 'd5');
  expect(await hist(page)).toEqual(['e4', 'd5', 'exd5']);
});

test('selecting the king while in check keeps a visible selection or check mark', async ({ app: page }) => {
  await load(page, '4k3/8/8/8/8/8/4r3/4K3 w - - 0 1');
  await tap(page, 'e1');
  const cls = await S(page, 'e1').getAttribute('class');
  const bg = await S(page, 'e1').evaluate((el) => getComputedStyle(el).backgroundImage);
  // report: does the 'selected' highlight show at all when check is present?
  test.info().annotations.push({ type: 'king-in-check-selected', description: cls + ' | ' + bg.slice(0, 80) });
  expect(cls).toMatch(/selected/);
  expect(bg).toMatch(/47, 107, 79|rgba\(47/); // selected tint actually painted
});

// ---------- results ----------
test('checkmate delivered by black (fool\'s mate)', async ({ app: page }) => {
  await tapMove(page, 'f2', 'f3'); await tapMove(page, 'e7', 'e5');
  await tapMove(page, 'g2', 'g4'); await drag(page, 'd8', 'h4');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toContainText('Black wins');
  await expect(page.locator('#result-score')).toHaveText('0-1');
  await expect(S(page, 'e1')).toHaveClass(/check/);
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-black-mates.png`) });
  await page.locator('#result-close').click();
  await tap(page, 'a2');
  await expect(page.locator('.cb-sq.selected')).toHaveCount(0);
  expect(await hist(page)).toHaveLength(4);
});

test('threefold repetition via different move order', async ({ app: page }) => {
  await sanPlay(page, ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nc3', 'Nc6', 'Nb1']);
  await expect(page.locator('#result')).toBeHidden();
  await tapMove(page, 'c6', 'b8'); // start position 3rd time (different knights path)
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toContainText(/threefold/i);
});

test('threefold via transposition (knights developed in different orders)', async ({ app: page }) => {
  await sanPlay(page, ['Nf3', 'Nf6', 'Nc3', 'Nc6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Nb1', 'Nb8', 'Nc3']);
  await expect(page.locator('#result')).toBeHidden();
  await tapMove(page, 'b8', 'c6'); // four-knights position, 3rd time, reached via different orders
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toContainText(/threefold/i);
});

test('insufficient material K+B vs K+B same-colour bishops after capture', async ({ app: page }) => {
  // White B c1 (dark), black b f4 (dark) and black knight on d2 to be captured: Bxd2 -> KB v KB same colour
  await load(page, '7k/8/8/8/5b2/8/3n4/2B4K w - - 0 1');
  await tapMove(page, 'c1', 'd2');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toContainText(/insufficient/i);
});

test('K+B vs K+B opposite-colour bishops is NOT a draw', async ({ app: page }) => {
  await load(page, '7k/8/8/8/4b3/8/3n4/2B4K w - - 0 1');
  await tapMove(page, 'c1', 'd2');
  await expect(page.locator('#result')).toBeHidden();
});

// ---------- move list ----------
test('move list with 100+ plies: numbered, last ply visible, no overflow', async ({ app: page }) => {
  await page.evaluate(() => {
    const g = window.schachpfad.game; let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let tries = 0; tries < 200; tries++) {
      g.chess.reset();
      while (!g.chess.isGameOver() && g.chess.history().length < 110) {
        const ms = g.chess.moves({ verbose: true }); g.chess.move(ms[Math.floor(rnd() * ms.length)]);
      }
      if (!g.chess.isGameOver()) break;
    }
    g.undo(); g.chess.move(g.chess.moves()[0]); g._emit();
  });
  const n = (await hist(page)).length;
  expect(n).toBeGreaterThanOrEqual(100);
  await expect(page.locator('#result')).toBeHidden();
  const last = page.locator('.ply.current');
  await expect(last).toBeInViewport();
  const rows = await page.locator('.move-row').count();
  expect(rows).toBe(Math.ceil(n / 2));
  await expect(page.locator('.move-row').last().locator('.move-num')).toHaveText(`${Math.ceil(n / 2)}.`);
  const sw = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth, document.documentElement.scrollHeight, innerHeight]);
  expect(sw[0]).toBeLessThanOrEqual(sw[1]);
  test.info().annotations.push({ type: 'page-size', description: JSON.stringify(sw) });
  expect(sw[2]).toBeLessThanOrEqual(sw[3] + 1); // move list should scroll internally
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-100ply.png`) });
});

// ---------- layout ----------
test('resize mid-game: board re-lays out and input maps correctly', async ({ app: page }) => {
  await tapMove(page, 'e2', 'e4');
  for (const vp of [{ width: 360, height: 740 }, { width: 1280, height: 800 }, { width: 412, height: 915 }, { width: 900, height: 600 }]) {
    await page.setViewportSize(vp);
    const b = await page.locator('.board-wrap').boundingBox();
    expect(Math.abs(b.width - b.height)).toBeLessThan(1);
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(vp.width);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(sw).toBeLessThanOrEqual(vp.width);
  }
  await drag(page, 'e7', 'e5');
  await tapMove(page, 'g1', 'f3');
  expect(await hist(page)).toEqual(['e4', 'e5', 'Nf3']);
});

test('landscape phone 740x360 is usable', async ({ app: page }) => {
  await page.setViewportSize({ width: 740, height: 360 });
  await sanPlay(page, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6']);
  const b = await page.locator('.board-wrap').boundingBox();
  test.info().annotations.push({ type: 'landscape-board', description: JSON.stringify(b) });
  expect(b.y + b.height).toBeLessThanOrEqual(360);
  const sw = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
  test.info().annotations.push({ type: 'landscape-scroll', description: JSON.stringify(sw) });
  expect(sw[0]).toBeLessThanOrEqual(740);
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-landscape-740x360.png`), fullPage: true });
  const undo = await page.locator('#btn-undo').boundingBox();
  test.info().annotations.push({ type: 'landscape-undo', description: JSON.stringify(undo) });
  // controls visible without scrolling?
  expect.soft(undo.y + undo.height, 'controls within first screen in landscape').toBeLessThanOrEqual(360);
});

// ---------- theme contrast of board marks ----------
function parse(c) { const m = c.match(/rgba?\(([^)]+)\)/); const p = m[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; }
function over(fg, bg) { return { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a) }; }
function lum({ r, g, b }) { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); }
const cr = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

for (const theme of ['light', 'dark']) {
  test(`board marks contrast in ${theme} theme (dots, selected, last-move)`, async ({ app: page }) => {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    const v = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const g = (n) => cs.getPropertyValue(n).trim();
      const tmp = document.createElement('div'); document.body.appendChild(tmp);
      const conv = (c) => { tmp.style.color = c; return getComputedStyle(tmp).color; };
      return { light: conv(g('--sq-light')), dark: conv(g('--sq-dark')), dot: conv(g('--dot')), sel: conv(g('--hl-sel')), last: conv(g('--hl-last')) };
    });
    const L = parse(v.light); const D = parse(v.dark);
    const out = {};
    for (const k of ['dot', 'sel', 'last']) {
      const fg = parse(v[k]);
      out[k] = { onLight: +cr(over(fg, L), L).toFixed(2), onDark: +cr(over(fg, D), D).toFixed(2) };
    }
    test.info().annotations.push({ type: `contrast-${theme}`, description: JSON.stringify(out) });
    await tapMove(page, 'e2', 'e4'); await tapMove(page, 'd7', 'd5'); await tap(page, 'g1');
    await tap(page, 'd1').catch(() => {});
    await tap(page, 'e4');
    await page.locator('.board-wrap').screenshot({ path: path.join(SHOTS, `${test.info().project.name}-${theme}-marks.png`) });
    // minimum 1.5:1 for non-text marks over each square colour (lenient; WCAG non-text is 3:1)
    expect.soft(out.dot.onDark, 'dot on dark square').toBeGreaterThanOrEqual(1.5);
    expect.soft(out.dot.onLight, 'dot on light square').toBeGreaterThanOrEqual(1.5);
  });
}

test('unset data-theme follows OS dark preference', async ({ browser }) => {
  const ctx = await browser.newContext({ colorScheme: 'dark', viewport: test.info().project.use.viewport, hasTouch: test.info().project.use.hasTouch, isMobile: test.info().project.use.isMobile, baseURL: test.info().project.use.baseURL });
  await routeCdn(ctx);
  const page = await ctx.newPage();
  await page.goto('index.html');
  await page.waitForFunction(() => !!window.schachpfad);
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(22, 24, 28)');
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-unset-osdark.png`) });
  await ctx.close();
});

test('phone shot with selection + check, light & dark', async ({ app: page }) => {
  await sanPlay(page, ['e4', 'e5', 'Qh5', 'Nc6', 'Qxf7+']);
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-light-check.png`) });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await tap(page, 'e8');
  await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-dark-check-selected.png`) });
});
