// Serve exactly the two pinned unpkg engine files from the identical npm package (offline runs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const CDN_PREFIX = 'https://unpkg.com/stockfish@19.0.1/bin/';
export const CDN_FILES = ['stockfish-19-lite-single.wasm', 'stockfish-19-asm.js'];
export const CDN_URLS = CDN_FILES.map((f) => CDN_PREFIX + f);
const SF_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'node_modules', 'stockfish', 'bin');
export async function routeCdn(target) {
  for (const f of CDN_FILES) {
    await target.route(CDN_PREFIX + f, (route) => route.fulfill({
      status: 200,
      body: fs.readFileSync(path.join(SF_BIN, f)),
      headers: { 'content-type': f.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8', 'access-control-allow-origin': '*' },
    }));
  }
}
export const isAllowed = (u) => u.startsWith('http://127.0.0.1:4199/') || u.startsWith('data:') || u.startsWith('blob:') || CDN_URLS.includes(u);
