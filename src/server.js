import express from 'express';
import config from './config/index.js';
import { apiKeyAuth } from './middleware/auth.js';
import { createChatRouter } from './routes/chat.js';
import { createOpenCodeClient, OpenCodeError } from './services/opencode.js';
import { SessionStore } from './services/session-store.js';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);

const client = createOpenCodeClient();
const store = new SessionStore(config.sessionStorePath);

app.use(express.json({ limit: config.bodyLimit, strict: true }));

// Minimal CORS (no dependency).
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isCorsAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', config.corsOrigins.includes('*') ? '*' : origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// Simple in-memory rate limiter.
const rateState = new Map();
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  const limit = config.rateLimit.max;
  const windowMs = config.rateLimit.windowMs;
  if (!limit || !windowMs) return next();

  const now = Date.now();
  const key = req.ip || req.socket?.remoteAddress || 'unknown';
  let entry = rateState.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    rateState.set(key, entry);
  }
  entry.count += 1;
  const remaining = Math.max(0, limit - entry.count);
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

  if (entry.count > limit) {
    return res.status(429).json({
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests. Please try again later.',
      },
    });
  }
  next();
});

// Periodic cleanup of rate limiter state.
const rateCleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateState) {
    if (v.resetAt <= now) rateState.delete(k);
  }
}, Math.max(30000, config.rateLimit.windowMs)).unref();

// Request timeout guard (does not abort OpenCode work mid-flight by itself, but prevents hanging clients).
app.use((req, res, next) => {
  const ms = config.requestTimeoutMs;
  if (!ms) return next();
  res.setTimeout(ms, () => {
    if (res.headersSent) return;
    res.status(504).json({
      success: false,
      error: { code: 'REQUEST_TIMEOUT', message: 'The request timed out.' },
    });
  });
  next();
});

// Health is public (no secrets). Chat endpoints require API key.
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  return apiKeyAuth(req, res, next);
});

app.use(createChatRouter({ client, store }));

// 404
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: 'The requested endpoint was not found.' },
  });
});

// Error handler.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  // Body parser JSON syntax error
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err)) {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON.' },
    });
  }

  if (err?.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' },
    });
  }

  if (err instanceof OpenCodeError) {
    const status = err.status || 502;
    return res.status(status).json({
      success: false,
      error: {
        code: err.code || 'OPENCODE_ERROR',
        message: err.message || 'An upstream error occurred.',
      },
    });
  }

  console.error('[server] Unhandled error:', err?.message || err);
  return res.status(500).json({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' },
  });
});

function isCorsAllowed(origin) {
  if (!origin) return false;
  if (config.corsOrigins.includes('*')) return true;
  return config.corsOrigins.includes(origin);
}

async function start() {
  await store.init();
  const server = app.listen(config.port, config.host, () => {
    console.log(`[server] Listening on http://${config.host}:${config.port}`);
    console.log(`[server] OpenCode URL: ${config.opencode.url}`);
    console.log(`[server] API key auth: ${config.requireApiKey ? 'enabled' : 'disabled'}`);
  });

  server.requestTimeout = config.requestTimeoutMs + 5000;
  server.headersTimeout = config.requestTimeoutMs + 10000;

  const shutdown = (signal) => {
    console.log(`[server] Received ${signal}, shutting down...`);
    clearInterval(rateCleanup);
    server.close(() => {
      console.log('[server] HTTP server closed.');
      process.exit(0);
    });
    setTimeout(() => {
      console.error('[server] Forced shutdown after timeout.');
      process.exit(1);
    }, 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return server;
}

// Start only when run directly.
const isMain = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (isMain) {
  start().catch((err) => {
    console.error('[server] Failed to start:', err);
    process.exit(1);
  });
}

export { app, start, client, store };
