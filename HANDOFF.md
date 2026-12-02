# Schachpfad — Handoff (2 Dec 2026)

A chess-learning web app for Yosia. He knows the rules but has no strategy yet and blunders often.
It runs on his Android phone and his laptop. Built by Claude acting as an orchestrator: a builder agent
writes the code, an independent QA agent tries to break it, and the manager reviews and publishes.
Each milestone is accepted only when every criterion in `specs/` passes.

## Where things are
| Milestone | Status |
|---|---|
| M1 Core board (rules, tap/drag, layouts) | ✅ Accepted and published |
| M2 Bot games (Stockfish, levels 1–10) | ✅ Accepted by QA. ⚠️ **On the live host the engine did not start** (see below) |
| M3 Puzzles | Not started (spec still to be written) |
| M4 Review loop · M5 AI coach + voice · M6 Lessons/openings/endgames · M7 Kingdom RPG journey · M8 Polish | Not started |

Full product requirements: `specs/PROJECT.md`. Acceptance criteria: `specs/M1-core-board.md` and `specs/M2-bot-games.md`.

**Live version:** a private claude.ai artifact, "Schachpfad"
(https://claude.ai/artifact/KpfqFSXNu1RXDQYbEC2H12). `app/` is exactly what is published there.

## Open issue #1: the engine is unavailable on the live host
- On the claude.ai artifact host, Yosia's phone showed "Engine: unavailable". The cause is most likely
  the host's security rules (CSP and sandbox): no `wasm-unsafe-eval`, no `connect-src` to the CDN, and
  possibly own-file workers that get a stricter CSP.
- Because of that, Stockfish's big files (`.wasm` 1.8 MB, `asm.js` 3.1 MB) are not vendored. They load
  from `https://unpkg.com/stockfish@19.0.1/bin/`. jsDelivr refuses this package because it is over its 150 MB limit.
- `engine.js` tries three ways to start the worker:
  - A: own-file worker
  - B: blob worker that imports `engine-worker.js`
  - C: blob worker built from the fetched text
- If every way fails, the "Engine details" panel in the app shows the reason, and "Copy details" copies the full report.
- A hotfix with these start-up tiers and the diagnostics panel is live, but its result on the phone hasn't been reported yet.

**Recommended fix if you continue in Claude Code: host on GitHub Pages instead.** There you control the files and headers:
- Vendor `stockfish-19-lite-single.wasm` next to the glue JS (copy it from the npm package `stockfish@19.0.1/bin/`).
- Then the bot needs no CDN and no blob tricks, and works offline after the first load.
- Keep the tier logic only as a fallback, or simplify it.
- The engine is single-threaded, so it needs no COOP/COEP headers.

## Open issue #2: four minor defects from QA (not fixed yet)
1. **Start-up can hang forever.** In `engine.js` `_makeWorker('blob-inline')`, the `fetch` of
   `engine-worker.js` has no timeout and runs outside the per-attempt timer and the 20 s budget.
   Fix it with an AbortController. QA repro: `qa/hang.qa.mjs`.
2. **Two crashes switch the session to the slow JS build for good.** `crashes` is never reset, and
   `crashes >= 2` forces asm. Count only consecutive WASM crashes, or reset after a successful search.
3. **A silent worker death leaves "thinking" for about 9.5 s at level 10.** Add a liveness check: if no
   `info` line arrives within about 2 s of `go`, treat it as a crash.
4. **Diagnostics show the path as "auto"** when an attempt fails before the worker reports. Show the
   intended path instead.

## Open issue #3: one flaky test
`tests/specs/m2-regressions.spec.mjs` "QA1 engine watchdog" kills the worker 30 ms after `bestMove` at
level 3. The search often finishes in under 30 ms, so nothing crashes and the test fails. Use a longer
search, for example level 10 or `analyse` with `movetime: 2000`.

## Project layout
```
app/            the web app (vanilla ES modules, no build step)
  index.html, styles.css, app.js (UI wiring), board.js (board, no rules),
  game.js (chess.js wrapper), engine.js + engine-worker.js (Stockfish), levels.js (10 bot levels),
  fen.js (strict position checks), storage.js (safe localStorage),
  vendor/chess.js (1.4.0), vendor/stockfish/ (lite glue JS + GPL), pieces/cburnett/*.svg, CREDITS.md
specs/          PROJECT.md + milestone acceptance criteria
tests/          builder's Playwright suite (desktop 1280×800 + phone 360×740 touch), strength.mjs
qa/             independent QA suite (separate on purpose; the builder never edits it)
```

## Running the tests
```
cd tests && npm install && npx playwright install chromium
npx playwright test            # about 4–5 min; 168 pass, 3 skipped by design, 1 flaky (see above)
node strength.mjs              # about 9 min; checks that the levels are in the right order
cd ../qa && ln -sf ../tests/node_modules node_modules   # QA reuses the tests/ install
../tests/node_modules/.bin/playwright test -c playwright.config.mjs   # qa/hang.qa.mjs fails until defect 1 is fixed
```
The tests never use the real network: CDN requests are routed to `tests/node_modules/stockfish/bin/`.
To try the app by hand: `node tests/serve.mjs`, then open http://localhost:4173 (the bot needs internet for unpkg).

## Decisions already made with Yosia (don't re-ask)
- **Platform:** one web app for phone and laptop, touch first, English UI. Name: **Schachpfad**.
- **Theme:** an RPG fantasy kingdom. Regions are skills, and each region ends with a bot "boss". Level names run Squire → King.
- **Sessions:** a daily path of 10–15 minutes (a few puzzles plus one lesson). Full bot games are optional.
- **Puzzles:** curated sets inside lessons, plus the Lichess open puzzle database (CC0) for practice. Puzzles are rated to his level.
- **Review loop:**
  - After a game, review it and rewind to the first big mistake; he finds the right move with help.
  - Then he keeps playing that position against the bot, with a hint at each new mistake, until he **wins the full game**.
- **AI coach:** plain-English explanations from Claude, used only on a hint request or a big mistake. A voice coach reads the hints out loud.
- **Also wanted:** guided lessons, an openings trainer, endgame drills, his own rating plus a weak-spot tracker, and sound effects.
- **Progress:** must sync between phone and laptop. On claude.ai that would use the artifact `db` capability.
  On GitHub Pages you need another plan, for example export/import or a small backend; ask him.
