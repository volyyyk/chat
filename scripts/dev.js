#!/usr/bin/env node
/**
 * One-command dev/preview entry: API on :5000 and the web client on :3000.
 * The web dev server proxies /api and /socket.io to the API (src/setupProxy.js),
 * so the app runs on a single origin exactly like nginx does in production.
 *
 *   npm start        (from the repository root)
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT, 'medchat-v2', 'server');
const WEB_DIR = path.join(ROOT, 'medchat-v2', 'web');
const API_PORT = process.env.API_PORT || '5000';
const WEB_PORT = process.env.PORT || '3000';
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
const WEB_ORIGIN = `http://127.0.0.1:${WEB_PORT}`;

const children = [];

function log(tag, chunk) {
  for (const line of chunk.toString().split('\n')) {
    if (line.trim()) process.stdout.write(`[${tag}] ${line}\n`);
  }
}

function run(tag, cmd, args, opts = {}) {
  // Node is not always on PATH (a desktop app launches us with its own node.exe),
  // so every child gets our own directory first — npm shims call a bare `node`.
  const env = { ...process.env, ...opts.env };
  env.PATH = path.dirname(process.execPath) + path.delimiter + (env.PATH || env.Path || '');
  const child = spawn(cmd, args, { cwd: opts.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => log(tag, d));
  child.stderr.on('data', (d) => log(tag, d));
  // Without this a Windows ENOENT (for example a bare `npx`) kills the whole
  // preview silently.
  child.on('error', (err) => {
    console.error(`[${tag}] could not start ${cmd}: ${err.code || err.message}`);
  });
  children.push(child);
  return child;
}

// npm ships its CLI next to the node binary; running it through node avoids the
// Windows ENOENT you get when spawning a bare `npx`/`npm` shim.
const NODE = process.execPath;
const NPX_CLI = path.join(path.dirname(NODE), 'node_modules', 'npm', 'bin', 'npx-cli.js');

function runNpmBin(tag, args, opts = {}) {
  if (fs.existsSync(NPX_CLI)) return run(tag, NODE, [NPX_CLI, ...args], opts);
  return run(tag, 'npx', args, { ...opts, shell: process.platform === 'win32' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.setTimeout(500, () => { socket.destroy(); resolve(false); });
  });
}

async function ensurePostgres() {
  if (await portOpen(process.env.DB_PORT || 5432)) return true;
  console.log('[db] Postgres is not listening, trying to start it');
  spawnSync('mlai-service', ['start', 'postgres'], { stdio: 'inherit' });
  for (let i = 0; i < 30; i += 1) {
    if (await portOpen(process.env.DB_PORT || 5432)) return true;
    await sleep(1000);
  }
  return false;
}

function sequelizeCli(args, env) {
  if (fs.existsSync(NPX_CLI)) return spawnSync(NODE, [NPX_CLI, 'sequelize-cli', ...args], { cwd: SERVER_DIR, env, stdio: 'pipe' });
  return spawnSync('npx', ['sequelize-cli', ...args], { cwd: SERVER_DIR, env, stdio: 'pipe', shell: process.platform === 'win32' });
}

function runMigrations(dbName) {
  const env = { ...process.env, ...(dbName ? { DB_NAME: dbName } : {}) };
  sequelizeCli(['db:create'], env);
  const result = sequelizeCli(['db:migrate'], env);
  log('db', result.stdout || '');
  if (result.status !== 0) log('db', result.stderr || '');
  return result.status === 0;
}

function waitForHealth(timeoutMs = 60000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get(`${API_ORIGIN}/health`, (res) => { res.resume(); resolve(true); });
      req.on('error', () => {
        if (Date.now() - started > timeoutMs) resolve(false);
        else setTimeout(attempt, 1000);
      });
    };
    attempt();
  });
}

// A dev server left over from a previous run keeps :3000 bound; reuse the live
// one instead of spawning a second process that would exit.
function waitForWeb(timeoutMs = 2000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get(`${WEB_ORIGIN}/`, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => {
        if (Date.now() - started > timeoutMs) resolve(false);
        else setTimeout(attempt, 500);
      });
    };
    attempt();
  });
}

async function main() {
  const alreadyRunning = await waitForHealth(1500);
  if (alreadyRunning) {
    console.log(`[api] reusing the API already listening on ${API_ORIGIN}`);
  } else {
    const dbReady = await ensurePostgres();
    if (!dbReady) {
      console.error('[db] Postgres did not start; the API will fail until it is available.');
    } else if (!process.env.SKIP_MIGRATE) {
      console.log('[db] applying migrations');
      runMigrations();
    }

    console.log(`[api] starting on ${API_ORIGIN}`);
    run('api', NODE, ['src/index.js'], {
      cwd: SERVER_DIR,
      env: {
        PORT: API_PORT,
        NODE_ENV: process.env.NODE_ENV || 'development',
        // Dev-конвейер не поднимает Redis, поэтому стор выбирается явно и об
        // этом пишет сам лимитер. Без этой строки API в dev падал бы на каждом
        // запросе: в остальных окружениях стор только Redis.
        RATE_LIMIT_STORE: process.env.RATE_LIMIT_STORE || 'memory',
        JWT_SECRET: process.env.JWT_SECRET || 'dev-only-jwt-secret-change-me',
        JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'dev-only-refresh-secret-change-me',
        ENCRYPTION_SECRET: process.env.ENCRYPTION_SECRET || 'dev-only-encryption-secret-change-me',
      },
    });

    if (!(await waitForHealth())) {
      console.error('[api] did not become healthy in time, see the log above');
    }
  }

  if (await waitForWeb()) {
    console.log(`[web] reusing the dev server already listening on ${WEB_ORIGIN}`);
  } else {
    console.log(`[web] starting on port ${WEB_PORT}`);
    runNpmBin('web', ['vite'], {
      cwd: WEB_DIR,
      env: {
        PORT: WEB_PORT,
        BROWSER: 'none',
        VITE_DEV_API_URL: API_ORIGIN,
      },
    });
  }

  // Nothing spawned means nothing would keep the process (and the preview)
  // alive; hold the event loop while both services are reused.
  if (children.length === 0) {
    console.log(`[dev] reusing running services; preview at ${WEB_ORIGIN}`);
    setInterval(() => {}, 1 << 30);
  }
}

function shutdown() {
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error(err);
  shutdown();
});
