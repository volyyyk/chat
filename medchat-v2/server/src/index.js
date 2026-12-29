/**
 * MedChat Server v2.0
 * Main entry point
 */

require('dotenv').config();
// SECURITY: production-only validation of secrets (JWT length/placeholder).
// No-op in test/development — see src/config/productionGuard.js.
require('./config/productionGuard');
const sequelize = require('./config/database'); // Initialize database connection
const redisClient = require('./config/redis'); // Initialize Redis connection

const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const { createServer } = require('http');
const { Server } = require('socket.io');

// Logger (also sets global.logger)
const logger = require('./utils/logger');

// CORS: единая конфигурация для HTTP и Socket.IO (src/config/corsConfig.js).
// Список доменов — из CORS_ORIGINS (или legacy CORS_ORIGIN); в production
// без списка кросс-доменные запросы запрещены, wildcard '*' не используется.
const corsConfig = require('./config/corsConfig');
const authCookie = require('./utils/authCookie');
const socketAuth = require('./utils/socketAuth');
const { minioClient, bucketName, startBucketInitialization } = require('./config/minio');
const { checkReadiness } = require('./services/readinessService');
const relayService = require('./services/relayService');
const deletionCommandService = require('./services/deletionCommandService');
const mlsRelayService = require('./services/mlsRelayService');
const traceService = require('./services/traceService');
const accountRetentionService = require('./services/accountRetentionService');
const { registerCallSignaling, registerGroupCallSignaling } = require('./services/callSignaling');

// SECURITY: fail fast when the JWT secret is missing or trivially short.
// Booting without it used to produce cryptic "invalid signature" 401s on the
// first request; now the operator gets an actionable message at startup.
// (.env.example ships a placeholder; CI and the launcher always set a secret.)
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 8) {
  logger.error(
    'FATAL: JWT_SECRET is missing or shorter than 8 characters. ' +
    'Set a strong secret in server/.env (see .env.example) and restart.'
  );
  process.exit(1);
}

// Ensure log directory exists before any file transports are added
if (process.env.LOG_TO_FILE === 'true') {
  fs.mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true });
}

// Initialize models
const models = require('./models');

// Import routes
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const clinicRoutes = require('./routes/clinics');
const doctorRoutes = require('./routes/doctors');
const patientRoutes = require('./routes/patients');
const chatRoutes = require('./routes/chats');
const messageRoutes = require('./routes/messages');
const fileRoutes = require('./routes/files');
const paymentRoutes = require('./routes/payments');
const transactionRoutes = require('./routes/transactions');
const backupRoutes = require('./routes/backups');
const specialtyRoutes = require('./routes/specialties');
const reviewRoutes = require('./routes/reviews');
const appointmentRoutes = require('./routes/appointments');
const eprescriptionRoutes = require('./routes/eprescriptions');
const reminderRoutes = require('./routes/reminders');
const aiRoutes = require('./routes/ai');
const vitalRoutes = require('./routes/vitals');
const waitingRoomRoutes = require('./routes/waitingRoom');
const insuranceRoutes = require('./routes/insurance');
const consentRoutes = require('./routes/consents');
const fhirRoutes = require('./routes/fhir');
const paymentGatewayRoutes = require('./routes/paymentGateway');
const partnerRoutes = require('./routes/partner');
const partnerKeysRoutes = require('./routes/partnerKeys');
const webhookRoutes = require('./routes/webhooks');
// E2E encryption: public key registry (private keys never leave devices)
const keyRoutes = require('./routes/keys');
// Гостевой вход по QR-инвайту: публичный роутер (без authenticate)
const guestRoutes = require('./routes/guest');

// Import middleware
const errorHandler = require('./middleware/errorHandler');
const { rateLimiter, mountSyncRateLimiter, mountAuthRateLimiter, mountGuestRateLimiter, storeFailureHandler, wsRateLimiter } = require('./middleware/rateLimiter');
const authMiddleware = require('./middleware/auth');
const guestScope = require('./middleware/guestScope');
const requestLogger = require('./middleware/requestLogger');
const metrics = require('./utils/metrics');
const { isProductionLike } = require('./utils/runtimeEnvironment');
const crypto = require('crypto');
const { parseTrustProxy } = require('./utils/trustProxy');

// Initialize Express app
const app = express();
const httpServer = createServer(app);

// SECURITY: behave correctly behind a reverse proxy (nginx, Traefik, cloud LB).
// Without this, req.ip resolves to the proxy address, so per-IP rate limits
// lump every client into one bucket (one abuser blocks the whole user base,
// and the limiter stops protecting anything). In production set
// TRUST_PROXY=1 (or a proxy count / subnet list) together with your proxy.
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
if (trustProxy !== undefined) {
  app.set('trust proxy', trustProxy);
}

// Initialize Socket.IO
const io = new Server(httpServer, {
  cors: corsConfig.socketCorsOptions(logger),
  pingTimeout: 60000,
  pingInterval: 25000,
});

// Socket.IO middleware for authentication
// Анонимных подключений нет (аудит безопасности, находка 1): без подписанного
// токена handshake отклоняется до обработчиков. Публичных комнат на сервере нет.
io.use(socketAuth.authenticateSocket);

// socketAuth.authenticateSocket is the single source of truth for handshake auth.

// Socket.IO connection handler
io.on('connection', (socket) => {
  logger.info('User connected: ' + socket.id);

  // Join user's personal room
  if (socket.user) {
    socket.join('user:' + socket.user.id);
    socket.join('role:' + socket.user.role);

    if (socket.user.clinicId) {
      socket.join('clinic:' + socket.user.clinicId);
    }

    if (socket.user.doctorId) {
      socket.join('doctor:' + socket.user.doctorId);
    }

    if (socket.user.patientId) {
      socket.join('patient:' + socket.user.patientId);
    }
  }

  // Membership check helper: can this user access this chat?
  // Resolves chat by UUID (id) or by human-readable chatId string.
  const { canAccessChat } = require('./utils/chatAccess');
  const { Op } = require('sequelize');
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const resolveChatAccess = async (user, chatRef) => {
    if (!user || !chatRef) return null;
    // Avoid querying a UUID column with a non-UUID string (Postgres would throw)
    const where = UUID_RE.test(chatRef)
      ? { [Op.or]: [{ id: chatRef }, { chatId: chatRef }] }
      : { chatId: chatRef };
    const chat = await models.Chat.findOne({ where });
    if (!chat) return null;
    const allowed = await canAccessChat(user, chat);
    return allowed ? chat : null;
  };

  registerCallSignaling({ socket, resolveChatAccess, wsRateLimiter, logger });
  registerGroupCallSignaling({ socket, resolveChatAccess, wsRateLimiter, logger });

  // Handle chat joining (membership is verified against the database)
  socket.on('joinChat', async (chatId, cb) => {
    if (!socket.user || !chatId) {
      if (typeof cb === 'function') cb({ error: 'unauthorized' });
      return;
    }
    if (!(await wsRateLimiter.track(socket))) {
      if (typeof cb === 'function') cb({ error: 'rate_limited' });
      return;
    }
    try {
      const chat = await resolveChatAccess(socket.user, chatId);
      if (!chat) {
        logger.warn('joinChat denied: user ' + socket.user.id + ' chat ' + chatId);
        if (typeof cb === 'function') cb({ error: 'forbidden' });
        return;
      }
      // Join every room key the chat may be addressed by, so clients
      // receive events regardless of whether they use UUID or chatId string.
      socket.join('chat:' + chat.chatId);
      socket.join('chat:' + chat.id);
      socket.join('chat:uuid:' + chat.id);
      if (typeof cb === 'function') cb({ ok: true });
      logger.debug('User ' + socket.user.id + ' joined chat ' + chat.chatId);
    } catch (err) {
      if (typeof cb === 'function') cb({ error: 'server_error' });
    }
  });

  // Handle chat leaving
  socket.on('leaveChat', (chatId) => {
    socket.leave('chat:' + chatId);
    socket.leave('chat:uuid:' + chatId);
  });

  // Handle typing indicator (only relay if the socket actually joined the room)
  socket.on('typing', async (data) => {
    const { chatId, isTyping } = data || {};
    if (!socket.user || !(await wsRateLimiter.track(socket, 'typing'))) return;
    if (chatId && (socket.rooms.has('chat:' + chatId) || socket.rooms.has('chat:uuid:' + chatId))) {
      socket.to('chat:' + chatId).emit('userTyping', {
        userId: socket.user.id,
        isTyping,
        chatId,
      });
    }
  });

  // Handle message read (only relay if the socket actually joined the room)
  socket.on('messageRead', async (data) => {
    const { chatId, messageId } = data || {};
    if (!socket.user || !(await wsRateLimiter.track(socket))) return;
    if (chatId && (socket.rooms.has('chat:' + chatId) || socket.rooms.has('chat:uuid:' + chatId))) {
      socket.to('chat:' + chatId).emit('messageRead', {
        userId: socket.user.id,
        messageId,
        chatId,
      });
    }
  });

  // Handle disconnect
  socket.on('disconnect', () => {
    logger.debug('User disconnected: ' + socket.id);
  });
});

// Make io accessible to routes and services
app.set('io', io);
global.io = io;

// Security middleware
app.use(helmet());
app.use(compression());

// CORS configuration: origin list from environment (CORS_ORIGINS /
// legacy CORS_ORIGIN). Production without a list denies cross-origin
// requests; development falls back to localhost ports of the stack.
// See src/config/corsConfig.js.
app.use(cors(corsConfig.httpCorsOptions(logger)));

// Cookie-authenticated browser mutations require an allowlisted Origin.
app.use('/api', authCookie.csrfGuard);

// Rate limiting (global + stricter limiter for auth endpoints)
// GET-синхронизация чатов и ключей идёт мимо общего бюджета, со своим лимитером.
mountSyncRateLimiter(app);
app.use(rateLimiter, storeFailureHandler);

// Pagination bounds: no endpoint may be asked to materialize an unbounded
// page (limit=1000000) or a negative offset.
app.use('/api', (req, _res, next) => {
  if (req.query && typeof req.query === 'object') {
    if (req.query.limit !== undefined) {
      const raw = parseInt(req.query.limit, 10);
      req.query.limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 100) : 20;
    }
    if (req.query.page !== undefined) {
      const raw = parseInt(req.query.page, 10);
      req.query.page = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 100000) : 1;
    }
    if (req.query.offset !== undefined) {
      const raw = parseInt(req.query.offset, 10);
      req.query.offset = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1000000) : 0;
    }
  }
  next();
});

// Request logging
app.use(requestLogger);

// Prometheus request metrics (counters + latency summary rendered at /metrics)
app.use(metrics.metricsMiddleware);

// Body parsing
// Keep ordinary API payloads small to limit memory-exhaustion attacks. File uploads
// use the dedicated multipart route and are not parsed by these body parsers.
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '1mb', verify: (req, res, buf) => {
    // Payment webhooks are authenticated by an HMAC over the exact request
    // bytes, so the raw body is kept for that route only.
    if (req.originalUrl.startsWith('/api/webhooks/payment')) {
      req.rawBody = buf;
    }
  } }));
app.use(express.urlencoded({
  limit: process.env.URLENCODED_BODY_LIMIT || '64kb',
  extended: true,
  parameterLimit: 100,
}));

// Morgan logging (only in development)
if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
}

// Static files
app.use('/static', express.static(path.join(__dirname, 'public')));

// API Documentation (Swagger) - fail-safe if the spec file is missing
try {
  const swaggerUi = require('swagger-ui-express');
  const YAML = require('yamljs');
  const swaggerPath = path.join(__dirname, '../docs/api.yaml');
  if (fs.existsSync(swaggerPath)) {
    const swaggerDocument = YAML.load(swaggerPath);
    app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
  } else {
    logger.warn('Swagger spec not found at ' + swaggerPath + ', /api-docs disabled');
  }
} catch (err) {
  logger.warn('Swagger UI disabled: ' + err.message);
}

// Liveness: the process and HTTP event loop are alive.
app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Readiness: only receive traffic when all mandatory data dependencies work.
app.get('/ready', async (req, res) => {
  const result = await checkReadiness({
    sequelize,
    redisClient,
    minioClient,
    bucketName,
  });
  res.set('Cache-Control', 'no-store');
  res.status(result.ready ? 200 : 503).json({
    status: result.ready ? 'ready' : 'not_ready',
    timestamp: new Date().toISOString(),
    checks: result.checks,
  });
});

// Prometheus scrape endpoint. Open outside production; in production it
// requires `Authorization: Bearer <METRICS_TOKEN>` (and is hidden with 404
// when no token is configured, so it is never world-readable).
app.get('/metrics', (req, res) => {
  const token = process.env.METRICS_TOKEN;
  if (isProductionLike() || token) {
    if (!token) return res.status(404).end();
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const provided = match ? match[1].trim() : '';
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(token, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
  }
  res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  res.send(metrics.renderMetrics());
});

// API Routes
// NOTE: authMiddleware.authenticate is a FACTORY: it must be CALLed - otherwise
// Express mounts the factory itself as middleware. The factory returns the
// inner middleware but never calls next(), so every request would hang forever
// (this exact bug made the smoke test fail with "fetch failed" at GET /api/chats).
mountAuthRateLimiter(app, authRoutes);
// users router exposes username/email checks and profile avatars publicly;
// all other user routes install their own authenticate() gate internally.
app.use('/api/users', userRoutes);
app.use('/api/clinics', authMiddleware.authenticate(), guestScope.requireFullAccount(), clinicRoutes);
app.use('/api/doctors', authMiddleware.authenticate(), guestScope.requireFullAccount(), doctorRoutes);
app.use('/api/patients', authMiddleware.authenticate(), guestScope.requireFullAccount(), patientRoutes);
app.use('/api/chats', authMiddleware.authenticate(), chatRoutes);
app.use('/api/messages', authMiddleware.authenticate(), messageRoutes);
app.use('/api/files', authMiddleware.authenticate(), fileRoutes);
app.use('/api/payments/gateway', authMiddleware.authenticate(), guestScope.requireFullAccount(), paymentGatewayRoutes);
app.use('/api/payments', authMiddleware.authenticate(), guestScope.requireFullAccount(), paymentRoutes);
app.use('/api/transactions', authMiddleware.authenticate(), guestScope.requireFullAccount(), transactionRoutes);
app.use('/api/backups', authMiddleware.authenticate(), guestScope.requireFullAccount(), backupRoutes);
app.use('/api/specialties', specialtyRoutes);
app.use('/api/reviews', authMiddleware.authenticate(), guestScope.requireFullAccount(), reviewRoutes);
app.use('/api/appointments', authMiddleware.authenticate(), guestScope.requireFullAccount(), appointmentRoutes);
app.use('/api/eprescriptions', authMiddleware.authenticate(), guestScope.requireFullAccount(), eprescriptionRoutes);
app.use('/api/reminders', authMiddleware.authenticate(), guestScope.requireFullAccount(), reminderRoutes);
app.use('/api/ai', authMiddleware.authenticate(), guestScope.requireFullAccount(), aiRoutes);
app.use('/api/vitals', authMiddleware.authenticate(), guestScope.requireFullAccount(), vitalRoutes);
app.use('/api/waiting-room', authMiddleware.authenticate(), guestScope.requireFullAccount(), waitingRoomRoutes);
app.use('/api/insurance-claims', authMiddleware.authenticate(), guestScope.requireFullAccount(), insuranceRoutes);
app.use('/api/consents', guestScope.requireFullAccount(), consentRoutes);
app.use('/api/fhir', authMiddleware.authenticate(), guestScope.requireFullAccount(), fhirRoutes);
app.use('/api/partner/keys', authMiddleware.authenticate(), guestScope.requireFullAccount(), partnerKeysRoutes);
app.use('/api/partner', partnerRoutes);
app.use('/api/keys', authMiddleware.authenticate(), guestScope.guestKeyScope(), keyRoutes);
app.use('/api/notifications', authMiddleware.authenticate(), require('./routes/notifications'));
// QR device pairing (spec §5.3): must be mounted BEFORE /api/devices —
// Express prefix-matches /api/devices first otherwise, and the unauthenticated
// claim/exchange would hit the 401 in authenticate() before reaching this
// router. The pairing router applies auth to its session routes itself;
// claim/exchange/poll are public and gated by the one-time code/token.
app.use('/api/devices/pairing', require('./routes/devicePairing'));
app.use('/api/devices', authMiddleware.authenticate(), guestScope.requireFullAccount(), require('./routes/devices'));
app.use('/api/mls', authMiddleware.authenticate(), guestScope.requireFullAccount(), require('./routes/mls'));
app.use('/api/trace', authMiddleware.authenticate(), guestScope.requireFullAccount(), require('./routes/trace'));
app.use('/api/webhooks', webhookRoutes);

// QR-приглашения: guest-роутер публичный, глобальный rateLimiter применён выше
mountGuestRateLimiter(app, guestRoutes);

// 404 handler
app.use(errorHandler.notFound);

// Global error handler (logs every error, masks internals in production)
app.use(errorHandler.errorHandler);

// Start server
const PORT = process.env.PORT || 3000;

sequelize.verifyConnection();
startBucketInitialization();

httpServer.listen(PORT, () => {
  logger.info('Loomed Server v2.0 running on port ' + PORT);
  logger.info('API Documentation: http://localhost:' + PORT + '/api-docs');
  logger.info('Environment: ' + (process.env.NODE_ENV || 'development'));
});

// Ephemeral relay sweeper: undelivered payloads never outlive their 72h TTL.
// unref() keeps the interval from holding the process open on its own.
const relaySweepIntervalMs = Number(process.env.RELAY_SWEEP_INTERVAL_MS || 60 * 60 * 1000);
const relaySweeper = setInterval(() => {
  relayService
    .sweepExpired()
    .then((summary) => {
      // Tombstones outlive payloads by a few days; sweep them on the same tick.
      deletionCommandService
        .sweepExpired()
        .catch((error) =>
          logger.error('Deletion command sweep failed', { message: error.message })
        );
      mlsRelayService
        .purgeExpired()
        .then((mlsSummary) => {
          if (mlsSummary.messages || mlsSummary.keyPackages) {
            logger.info('MLS TTL sweep', mlsSummary);
          }
        })
        .catch((error) => logger.error('MLS TTL sweep failed', { message: error.message }));
      traceService
        .sweepExpired()
        .then((traceSummary) => {
          if (traceSummary.deleted) logger.info('Trace TTL sweep', traceSummary);
        })
        .catch((error) => logger.error('Trace TTL sweep failed', { message: error.message }));
      if (
        summary.purgedMessages ||
        summary.purgedFiles ||
        summary.expiredDeliveries ||
        summary.expiredFileDeliveries ||
        summary.orphanFiles
      ) {
        logger.info('Relay TTL sweep', summary);
      }
    })
    .catch((error) => logger.error('Relay TTL sweep failed', { message: error.message }));
}, relaySweepIntervalMs);
if (typeof relaySweeper.unref === 'function') relaySweeper.unref();

// Account retention sweeper: accounts dormant longer than their jurisdiction's
// account_retention policy are deleted (login resets the clock via
// last_login_at). Same tick as the relay sweep; unref() as above.
const retentionSweepIntervalMs = Number(
  process.env.ACCOUNT_RETENTION_SWEEP_INTERVAL_MS || 24 * 60 * 60 * 1000
);
const retentionSweeper = setInterval(() => {
  accountRetentionService
    .sweepInactiveAccounts()
    .then((summary) => {
      if (summary.deleted.length) {
        logger.info('Account retention sweep', {
          deleted: summary.deleted.length,
          byJurisdiction: summary.byJurisdiction,
        });
      }
    })
    .catch((error) =>
      logger.error('Account retention sweep failed', { message: error.message })
    );
}, retentionSweepIntervalMs);
if (typeof retentionSweeper.unref === 'function') retentionSweeper.unref();

// Graceful shutdown: close HTTP/Socket.IO first, then shared dependencies.
let shutdownPromise;
async function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;

  logger.info(`${signal} received. Shutting down gracefully...`);
  const forceExit = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing process exit.');
    process.exit(1);
  }, 15000);
  if (typeof forceExit.unref === 'function') forceExit.unref();

  shutdownPromise = (async () => {
    try {
      await new Promise((resolve) => io.close(resolve));
      const results = await Promise.allSettled([
        redisClient.isOpen ? redisClient.quit() : Promise.resolve(),
        sequelize.close(),
      ]);
      const failures = results.filter((result) => result.status === 'rejected');
      if (failures.length) {
        failures.forEach((failure) => logger.error('Dependency shutdown failed:', failure.reason));
        process.exitCode = 1;
      } else {
        logger.info('HTTP, Socket.IO, Redis and PostgreSQL connections closed.');
      }
    } catch (error) {
      logger.error('Graceful shutdown failed:', { message: error.message, stack: error.stack });
      process.exitCode = 1;
    } finally {
      clearTimeout(forceExit);
    }
  })();

  return shutdownPromise;
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

// Handle unhandled promise rejections
process.on('unhandledRejection', (err) => {
  logger.error('Unhandled Rejection:', { message: err && err.message, stack: err && err.stack });
  setTimeout(() => {
    process.exit(1);
  }, 5000);
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception:', { message: err.message, stack: err.stack });
  setTimeout(() => {
    process.exit(1);
  }, 5000);
});

module.exports = { app, httpServer, io };
