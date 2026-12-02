// build-puzzles.mjs — build app/puzzles/puzzles.json from the Lichess puzzle CSV (CC0).
// Usage: node tools/build-puzzles.mjs <lichess_db_puzzle.csv> <out.json>
// Deterministic: fixed seed, input order independent of anything but the CSV contents.
import { createReadStream, writeFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname } from 'node:path';

const SEED = 20261202;
const PER_BAND = 190;
const MIN_THEME = 60;
const MIN_R = 400, MAX_R = 2000, BAND = 100;
const FILTER = { maxRd: 90, minPop: 80, minPlays: 300 };
const THEMES = ['mateIn1', 'mateIn2', 'backRankMate', 'fork', 'pin', 'skewer', 'discoveredAttack',
  'hangingPiece', 'trappedPiece', 'capturingDefender', 'deflection', 'promotion'];

const [csv, out] = process.argv.slice(2);
if (!csv || !out) { console.error('usage: node build-puzzles.mjs <csv> <out.json>'); process.exit(1); }

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
const band = (r) => Math.min(Math.floor((r - MIN_R) / BAND), (MAX_R - MIN_R) / BAND - 1); // 2000 joins the 1900 band
const nBands = (MAX_R - MIN_R) / BAND;

const cand = []; // [id, fen, moves, rating, themes]
let lines = 0;
const rl = createInterface({ input: createReadStream(csv), crlfDelay: Infinity });
for await (const line of rl) {
  if (lines++ === 0) continue; // header
  const c = line.split(',');
  if (c.length < 8) continue;
  const rating = +c[3], rd = +c[4], pop = +c[5], plays = +c[6];
  if (!(rating >= MIN_R && rating <= MAX_R) || rd > FILTER.maxRd || pop < FILTER.minPop || plays < FILTER.minPlays) continue;
  cand.push([c[0], c[1], c[2], rating, c[7]]);
}
console.log(`rows read: ${lines - 1}, candidates passing filters: ${cand.length}`);

const byBand = Array.from({ length: nBands }, () => []);
for (const p of cand) byBand[band(p[3])].push(p);
const chosen = new Map();
const warnings = [];
byBand.forEach((arr, b) => {
  shuffle(arr);
  if (arr.length < PER_BAND) warnings.push(`band ${MIN_R + b * BAND}-${MIN_R + b * BAND + 99}: only ${arr.length} candidates (wanted ${PER_BAND})`);
  for (const p of arr.slice(0, PER_BAND)) chosen.set(p[0], p);
});
// top up themes
for (const t of THEMES) {
  const has = () => [...chosen.values()].filter((p) => p[4].split(' ').includes(t)).length;
  let n = has();
  if (n >= MIN_THEME) continue;
  const pool = shuffle(cand.filter((p) => !chosen.has(p[0]) && p[4].split(' ').includes(t)));
  for (const p of pool) { if (n >= MIN_THEME) break; chosen.set(p[0], p); n++; }
  console.log(`theme top-up for ${t}: now ${n}`);
}
const result = [...chosen.values()].sort((a, b) => a[3] - b[3] || (a[0] < b[0] ? -1 : 1));
mkdirSync(dirname(out), { recursive: true });
const json = JSON.stringify(result);
writeFileSync(out, json);

console.log(`\nwrote ${result.length} puzzles, ${Buffer.byteLength(json)} bytes -> ${out}`);
console.log('\nBand counts (share):');
const counts = new Array(nBands).fill(0);
for (const p of result) counts[band(p[3])]++;
counts.forEach((n, b) => console.log(`  ${MIN_R + b * BAND}-${MIN_R + b * BAND + 99}: ${n} (${(100 * n / result.length).toFixed(1)}%)`));
console.log('\nTheme counts:');
for (const t of THEMES) console.log(`  ${t}: ${result.filter((p) => p[4].split(' ').includes(t)).length}`);
for (const w of warnings) console.log('WARNING: ' + w);
