# Schachpfad — Project Spec
App name: "Schachpfad" (use in <title> and header).

A chess-learning web app for one user: knows the rules, no strategy, blunders often.
Plays on Android phone (touch, ~360–412px wide) AND laptop. English UI.

## Product requirements (all milestones)
- Fantasy-kingdom RPG journey: regions = skills (tactics, checkmates, endgames, openings), each ends with a bot "boss".
- Daily path sized for 10–15 min sessions (a few puzzles + one lesson). Full bot games optional.
- Bot: Stockfish with level slider (very weak → master).
- Puzzles: curated per lesson + Lichess open puzzle DB (CC0) for open practice; rated to user's level.
- Review loop: after a game, review it and mark mistakes; rewind to first big mistake, user finds the right move
  with help; then keeps playing that position vs the bot WITH hints on each new mistake until he WINS the full game.
- AI coach (Claude via artifact `sample` capability): plain-English why-explanations; only on hint request or big mistake.
- Voice coach (artifact `tts` capability) reads hints aloud.
- Guided lessons, openings trainer, endgame drills, own rating, weak-spot tracker, sound effects.
- Progress must sync between phone and laptop (artifact `db`/`artifact` capability; localStorage only as cache).

## Milestones
1. Core board  2. Bot games (Stockfish)  3. Puzzles  4. Review loop  5. AI coach + voice
6. Lessons/openings/endgames/weak spots  7. Kingdom journey/RPG/daily path  8. Polish (art, animation, sound, perf)

## Hosting constraints (claude.ai artifact) — MUST respect
- Published from files: app/index.html + other files loaded by RELATIVE path. Up to 16 MiB total page.
- CSP: scripts only inline / own files / cdnjs.cloudflare.com, cdn.jsdelivr.net/npm/, unpkg.com. Prefer vendoring libs as own files.
- fetch/XHR/WebSocket to other hosts BLOCKED. Images only data:/blob:/inline SVG (own files OK).
- No alert/confirm/prompt, no downloads, no service workers. Web Workers from own files or blob: OK.
- Sandboxed iframe; only plain #name hash routing (ASCII letters/digits/hyphens).
- localStorage may throw: wrap in try/catch.
- Viewer may set data-theme="dark"|"light" on <html>: all must read well.
- No build step required at runtime: plain ES modules / vanilla JS. Keep code modular for later milestones.
