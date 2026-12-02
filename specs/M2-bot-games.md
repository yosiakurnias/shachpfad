# Milestone 2 — Bot Games (Stockfish): Acceptance Criteria

Builds on M1 (all M1 criteria and tests must still pass). User knows the rules but blunders often:
the lowest levels must be genuinely beatable by a beginner.

## Engine
E1 Stockfish (npm `stockfish` package, a SINGLE-THREADED lite WASM build — no SharedArrayBuffer/COOP/COEP
   is available) vendored as own files and run in a Web Worker. No CDN. GPL-3 licence text vendored +
   noted in CREDITS.md with source link.
E2 `engine.js` module (no DOM), promise-based API:
   - `init()` → resolves when UCI ready; rejects with clear error on failure/timeout.
   - `bestMove(fen, {level})` → {from,to,promotion,san?}
   - `analyse(fen, {depth|movetime, multipv})` → [{move(uci), san, scoreCp|mate, pv[]}] (needed by M4).
   - `stop()`, `newGame()`; requests queue safely (no crossed responses if called rapidly / after undo).
E3 Packaging: the host accepts `.wasm` own files, BUT its CSP may forbid WebAssembly compilation
   (unknown until tested live). So ship a tiered loader inside the worker:
   (a) WASM build from own .wasm file → (b) pure-JS/asm.js Stockfish build (no WebAssembly) if
   `WebAssembly` is missing or compile throws (CSP). Feature-detect by compiling a tiny module first.
   Test both paths locally (force each via a URL #hash or flag, e.g. #engine-asm). Expose which path is
   active (e.g. small "Engine: WASM / JS" label in a details/about line) so the manager can check it live.
   The asm/JS path may be weaker/slower: levels must still work (cap depth/movetime sensibly).
   Total app size must stay < 16 MiB.
E4 If the engine fails to load, the app shows a friendly message and two-player mode still works.

## Levels
L1 Levels 1–10, each with a short name + approx rating shown (e.g. "1 · Squire ~400" … "10 · Grandmaster ~2700+").
   Use a fantasy-kingdom naming theme (squire, knight, … king) — final art comes later.
L2 Low levels must make human-like mistakes, not just play shallow: e.g. MultiPV + weighted random
   choice with a blunder probability, plus Skill Level / depth limits. Level 1 should hang pieces sometimes;
   level 10 = full strength with reasonable movetime.
L3 Verified ordering: automated test plays level-8 vs level-1 (at least 4 games, alternating colours) and
   level 8 must score ≥ 3.5/4. Level 1 vs a random-legal-move player must win most games (sanity).
L4 Bot reply time: ≤ ~1.5 s at levels 1–6, ≤ ~3 s at 7–10 on desktop test machine; a "thinking…" indicator
   shows while waiting. Low levels add a small natural delay (≥ 400 ms) so moves don't appear instantly.

## Game flow / UI
G1 "New game" opens an in-page setup sheet: opponent (Bot / Two players), your colour (White/Black/Random),
   level slider 1–10 with name+rating. Remembers last choices (localStorage in try/catch).
G2 Board only accepts your moves on your turn; bot moves automatically. If you play Black, board auto-flips
   and bot opens.
G3 Bot moves are animated (piece slides ~200 ms) with last-move highlight, so the user sees what moved.
   Promotions by the bot work.
G4 Undo in bot games = take back your last move AND the bot's reply (back to your turn). Works while the bot
   is thinking (cancels search cleanly, no stray bot move appears afterwards).
G5 Resign button (in-page confirm, no browser dialog). Result card shows who won incl. "You won / The bot won"
   wording and the level.
G6 Game in progress survives a page reload (localStorage cache, try/catch): position, history, settings.
G7 Header/status shows opponent name + level during the game.
G8 All controls ≥ 44 px, layouts fine at 360×740, 740×360, 1280×800; light/dark legible. Main thread never
   blocks noticeably while the bot thinks.

## Tests
T1 All M1 tests still pass.
T2 New Playwright tests: engine init in headless Chromium (both wasm paths), full bot game to completion at
   level 1 (user side played by a script) with only legal moves, playing as Black (auto-flip + bot opens),
   bot promotion, undo-during-think, resign, reload-resume, setup sheet at phone size, engine-failure fallback.
T3 Strength tests (L3) in a separate script (can be slow) with results printed.
T4 Screenshots: setup sheet + mid bot game, phone & desktop, light & dark.
