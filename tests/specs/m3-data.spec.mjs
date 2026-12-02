// M3 data-file validation (D2, D3, D4): runs in Node only, no page.
import { test, expect } from '@playwright/test';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Chess } from '../../app/vendor/chess.js'; // plain ESM, importable from Node
import { checkFen } from '../../app/fen.js';

const FILE = fileURLToPath(new URL('../../app/puzzles/puzzles.json', import.meta.url));
const THEMES = ['mateIn1', 'mateIn2', 'backRankMate', 'fork', 'pin', 'skewer', 'discoveredAttack',
  'hangingPiece', 'trappedPiece', 'capturingDefender', 'deflection', 'promotion'];

test.describe.configure({ mode: 'serial' });
test.beforeEach(({}, info) => { test.skip(info.project.name !== 'desktop', 'node-only data test runs once'); });

let data;
test.beforeAll(() => { data = JSON.parse(readFileSync(FILE, 'utf8')); });

test('size and shape (D2, D3)', () => {
  expect(statSync(FILE).size).toBeLessThanOrEqual(1024 * 1024);
  expect(data.length).toBeGreaterThanOrEqual(2800);
  expect(data.length).toBeLessThanOrEqual(3200);
  const ids = new Set();
  for (const p of data) {
    expect(Array.isArray(p) && p.length === 5, p[0]).toBe(true);
    const [id, fen, moves, rating, themes] = p;
    expect(typeof id).toBe('string');
    expect(typeof fen).toBe('string');
    expect(typeof moves).toBe('string');
    expect(Number.isInteger(rating)).toBe(true);
    expect(typeof themes).toBe('string');
    expect(rating).toBeGreaterThanOrEqual(400);
    expect(rating).toBeLessThanOrEqual(2000);
    expect(ids.has(id), `duplicate id ${id}`).toBe(false);
    ids.add(id);
  }
});

test('every FEN passes checkFen and every move is legal in sequence (D3)', () => {
  const bad = [];
  for (const [id, fen, moves] of data) {
    if (!checkFen(fen).ok) { bad.push(`${id}: bad FEN`); continue; }
    const list = moves.split(' ');
    if (list.length < 2) { bad.push(`${id}: too few moves`); continue; }
    const chess = new Chess(fen);
    for (const uci of list) {
      if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) { bad.push(`${id}: bad uci ${uci}`); break; }
      try {
        chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      } catch { bad.push(`${id}: illegal ${uci}`); break; }
    }
  }
  expect(bad.slice(0, 10)).toEqual([]);
});

test('each filter theme has at least 60 puzzles (D2/D4)', () => {
  for (const t of THEMES) {
    const n = data.filter((p) => p[4].split(' ').includes(t)).length;
    expect(n, t).toBeGreaterThanOrEqual(60);
  }
});

test('100-point bands hold 5-8 % each (D2)', () => {
  const counts = {};
  for (const p of data) { const b = Math.min(Math.floor(p[3] / 100) * 100, 1900); counts[b] = (counts[b] || 0) + 1; }
  for (let b = 400; b < 2000; b += 100) {
    const share = ((counts[b] || 0) / data.length) * 100;
    expect(share, `band ${b}`).toBeGreaterThanOrEqual(5);
    expect(share, `band ${b}`).toBeLessThanOrEqual(8);
  }
});
