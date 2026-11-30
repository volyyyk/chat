// Dev-only: forward API and Socket.IO to the MedChat server so the client runs
// on one origin, the same shape nginx serves in production.
const { createProxyMiddleware } = require('http-proxy-middleware');

const target = process.env.REACT_APP_DEV_API_URL || 'http://127.0.0.1:5000';

module.exports = function (app) {
  app.use('/api', createProxyMiddleware({ target, changeOrigin: true }));
  app.use('/socket.io', createProxyMiddleware({ target, ws: true, changeOrigin: true }));
  app.use('/uploads', createProxyMiddleware({ target, changeOrigin: true }));
};
