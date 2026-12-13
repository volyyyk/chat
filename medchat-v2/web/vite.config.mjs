import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Корень проекта — web/: index.html в корне, public/ — статика (wasm/).
// Vite dev-сервер проксирует API, поэтому один origin и в dev, и в prod (nginx).
const API_TARGET = process.env.VITE_DEV_API_URL || 'http://127.0.0.1:5000';

// Превью открывается не с localhost, а с домена вида *.vercel.run. Список хостов
// точный, а не `true`: с `allowedHosts: true` dev-сервер и его прокси /api
// отвечают на любой заголовок Host, и DNS rebinding с чужого домена получает
// доступ к API. VITE_ALLOWED_HOSTS заменяет список доменов конкретного окружения.
const ALLOWED_HOSTS = (process.env.VITE_ALLOWED_HOSTS || 'localhost,127.0.0.1,.vercel.run')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);

// HTTPS нужен для проверок Web Crypto на защищённом контексте: браузер отдаёт
// crypto.subtle только на https или localhost. Без этих переменных dev-сервер
// работает по HTTP, как раньше.
const HTTPS = process.env.VITE_HTTPS_KEY && process.env.VITE_HTTPS_CERT
  ? { key: readFileSync(process.env.VITE_HTTPS_KEY), cert: readFileSync(process.env.VITE_HTTPS_CERT) }
  : undefined;

export default defineConfig({
  plugins: [react()],
  // index.html лежит в корне web/ (точка входа Vite), public/ — статика (wasm/).
  publicDir: 'public',
  build: {
    // Каталог сохранён прежним (build/): на него завязаны CI-артефакт,
    // nginx и launcher, переучивать их незачем.
    outDir: 'build',
    emptyOutDir: true,
  },
  server: {
    host: true,
    port: Number(process.env.PORT) || 3000,
    https: HTTPS,
    // Превью открывается не с localhost, а с домена вида *.vercel.run.
    allowedHosts: ALLOWED_HOSTS,
    // Прокси API и сокетов, чтобы в dev был один origin:
    // один origin и в dev, и в prod за nginx.
    // changeOrigin: false — Host остаётся тем, по которому пришёл браузер (как
    // `proxy_set_header Host $host` у nginx): сервер сверяет Origin с Host и
    // доверяет same-origin запросам на любом домене превью, а с подменённым
    // Host эта проверка всегда падала бы с 403.
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: false },
      '/socket.io': { target: API_TARGET, changeOrigin: false, ws: true },
      '/uploads': { target: API_TARGET, changeOrigin: false },
    },
  },
  preview: {
    host: true,
    port: Number(process.env.PORT) || 3000,
  },
});
