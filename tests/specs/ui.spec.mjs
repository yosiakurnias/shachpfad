import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  test, expect, sq, play, newTwoPlayerGame, playAll, press, mouseDrag, touchDrag, isTouch, fen, pieceOn, movesText, playSan, loadFen,
  routeCdn,
} from './helpers.mjs';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'shots');

test('I1 tap-to-select, switch selection, deselect, then move', async ({ app: page }) => {
  await press(page, 'e2');
  await expect(sq(page, 'e2')).toHaveClass(/\bselected\b/);
  await expect(sq(page, 'e3')).toHaveClass(/\bdest\b/);
  await expect(sq(page, 'e4')).toHaveClass(/\bdest\b/);
  // tapping another own piece switches selection
  await press(page, 'g1');
  await expect(sq(page, 'e2')).not.toHaveClass(/\bselected\b/);
  await expect(sq(page, 'g1')).toHaveClass(/\bselected\b/);
  await expect(page.locator('.cb-sq.dest')).toHaveCount(2); // f3, h3
  await expect(sq(page, 'f3')).toHaveClass(/\bdest\b/);
  await expect(sq(page, 'h3')).toHaveClass(/\bdest\b/);
  // tapping an empty, illegal square deselects
  await press(page, 'e5');
  await expect(page.locator('.cb-sq.selected')).toHaveCount(0);
  await expect(page.locator('.cb-sq.dest')).toHaveCount(0);
  // tapping the selected piece again deselects
  await press(page, 'd2');
  await press(page, 'd2');
  await expect(page.locator('.cb-sq.selected')).toHaveCount(0);
  // real move
  await play(page, 'e2', 'e4');
  expect(await pieceOn(page, 'e4')).toBe('wp');
  // I3: last-move highlight on both squares
  await expect(sq(page, 'e2')).toHaveClass(/last-move/);
  await expect(sq(page, 'e4')).toHaveClass(/last-move/);
});

test('I3 capture destinations are drawn differently from quiet ones', async ({ app: page }) => {
  await playAll(page, ['e2e4', 'd7d5']);
  await press(page, 'e4');
  await expect(sq(page, 'd5')).toHaveClass(/\bdest-capture\b/);
  await expect(sq(page, 'e5')).toHaveClass(/\bdest\b/);
  const quiet = await sq(page, 'e5').evaluate((el) => getComputedStyle(el, '::after').width);
  const cap = await sq(page, 'd5').evaluate((el) => getComputedStyle(el, '::after').width);
  expect(quiet).not.toBe(cap);
});

test('I2 drag-and-drop with the mouse', async ({ app: page }) => {
  await mouseDrag(page, 'e2', 'e4');
  expect(await pieceOn(page, 'e4')).toBe('wp');
  expect(await pieceOn(page, 'e2')).toBeNull();
  await mouseDrag(page, 'g8', 'f6');
  expect(await pieceOn(page, 'f6')).toBe('bn');
  expect(await movesText(page)).toBe('1. e4 Nf6');
  await expect(page.locator('.cb-ghost')).toHaveCount(0);
});

test('I2 drag-and-drop with touch; page does not scroll while dragging', async ({ app: page }, info) => {
  test.skip(!isTouch(info), 'touch only');
  // Make the page tall enough that a finger drag would normally scroll it.
  await page.evaluate(() => { document.body.style.paddingBottom = '1500px'; window.scrollTo(0, 0); });
  await touchDrag(page, 'e2', 'e4');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await pieceOn(page, 'e4')).toBe('wp');
  // black drags downwards (finger moves down) - still no scroll
  await touchDrag(page, 'b8', 'c6');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await movesText(page)).toBe('1. e4 Nc6');
  const touchAction = await page.locator('.cb-board').evaluate((el) => getComputedStyle(el).touchAction);
  expect(touchAction).toBe('none');
  // viewport is not user-zoomed
  expect(await page.evaluate(() => window.visualViewport.scale)).toBe(1);
});

test('I4 controls are at least 44px and work', async ({ app: page }) => {
  for (const id of ['#btn-new', '#btn-undo', '#btn-flip', '#btn-resign']) {
    const b = await page.locator(id).boundingBox();
    expect(b.height).toBeGreaterThanOrEqual(44);
    expect(b.width).toBeGreaterThanOrEqual(44);
  }
  await play(page, 'e2', 'e4');
  await newTwoPlayerGame(page);
  expect(await movesText(page)).toBe('');
  expect(await pieceOn(page, 'e2')).toBe('wp');
});

test('I5 move list is numbered SAN and auto-scrolls to the latest move', async ({ app: page }) => {
  const line = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7', 'Re1', 'b5', 'Bb3', 'd6',
    'c3', 'O-O', 'h3', 'Nb8', 'd4', 'Nbd7', 'c4', 'c6', 'cxb5', 'axb5', 'Nc3', 'Bb7', 'Bg5', 'b4', 'Nb1', 'h6',
    'Bh4', 'c5', 'dxe5', 'Nxe4'];
  await playSan(page, line);
  const text = await movesText(page);
  expect(text.startsWith('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7')).toBe(true);
  expect(text.endsWith('17. dxe5 Nxe4')).toBe(true);
  // extend the game (first legal move that does not end it) so the list overflows on desktop too
  await page.evaluate(() => {
    const { game } = window.schachpfad;
    for (let i = 0; i < 40; i++) {
      const ms = game.chess.moves({ verbose: true });
      const pick = ms.find((m) => { game.chess.move(m); const over = game.chess.isGameOver(); game.chess.undo(); return !over; });
      if (!pick) break;
      game.move({ from: pick.from, to: pick.to, promotion: pick.promotion });
    }
  });
  const last = await page.evaluate(() => window.schachpfad.game.history().at(-1));
  const list = page.locator('#moves');
  const m = await list.evaluate((el) => ({ top: el.scrollTop, ch: el.clientHeight, sh: el.scrollHeight }));
  expect(m.sh).toBeGreaterThan(m.ch); // list is actually scrollable here
  expect(m.top + m.ch).toBeGreaterThanOrEqual(m.sh - 2);
  await expect(page.locator('.ply.current')).toHaveText(last);
  await expect(page.locator('.ply.current')).toBeInViewport();
});

async function coordsOf(page, s) {
  return sq(page, s).evaluate((el) => ({
    rank: el.querySelector('.cb-rank')?.textContent ?? null,
    file: el.querySelector('.cb-file')?.textContent ?? null,
  }));
}

test('I6 coordinates on the edges, correct when flipped', async ({ app: page }) => {
  const grid = await page.locator('.cb-grid').boundingBox();
  const bottomLeft = () => page.evaluate(({ x, y }) => document.elementFromPoint(x, y).closest('.cb-sq').dataset.square,
    { x: grid.x + 5, y: grid.y + grid.height - 5 });
  const topRight = () => page.evaluate(({ x, y }) => document.elementFromPoint(x, y).closest('.cb-sq').dataset.square,
    { x: grid.x + grid.width - 5, y: grid.y + 5 });

  expect(await bottomLeft()).toBe('a1');
  expect(await topRight()).toBe('h8');
  expect(await coordsOf(page, 'a1')).toEqual({ rank: '1', file: 'a' });
  expect(await coordsOf(page, 'a8')).toEqual({ rank: '8', file: null });
  expect(await coordsOf(page, 'h1')).toEqual({ rank: null, file: 'h' });
  expect(await page.locator('.cb-rank').allTextContents()).toEqual(['8', '7', '6', '5', '4', '3', '2', '1']);
  expect(await page.locator('.cb-file').allTextContents()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);

  await page.locator('#btn-flip').click();
  expect(await bottomLeft()).toBe('h8');
  expect(await topRight()).toBe('a1');
  expect(await coordsOf(page, 'h8')).toEqual({ rank: '8', file: 'h' });
  expect(await coordsOf(page, 'h1')).toEqual({ rank: '1', file: null });
  expect(await page.locator('.cb-rank').allTextContents()).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  expect(await page.locator('.cb-file').allTextContents()).toEqual(['h', 'g', 'f', 'e', 'd', 'c', 'b', 'a']);
  // coordinate labels sit visually inside the edge squares
  const lbl = await sq(page, 'h8').locator('.cb-file').boundingBox();
  const cell = await sq(page, 'h8').boundingBox();
  expect(lbl.x).toBeGreaterThanOrEqual(cell.x);
  expect(lbl.y + lbl.height).toBeLessThanOrEqual(cell.y + cell.height + 0.5);

  // moving still works on the flipped board, by tap and by drag
  await play(page, 'e2', 'e4');
  expect(await pieceOn(page, 'e4')).toBe('wp');
  if (isTouch(test.info())) await touchDrag(page, 'e7', 'e5');
  else await mouseDrag(page, 'e7', 'e5');
  expect(await movesText(page)).toBe('1. e4 e5');
  await page.locator('#btn-flip').click();
  expect(await bottomLeft()).toBe('a1');
});

test('A2 board API: arrows, custom highlights, interactivity', async ({ app: page }) => {
  await page.evaluate(() => {
    const { board } = window.schachpfad;
    board.setArrows([{ from: 'e2', to: 'e4', color: 'rgba(0,120,0,.8)' }, { from: 'g1', to: 'f3' }]);
    board.setHighlights({ lastMove: ['d2', 'd4'], check: 'e1', squares: { c3: 'hint' } });
  });
  await expect(page.locator('.cb-arrows line.cb-arrow')).toHaveCount(2);
  await expect(sq(page, 'c3')).toHaveClass(/hl-hint/);
  await expect(sq(page, 'e1')).toHaveClass(/\bcheck\b/);
  await page.evaluate(() => window.schachpfad.board.setInteractive('none'));
  await play(page, 'e2', 'e4');
  expect(await pieceOn(page, 'e2')).toBe('wp');
  await page.evaluate(() => {
    const { board, game } = window.schachpfad;
    board.setArrows([]);
    board.setInteractive('white');
    board.setHighlights({});
    board.setPosition(game.fen());
  });
  await expect(page.locator('.cb-arrows line')).toHaveCount(0);
  await play(page, 'e2', 'e4');
  expect(await pieceOn(page, 'e4')).toBe('wp');
});

test('L1/L2 layout fits the viewport', async ({ app: page }, info) => {
  const vp = page.viewportSize();
  const m = await page.evaluate(() => {
    const r = (s) => document.querySelector(s).getBoundingClientRect().toJSON();
    return {
      scrollW: document.documentElement.scrollWidth,
      board: r('.cb-grid'),
      controls: r('.controls'),
      moves: r('.moves-box'),
      status: r('.status'),
      overflowing: [...document.querySelectorAll('body *')]
        .filter((el) => { const b = el.getBoundingClientRect(); return b.width && (b.right > window.innerWidth + 0.5 || b.left < -0.5); })
        .map((el) => el.className || el.tagName),
    };
  });
  expect(m.scrollW).toBeLessThanOrEqual(vp.width); // no horizontal scroll
  expect(m.overflowing).toEqual([]);
  expect(Math.abs(m.board.width - m.board.height)).toBeLessThan(1); // square
  if (isTouch(info)) {
    expect(m.board.width).toBeGreaterThanOrEqual(vp.width - 24); // fills width minus small margin
    expect(m.controls.top).toBeGreaterThan(m.board.bottom); // controls below the board
    expect(m.moves.top).toBeGreaterThan(m.board.bottom);
    expect(m.controls.bottom).toBeLessThanOrEqual(vp.height); // controls visible without scrolling
    expect(m.moves.bottom).toBeLessThanOrEqual(vp.height);
  } else {
    expect(m.board.height).toBeLessThanOrEqual(vp.height * 0.9);
    expect(m.board.height).toBeGreaterThan(vp.height * 0.7);
    expect(m.moves.left).toBeGreaterThan(m.board.right); // beside the board
    expect(m.moves.bottom).toBeLessThanOrEqual(vp.height);
    expect(m.controls.bottom).toBeLessThanOrEqual(vp.height);
  }
  const vScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  expect(vScroll).toBeLessThanOrEqual(0);
});

function luminance([r, g, b]) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const parse = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
const contrast = (a, b) => { const [x, y] = [luminance(parse(a)), luminance(parse(b))].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

for (const theme of ['light', 'dark', 'unset']) {
  test(`L4 legible text in ${theme} theme`, async ({ app: page }) => {
    await page.evaluate((t) => {
      if (t === 'unset') document.documentElement.removeAttribute('data-theme');
      else document.documentElement.setAttribute('data-theme', t);
    }, theme);
    const pairs = await page.evaluate(() => {
      const c = (s, bgSel) => ({
        fg: getComputedStyle(document.querySelector(s)).color,
        bg: getComputedStyle(document.querySelector(bgSel || s)).backgroundColor,
        name: s,
      });
      return [c('.brand', '.topbar'), c('#status-text', '.status'), c('#btn-undo'), c('#btn-new'),
        c('.moves-empty', '.moves-box'), c('.moves-title', '.moves-box'), c('body')];
    });
    for (const p of pairs) expect(contrast(p.fg, p.bg), `${p.name} ${p.fg} on ${p.bg}`).toBeGreaterThanOrEqual(4.5);
  });
}

test('L3 pieces are SVG files and render crisp', async ({ app: page }) => {
  const srcs = await page.locator('.cb-piece').evaluateAll((els) => els.map((e) => e.getAttribute('src')));
  expect(srcs.every((s) => /^pieces\/cburnett\/[wb][KQRBNP]\.svg$/.test(s))).toBe(true);
  const loaded = await page.locator('.cb-piece').evaluateAll((els) => els.every((e) => e.complete && e.naturalWidth > 0));
  expect(loaded).toBe(true);
});

test('A3 no network access outside the app origin (engine files are bundled)', async ({ page }) => {
  await routeCdn(page);
  const foreign = [];
  page.on('request', (r) => { if (!r.url().startsWith('http://127.0.0.1:4173/')) foreign.push(r.url()); });
  await page.goto('index.html');
  await page.waitForFunction(() => !!window.schachpfad);
  await page.waitForFunction(() => window.schachpfad.engineState !== 'loading', null, { timeout: 30000 });
  expect(foreign).toEqual([]); // the unpkg CDN is only a fallback when the local files fail
  await expect(page.locator('#engine-info')).toContainText('WASM (local)');
});

// ---------- screenshots (T2) ----------
for (const theme of ['light', 'dark']) {
  test(`T2 screenshot ${theme}`, async ({ app: page }, info) => {
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    // a mid-game position with last move, a check, a selection and dots
    await playAll(page, ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'f8c5', 'c2c3', 'g8f6', 'd2d4', 'e5d4', 'c3d4', 'c5b4']);
    await press(page, 'b1');
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-${theme}.png`) });

    // result banner + promotion picker, for visual review
    await loadFen(page, '8/P6k/8/8/8/8/8/K7 w - - 0 1');
    await play(page, 'a7', 'a8');
    await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-${theme}-promotion.png`) });
    await page.locator('#promo-cancel').click();
    await newTwoPlayerGame(page);
    await playAll(page, ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7']);
    await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-${theme}-checkmate.png`) });
    expect(await fen(page)).toContain('Q');
  });
}
