// Regression tests for the M1 QA review (defects 1-6).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, sq, play, playAll, press, pieceOn, movesText, playSan } from './helpers.mjs';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'shots');

/** Resolve a CSS colour (var value) to rgb(a) via the browser. */
const cssVars = (page, names) => page.evaluate((list) => {
  const cs = getComputedStyle(document.documentElement);
  const tmp = document.createElement('div');
  document.body.appendChild(tmp);
  const out = {};
  for (const n of list) { tmp.style.color = cs.getPropertyValue(n).trim(); out[n] = getComputedStyle(tmp).color; }
  tmp.remove();
  return out;
}, names);

// ---------- 1. square colours ----------
test('QA1 a1 is dark, h1 is light ("light on the right"), in both orientations', async ({ app: page }) => {
  const v = await cssVars(page, ['--sq-light', '--sq-dark']);
  const check = async () => {
    for (const s of ['a1', 'h8', 'e1', 'c1', 'd8']) {
      await expect(sq(page, s), s).toHaveClass(/\bdark\b/);
      expect(await sq(page, s).evaluate((el) => getComputedStyle(el).backgroundColor), s).toBe(v['--sq-dark']);
    }
    for (const s of ['h1', 'a8', 'd1', 'e8', 'f1']) {
      await expect(sq(page, s), s).toHaveClass(/\blight\b/);
      expect(await sq(page, s).evaluate((el) => getComputedStyle(el).backgroundColor), s).toBe(v['--sq-light']);
    }
  };
  await check();
  // the queen starts on her own colour
  expect(await pieceOn(page, 'd1')).toBe('wq');
  await page.locator('#btn-flip').click();
  await check();
  // the bottom-right square from the viewer's side is light in both orientations
  const grid = await page.locator('.cb-grid').boundingBox();
  const cls = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y).closest('.cb-sq').className,
    { x: grid.x + grid.width - 4, y: grid.y + grid.height - 4 });
  expect(cls).toMatch(/\blight\b/);
});

// ---------- 2. destination beats reselect ----------
test("QA2 in setInteractive('both'), tapping a destination with a movable piece captures it", async ({ app: page }) => {
  await playAll(page, ['e2e4', 'd7d5']);
  await page.evaluate(() => window.schachpfad.board.setInteractive('both'));
  await press(page, 'e4');
  await press(page, 'd5');
  expect(await pieceOn(page, 'd5')).toBe('wp');
  expect(await pieceOn(page, 'e4')).toBeNull();
  expect(await movesText(page)).toBe('1. e4 d5 2. exd5');
  // a non-destination piece of either colour still switches the selection
  await page.evaluate(() => window.schachpfad.board.setInteractive('both'));
  await press(page, 'b8');
  await press(page, 'g8');
  await expect(sq(page, 'g8')).toHaveClass(/\bselected\b/);
  await expect(sq(page, 'b8')).not.toHaveClass(/\bselected\b/);
});

// ---------- 3. landscape phone ----------
async function buttonsFit(page) {
  return page.locator('.btn').evaluateAll((els) => els.filter((e) => e.offsetParent)
    .map((e) => ({ id: e.id, fits: e.scrollWidth <= e.clientWidth, w: e.clientWidth, sw: e.scrollWidth })));
}

test('QA3 landscape 740x360: panel beside board, controls visible, labels fit', async ({ app: page }) => {
  await page.setViewportSize({ width: 740, height: 360 });
  await playSan(page, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7', 'Re1', 'b5', 'Bb3', 'd6']);
  const r = await page.evaluate(() => {
    const b = (s) => document.querySelector(s).getBoundingClientRect().toJSON();
    return {
      board: b('.board-wrap'), panel: b('.panel'), undo: b('#btn-undo'), neu: b('#btn-new'), flip: b('#btn-flip'),
      moves: b('.moves-box'), sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight,
    };
  });
  expect(Math.abs(r.board.width - r.board.height)).toBeLessThan(1);
  expect(r.board.bottom).toBeLessThanOrEqual(360);
  expect(r.panel.left).toBeGreaterThanOrEqual(r.board.right); // beside, not below
  for (const k of ['undo', 'neu', 'flip', 'moves']) expect(r[k].bottom, k).toBeLessThanOrEqual(360);
  for (const k of ['undo', 'neu', 'flip']) expect(r[k].height, k).toBeGreaterThanOrEqual(44);
  expect(r.sw).toBeLessThanOrEqual(740);
  expect(r.sh).toBeLessThanOrEqual(360);
  for (const b of await buttonsFit(page)) expect(b.fits, `${b.id} label fits (${b.sw} > ${b.w})`).toBe(true);
  await expect(page.locator('.ply.current')).toBeInViewport();
  // still playable in this layout
  await play(page, 'c2', 'c3');
  expect(await pieceOn(page, 'c3')).toBe('wp');

  fs.mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await press(page, 'c6');
    await page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-landscape-${theme}.png`) });
    await press(page, 'c6');
  }
});

test('QA3 button labels fit at portrait phone and desktop sizes too', async ({ app: page }) => {
  for (const vp of [{ width: 360, height: 740 }, { width: 320, height: 640 }, { width: 412, height: 915 }, { width: 1280, height: 800 }, { width: 900, height: 600 }]) {
    await page.setViewportSize(vp);
    for (const b of await buttonsFit(page)) expect(b.fits, `${vp.width}x${vp.height} ${b.id}`).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(vp.width);
  }
});

// ---------- 4. selected king in check ----------
test('QA4 a selected king in check shows both the check glow and the selection', async ({ app: page }) => {
  await playAll(page, ['e2e4', 'f7f5', 'd1h5']);
  await press(page, 'e8');
  const e8 = sq(page, 'e8');
  await expect(e8).toHaveClass(/\bcheck\b/);
  await expect(e8).toHaveClass(/\bselected\b/);
  const { '--hl-sel': sel } = await cssVars(page, ['--hl-sel']);
  const st = await e8.evaluate((el) => { const c = getComputedStyle(el); return { bg: c.backgroundImage, shadow: c.boxShadow }; });
  expect(st.bg).toContain('radial-gradient'); // check glow
  expect(st.bg).toContain('linear-gradient'); // selection tint
  expect(st.shadow).toContain(sel); // selection outline
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.locator('.board-wrap').screenshot({ path: path.join(SHOTS, `${test.info().project.name}-check-selected.png`) });
});

// ---------- 5. contrast of board marks ----------
function parse(c) { const p = c.match(/rgba?\(([^)]+)\)/)[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; }
function over(fg, bg) { return { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a) }; }
function lum({ r, g, b }) { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); }
const cr = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

for (const theme of ['light', 'dark']) {
  test(`QA5 board marks reach 3:1 on both square colours (${theme})`, async ({ app: page }) => {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    const v = await cssVars(page, ['--sq-light', '--sq-dark', '--dot', '--hl-sel', '--hl-last']);
    const L = parse(v['--sq-light']); const D = parse(v['--sq-dark']);
    const out = {};
    for (const k of ['--dot', '--hl-sel', '--hl-last']) {
      const fg = parse(v[k]);
      out[k] = { onLight: cr(over(fg, L), L), onDark: cr(over(fg, D), D) };
      expect(out[k].onLight, `${k} on light square`).toBeGreaterThanOrEqual(3);
      expect(out[k].onDark, `${k} on dark square`).toBeGreaterThanOrEqual(3);
    }
    test.info().annotations.push({ type: `contrast-${theme}`, description: JSON.stringify(out) });

    // ...and those colours are what is actually drawn
    await playAll(page, ['e2e4', 'd7d5']);
    await press(page, 'e4');
    const drawn = await page.evaluate(() => {
      const q = (s) => document.querySelector(`.cb-sq[data-square="${s}"]`);
      return {
        dot: getComputedStyle(q('e5'), '::after').backgroundColor,
        ring: getComputedStyle(q('d5'), '::after').backgroundImage,
        sel: getComputedStyle(q('e4')).boxShadow,
        last: getComputedStyle(q('d7')).boxShadow,
      };
    });
    expect(drawn.dot).toBe(v['--dot']);
    expect(drawn.ring).toContain(v['--dot']);
    expect(drawn.sel).toContain(v['--hl-sel']);
    expect(drawn.last).toContain(v['--hl-last']);
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.locator('.board-wrap').screenshot({ path: path.join(SHOTS, `${test.info().project.name}-${theme}-marks.png`) });
  });
}

// ---------- 6. arrow marker ids unique per board ----------
test('QA6 arrow marker ids are unique per board instance', async ({ app: page }) => {
  const res = await page.evaluate(async () => {
    const { Board } = await import('./board.js');
    const host = document.createElement('div');
    host.style.cssText = 'width:200px;height:200px;position:fixed;left:0;top:0;--sq:25px';
    document.body.appendChild(host);
    const b2 = new Board(host);
    const arrows = [{ from: 'e2', to: 'e4' }, { from: 'g1', to: 'f3', color: 'rgba(200,0,0,.8)' }];
    window.schachpfad.board.setArrows(arrows);
    b2.setArrows(arrows);
    const ids = [...document.querySelectorAll('marker')].map((m) => m.id);
    // every line must point at a marker inside its own svg
    const ownRefs = [...document.querySelectorAll('svg.cb-arrows line')].every((l) => {
      const id = l.getAttribute('marker-end').match(/#([^)]+)/)[1];
      return l.ownerSVGElement.querySelector(`marker[id="${id}"]`) !== null;
    });
    host.remove();
    return { ids, ownRefs };
  });
  expect(res.ids.length).toBe(4);
  expect(new Set(res.ids).size).toBe(4);
  expect(res.ownRefs).toBe(true);
});
