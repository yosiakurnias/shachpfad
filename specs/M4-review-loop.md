# Milestone 4 — Review Loop: Acceptance Criteria

Builds on M1–M3 (all their criteria and tests must still pass). Goal: every bot game becomes a lesson. The
app finds the user's first big mistake, he finds a better move with help, then plays on from there against the
bot (with a warning at each new mistake) until he WINS. Decisions agreed with Yosia (2 Dec 2026): Lichess-style
win-chance classification · rewind to the first mistake OR blunder · hints = threat → piece → move ·
new mistakes pause with take back / play on · same bot level · can quit, practice is saved as unfinished ·
quick analysis ≈ 0.3 s per position with a progress bar. Engine-only help; Claude explanations come in M5.

## Classification (review.js — no DOM, pure, unit-tested)
C1 Win chance for the side to move from an engine score: `winPct(cp) = 50 + 50 · (2 / (1 + e^(−0.00368208·cp)) − 1)`.
   Mate scores count as ±1000 cp before conversion (mate for the side → 1000, mated → −1000).
C2 A user move's loss = win chance (user's view) before the move minus after it, using the engine's eval of the
   position before and after. Labels: loss ≥ 30 → blunder "??", ≥ 20 → mistake "?", ≥ 10 → inaccuracy "?!",
   else no label. Only the user's moves are labelled; bot moves never are. A move that delivers mate is never labelled.
C3 `firstMistake(classified)` → the first user move labelled mistake or blunder, or null.
C4 Unit tests pin winPct(0)=50, winPct(±1000) ≈ 50±47.5 (to 0.1), mate handling, all four label thresholds
   (exact boundary values), sign handling for both colours, and firstMistake with none / inaccuracies only.

## Analysis
A1 `analyseGame(engine, startFen, uciMoves, {movetime=300, onProgress, signal})` analyses every position of the game
   (N moves → N+1 positions; a terminal position — mate/stalemate — is scored without the engine) and returns per-ply
   {fen, best (uci+san), score} plus the classification. It can be cancelled (signal) without leaving the engine busy.
A2 A progress bar shows "Analysing move X of N" with Cancel (≥ 44 px). Cancel returns to the result card; nothing breaks.
A3 The finished analysis is cached with the game (localStorage via storage.js), so reopening the review or reloading
   never re-analyses. The analyser is injectable for tests (`window.schachpfad.review.setAnalyser(fn)`), but the
   default is the real engine; at least one test runs the real engine end to end.
A4 If the engine is unavailable (failed/blocked) "Review game" is disabled with a short reason; puzzles and play still work.

## Review screen
V1 The bot-game result card (M2 G5) gains "Review game" (bot games only, any result incl. resign).
V2 Review shows: the move list with labels (?!, ?, ?? coloured, legible in light+dark), a win-chance graph (inline SVG,
   white's chance 0–100 % across plies, tapping a point jumps there), counts "Inaccuracies X · Mistakes Y · Blunders Z",
   and ◀ ▶ step buttons (≥ 44 px; keyboard ←/→ on desktop). Tapping a move shows that position with the move highlighted
   and, for labelled moves, an arrow of the engine's better move.
V3 If firstMistake exists: a primary button "Fix my first mistake". Otherwise "No big mistakes — well played!" and
   the screen offers only New game.
V4 Board is read-only in review; orientation = the user's colour.

## Fix the mistake
F1 "Fix my first mistake" shows the position before that move, user to move, status
   "You played <SAN> here (<label>). Find a better move." The bot never moves in this step.
F2 A tried move is GOOD if its loss (C2) relative to the position's eval is < 10 (i.e. not even an inaccuracy).
   Good → "Good move!" and continue to F4. Not good → the move is taken back after ~600 ms with "Not quite — try again"
   (and its label), unlimited tries.
F3 Hint button, three steps, each press reveals the next: (1) "What did your move allow?" — an arrow from the
   original move's position showing the opponent's best reply to the ORIGINAL move, (2) highlight the from-square of
   the best move, (3) arrow for the best move. After step 3 the best move must still be played by the user.
F4 After a good move: "Now win the game from here!" → a practice game starts from the position after the user's
   good move, against the same bot level, user's colour unchanged, bot to move. Move list starts at that position.

## Practice game
G1 Plays like a normal bot game (M2 rules: animation, thinking indicator, undo = take back move pair, promotion,
   reload-resume), labelled "Practice vs <level name> — from your mistake in move N" in the header/status.
G2 After every user move the app evaluates it (C2, ≈ 0.3 s). Mistake or blunder → the bot waits and a card shows
   "That's a mistake (?)" / "That's a blunder (??)" with "Take back" (undo that move, user to move again) and
   "Play on" (bot replies). Inaccuracies are only marked in the move list, never pause the game.
   The check must not let the bot move first, and must survive rapid input/undo (no stray bot move, no double card).
G3 Hint button during the user's turn: same three steps as F3 for the current position (step 1 = the opponent's
   threat: best reply if it were the opponent's turn, or skipped if none).
G4 Win (checkmate the bot) → "You won from your
   mistake!" and the practice is marked complete. Loss or draw → "Try again from the mistake" (restarts G at F4's
   position) or "Quit". Resign is available and counts as a loss.
G5 Quitting or leaving keeps the practice as UNFINISHED: storage `schachpfad.practice.v1` = list (max 5, newest first)
   of {id, startFen, level, color, sourceGameDate, mistakeSan, moves, status}. The Play panel shows
   "Unfinished practice (N)"; tapping opens a sheet listing them (≥ 44 px rows) with Resume and Remove.
   Completed practices are removed from the list. Corrupt storage → empty list, no crash.

## General
X1 Mode switch (M3 U2) keeps review/practice state like a game; switching away cancels analysis/eval searches and
   resumes cleanly. Puzzles are unaffected.
X2 Two-player games never offer review. Starting a New game while reviewing/practising asks nothing extra if the
   practice is saved as unfinished (G5).
X3 Layout: 360×740, 740×360, 1280×800, 44 px targets, light/dark legible, touch first, no browser dialogs,
   localStorage via storage.js, every outside FEN through checkFen().

## Tests
T1 All M1–M3 tests pass.
T2 Unit tests C4 + analyseGame with a fake engine (progress, cancel, terminal positions).
   UI tests with an injected analyser for deterministic cases: review screen + graph + labels; no-mistake game;
   fix flow (bad try, all three hints, good move); practice game: mistake pause → take back, → play on; win;
   loss → try again; quit → unfinished list → resume after reload → remove; corrupt practice storage; engine
   failed → review disabled; mode switch during analysis and during the mistake check; phone + landscape.
   One real-engine end-to-end test: a short scripted game with an obvious blunder (e.g. hanging the queen) is
   found as the first mistake.
T3 Screenshots: review screen, fix step with hint, mistake card — phone and desktop, light and dark.
