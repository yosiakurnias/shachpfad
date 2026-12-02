# Schachpfad — instructions for Claude Code

Read `HANDOFF.md` first: status, open issues, decisions already made. Product requirements are in
`specs/PROJECT.md`, and each milestone has its own acceptance-criteria file in `specs/`.

## How to work (Yosia's chosen process)
- Act as orchestrator and manager. For each milestone:
  1. Write `specs/Mx-*.md` with testable criteria.
  2. Have a builder agent implement it.
  3. Have a separate QA agent, which never saw the build, try to break it. It writes its own tests in `qa/`.
  4. Review the work yourself and reject it until every criterion passes.
  5. Then hand it to Yosia to try on his Android phone.
- Ask Yosia before decisions that are expensive to redo. Everything in "Decisions already made" in HANDOFF.md is settled.
- He communicates in English and prefers concise updates.

## Code rules
- Vanilla ES modules, no build step. Keep the module split:
  - `board.js`: no rules.
  - `game.js`: no DOM.
  - `engine.js`: no DOM.
  - `app.js`: wiring.
- Every interaction must work by touch at 360×740 and 740×360 (landscape), with 44 px tap targets.
  Light and dark themes must both be readable.
- No browser dialogs (alert/confirm/prompt). Wrap localStorage in try/catch (`storage.js`).
- Every position from outside the game goes through `checkFen()` in `fen.js`.
- Add a regression test for every fixed defect. All of `tests/` must pass before handing work to QA.
- Tests must not use the real network: route CDN requests to local package files (see `tests/specs/helpers.mjs` `routeCdn`).
