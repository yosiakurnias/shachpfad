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

Where the files come from (all from the npm package `stockfish@19.0.1`, folder `bin/`, unmodified):
- `vendor/stockfish/stockfish-19-lite-single.js` — own file: the 28 KB loader of the single-threaded lite WASM build.
- `stockfish-19-lite-single.wasm` (1.8 MB) — loaded at runtime from the CDN:
  https://unpkg.com/stockfish@19.0.1/bin/stockfish-19-lite-single.wasm
- `stockfish-19-asm.js` (3.1 MB, pure-JS fallback when WebAssembly is blocked or the .wasm cannot be fetched) —
  loaded at runtime from the CDN: https://unpkg.com/stockfish@19.0.1/bin/stockfish-19-asm.js

The CDN is unpkg, not jsDelivr: jsDelivr refuses this package version ("Package size exceeded the configured
limit of 150 MB"), because the npm package also ships two 99 MB full builds. The unpkg files are byte-identical
to the npm package (checked with `cmp`). The engine runs in a separate Web Worker (`engine-worker.js`) and
talks to the app only via UCI text messages.
