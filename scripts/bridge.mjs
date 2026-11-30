#!/usr/bin/env node
// Local HTTP bridge: lets the ML AI Code agent run commands on this machine
// (read/list files, run docker/gradle/git, write files) outside its sandbox.
// Binds 127.0.0.1 only and requires the key printed at startup.
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const PORT = Number(process.env.BRIDGE_PORT || 7777);
const HOST = '127.0.0.1';
const KEY_FILE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '.bridge-key');

let KEY = process.env.BRIDGE_KEY;
if (!KEY) {
  try { KEY = fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch {}
}
if (!KEY) {
  KEY = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(KEY_FILE, KEY + '\n', { mode: 0o600 });
}

const MAX_OUT = 400_000;

function run(cmd, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, { cwd: cwd || process.cwd(), shell: true, windowsHide: true });
    let out = '', err = '', done = false;
    const finish = (code, timedOut) => {
      if (done) return;
      done = true;
      resolve({
        exit: code, timedOut: !!timedOut, ms: Date.now() - started, cwd: cwd || process.cwd(),
        stdout: out.slice(-MAX_OUT), stderr: err.slice(-MAX_OUT),
      });
    };
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(null, true); }, timeoutMs);
    child.on('close', (code) => { clearTimeout(t); finish(code, false); });
    child.on('error', (e) => { clearTimeout(t); err += '\nspawn error: ' + e.message; finish(-1, false); });
  });
}

function walk(root, needle, depth, acc) {
  if (acc.length > 200 || depth < 0) return;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (acc.length > 200) return;
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'target' || e.name === 'build') continue;
    const full = path.join(root, e.name);
    if (e.isDirectory()) walk(full, needle, depth - 1, acc);
    else if (e.name.toLowerCase().includes(needle)) acc.push(full);
  }
}

const routes = {
  '/health': () => ({ ok: true, host: os.hostname(), platform: process.platform, user: os.userInfo().username, home: os.homedir(), bridgeCwd: process.cwd(), drives: fs.existsSync('C:\\') ? ['C:'] : [] }),
  '/run': async (q, body) => run(body.cmd, body.cwd, Math.min(Number(body.timeout || 120000), 900000)),
  '/ls': async (q) => {
    const p = q.get('path') || os.homedir();
    const entries = fs.readdirSync(p, { withFileTypes: true })
      .map((e) => ({ name: e.name, dir: e.isDirectory() }));
    return { path: p, entries: entries.slice(0, 500) };
  },
  '/read': async (q) => {
    const p = q.get('path');
    const st = fs.statSync(p);
    if (st.size > 2_000_000) return { path: p, tooLarge: st.size };
    return { path: p, content: fs.readFileSync(p, 'utf8') };
  },
  '/write': async (q, body) => {
    fs.mkdirSync(path.dirname(body.path), { recursive: true });
    fs.writeFileSync(body.path, body.content ?? '');
    return { path: body.path, bytes: Buffer.byteLength(body.content ?? '') };
  },
  '/find': async (q) => {
    const acc = [];
    walk(q.get('root') || 'C:\\', (q.get('name') || '').toLowerCase(), Number(q.get('depth') || 4), acc);
    return { root: q.get('root'), found: acc };
  },
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  if (req.method === 'GET' && url.pathname === '/health' && !req.headers['x-bridge-key']) {
    if (url.searchParams.get('key') !== KEY) return send(401, { error: 'bad key' });
  } else if (req.headers['x-bridge-key'] !== KEY) {
    return send(401, { error: 'bad key', hint: 'send header x-bridge-key' });
  }
  const handler = routes[url.pathname];
  if (!handler) return send(404, { error: 'no route', routes: Object.keys(routes) });
  let raw = '';
  req.on('data', (d) => { raw += d; if (raw.length > 20_000_000) req.destroy(); });
  req.on('end', async () => {
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch { return send(400, { error: 'bad json' }); } }
    try {
      send(200, await handler(url.searchParams, body));
    } catch (e) {
      send(500, { error: e.message, code: e.code });
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`bridge listening on http://${HOST}:${PORT}`);
  console.log(`key: ${KEY}`);
  console.log(`key file: ${KEY_FILE}`);
  console.log('Ctrl+C to stop. Anyone with the key can run commands as you — keep it local.');
});
