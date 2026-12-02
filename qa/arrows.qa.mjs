import { test, expect } from '@playwright/test';
import { routeCdn } from './cdn.mjs';
test('A2 arrows render, survive flip, orientation API', async ({ page }) => {
  const errs = []; page.on('pageerror', (e) => errs.push(String(e)));
  await routeCdn(page.context()); await page.goto('index.html'); await page.waitForFunction(() => !!window.schachpfad);
  const r = await page.evaluate(() => {
    const b = window.schachpfad.board;
    b.setArrows([{ from: 'e2', to: 'e4', color: 'red' }, { from: 'g1', to: 'f3' }]);
    const n1 = document.querySelectorAll('.cb-arrows line').length;
    const y1 = document.querySelector('.cb-arrows line').getAttribute('y1');
    b.setOrientation('black');
    const y2 = document.querySelector('.cb-arrows line').getAttribute('y1');
    const top = document.querySelector('.cb-sq').dataset.square;
    b.setHighlights({ squares: { d4: 'hint' } });
    const hl = document.querySelector('[data-square="d4"]').className;
    b.setPosition('8/8/8/8/8/8/8/K6k w - - 0 1');
    const pcs = document.querySelectorAll('.cb-piece').length;
    return { n1, y1, y2, top, hl, pcs };
  });
  console.log(JSON.stringify(r));
  expect(r.n1).toBe(2); expect(r.y1).not.toBe(r.y2); expect(r.top).toBe('h1'); expect(r.hl).toMatch(/hl-hint/); expect(r.pcs).toBe(2);
  expect(errs).toEqual([]);
});
