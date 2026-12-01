import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Корень проекта — web/: index.html в корне, public/ — статика (wasm/).
// Vite dev-сервер проксирует API, поэтому один origin и в dev, и в prod (nginx).
const API_TARGET = process.env.VITE_DEV_API_URL || 'http://127.0.0.1:5000';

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
    // Прокси API и сокетов, чтобы в dev был один origin:
    // один origin и в dev, и в prod за nginx.
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/socket.io': { target: API_TARGET, changeOrigin: true, ws: true },
      '/uploads': { target: API_TARGET, changeOrigin: true },
    },
  },
  preview: {
    host: true,
    port: Number(process.env.PORT) || 3000,
  },
});
