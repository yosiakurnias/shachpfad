// Liveness proof for the heartbeat design (HANDOFF "Fixed on 2 Dec 2026"):
// the worker pings every 1 s, also while searching. A healthy asm.js engine doing bot moves and a long
// depth-18 analysis must (a) never be declared crashed and (b) keep every heartbeat gap well under the
// crash thresholds (2.5 s for bot moves, 8 s for long searches). Output silence is NOT asserted any more:
// one asm.js depth can legitimately be silent for several seconds.
import { test, expect } from '@playwright/test';
import { routeCdn } from './cdn.mjs';
test('liveness proof: heartbeat gaps stay small and no crash on asm depth-18 analyse + bot moves', async ({ page }) => {
  test.skip(test.info().project.name !== 'desktop', 'desktop only');
  test.setTimeout(300000);
  await routeCdn(page.context());
  await page.goto('index.html#engine-asm');
  await page.waitForFunction(() => window.schachpfad && window.schachpfad.engineState === 'ready', null, { timeout: 60000 });
  const r = await page.evaluate(async () => {
    const e = window.schachpfad.engine;
    const F = 'r2q1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N1PN2/PP3PPP/R2QKB1R w KQ - 0 9';
    // record gaps between heartbeats ({type:'alive'}) per phase, plus output gaps for information only
    const w = e.worker; const prev = w.onmessage;
    let phase = 'idle'; const st = {};
    const rec = (p) => (st[p] ||= { beats: 0, lastBeat: 0, maxBeatGap: 0, lastOut: 0, maxOutGap: 0 });
    w.onmessage = (ev) => {
      const t = performance.now(), s = rec(phase), d = ev.data;
      if (d && typeof d === 'object' && d.type === 'alive') { s.beats++; if (s.lastBeat) s.maxBeatGap = Math.max(s.maxBeatGap, t - s.lastBeat); s.lastBeat = t; }
      else if (typeof d === 'string') { if (s.lastOut) s.maxOutGap = Math.max(s.maxOutGap, t - s.lastOut); s.lastOut = t; }
      prev(ev);
    };
    const out = { phases: {} };
    phase = 'bot';
    const t0 = performance.now(); const moves = [];
    for (const lv of [1, 4, 7, 9, 10, 10]) {
      try { const m = await e.bestMove(F, { level: lv }); moves.push(m && m.san); } catch (x) { moves.push('ERR ' + x.message); }
    }
    out.botMs = Math.round(performance.now() - t0); out.moves = moves;
    phase = 'analyse';
    const t1 = performance.now();
    const a = await e.analyse(F, { depth: 18, multipv: 3 }).catch((x) => ({ err: x.message }));
    out.analyseMs = Math.round(performance.now() - t1);
    out.analyseRes = a.err || `${a.length} lines depth ${a[0].depth}`;
    for (const [k, s] of Object.entries(st)) out.phases[k] = { beats: s.beats, maxBeatGapMs: Math.round(s.maxBeatGap), maxOutputGapMs: Math.round(s.maxOutGap) };
    out.crashes = e.diagnostics().crashes; out.lastCrash = e.diagnostics().lastCrash;
    return out;
  });
  console.log('\nPROOF', JSON.stringify(r));
  expect(r.moves.every((m) => m && !String(m).startsWith('ERR')), JSON.stringify(r.moves)).toBe(true);
  expect(r.analyseRes).toMatch(/3 lines depth 18/);
  expect(r.crashes, r.lastCrash).toBe(0);
  expect(r.phases.bot.beats, 'heartbeat must be flowing during bot moves').toBeGreaterThan(2);
  expect(r.phases.analyse.beats, 'heartbeat must be flowing during analysis').toBeGreaterThan(5);
  expect(r.phases.bot.maxBeatGapMs, 'heartbeat gap during bot moves too close to the 2.5 s crash limit').toBeLessThan(2500);
  expect(r.phases.analyse.maxBeatGapMs, 'heartbeat gap during analysis too close to the 8 s crash limit').toBeLessThan(2500);
});
