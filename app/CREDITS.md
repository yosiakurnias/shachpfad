# Credits

## Chess pieces — `pieces/cburnett/*.svg`
"cburnett" piece set by Colin M.L. Burnett, licensed under
[CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) (also available under GFDL / BSD / GPL per the
original Wikimedia Commons release). Files taken unmodified from the Lichess repository
(`lichess-org/lila`, `public/piece/cburnett/`).

## Rules engine — `vendor/chess.js`
[chess.js](https://github.com/jhlywa/chess.js) v1.4.0 by Jeff Hlywa, BSD 2-Clause licence
(full text in `vendor/chess.js.LICENSE.txt`). ESM build copied from the npm package `dist/esm/chess.js`
with only the trailing `sourceMappingURL` comment removed.

## Chess engine — Stockfish (GPL-3.0)
[Stockfish](https://github.com/official-stockfish/Stockfish) 19 (T. Romstad, M. Costalba, J. Kiiski, G. Linscott
and contributors), compiled for the web as [Stockfish.js](https://github.com/nmrugg/stockfish.js) 19.0.1 by
Nathan Rugg / Chess.com, with the lite NNUE net by Chris Bao (sscg13). Licence: GNU GPL v3, full text in
`vendor/stockfish/COPYING-GPL-3.0.txt`. Source code: https://github.com/nmrugg/stockfish.js and
https://github.com/official-stockfish/Stockfish.

Where the files come from (all from the npm package `stockfish@19.0.1`, folder `bin/`, unmodified; bundled
in `vendor/stockfish/` and loaded from there first):

| File | Size | sha256 (identical to the npm tarball `stockfish-19.0.1.tgz`) |
|---|---|---|
| `stockfish-19-lite-single.js` (loader of the single-threaded lite WASM build) | 28 KB | `ccb130d7ff29408531c47d859a49f91d59d4f482d05a53eb1a3231a4f624c91a` |
| `stockfish-19-lite-single.wasm` | 1.8 MB | `ee4f115bdb2d32cadf96cada104a05b5ec257d7ad6f57582190b49bc71f096de` |
| `stockfish-19-asm.js` (pure-JS fallback when WebAssembly is blocked) | 3.1 MB | `c07dad9a00a89f4b1dcba3971d58d8078715556eac0212368e4aab510e1e27c9` |

Fallback only: if the bundled `.wasm` / `asm.js` cannot be loaded, the app fetches the same files from
`https://unpkg.com/stockfish@19.0.1/bin/` (byte-identical, checked with `cmp`). jsDelivr is not used: it refuses
this package version ("Package size exceeded the configured limit of 150 MB"), because the npm package also ships
two 99 MB full builds. The engine runs in a separate Web Worker (`engine-worker.js`) and talks to the app only
via UCI text messages.

## Puzzles — `puzzles/puzzles.json`
A 3,095-puzzle subset of the [Lichess open puzzle database](https://database.lichess.org/#puzzles)
(`https://database.lichess.org/lichess_db_puzzle.csv.zst`, 311 MB, not committed), released under
[CC0](https://creativecommons.org/publicdomain/zero/1.0/). Downloaded 2026-12-02. Built by
`tools/build-puzzles.mjs <csv> app/puzzles/puzzles.json` (fixed seed 20261202): Lichess rating 400–2000,
RatingDeviation ≤ 90, Popularity ≥ 80, NbPlays ≥ 300, about 190 per 100-point band, then topped up so each
filter theme has ≥ 60 puzzles (only trappedPiece and capturingDefender needed it). Every band had enough
source puzzles (2.5 million candidates passed the filters). sha256 of `puzzles.json`:
`1db4bd51892bbbe0e8929f5d9aaa57337290153507dafef585ea498a36a46986`.
