# Milestone 1 — Core Board: Acceptance Criteria

Scope: a playable two-player (same device, "hotseat") chess board. No bot yet. Simple clean styling is fine
(fantasy art comes in M8), but it must look tidy and work in light and dark themes.

## Rules (use chess.js, vendored locally as an own file — no CDN at runtime)
R1 Only legal moves can be made; illegal attempts snap back with no state change.
R2 Castling kingside and queenside for both colours; blocked/through-check/after-king-moved castling refused.
R3 En passant works only on the immediately following move.
R4 Promotion shows an in-page picker (Q, R, B, N) — no browser dialogs; cancel returns pawn.
R5 Game-end detection with a clear result banner: checkmate, stalemate, threefold repetition,
   fifty-move rule, insufficient material.
R6 Check is visibly highlighted on the king.

## Interaction
I1 Tap-to-select then tap-to-move (primary on phone). Tapping another own piece switches selection; tapping
   empty/illegal square deselects.
I2 Drag-and-drop with pointer events (mouse AND touch); page must not scroll/zoom while dragging a piece.
I3 Legal-destination dots (capture squares shown distinctly), selected-square and last-move highlights.
I4 Controls: New game, Undo (one ply), Flip board. All targets ≥ 44px.
I5 Move list in SAN, numbered (1. e4 e5 2. Nf3 ...), auto-scrolls to latest.
I6 Coordinates (files/ranks) on board edges; correct when flipped.
I7 Keyboard is a nice-to-have, not required.

## Layout
L1 At 360×740 (portrait phone) the board is square, fills width minus small margin, no horizontal scroll,
   controls and move list below it, all visible without layout breakage.
L2 At 1280×800 board sits beside or above move list, board ≤ ~90vh, nothing overflows.
L3 Pieces: SVG (inline or own file), crisp at all sizes. Use an open-licence set (e.g. cburnett, CC BY-SA)
   and note licence in app/CREDITS.md.
L4 Light, dark, and unset data-theme all legible.

## Architecture (for later milestones)
A1 Separate modules: `board.js` (rendering + input only, no rules), `game.js` (wraps chess.js, state, history),
   `app.js` (wiring/UI). 
A2 Board API at minimum: `setPosition(fen)`, `setOrientation('white'|'black')`, `onMove(cb)` (cb gets
   {from,to,promotion} and returns/accepts legality), `setHighlights(...)`, `setArrows([{from,to,color}])`
   (arrows render even if unused yet), `setInteractive(color|'both'|'none')`.
A3 No console errors on load or during play.

## Tests (must exist and pass)
T1 Automated browser tests (Playwright, headless Chromium) in tests/ covering: scholar's mate result,
   both castles, en passant (allowed + expired), promotion to knight via picker, stalemate position,
   threefold repetition, undo, flip coordinates, tap-to-move and drag-to-move, at BOTH 360×740 (touch
   enabled) and 1280×800.
T2 Screenshots saved to tests/shots/ for phone & desktop, light & dark.
T3 Test runner command documented in tests/README.md.
