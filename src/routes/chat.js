import { Router } from 'express';
import config from '../config/index.js';
import { OpenCodeError } from '../services/opencode.js';

export function createChatRouter({ client, store }) {
  const router = Router();

  router.get('/health', async (req, res) => {
    let opencode = { ok: false };
    try {
      const info = await client.healthCheck();
      opencode = {
        ok: true,
        version: info?.version || null,
      };
    } catch (err) {
      opencode = {
        ok: false,
        error: err instanceof OpenCodeError ? err.code : 'OPENCODE_UNAVAILABLE',
      };
    }

    const healthy = opencode.ok;
    res.status(healthy ? 200 : 503).json({
      success: healthy,
      status: healthy ? 'ok' : 'degraded',
      opencode,
      timestamp: new Date().toISOString(),
    });
  });

  // Convenience GET endpoint: /?message=...
  router.get('/', async (req, res, next) => {
    try {
      const message = pickMessage(req.query?.message);
      if (!message.ok) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_MESSAGE', message: message.error },
        });
      }
      const sessionId = pickSessionId(req.query?.sessionId);
      if (sessionId.error) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_SESSION_ID', message: sessionId.error },
        });
      }

      const result = await handleChat({ client, store, message: message.value, sessionId: sessionId.value, signal: req.signal });
      return res.json({ success: true, sessionId: result.sessionId, response: result.response });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/chat', async (req, res, next) => {
    try {
      if (!req.is('application/json')) {
        // Also allow missing content-type if body was parsed as JSON by express? be strict but helpful.
        // express.json only parses when content-type matches; so body may be empty.
        if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
          // parsed somehow, allow
        } else {
          return res.status(415).json({
            success: false,
            error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' },
          });
        }
      }

      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_REQUEST', message: 'Request body must be a JSON object.' },
        });
      }

      const message = pickMessage(body.message);
      if (!message.ok) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_MESSAGE', message: message.error },
        });
      }

      const sessionId = pickSessionId(body.sessionId);
      if (sessionId.error) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_SESSION_ID', message: sessionId.error },
        });
      }

      const result = await handleChat({ client, store, message: message.value, sessionId: sessionId.value, signal: req.signal });
      return res.json({ success: true, sessionId: result.sessionId, response: result.response });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

async function handleChat({ client, store, message, sessionId, signal }) {
  if (sessionId) {
    // Ensure session is known/allowed. We accept IDs that exist in our store OR exist in OpenCode.
    // This prevents arbitrary session injection while still supporting persisted sessions.
    const known = await store.has(sessionId);
    if (!known) {
      // Verify it exists in OpenCode (could be a session from before store existed).
      try {
        await client.getSession(sessionId);
      } catch (err) {
        if (err instanceof OpenCodeError && err.code === 'OPENCODE_NOT_FOUND') {
          throw new OpenCodeError('The specified session was not found.', {
            code: 'SESSION_NOT_FOUND',
            status: 404,
          });
        }
        throw err;
      }
      await store.remember(sessionId);
    }

    return store.withLock(sessionId, async () => {
      const result = await client.sendMessage({ sessionId, message, signal });
      await store.touch(sessionId);
      return result;
    });
  }

  // New session: no lock needed before creation; the client creates the session.
  const result = await client.sendMessage({ sessionId: null, message, signal });
  await store.remember(result.sessionId);
  return result;
}

function pickMessage(value) {
  if (value === undefined || value === null) {
    return { ok: false, error: 'A "message" is required.' };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: 'The "message" must be a string.' };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: 'The "message" must not be empty.' };
  }
  if (value.length > config.maxMessageLength) {
    return { ok: false, error: `The "message" is too long (max ${config.maxMessageLength} characters).` };
  }
  return { ok: true, value };
}

function pickSessionId(value) {
  if (value === undefined || value === null || value === '') {
    return { value: null };
  }
  if (typeof value !== 'string') {
    return { error: 'The "sessionId" must be a string.' };
  }
  const trimmed = value.trim();
  if (!trimmed) return { value: null };
  // Basic sanity check; OpenCode IDs are opaque but typically short-ish.
  if (!/^[A-Za-z0-9_\-:.]+$/.test(trimmed) || trimmed.length > 200) {
    return { error: 'The "sessionId" format is invalid.' };
  }
  return { value: trimmed };
}

export default createChatRouter;
