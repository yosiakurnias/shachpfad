// Strength / ordering checks for the bot levels (M2 L3, T3). Slow: run on demand.
//   cd tests && node strength.mjs            (WASM engine)
//   cd tests && node strength.mjs --asm      (also time the asm.js fallback)
// Exits with code 1 if a criterion fails.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { routeCdn } from './specs/helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4179;
const withAsm = process.argv.includes('--asm');

const server = spawn(process.execPath, [path.join(here, 'serve.mjs'), String(PORT)], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 400));

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', (e) => console.error('pageerror:', e.message));
await routeCdn(page); // engine CDN files served from tests/node_modules/stockfish (same version)
await page.goto(`http://127.0.0.1:${PORT}/index.html`);
await page.waitForFunction(() => !!window.schachpfad);

/** Play one game in the page. white/black: level number or 'random'. */
async function playGame(white, black, mode = 'wasm') {
  return page.evaluate(async ({ white, black, mode }) => {
    const { Engine } = await import('./engine.js');
    const { Chess } = await import('./vendor/chess.js');
    const engines = {};
    for (const side of ['w', 'b']) {
      const who = side === 'w' ? white : black;
      if (who !== 'random') { engines[side] = new Engine({ mode }); await engines[side].init(); await engines[side].newGame(); }
    }
    const c = new Chess();
    let plies = 0;
    while (!c.isGameOver() && plies < 300) {
      const side = c.turn();
      const who = side === 'w' ? white : black;
      if (who === 'random') {
        const ms = c.moves({ verbose: true });
        c.move(ms[Math.floor(Math.random() * ms.length)]);
      } else {
        const m = await engines[side].bestMove(c.fen(), { level: who });
        if (!m) break;
        c.move({ from: m.from, to: m.to, promotion: m.promotion });
      }
      plies += 1;
    }
    Object.values(engines).forEach((e) => e.terminate());
    let winner = null;
    if (c.isCheckmate()) winner = c.turn() === 'w' ? 'b' : 'w';
    const reason = c.isCheckmate() ? 'mate' : c.isStalemate() ? 'stalemate' : c.isThreefoldRepetition() ? 'threefold'
      : c.isInsufficientMaterial() ? 'insufficient' : c.isDrawByFiftyMoves() ? 'fifty' : 'move-cap';
    return { winner, reason, plies };
  }, { white, black, mode });
}

async function match(a, b, games) {
  let scoreA = 0;
  const rows = [];
  for (let g = 0; g < games; g++) {
    const aWhite = g % 2 === 0;
    const r = await playGame(aWhite ? a : b, aWhite ? b : a);
    const aColor = aWhite ? 'w' : 'b';
    const pts = r.winner === null ? 0.5 : (r.winner === aColor ? 1 : 0);
    scoreA += pts;
    rows.push(`  game ${g + 1}: ${a} as ${aWhite ? 'White' : 'Black'} -> ${pts === 1 ? 'win' : pts === 0 ? 'loss' : 'draw'} (${r.reason}, ${r.plies} plies)`);
  }
  console.log(`${a} vs ${b}: ${scoreA}/${games}`);
  rows.forEach((x) => console.log(x));
  return scoreA;
}

async function timing(mode) {
  const res = await page.evaluate(async (mode) => {
    const { Engine } = await import('./engine.js');
    const e = new Engine({ mode });
    await e.init();
    const fens = [
      'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9',
      'r2q1rk1/1b2bppp/p2ppn2/1p6/3NP3/1BN1B3/PPP2PPP/R2Q1RK1 w - - 0 12',
      '8/5pk1/6p1/3P4/1p3P2/1P4P1/5K2/8 w - - 0 40',
    ];
    const out = [];
    for (let lv = 1; lv <= 10; lv++) {
      const ts = [];
      for (const f of fens) { const t = performance.now(); await e.bestMove(f, { level: lv }); ts.push(performance.now() - t); }
      out.push({ lv, avg: Math.round(ts.reduce((x, y) => x + y) / ts.length), max: Math.round(Math.max(...ts)) });
    }
    e.terminate();
    return out;
  }, mode);
  console.log(`engine time per move (${mode}), ms — reply = max(engine time, natural delay 450–800 ms at levels 1–6 / 250 ms at 7–10):`);
  for (const r of res) console.log(`  level ${String(r.lv).padStart(2)}: avg ${String(r.avg).padStart(5)}  max ${String(r.max).padStart(5)}`);
  return res;
}

let ok = true;
const t0 = Date.now();
console.log('== L3: level 8 vs level 1 (alternating colours) ==');
const s81 = await match(8, 1, 4);
if (s81 < 3.5) { ok = false; console.log('  FAIL: level 8 must score >= 3.5/4'); }

console.log('\n== sanity: level 1 vs random mover ==');
const s1r = await match(1, 'random', 10);
if (s1r <= 5) { ok = false; console.log('  FAIL: level 1 must win most games vs random'); }

console.log('\n== info: neighbouring bands (level 4 vs 1, 8 vs 6, 10 vs 8) ==');
await match(4, 1, 2);
const s86 = await match(8, 6, 6);
const s108 = await match(10, 8, 2);
if (s86 < 4) { ok = false; console.log('  FAIL: level 8 should beat level 6'); }
if (s108 < 1) { ok = false; console.log('  FAIL: level 10 should not lose to level 8'); }

console.log('\n== L2: how often does each level make a big mistake (>= 150 cp worse than best, depth-10 check)? ==');
const mist = await page.evaluate(async () => {
  const { Engine } = await import('./engine.js');
  const { lineScore } = await import('./levels.js');
  const bot = new Engine(); await bot.init();
  const judge = new Engine(); await judge.init();
  const fens = [
    'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9',
    'r2q1rk1/1b2bppp/p2ppn2/1p6/3NP3/1BN1B3/PPP2PPP/R2Q1RK1 w - - 0 12',
    'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/3P1N2/PPP2PPP/RNBQK2R w KQkq - 1 5',
    'rnbqkb1r/pp3ppp/2p2n2/3p4/3P4/2NBP3/PP3PPP/R1BQK1NR b KQkq - 1 6',
  ];
  const evals = [];
  for (const f of fens) {
    const lines = await judge.analyse(f, { depth: 10, multipv: 80 });
    evals.push(new Map(lines.map((l) => [l.move, lineScore(l)])));
  }
  const out = {};
  for (const lv of [1, 2, 3, 5, 6, 7, 8, 10]) {
    let big = 0; let n = 0; let lossSum = 0;
    for (let rep = 0; rep < (lv <= 6 ? 25 : 5); rep++) {
      for (let i = 0; i < fens.length; i++) {
        const m = await bot.bestMove(fens[i], { level: lv });
        const ev = evals[i];
        const best = Math.max(...ev.values());
        const got = ev.has(m.uci) ? ev.get(m.uci) : best - 1000;
        const loss = Math.min(1000, best - got);
        lossSum += loss; n += 1; if (loss >= 150) big += 1;
      }
    }
    out[lv] = { bigMistakeRate: +(big / n).toFixed(2), avgLoss: Math.round(lossSum / n) };
  }
  bot.terminate(); judge.terminate();
  return out;
});
for (const [lv, r] of Object.entries(mist)) console.log(`  level ${lv}: big-mistake rate ${r.bigMistakeRate}, avg loss ${r.avgLoss} cp`);
if (!(mist[1].bigMistakeRate >= 0.1)) { ok = false; console.log('  FAIL: level 1 should hang material sometimes'); }
// Within the human-like band (1-6) mistakes must shrink with the level. Levels 7-10 use Stockfish's own
// Skill Level, whose deliberate inaccuracies this shallow depth-10 judge cannot rank reliably: their
// ordering is checked by the matches above instead.
if (!(mist[1].avgLoss > mist[5].avgLoss && mist[3].avgLoss > mist[5].avgLoss && mist[1].avgLoss > mist[6].avgLoss
  && mist[1].bigMistakeRate > mist[5].bigMistakeRate)) {
  ok = false; console.log('  FAIL: levels 1-3 should make clearly more mistakes than levels 5-6');
}

console.log('\n== L4 timing ==');
const tw = await timing('wasm');
for (const r of tw) if (r.max > (r.lv <= 6 ? 700 : 1750)) { ok = false; console.log(`  FAIL: level ${r.lv} too slow`); }
if (withAsm) await timing('asm');

console.log(`\n${ok ? 'PASS' : 'FAIL'} (${Math.round((Date.now() - t0) / 1000)} s)`);
await browser.close();
server.kill();
process.exit(ok ? 0 : 1);
