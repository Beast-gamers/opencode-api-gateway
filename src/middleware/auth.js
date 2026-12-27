import crypto from 'node:crypto';
import config from '../config/index.js';

export function apiKeyAuth(req, res, next) {
  if (!config.requireApiKey) return next();

  if (!config.apiKey) {
    return res.status(503).json({
      success: false,
      error: {
        code: 'SERVER_MISCONFIGURED',
        message: 'API key authentication is required but no API key is configured.',
      },
    });
  }

  const provided =
    req.get('x-api-key') ||
    parseBearer(req.get('authorization'));

  // Optional query key for convenience on GET. Prefer headers in production.
  const queryKey = typeof req.query?.api_key === 'string' ? req.query.api_key : null;
  const key = provided || queryKey;

  if (!key || !safeEqual(key, config.apiKey)) {
    return res.status(401).json({
      success: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'A valid API key is required.',
      },
    });
  }

  return next();
}

function parseBearer(header) {
  if (!header || typeof header !== 'string') return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) {
    // compare against same-length buffer to avoid leaking length via timing of timingSafeEqual only
    const dummy = Buffer.alloc(aBuf.length);
    crypto.timingSafeEqual(aBuf, dummy);
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export default apiKeyAuth;
