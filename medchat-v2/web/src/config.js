// API/WS endpoints. Empty string = same origin: nginx proxies /api and
// /socket.io to the server in prod, and setupProxy.js does it in development.
// Set REACT_APP_API_URL / REACT_APP_WS_URL to point at a separate API host.
export const API_URL = process.env.REACT_APP_API_URL || '';
export const WS_URL = process.env.REACT_APP_WS_URL || '';
