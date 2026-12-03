# Milestone 5 — Plan Coach: Acceptance Criteria

Builds on M1–M4 (all their criteria and tests must still pass). Goal (Yosia, 3 Dec 2026): a coach that teaches the
PLAN — "what am I trying to do in this game, and how does that change" — not only single moves. Short text plus
board visuals; no voice yet. Claude is reached through the claude.ai artifact `sample` capability, on Yosia's own
Pro usage (no API key, no extra cost); keep each call small. Hosting: the claude.ai artifact
(https://claude.ai/artifact/KpfqFSXNu1RXDQYbEC2H12) is now the primary home (engine verified there on his phone,
3 Dec 2026); GitHub Pages stays as a backup where the coach falls back to engine-only text.

## Claude access (coach.js — no DOM)
K1 `coach.js` talks to Claude only through an injected `ask(prompt, opts)` function. app wiring obtains it from
   `await window.claude?.use?.("sample")` when running inside claude.ai; `null`/absent → no Claude (fallback, K5).
   The artifact declares `capabilities: {sample: {}}` only. Tests inject a fake via
   `window.schachpfad.coach.setSampler(fn)`; the test suite never calls a real model.
K2 Every request is built from an ENGINE FACT PACKET, never from the board alone: FEN, side to move, the user's
   colour, the move in question (SAN) if any, engine eval before/after (as win %), the engine's best move and its
   principal variation in SAN (≤ 6 plies), material balance, pieces that are attacked and not defended (both sides),
   and game phase (opening / middlegame / endgame). The prompt tells Claude to explain ONLY with these facts, never
   to invent moves, and to answer as JSON.
K3 Answers are parsed as JSON `{text, highlights:[{square, tone:"target"|"weak"|"key"}], arrows:[{from,to}]}`.
   `text` ≤ 320 characters, plain English for a beginner, no notation beyond SAN that appears in the facts.
   Squares must be valid (a1–h8); arrows must start on a square holding a piece in the FEN — either side's, so an
   opponent's threat can be shown (manager decision after QA, 3 Dec 2026) — or on a from-square of a move in the facts; invalid visuals are dropped, never drawn; ≤ 3 highlights, ≤ 2 arrows. Unparseable or
   empty answer → fallback text (K5), never an error on screen.
K4 Cost control: model tier `"default"` with low effort (see the sample type definitions for the exact options);
   one call per explicit user action or per key moment (P1), never in a loop; answers cached by
   (kind, FEN, move) in storage (max 300 entries, LRU) so the same question never costs twice; a daily cap of
   60 Claude calls (local date) after which the coach uses fallback text and says "Daily coach limit reached".
   `rate_limited` → fallback text + "Coach is resting — try later"; `not_granted` → fallback for the rest of the visit,
   no repeated asking.
K5 Fallback text (no Claude) is generated from the fact packet alone and is always correct, e.g.
   "Bc4 leaves your pawn on e4 undefended: Black can play Nxe4." / "After this, Black has mate in 2 (Qh4+ …)." /
   "This loses a knight: after Nxd4 you cannot win it back." Plans fall back to phase rules
   (opening: develop knights and bishops, castle, fight for the centre; endgame: activate the king, push passed pawns).

## Plan coach (bot games and practice games)
P1 Key moments trigger a plan: (a) the end of the opening (first time ≥ 3 minor pieces of the user are developed
   OR ply ≥ 16), (b) a queen trade, (c) a material change of ≥ 3 points since the last plan, (d) the endgame starts
   (no queens, or total non-pawn material ≤ 13 points), (e) the user's king loses its castling cover (a pawn in front
   of the castled king moved or was taken). At most one automatic plan per 8 plies. A "Plan" button (≥ 44 px) asks
   for the current plan on demand.
P2 The plan shows in a coach card in the panel: a 1–2 sentence plan ("Your plan: …"), the visuals on the board
   (highlights in a distinct coach colour, arrows in the coach arrow style), and a small "why now" line naming
   the trigger ("The queens are off — this is an endgame now."). Visuals clear when the user moves; the text stays
   until the next plan. Plans never pause or block the game, and the bot never waits for the coach.
P3 The latest plan is stored with the game (survives reload) and shown in Review (R2).

## Coach in the review loop and puzzles
R1 Review (M4): a "Why?" button on the selected labelled move asks for an explanation of that move against the
   plan that was current at that point (or the phase plan). The answer shows under the move with its visuals.
R2 Fix step (M4 F1–F3) and the practice mistake card (M4 G2) gain "Why?" with the same explanation kind.
R3 Puzzles: after a puzzle is solved or failed, "Why does it work?" explains the solution line (facts: puzzle
   themes + the solution in SAN). Never offered before the puzzle is finished (no spoilers).

## General
X1 Coach UI: a coach card component reused everywhere (title, text, "thinking" state while waiting, fallback badge
   "Engine tip" when the text did not come from Claude), legible in light/dark, 44 px targets, 360×740 / 740×360 /
   1280×800, no browser dialogs, storage via storage.js. A coach request in flight never blocks moving, undo,
   mode switches or the bot; a late answer for a position that is no longer shown is dropped.
X2 Settings sheet (gear in the top bar): Coach on/off, auto plans on/off, "Coach calls today: N / 60".
   Remembered via storage.js.
X3 Works on GitHub Pages / local (no `window.claude`): everything above with fallback text only, no errors.

## Tests
T1 All M1–M4 tests pass.
T2 Unit tests (Node, coach.js): fact packet for known FENs (hanging pieces both sides, material, phase, PV SAN);
   key-moment detection (each trigger a–e + the 8-ply spacing); JSON validation (bad squares, arrows from empty
   squares, too many visuals, overlong text, non-JSON); cache hit avoids a second call; daily cap; fallback texts
   for hanging piece / mate threat / material loss / phase plans.
   UI tests with a fake sampler: plan card at a key moment and on the Plan button; visuals drawn and cleared on
   move; Why? in review, fix step, mistake card, puzzle (only after finish); not_granted / rate_limited / bad JSON →
   fallback + badge; slow answer while the user keeps playing (no blocking, stale answer dropped); reload keeps the
   plan; no window.claude → fallback only; settings toggles; phone + landscape.
T3 Screenshots: plan card with visuals, review Why?, fallback badge — phone and desktop, light and dark.
T4 Artifact check (manager): publish with `capabilities: {sample: {}}` and confirm in the artifact viewer that the
   app starts and the engine is ready; the real Claude call is tried by Yosia on his phone.

## M5b — Strategy + tactics, readable moves (Yosia, 3 Dec 2026, after trying M5 on his phone)
Feedback: the advice is short-term only; he wants BOTH the big plan (strategy) and the immediate plan (tactics).
He did not understand callouts like "Qxd5+", but is happy to learn notation if it is the proper way.

S1 Every plan (Plan button and automatic key moments) has two parts, from ONE Claude call (no extra cost):
   - **Big plan** (strategy, the next ~10 moves): where the pieces belong, pawn structure, which side of the board
     to play on, king safety, good/bad trades, the long-term target. Must stay sensible for many moves.
   - **Right now** (tactics, the next 1–3 moves): threats against the user, pieces to rescue, things the user can
     win, checks/captures worth looking at. If nothing is urgent it says so ("Nothing urgent — follow the big plan").
     It never gives the engine's best move outright as an order; it names the idea and the squares.
   JSON answer: `{strategy, tactics, highlights, arrows}`; each text ≤ 220 characters; visuals as before (K3).
   Old single-`text` answers (cache, saved games) stay readable (shown as the big plan).
S2 Strategy facts are added to the fact packet (computed from the position, no engine): for each side —
   castled or not / king's pawn cover, development (minor pieces off the back rank), pawn islands, doubled,
   isolated and passed pawns, open and half-open files, bishop pair, centre pawns (d/e files). The prompt tells
   Claude to ground the big plan in these facts and the tactics in the engine facts (hanging pieces, best line,
   opponent's threat).
S3 The big plan stays visible until the next plan; it is shown with a "Big plan" heading and the tactics with a
   "Right now" heading, in the same coach card. Visuals belong to "Right now" when it names squares, else to the
   big plan. Review (P3/R2) shows both parts of the latest plan.
S4 Readable moves: whenever coach text (Claude or fallback) mentions a move, it says it in plain words first and
   gives the notation in brackets, e.g. "take the pawn on d5 with your queen, giving check (Qxd5+)". The prompt
   requires this; fallback texts follow it too. Why?-answers follow the same rule.
S5 "How to read moves" — a small help sheet (link in the coach card and in Settings, 44 px target) explaining
   notation in plain words: piece letters K Q R B N (no letter = pawn), squares a–h / 1–8 from White's side,
   x = takes, + = check, # = checkmate, O-O / O-O-O = castling, =Q = promotes, with 2–3 examples. No dialogs.
S6 Fallback (no Claude) also gives both parts: big plan from phase rules + strategy facts (e.g. "Your rook belongs
   on the open c-file", "Castle soon — your king is still in the centre"); right now from hanging pieces / opponent
   threat / material win, else "Nothing urgent".
S7 Tests: unit tests for the strategy facts on known FENs (each pawn feature, open files, castling/cover,
   development, bishop pair); prompt contains the strategy facts and the plain-words rule; validation of the
   two-part answer (missing/overlong parts, old single-text answers); fallback two parts. UI: card shows both
   headings; help sheet opens/closes at 360×740, 740×360, 1280×800, light/dark; old cached/saved single-text
   plans still render. All earlier M1–M5 tests and QA suites keep passing.
