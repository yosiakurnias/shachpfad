/* engine-worker.js — tiered Stockfish loader (classic worker script).
 *
 * Runs either as its own file  new Worker('engine-worker.js#<url-encoded .wasm URL>')
 * or inside a blob: worker (importScripts of this file, or this file's text) created by engine.js —
 * a blob worker inherits the PAGE's CSP instead of this file's HTTP response CSP.
 * Stockfish.js reads the .wasm location from the worker URL hash (blob: URLs keep the hash too).
 *
 * The first message must be {type:'boot', mode:'auto'|'wasm'|'asm', asmUrl, baseUrl}.
 *   auto: (a) the WASM build — its small JS glue is an own file (resolved against baseUrl), the .wasm comes
 *         from the CDN — if WebAssembly exists AND compiling a tiny module works (a CSP without
 *         'wasm-unsafe-eval' makes that throw), otherwise (b) the pure-JS asm.js build from the CDN.
 *   wasm / asm: only that path.
 * Replies: {type:'probe', ...} (diagnostics), {type:'boot', mode, note} or {type:'boot-error', error},
 * {type:'csp', ...} for every CSP violation inside the worker, {type:'fatal', error} for async failures
 * (e.g. the .wasm download refused). After 'boot', Stockfish owns the channel (plain-string UCI).
 */
'use strict';

var WASM_GLUE = 'vendor/stockfish/stockfish-19-lite-single.js'; // own file (28 KB), relative to baseUrl

function errText(err) { return err && err.message ? err.message : String(err); }

function wasmUsable() {
  try {
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.Module !== 'function') {
      return { ok: false, why: 'WebAssembly not available' };
    }
    // smallest valid module: "\0asm" + version 1
    var mod = new WebAssembly.Module(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    new WebAssembly.Instance(mod);
    return { ok: true, why: '' };
  } catch (err) {
    return { ok: false, why: 'WebAssembly blocked: ' + errText(err) };
  }
}

// Stockfish.js reports load failures (bad MIME type, 404, CSP) as async errors / rejections inside the
// worker. Forward them so engine.js can fall back at once instead of waiting for a timeout.
self.addEventListener('unhandledrejection', function (e) { e.preventDefault(); postMessage({ type: 'fatal', error: errText(e.reason) }); });
self.addEventListener('error', function (e) { e.preventDefault(); postMessage({ type: 'fatal', error: errText(e.error || e.message) }); });
self.addEventListener('securitypolicyviolation', function (e) {
  postMessage({ type: 'csp', where: 'worker', blockedURI: e.blockedURI, violatedDirective: e.violatedDirective, effectiveDirective: e.effectiveDirective });
});

// Heartbeat: Stockfish.js yields to the worker event loop during a search (measured by test L0: depth-20
// multipv-3 search, max gap between pings 1.0 s on WASM and on asm.js), so a missing ping means a dead worker.
setInterval(function () { postMessage({ type: 'alive' }); }, 1000);

self.onmessage = function (e) {
  var d = e.data;
  if (!d || d.type !== 'boot') return;
  var mode = d.mode === 'wasm' || d.mode === 'asm' ? d.mode : 'auto';
  var asmUrl = String(d.asmUrl || '');
  var note = '';
  var probe = wasmUsable();
  postMessage({ type: 'probe', wasmType: typeof WebAssembly, probe: probe, href: String(self.location.href).slice(0, 60) });
  if (mode !== 'asm') {
    if (probe.ok) {
      mode = 'wasm';
    } else if (mode === 'wasm') {
      postMessage({ type: 'boot-error', error: probe.why });
      return;
    } else {
      mode = 'asm';
      note = probe.why;
    }
  }
  var url;
  try {
    url = mode === 'wasm' ? new URL(WASM_GLUE, d.baseUrl || self.location.href).href : asmUrl;
  } catch (err) {
    postMessage({ type: 'boot-error', error: 'Bad engine URL: ' + errText(err) });
    return;
  }
  // Let Stockfish install its own onmessage handler (it only does so if none is set).
  self.onmessage = null;
  postMessage({ type: 'boot', mode: mode, note: note, url: url });
  try {
    importScripts(url);
  } catch (err) {
    // A CSP block throws here synchronously; its securitypolicyviolation event is queued — report after it.
    var msg = 'Could not load ' + (mode === 'wasm' ? 'WASM glue' : 'asm.js build') + ' (' + url + '): ' + errText(err);
    setTimeout(function () { postMessage({ type: 'boot-error', error: msg }); }, 30);
  }
};
