/**
 * Serves the production build of the web client and proxies the API.
 *
 * Used to look at a branch build on its own port while the workspace preview
 * stays on port 3000. See docs/BRANCH_PREVIEW.md.
 *
 *   npm run build
 *   API_PORT=5252 PORT=4190 node scripts/serve-build.mjs
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, request as httpRequest } from 'node:http';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const API = { host: '127.0.0.1', port: Number(process.env.API_PORT || 5000) };
const PORT = Number(process.env.PORT || 4190);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

const proxy = (req, res) => {
  const upstream = httpRequest(
    { ...API, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${PORT}` } },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end(`proxy error: ${err.message}`);
  });
  req.pipe(upstream);
};

createServer((req, res) => {
  const url = req.url || '/';
  if (url.startsWith('/api') || url.startsWith('/socket.io') || url.startsWith('/uploads')) {
    proxy(req, res);
    return;
  }
  const path = join(ROOT, decodeURIComponent(url.split('?')[0]));
  const file = existsSync(path) && statSync(path).isFile() ? path : join(ROOT, 'index.html');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`serving ${ROOT} on http://127.0.0.1:${PORT}`));
