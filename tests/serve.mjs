// Minimal static file server for the app (no dependencies).
//   node serve.mjs [port]                      app/ at the site root (no-store caching, for tests)
//   node serve.mjs [port] --base /shachpfad/   app/ under a subpath with plain static headers, like GitHub Pages
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'app');
const port = Number(process.argv[2] || process.env.PORT || 4173);
const baseArg = process.argv.indexOf('--base');
const base = baseArg > 0 ? `/${process.argv[baseArg + 1].replace(/^\/+|\/+$/g, '')}/` : '/';
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

http.createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (base !== '/') {
      if (p === base.slice(0, -1)) { res.writeHead(301, { Location: base }).end(); return; }
      if (!p.startsWith(base)) { res.writeHead(404).end('not found'); return; }
      p = p.slice(base.length - 1);
    }
    if (p.endsWith('/')) p += 'index.html';
    const file = path.resolve(root, '.' + p);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    // GitHub-Pages-like: just a content type and a short cache; test mode: never cache
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': base === '/' ? 'no-store' : 'max-age=600' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`serving ${root} on http://127.0.0.1:${port}${base}`));
