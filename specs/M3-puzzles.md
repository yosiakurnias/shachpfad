# Milestone 3 — Puzzles: Acceptance Criteria

Builds on M1+M2 (all their criteria and tests must still pass). Goal: rated tactic practice that fits a
10–15 minute daily session and trains the user out of blundering. Decisions agreed with Yosia (2 Dec 2026):
bundled subset of ~3,000 Lichess puzzles · Glicko-style rating starting at 800 · a wrong move fails the
puzzle (retry allowed, unrated) · two-step hints make the attempt unrated-as-fail · rated stream + theme
filter · progress stays on the device for now (sync decided before M7).

## Data
D1 Source: Lichess open puzzle database (`https://database.lichess.org/lichess_db_puzzle.csv.zst`, CC0).
   A reproducible build script `tools/build-puzzles.mjs` (Node, fixed random seed, input path as argument)
   writes `app/puzzles/puzzles.json`. The 311 MB source file is NOT committed. CREDITS.md names the source,
   licence (CC0), download date, the script, and the output's sha256.
D2 Selection: about 3,000 puzzles (2,800–3,200) with Lichess rating 400–2000, RatingDeviation ≤ 90,
   Popularity ≥ 80, NbPlays ≥ 300. Spread evenly over 100-point bands (each band 5–8 % of the set, except
   where the source has fewer). Every filter theme in D4 has ≥ 60 puzzles.
D3 Format: compact JSON, one array per puzzle `[id, fen, moves, rating, themes]` (moves = space-separated
   UCI string exactly as Lichess gives it; themes = space-separated Lichess theme keys). File ≤ 1 MB.
   Loaded by `fetch` with a RELATIVE url only when puzzle mode is first opened (play mode never loads it).
   Every FEN passes `checkFen()` and every move is legal in sequence — checked by a test over the WHOLE file.
D4 Filter themes (friendly name → Lichess key): Mixed (all) · Mate in 1 `mateIn1` · Mate in 2 `mateIn2` ·
   Back-rank mate `backRankMate` · Fork `fork` · Pin `pin` · Skewer `skewer` · Discovered attack
   `discoveredAttack` · Hanging piece `hangingPiece` · Trapped piece `trappedPiece` · Removing the defender
   `capturingDefender` · Deflection `deflection` · Promotion `promotion`.

## Puzzle rules (puzzles.js — no DOM)
P1 Lichess semantics: the FEN is the position BEFORE the opponent's move; `moves[0]` is the opponent's move,
   played automatically (animated, after ~500 ms); the user then plays moves[1], moves[3], …; the app
   replies with moves[2], moves[4], … automatically (~400 ms, animated). The board is oriented to the
   user's side. Status line: "Your turn — find the best move for White/Black".
P2 A user move is correct if it equals the expected UCI move, OR it delivers checkmate (any mating move is
   accepted, as on Lichess). Promotion moves compare including the piece.
P3 First wrong move → puzzle FAILED: the move is shown briefly (red mark on the square), taken back, and the
   panel offers "Show solution", "Retry" and "Next". Retry restarts the puzzle from P1; a retry never changes
   the rating again. "Show solution" plays the remaining correct moves one by one (~700 ms each).
P4 Solving every user move → SOLVED (green feedback, "Solved!").
P5 Hint button, two steps: 1st press highlights the from-square of the next correct move; 2nd press draws an
   arrow for the whole move. Any hint use rates the attempt as a FAILURE (applied once, at the first hint);
   the user may still finish the puzzle, which then shows "Solved with help".
P6 Each puzzle is rated at most once per first attempt: at the first wrong move, the first hint, the use of
   "Show solution", or on solving. Skipping ("Next") before any user move is not rated.
   Leaving the puzzle after it was rated never re-rates it.

## Rating
R1 Glicko-1: player rating r (start 800) and deviation RD (start 350, floor 60, cap 350). The puzzle's
   opponent rating = its Lichess rating with fixed RD 80. Standard Glicko-1 single-game update
   (q = ln10/400, g(RD) = 1/√(1+3q²RD²/π²), E = 1/(1+10^(−g(RDp)(r−rp)/400))). Implemented as a pure,
   unit-tested function `rate(player, puzzleRating, score)` → new {rating, rd}; tests pin at least three
   numeric cases computed by hand (to ±0.5).
R2 Rating shown as a whole number; "?" suffix while RD > 110 ("812?"). After each rated puzzle the panel shows
   the change ("+14" / "−9") and the puzzle's rating.

## Selection
S1 Next puzzle: from the current filter, pick uniformly at random among puzzles not yet attempted with rating
   within ±100 of the user's rating; if none, widen by 100 steps until found; if all puzzles in the filter were
   attempted, allow repeats (least recently seen first) — never a dead end.
S2 Theme filter (D4) is a select/chips control; the choice is remembered. Changing it loads a new puzzle
   immediately (unless the current one is mid-attempt and unrated — then it stays and the new filter applies
   from the next puzzle).

## Screen / UI
U1 Two modes switched from the top bar: "Play" and "Puzzles" (≥ 44 px, current mode visibly marked), with
   hash routes `#play` and `#puzzles` (plain ASCII). Opening the app with `#puzzles` goes straight to puzzles.
   The existing `#engine-asm` / `#engine-wasm` hashes keep working and mean play mode.
U2 Switching modes never loses a bot/two-player game: returning to Play shows the same position, settings
   and move list; if it was the bot's turn the bot moves (a search in progress may be cancelled on leaving
   and restarted on return). Play-mode overlays (setup, resign confirm, result) never show over puzzles.
U3 Puzzle panel shows: rating (R2), filter, status line, buttons Hint · Show solution · Retry · Next
   (only the ones that apply are enabled), and "Today: X solved / Y tried" (local date).
U4 Puzzle mode does not need the engine; it works when the engine failed to load or is still loading.
U5 If the puzzle file fails to load: friendly message + "Try again" button; play mode unaffected.
U6 Tap/click-click and drag both work for puzzle moves; promotion uses the existing promotion picker.
   Sizes, 44 px targets, 360×740 / 740×360 / 1280×800 layouts, light/dark legibility as in M1/M2.
   No browser dialogs. Storage via storage.js only.

## Persistence
V1 localStorage key `schachpfad.puzzles.v1` holds {rating, rd, filter, attempts: [{id, result:"solved"|"failed",
   delta, t}] (keep the last 1,000), seen ids, today counters, current puzzle id + state}. Corrupt or foreign data
   → treated as empty, never crashes (sanitize like the M2 prefs).
V2 Reload mid-puzzle reopens the same puzzle from its start; if it was already rated it stays rated (no
   second rating, shown as a retry).

## Tests
T1 All M1/M2 tests still pass.
T2 New tests: data-file validation over the whole file (D3); rating math (R1); selection incl. widening and
   exhaustion (S1); solve a puzzle by drag and by taps; wrong move → failed + retry unrated; checkmate
   alternative accepted (P2); promotion puzzle; hints both steps + rating once; show solution; reload
   mid-puzzle (V2); corrupt storage (V1); mode switch keeps a bot game (U2); `#puzzles` deep link;
   puzzle mode with the engine blocked (U4); puzzle file 404 (U5); phone 360×740 and landscape 740×360.
T3 Screenshots: puzzle in progress, failed state, solved state — phone and desktop, light and dark.
