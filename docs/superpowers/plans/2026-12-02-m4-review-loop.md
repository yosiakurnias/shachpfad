# M4 Review Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Review a finished bot game, fix the first big mistake with help, then win a practice game from there.
**Architecture:** DOM-free `app/review.js` (classification, game analysis, practice storage model) + `app/review-ui.js`
(review screen, fix step, practice-game wiring) hooked into `app.js` Play mode. Practice games reuse the M2 bot-game
machinery (`Game`, `maybeBotMove`, undo, save/restore) with an extra "mistake check" gate before the bot replies.
**Tech Stack:** vanilla ES modules, chess.js 1.4.0, Stockfish via `engine.js` (`analyse(fen,{movetime,multipv})`), Playwright.
**Spec:** `specs/M4-review-loop.md`

## Global Constraints
- Module rules: board.js no rules; game.js, engine.js, review.js no DOM; app.js wiring. No build step.
- 360×740 / 740×360 / 1280×800, 44 px targets, light+dark, no browser dialogs, storage.js only, checkFen() for outside FENs.
- Tests offline (`routeCdn`); regression test per fixed defect; all of `tests/` passes before QA. Builder never edits `qa/`.
- In this container run Playwright with `PLAYWRIGHT_BROWSERS_PATH=/tmp/claude-0/pwb` (see HANDOFF "Test environment note").

## Review Focus
1. Engine scores are from the side to move: sign errors for Black users or after the user's move (C2) — test both colours.
2. Mistake-check race: user moves, then undo / mode switch / reload while the eval runs — no stray bot move, no double card (G2).
3. Analysis cancelled mid-way, then Review reopened — restarts or uses a complete cache, never a half cache (A3).
4. Game ending in checkmate by the user or resign at move 1 — review still renders (terminal positions, zero moves).
5. Practice storage from an older/corrupt shape, or 6th unfinished practice (cap 5, oldest dropped) (G5).

---

### Task 1: `app/review.js` core (no DOM)
**Files:** Create `app/review.js`, `tests/specs/m4-core.spec.mjs` (Node-only, desktop project only, like m3-core).
**Produces:**
- `winPct(score)` where score = `{scoreCp}` or `{mate}` from the side to move → 0..100
- `moveLoss(beforeScore, afterScore)` → loss for the mover (before = mover to move, after = opponent to move) → number
- `label(loss)` → `'blunder'|'mistake'|'inaccuracy'|null`; `LABEL_SYMBOL` = `{blunder:'??', mistake:'?', inaccuracy:'?!'}`
- `classifyGame(plies, userColor)` → `[{ply, san, uci, color, loss, label, best}]` (only user moves labelled; mate-delivering moves unlabelled)
- `firstMistake(classified)` → entry | null
- `async analyseGame(engine, startFen, uciMoves, {movetime=300, onProgress, signal})` → `{plies:[{fen, score, best:{uci,san}|null}], complete:true}`; terminal positions scored without engine (mate = side to move mated, stalemate/draw = 0 cp); throws/returns `null` on abort and stops the engine.
- `sanitizePractice(raw)` → array (max 5) of `{id, startFen, level, color, sourceGameDate, mistakeSan, moves:[uci], status:'unfinished'}`; `PRACTICE_KEY = 'practice.v1'`.
- [ ] Tests first (C4 values; classifyGame for a White and a Black user with hand-made score sequences; analyseGame with a fake engine object `{analyse(fen,opts)}` incl. progress calls, abort mid-way, a game ending in mate; sanitizePractice junk + cap). Run → FAIL. Implement. Run → PASS.

### Task 2: Review screen, fix step, practice games
**Files:** Create `app/review-ui.js`, `tests/specs/m4-ui.spec.mjs`; Modify `app/app.js`, `app/index.html`, `app/styles.css`.
**Consumes:** Task 1 exports; existing `startGame`, `maybeBotMove`, `undo`, `saveGame/restoreGame`, result card, M3 mode switch.
**Produces:** test hook `window.schachpfad.review = { setAnalyser(fn), state() → {screen:'none'|'analysing'|'review'|'fix'|'practice', ...} }`;
DOM ids `#btn-review`, `#rv-progress`, `#rv-cancel`, `#rv-panel`, `#rv-graph`, `#rv-counts`, `#rv-prev`, `#rv-next`, `#rv-fix`,
`#rv-hint`, `#rv-status`, `#mistake-card`, `#mc-takeback`, `#mc-playon`, `#btn-practice-list`, `#practice-sheet`.
- [ ] Tests first per spec T2 (injected analyser = a function `(fen) → {score, best}` table-driven for deterministic cases; one real-engine test), Review Focus 2–5, T3 screenshots into `tests/shots/m4-*.png`.
- [ ] Implement. Run whole `tests/` suite → all pass. Look at the phone screenshots and fix anything cramped.
