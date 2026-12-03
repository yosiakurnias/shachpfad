# Milestone 6a — Progress sync between phone and laptop: Acceptance Criteria

Builds on M1–M5b (all their tests and QA suites must still pass). Decided with Yosia (3 Dec 2026): progress is
stored in the claude.ai artifact's own `db` capability, private to him, on every device where he is signed in to
claude.ai; localStorage stays as the on-device copy, so the app works offline and without claude.ai.

## Data
D1 Synced keys (storage.js keys): `puzzles.v1` (rating + attempts), `practice.v1`, `practice.cleared.v1`,
   `analysis.v1`, `game` (the game in progress, incl. coach plan log), `setup`, `coach.settings.v1`, `coach.v1`
   (daily call counter — so the 60/day cap is shared across devices). NOT synced: `coach.cache.v1` (large, local
   only). The list lives in one constant.
D2 Storage location: one document per key under the user's private path `data/users/<id>/` where
   `<id> = await user.id()` (capability `user`). Document shape `{v: 1, value, updatedAt (ms), device}`.
   A value over 200 KiB serialized is not synced (stays local) and is reported in the sync status; the app must
   never send a write the db would reject.
D3 The artifact declares `capabilities: {sample: {}, db: {}, user: {}}`. Access only through
   `await window.claude?.use?.("db")` / `("user")`; `null`, missing or rejecting → local-only mode, no errors.

## Behaviour
S1 `app/sync.js` (no DOM) wraps storage.js: `save(key, value)` writes localStorage at once (as today) and, for a
   synced key, schedules a db write (debounced ~1 s per key, at most one write in flight per doc; writes only when
   the value changed). `load` stays synchronous from localStorage. Every module keeps using the same load/save API
   (one import change at most); no module talks to the db directly.
S2 Merge rule: per key, last writer wins by `updatedAt`. Local copies remember their own `updatedAt` (separate
   metadata key, e.g. `sync.meta.v1`). On startup (once db + user resolve) the app reads all synced docs: remote
   newer → replace local and re-render the affected screen; local newer (or remote missing) → upload.
   Exception `puzzles.v1`: merge attempts by puzzle id + time so solving on two devices never loses attempts;
   rating = the one from the newer side. Exception `coach.v1`: same day → the higher call count wins.
S3 Live: subscribe once per synced doc (or one collection query) with onSnapshot. A remote change to a key
   is applied when it is newer — immediately for puzzles/practice/settings/coach counter; for `game` only when no
   move, bot search, review analysis or coach request is in progress and the user is not mid-drag/promotion
   (else applied at the next idle moment). Applying a remote game never loses a local move made after it
   (newer local wins).
S4 Status: Settings shows "Sync: on — last synced HH:MM" / "Sync: offline, changes saved on this device" /
   "Sync: not available here (on this device only)". No popups; a failing db never blocks playing.
   Loading time-limited (~10 s) per the db guidance; retries on the next change or on `visibilitychange` to
   visible — never in a tight loop.
S5 First run on a new device with existing remote data: the remote progress is adopted (puzzle rating, practice
   list, game in progress) without the user doing anything.
S6 Data from the db is untrusted: each value passes the same sanitisers as localStorage data
   (`sanitizeProgress`, `sanitizePractice`, game loading through `checkFen()` etc.) before use.

## Tests
T1 All earlier tests and QA suites pass.
T2 Node tests for sync.js with a fake db: debounce/one-in-flight, unchanged value not written, LWW both ways,
   puzzles attempt merge, coach counter rule, oversize value skipped, rejecting db → local only.
T3 UI tests with an injected fake `window.claude` (`use("db")`/`use("user")` fakes; test hook
   `window.schachpfad.sync` = {state(), flush()}): two browser contexts sharing one fake db store simulate phone and
   laptop — solve a puzzle on A → rating appears on B; play moves on A → B shows the game after idle; simultaneous
   edits resolve by LWW without errors; offline (db rejects) → status text, play continues, catches up later;
   no `window.claude` → "not available here", everything works; malformed remote docs ignored.
T4 Manager: publish with the three capabilities; check in the viewer that the app starts. Yosia checks real sync
   between his phone and laptop.
