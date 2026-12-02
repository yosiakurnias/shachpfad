# Schachpfad — tests (Milestones 1–2)

Playwright, headless Chromium. Two projects run every spec:
`desktop` (1280×800, mouse) and `phone` (360×740, touch enabled, mobile).

## Setup (once)
    cd tests
    npm install
    npx playwright install chromium

## Run
    cd tests
    npx playwright test          # or: npm test

The config starts `node serve.mjs 4173` (a tiny dependency-free static server for `../app/`) automatically,
because ES modules need http. To open the app by hand: `npm run serve`, then http://127.0.0.1:4173/.

The strength checks (M2 L3/T3) are a separate, slower script (about 9 minutes):

    cd tests
    node strength.mjs          # level 8 vs 1, level 1 vs random, mistake rates, reply times (WASM)
    node strength.mjs --asm    # also time the asm.js fallback engine

It prints the results and exits non-zero if a criterion fails.

The engine files are bundled in `app/vendor/stockfish/` and load from there first ("WASM (local)").
`https://unpkg.com/stockfish@19.0.1/bin/` is only a fallback. The tests never hit the network for it:
`routeCdn()` in `specs/helpers.mjs` serves the identical files from `tests/node_modules/stockfish`
(devDependency pinned to 19.0.1), so run `npm install` first. `blockLocalEngine()` makes the bundled files
return 404, to test the CDN fallback, the JS fallback (CDN `.wasm` blocked, CSP `connect-src 'self'`) and the
"engine unavailable" path.

The config also starts a second server, `node serve.mjs 4174 --base /shachpfad/`: plain static files under a
subpath, like GitHub Pages (`specs/pages.spec.mjs` checks the bot starts on the local WASM with no requests to
other hosts, and that the CDN takes over when the local `.wasm` is missing).

Engine paths can be forced in the browser with `index.html#engine-wasm` or `index.html#engine-asm`.

Useful variants: `npx playwright test --project=phone`, `npx playwright test -g "castling"`.

## Layout
- `specs/rules.spec.mjs` — R1–R6, undo (scholar's mate, castles, en passant allowed/expired, promotion picker,
  stalemate, threefold, fifty-move, insufficient material).
- `specs/ui.spec.mjs` — tap-to-move, mouse drag, touch drag (no page scroll), dots/highlights, controls ≥44px,
  move list, flipped coordinates, board API (arrows), layout at both sizes, theme contrast, screenshots.
- `specs/regressions.spec.mjs` — QA review fixes: square colours (a1 dark) in both orientations, destination-beats-reselect
  in `setInteractive('both')`, landscape 740×360 layout + button labels fit, selected king in check, board-mark
  contrast ≥3:1 (light & dark), unique arrow marker ids per board.
- `specs/bot.spec.mjs` — M2: engine on both paths (WASM, asm.js, CSP fallback, .wasm missing), engine failure
  fallback, setup sheet, playing Black, bot animation + delay, bot promotion, undo during think, resign,
  "You won!", reload-resume, full game vs level 1, layouts at 360×740 / 740×360 / 1280×800, main-thread jank,
  per-level reply times, screenshots.
- `specs/m2-regressions.spec.mjs` — M2 QA fixes: engine crash -> restart/retry, watchdog, two-player fallback with
  "Try the bot again", illegal-FEN rejection everywhere, setup sheet fits (incl. 740×360), natural openings at
  levels 1–4, `stop(tag)` isolation, corrupted saved settings, level 9–10 reply time.
- `specs/m2-host.spec.mjs` — engine boot tiers under strict CSPs: own .js files served with
  `script-src 'self'; connect-src 'self'` + host page CSP (tier A fails fast, tier B blob worker runs asm.js),
  tier C (blob from fetched text), sandboxed opaque-origin page, everything blocked, "Engine details" + Copy.
- `specs/m2-hotfix.spec.mjs` — start-up cannot hang on a stalled tier-C fetch, WASM given up only after two
  crashes in a row, liveness check during searches, diagnostics name the path tried (never "auto").
- `specs/pages.spec.mjs` — GitHub-Pages-like static hosting under `/shachpfad/` (see above).
- `specs/helpers.mjs` — fixture that fails any test with console errors, page errors, failed requests or dialogs.
- `shots/` — screenshots written by the T2 tests: `{desktop,phone}-{light,dark}.png` (+ `-promotion`, `-checkmate`),
  `{desktop,phone}-landscape-{light,dark}.png` (740×360), `*-{light,dark}-marks.png`, `*-check-selected.png`,
  M2: `{desktop,phone}-{light,dark}-setup.png`, `-botgame.png`, `-botgame-landscape.png`.
