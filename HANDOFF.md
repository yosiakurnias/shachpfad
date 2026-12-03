# Schachpfad — Handoff (3 Dec 2026)

A chess-learning web app for Yosia. He knows the rules but has no strategy yet and blunders often.
It runs on his Android phone and his laptop. Built by Claude acting as an orchestrator: a builder agent
writes the code, an independent QA agent tries to break it, and the manager reviews and publishes.
Each milestone is accepted only when every criterion in `specs/` passes.

## Where things are
| Milestone | Status |
|---|---|
| M1 Core board (rules, tap/drag, layouts) | ✅ Accepted and published |
| M2 Bot games (Stockfish, levels 1–10) | ✅ Accepted by QA. Engine now bundled for GitHub Pages (see Hosting); live check on the phone pending |
| M3 Puzzles | ✅ Accepted (Yosia tried it on his phone: "feels good"), merged (PR #1), live on GitHub Pages |
| M4 Review loop | ✅ Accepted, merged (PR #2), live on GitHub Pages and the artifact |
| M5 Plan coach (Claude via artifact `sample`) + M5b big plan / right now | ✅ Accepted (Yosia: "feels good"), merged (PR #3), live in the artifact (Version 7) |
| M6a Progress sync (artifact `db` + `user`, `app/sync.js`) | ✅ Built, QA-checked (187/187 after fixes), reviewed (3 Dec 2026), artifact Version 8. Waiting for Yosia to check phone ↔ laptop |
| Next: M6 openings trainer (decided 3 Dec 2026: Italian Game as White, 1…e5 vs 1.e4 and 1…d5 vs 1.d4 as Black; lesson → spaced-repetition move drill → play on vs bot with Big plan) · Voice coach (artifact `tts`, later) · M6 Lessons/openings/endgames · M7 Kingdom RPG journey · M8 Polish | Not started |

Full product requirements: `specs/PROJECT.md`. Acceptance criteria: `specs/M1-core-board.md`, `specs/M2-bot-games.md`, `specs/M3-puzzles.md`, `specs/M4-review-loop.md`, `specs/M5-coach.md`.

## Hosting (updated 3 Dec 2026)
- **Primary: the private claude.ai artifact "Schachpfad"** (https://claude.ai/artifact/KpfqFSXNu1RXDQYbEC2H12),
  published from `app/` with every file in the `files` map (the `.wasm` with contentType `application/wasm`) and
  `capabilities: {sample: {}}`. The bundled engine works there (Yosia checked on his phone, 3 Dec 2026). Only the
  artifact can reach Claude (`sample`, on Yosia's Pro usage — the API is billed separately, so no API key).
  Later: `db` for progress sync, `tts` for voice.
- **GitHub Pages: retired** (Yosia, 3 Dec 2026: the coach can't work there). The `gh-pages` branch was emptied
  (this session may not delete branches); to fully take the old site down Yosia turns Pages off in the repo's
  Settings → Pages. Don't publish there again. The app still works without `window.claude` (engine tips).

## M5 Plan coach (3 Dec 2026)
- `app/coach.js` (no DOM): engine fact packet → prompt (templates `PROMPT_INSTRUCTIONS`/`PROMPT_TASKS` at the top,
  edit there) → JSON answer validated against the position (bad squares/arrows dropped) → engine-only fallback.
  Cost: modelTier "default", effort "low", cache 300 answers (re-validated on read), 60 calls/day, one call per
  question even if asked twice in flight. `app/coach-ui.js`: coach card, Plan button, auto plans at key moments
  (≤1 per 8 plies, user's turn only), Why? in review/fix/mistake card/puzzles (after finishing), settings sheet.
- Spec change (manager, after QA): arrows may start on either side's piece, so opponent threats can be shown.
- M5b (3 Dec 2026, Yosia's feedback after trying it): every plan has two parts, **Big plan** (strategy, from
  position facts: pawn structure, king cover, development, files, bishop pair) and **Right now** (tactics, from engine
  facts), from ONE Claude call. Moves are written in plain words with notation in brackets; "How to read moves" help
  sheet. QA found 5 defects (all fixed with regression tests). Artifact Version 7.
- Open: Yosia to try M5b on his phone.

## Hosting history: GitHub Pages (decided 2 Dec 2026)
- `app/` is served as plain static files from our own origin (repo `yosiakurnias/shachpfad`, expected URL
  `https://yosiakurnias.github.io/shachpfad/`). No artifact CSP and no sandbox; no special headers needed
  (single-threaded engine: no COOP/COEP).
- Stockfish is **bundled** in `app/vendor/stockfish/` (lite `.wasm` 1.8 MB, `asm.js` 3.1 MB, loader JS; byte-identical
  to npm `stockfish@19.0.1`, sha256 in `app/CREDITS.md`). The engine loads these LOCAL files first: status line
  "Engine: Stockfish 19 lite · WASM (local)". App size ≈ 5.3 MB.
- Fallbacks, all kept and tested: unpkg CDN (same version) when the local files fail → "(CDN)"; the JS build
  when WebAssembly is blocked; blob workers (tiers B/C) for hosts whose worker CSP is stricter than the page's.
  The "Engine details" panel + "Copy details" show every attempt if anything falls back or fails.
- Not yet verified on the real GitHub Pages site / Yosia's phone (Pages not set up by the builder; nothing pushed).

## M4 Review loop (2 Dec 2026)
- Plan: `docs/superpowers/plans/2026-12-02-m4-review-loop.md`. Decisions with Yosia: Lichess-style win-chance labels
  (?! ≥10, ? ≥20, ?? ≥30 points lost), rewind to the first mistake or blunder, hints = what your move allowed → piece →
  move, new mistakes in practice pause with Take back / Play on, same bot level, quit keeps the practice unfinished,
  quick analysis (0.3 s per position).
- Code: `review.js` (no DOM: winPct, labels, analyseGame, practice storage), `review-ui.js` (review screen, fix step,
  practice game gate). Storage: `schachpfad.practice.v1` (≤ 5 unfinished), `schachpfad.practice.cleared.v1`,
  `schachpfad.analysis.v1` (3 cached analyses). Test hooks: `window.schachpfad.review.setAnalyser/setCheckTimeout/state`.
- A mistake check that never answers is given up after 10 s (the bot then replies).
- QA (`qa/m4.qa.mjs`) found 3 defects (1 major: no Review button after "View board"); all fixed with regression tests.
- Known limits: a move that stalemates is not checked in practice; on a 360×740 phone the review move list starts at
  the fold (page scrolls).

## M3 Puzzles (2 Dec 2026)
- Plan: `docs/superpowers/plans/2026-12-02-m3-puzzles.md`. Decisions with Yosia: 3,095 bundled Lichess puzzles
  (`app/puzzles/puzzles.json`, 412 KB, CC0, rebuilt by `tools/build-puzzles.mjs`), Glicko-1 rating from 800/RD 350,
  wrong move = fail (retry unrated), two-step hint = rated as fail, rated stream + 12-theme filter,
  progress stays per device (sync to decide before M7).
- Code: `puzzles.js` (no DOM: rating, selection, PuzzleRun), `puzzle-ui.js` (puzzle screen), Play/Puzzles tabs in
  `app.js` with `#play` / `#puzzles` routes. The top bar is two rows on phones (100 px).
- Tests: `tests/specs/m3-{data,core,ui}.spec.mjs`; QA `qa/m3.qa.mjs`. QA found 1 minor defect (fixed + regression test).
- Open for Yosia: the first few puzzles move the rating by 100–350 points (RD 350 start, as specified). Fine for
  fast placement, but it may feel harsh; could start at RD 200 instead.
- Deploying: GitHub Pages serves the `gh-pages` branch root (= contents of `app/`). After merging, copy `app/` to
  `gh-pages` to publish.

## Fixed on 2 Dec 2026 (were open issues #2/#3)
- Start-up can no longer hang: tier C's fetch is bounded by the attempt limit and the 20 s budget (AbortController).
- WASM is only abandoned after two crashes **in a row**; a completed search resets the streak.
- Liveness check: the worker sends a heartbeat every 1 s (also during searches, measured on WASM and asm.js).
  Bot moves (movetime <= 2 s): 2.5 s with neither output nor heartbeat = crash. Longer/depth-only analysis: 8 s without
  a heartbeat = crash (output silence is not used: one asm.js depth can be silent 6 s). Counts as a crash → restart and retry (was up to ~9.5 s of "thinking").
- Diagnostics name the path and source each attempt tried (`wasm (local)`, `asm (cdn)`, …), never "auto".
- The flaky "QA1 engine watchdog" test now kills a 1.6 s level-10 search mid-way.

## Project layout
```
app/            the web app (vanilla ES modules, no build step)
  index.html, styles.css, app.js (UI wiring), board.js (board, no rules),
  game.js (chess.js wrapper), engine.js + engine-worker.js (Stockfish), levels.js (10 bot levels),
  fen.js (strict position checks), storage.js (safe localStorage),
  vendor/chess.js (1.4.0), vendor/stockfish/ (lite .js + .wasm, asm.js, GPL), pieces/cburnett/*.svg, CREDITS.md
specs/          PROJECT.md + milestone acceptance criteria
tests/          builder's Playwright suite (desktop 1280×800 + phone 360×740 touch), strength.mjs
qa/             independent QA suite (separate on purpose; the builder never edits it)
```

## Running the tests
```
cd tests && npm install && npx playwright install chromium
npx playwright test            # about 5 min; all pass, 3 skipped by design
node strength.mjs              # about 9 min; checks that the levels are in the right order
cd ../qa && ln -sf ../tests/node_modules node_modules   # QA reuses the tests/ install
../tests/node_modules/.bin/playwright test -c playwright.config.mjs   # QA suite (all pass, incl. hang.qa.mjs)
```
The tests never use the real network: CDN requests are routed to `tests/node_modules/stockfish/bin/`.
To try the app by hand: `node tests/serve.mjs`, then open http://localhost:4173 (works offline: the engine is bundled).
`node tests/serve.mjs 4174 --base /shachpfad/` mimics GitHub Pages under a subpath.

## Decisions already made with Yosia (don't re-ask)
- **Platform:** one web app for phone and laptop, touch first, English UI. Name: **Schachpfad**.
- **Theme:** an RPG fantasy kingdom. Regions are skills, and each region ends with a bot "boss". Level names run Squire → King.
- **Sessions:** a daily path of 10–15 minutes (a few puzzles plus one lesson). Full bot games are optional.
- **Puzzles:** curated sets inside lessons, plus the Lichess open puzzle database (CC0) for practice. Puzzles are rated to his level.
- **Review loop:**
  - After a game, review it and rewind to the first big mistake; he finds the right move with help.
  - Then he keeps playing that position against the bot, with a hint at each new mistake, until he **wins the full game**.
- **AI coach:** plain-English explanations from Claude, used only on a hint request or a big mistake. A voice coach reads the hints out loud.
- **Plan coach (3 Dec 2026):** the coach teaches the PLAN (what to do as a whole, how it changes), short text + board visuals; voice later. Claude via the artifact `sample` capability on his Pro usage, as cheap as possible.
- **Also wanted:** guided lessons, an openings trainer, endgame drills, his own rating plus a weak-spot tracker, and sound effects.
- **Progress:** syncs between phone and laptop through the artifact `db` (private path `data/users/<id>/sync_<key>`,
  last writer wins by `updatedAt`, puzzle attempts merged, coach daily counter shared; `coach.cache.v1` stays local).
  Spec `specs/M6a-sync.md`.

## QA follow-up (done 2 Dec 2026)
- `qa/liveness-proof.qa.mjs` now asserts heartbeat gaps (max measured ≈ 1.0 s) and `crashes == 0`.
- `qa/liveness.qa.mjs`: x16 dropped; x6 has a 2400 s budget (passes in ~12 min, 0 crashes).

## Test environment note
In the cloud container the installed Playwright (1.65.1) expects chromium build 1255 while 1243 is installed:
run tests with `PLAYWRIGHT_BROWSERS_PATH` pointing at a folder that symlinks `chromium-1255` and
`chromium_headless_shell-1255` to the `/opt/pw-browsers/*-1243` folders (don't `playwright install`).
