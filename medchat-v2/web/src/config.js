// API/WS endpoints. Empty string = same origin: nginx proxies /api and
// /socket.io to the server in prod, and vite.config.js does it in development.
// Set VITE_API_URL / VITE_WS_URL to point at a separate API host.
export const API_URL = import.meta.env?.VITE_API_URL || '';
export const WS_URL = import.meta.env?.VITE_WS_URL || '';
