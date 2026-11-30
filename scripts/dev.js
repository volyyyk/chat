#!/usr/bin/env node
/**
 * One-command dev/preview entry: API on :5000 and the web client on :3000.
 * The web dev server proxies /api and /socket.io to the API (src/setupProxy.js),
 * so the app runs on a single origin exactly like nginx does in production.
 *
 *   npm start        (from the repository root)
 */
const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT, 'medchat-v2', 'server');
const WEB_DIR = path.join(ROOT, 'medchat-v2', 'web');
const API_PORT = process.env.API_PORT || '5000';
const WEB_PORT = process.env.PORT || '3000';
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;

const children = [];

function log(tag, chunk) {
  for (const line of chunk.toString().split('\n')) {
    if (line.trim()) process.stdout.write(`[${tag}] ${line}\n`);
  }
}

function run(tag, cmd, args, opts = {}) {
  const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => log(tag, d));
  child.stderr.on('data', (d) => log(tag, d));
  children.push(child);
  return child;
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

function runMigrations(dbName) {
  const env = { ...process.env, ...(dbName ? { DB_NAME: dbName } : {}) };
  spawnSync('npx', ['sequelize-cli', 'db:create'], { cwd: SERVER_DIR, env, stdio: 'pipe' });
  const result = spawnSync('npx', ['sequelize-cli', 'db:migrate'], { cwd: SERVER_DIR, env, stdio: 'pipe' });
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

async function main() {
  const dbReady = await ensurePostgres();
  if (!dbReady) {
    console.error('[db] Postgres did not start; the API will fail until it is available.');
  } else if (!process.env.SKIP_MIGRATE) {
    console.log('[db] applying migrations');
    runMigrations();
  }

  console.log(`[api] starting on ${API_ORIGIN}`);
  run('api', 'node', ['src/index.js'], {
    cwd: SERVER_DIR,
    env: {
      PORT: API_PORT,
      NODE_ENV: process.env.NODE_ENV || 'development',
      JWT_SECRET: process.env.JWT_SECRET || 'dev-only-jwt-secret-change-me',
      JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'dev-only-refresh-secret-change-me',
      ENCRYPTION_SECRET: process.env.ENCRYPTION_SECRET || 'dev-only-encryption-secret-change-me',
    },
  });

  if (!(await waitForHealth())) {
    console.error('[api] did not become healthy in time, see the log above');
  }

  console.log(`[web] starting on port ${WEB_PORT}`);
  run('web', 'npx', ['react-scripts', 'start'], {
    cwd: WEB_DIR,
    env: {
      PORT: WEB_PORT,
      HOST: '0.0.0.0',
      BROWSER: 'none',
      DANGEROUSLY_DISABLE_HOST_CHECK: 'true',
      REACT_APP_DEV_API_URL: API_ORIGIN,
    },
  });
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
