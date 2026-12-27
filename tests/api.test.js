import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve(port);
  }));
}
function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

async function startMockOpenCode(behavior = {}) {
  const state = {
    sessions: new Map(),
    prompts: [],
  };
  let idCounter = 0;
  const nextId = (p) => `${p}_${++idCounter}`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const method = req.method;

    // Basic auth check if configured
    if (behavior.password) {
      const auth = req.headers.authorization || '';
      const expected = 'Basic ' + Buffer.from(`${behavior.username || 'opencode'}:${behavior.password}`).toString('base64');
      if (auth !== expected) {
        return json(res, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
      }
    }

    const body = await readBody(req);

    try {
      if (method === 'GET' && url.pathname === '/api/info') {
        if (behavior.failInfo) return json(res, 500, { message: 'boom' });
        return json(res, 200, { version: '2.5.0-test', pid: 1 });
      }

      if (method === 'POST' && url.pathname === '/api/session') {
        const id = body?.id || nextId('ses');
        if (state.sessions.has(id)) {
          return json(res, 200, { data: state.sessions.get(id).info });
        }
        const info = {
          id,
          projectID: 'proj_test',
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: Date.now(), updated: Date.now() },
          location: { directory: '/tmp' },
        };
        state.sessions.set(id, { info, messages: [] });
        return json(res, 200, { data: info });
      }

      const sessionMatch = url.pathname.match(/^\/api\/session\/([^/]+)$/);
      if (sessionMatch) {
        const sid = decodeURIComponent(sessionMatch[1]);
        const s = state.sessions.get(sid);
        if (!s) return json(res, 404, { _tag: 'NotFoundError', message: 'Session not found' });
        if (method === 'GET') return json(res, 200, { data: s.info });
        if (method === 'DELETE') { state.sessions.delete(sid); res.writeHead(204); return res.end(); }
      }

      const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (promptMatch && method === 'POST') {
        const sid = decodeURIComponent(promptMatch[1]);
        const s = state.sessions.get(sid);
        if (!s) return json(res, 404, { _tag: 'NotFoundError', message: 'Session not found' });
        const text = body?.text;
        if (typeof text !== 'string') return json(res, 400, { _tag: 'InvalidRequestError', message: 'text required' });
        const userMsg = { id: nextId('msg_u'), sessionID: sid, type: 'user', time: { created: Date.now() }, text };
        s.messages.push(userMsg);
        state.prompts.push({ sid, text });
        s.info.time.busy = Date.now();
        s.info.time.updated = Date.now();

        // Simulate async assistant work.
        const mode = behavior.mode || 'ok';
        const delay = behavior.delayMs ?? 10;
        setTimeout(() => {
          if (mode === 'error') {
            s.messages.push({
              id: nextId('msg_a'), type: 'assistant', time: { created: Date.now(), completed: Date.now() },
              agent: 'build', model: { providerID: 'opencode', id: 'iceman-free' },
              content: [], finish: 'error',
              error: { _tag: 'ProviderAuthError', message: 'Model auth failed' },
            });
          } else if (mode === 'empty') {
            s.messages.push({
              id: nextId('msg_a'), type: 'assistant', time: { created: Date.now(), completed: Date.now() },
              agent: 'build', model: { providerID: 'opencode', id: 'iceman-free' },
              content: [], finish: 'stop',
            });
          } else if (mode === 'tool-then-text') {
            s.messages.push({
              id: nextId('msg_a'), type: 'assistant', time: { created: Date.now(), completed: Date.now() },
              agent: 'build', model: { providerID: 'opencode', id: 'iceman-free' },
              content: [
                { type: 'tool', id: 't1', name: 'bash', state: { status: 'completed', output: 'secret-tool-output' }, time: { created: Date.now() } },
                { type: 'text', text: `TOOL_REPLY:${text}` },
              ],
              finish: 'stop',
            });
          } else if (mode === 'slow') {
            // never completes (used for timeout test)
            return;
          } else {
            s.messages.push({
              id: nextId('msg_a'), type: 'assistant', time: { created: Date.now(), completed: Date.now() },
              agent: 'build', model: { providerID: 'opencode', id: 'iceman-free' },
              content: [
                { type: 'reasoning', text: 'internal reasoning' },
                { type: 'text', text: behavior.replyText ?? `ECHO:${text}` },
              ],
              finish: 'stop',
            });
          }
          s.messages.push({ id: nextId('msg_idle'), type: 'idle', time: { created: Date.now() } });
          s.info.time.idle = Date.now();
          s.info.time.updated = Date.now();
          s.info.outcome = 'succeeded';
        }, delay);

        return json(res, 200, { data: { id: userMsg.id, sessionID: sid, type: 'user', time: userMsg.time, payload: { text }, delivery: 'steer' } });
      }

      const waitMatch = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/wait$/);
      if (waitMatch && method === 'POST') {
        const sid = decodeURIComponent(waitMatch[1]);
        const s = state.sessions.get(sid);
        if (!s) return json(res, 404, { _tag: 'NotFoundError', message: 'Session not found' });
        if (behavior.wait404) return json(res, 404, { message: 'not now' });
        // Wait until idle or timeout
        const start = Date.now();
        await waitUntil(() => (s.info.time.idle && s.info.time.idle >= (s.info.time.busy || 0)) || (Date.now() - start > 5000), 20);
        res.writeHead(204);
        return res.end();
      }

      const contextMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/context$/);
      if (contextMatch && method === 'GET') {
        const sid = decodeURIComponent(contextMatch[1]);
        const s = state.sessions.get(sid);
        if (!s) return json(res, 404, { _tag: 'NotFoundError', message: 'Session not found' });
        return json(res, 200, { data: s.messages });
      }

      return json(res, 404, { message: 'not found' });
    } catch (err) {
      return json(res, 500, { message: String(err?.message || err) });
    }
  });

  const port = await listen(server);
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => close(server),
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1_000_000) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve(null);
      try { resolve(JSON.parse(data)); } catch { resolve(data); }
    });
  });
}

function waitUntil(fn, intervalMs) {
  return new Promise((resolve) => {
    const t = setInterval(() => {
      if (fn()) { clearInterval(t); resolve(); }
    }, intervalMs);
  });
}

async function startGateway(env = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-gw-'));
  const storePath = path.join(tmp, 'sessions.json');
  const baseEnv = {
    PORT: '0',
    HOST: '127.0.0.1',
    API_KEY: 'test-key',
    REQUIRE_API_KEY: 'true',
    OPENCODE_URL: env.OPENCODE_URL || 'http://127.0.0.1:1',
    OPENCODE_USERNAME: env.OPENCODE_USERNAME || 'opencode',
    OPENCODE_PASSWORD: env.OPENCODE_PASSWORD || '',
    OPENCODE_DIRECTORY: '',
    REQUEST_TIMEOUT_MS: env.REQUEST_TIMEOUT_MS || '5000',
    MAX_MESSAGE_LENGTH: '1000',
    BODY_LIMIT: '64kb',
    RATE_LIMIT_WINDOW_MS: '60000',
    RATE_LIMIT_MAX: env.RATE_LIMIT_MAX || '100',
    CORS_ORIGINS: '*',
    SESSION_STORE_PATH: storePath,
    TRUST_PROXY: 'false',
    ...env,
  };

  // apply env
  for (const [k, v] of Object.entries(baseEnv)) process.env[k] = String(v);

  // fresh import
  const mod = await import(`../src/server.js?test=${Date.now()}-${Math.random()}`);
  // create isolated app components (don't use exported singleton's already-bound config)
  const { createOpenCodeClient } = await import('../src/services/opencode.js');
  const { SessionStore } = await import('../src/services/session-store.js');
  const { createChatRouter } = await import('../src/routes/chat.js');
  const express = (await import('express')).default;
  const { apiKeyAuth } = await import('../src/middleware/auth.js');
  const { OpenCodeError } = await import('../src/services/opencode.js');

  // Build an app using current env/config by reloading config module
  const configMod = await import(`../src/config/index.js?test=${Date.now()}-${Math.random()}`);
  const config = configMod.default;
  const client = createOpenCodeClient({
    url: config.opencode.url,
    username: config.opencode.username,
    password: config.opencode.password,
    directory: config.opencode.directory,
    timeoutMs: config.requestTimeoutMs,
  });
  const store = new SessionStore(config.sessionStorePath);
  await store.init();

  const app = express();
  app.use(express.json({ limit: config.bodyLimit, strict: true }));
  app.use((req, res, next) => { if (req.path === '/health') return next(); return apiKeyAuth(req, res, next); });
  app.use(createChatRouter({ client, store }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON.' } });
    }
    if (err instanceof OpenCodeError) {
      return res.status(err.status || 502).json({ success: false, error: { code: err.code, message: err.message } });
    }
    return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } });
  });

  const server = http.createServer(app);
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, port, baseUrl, store, storePath, tmp, config, close: () => close(server) };
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
async function get(url, headers = {}) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test('health check returns ok when OpenCode is reachable', async () => {
  const mock = await startMockOpenCode();
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const res = await get(`${gw.baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.equal(res.data.opencode.ok, true);
  } finally {
    await gw.close(); await mock.close();
  }
});

test('health check reports unavailable when OpenCode is down', async () => {
  const gw = await startGateway({ OPENCODE_URL: 'http://127.0.0.1:1' });
  try {
    const res = await get(`${gw.baseUrl}/health`);
    assert.equal(res.status, 503);
    assert.equal(res.data.success, false);
    assert.equal(res.data.opencode.ok, false);
  } finally {
    await gw.close();
  }
});

test('POST /api/chat returns actual model response', async () => {
  const mock = await startMockOpenCode({ replyText: 'Hello from model' });
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const res = await postJson(`${gw.baseUrl}/api/chat`, { message: 'hi' }, { 'X-API-Key': 'test-key' });
    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.equal(res.data.response, 'Hello from model');
    assert.match(res.data.sessionId, /^ses_/);
  } finally {
    await gw.close(); await mock.close();
  }
});

test('GET /?message=... returns actual model response', async () => {
  const mock = await startMockOpenCode();
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const res = await get(`${gw.baseUrl}/?message=${encodeURIComponent('hello world')}`, { 'X-API-Key': 'test-key' });
    assert.equal(res.status, 200);
    assert.equal(res.data.success, true);
    assert.equal(res.data.response, 'ECHO:hello world');
  } finally {
    await gw.close(); await mock.close();
  }
});

test('missing message is rejected', async () => {
  const mock = await startMockOpenCode();
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const res = await postJson(`${gw.baseUrl}/api/chat`, {}, { 'X-API-Key': 'test-key' });
    assert.equal(res.status, 400);
    assert.equal(res.data.success, false);
    assert.equal(res.data.error.code, 'INVALID_MESSAGE');
  } finally {
    await gw.close(); await mock.close();
  }
});

test('invalid API key is rejected', async () => {
  const mock = await startMockOpenCode();
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const res = await postJson(`${gw.baseUrl}/api/chat`, { message: 'hi' }, { 'X-API-Key': 'wrong' });
    assert.equal(res.status, 401);
    assert.equal(res.data.error.code, 'UNAUTHORIZED');
  } finally {
    await gw.close(); await mock.close();
  }
});

test('OpenCode connection failure returns 502', async () => {
  const gw = await startGateway({ OPENCODE_URL: 'http://127.0.0.1:1', REQUEST_TIMEOUT_MS: '1000' });
  try {
    const res = await postJson(`${gw.baseUrl}/api/chat`, { message: 'hi' }, { 'X-API-Key': 'test-key' });
    assert.equal(res.status, 502);
    assert.equal(res.data.error.code, 'OPENCODE_UNAVAILABLE');
  } finally {
    await gw.close();
  }
});

test('model error is surfaced', async () => {
  const mock = await startMockOpenCode({ mode: 'error' });
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const res = await postJson(`${gw.baseUrl}/api/chat`, { message: 'hi' }, { 'X-API-Key': 'test-key' });
    assert.equal(res.status, 502);
    assert.equal(res.data.error.code, 'MODEL_ERROR');
    assert.match(res.data.error.message, /Model/);
  } finally {
    await gw.close(); await mock.close();
  }
});

test('timeout returns MODEL_TIMEOUT', async () => {
  const mock = await startMockOpenCode({ mode: 'slow' });
  const gw = await startGateway({ OPENCODE_URL: mock.url, REQUEST_TIMEOUT_MS: '800' });
  try {
    const res = await postJson(`${gw.baseUrl}/api/chat`, { message: 'hi' }, { 'X-API-Key': 'test-key' });
    assert.equal(res.status, 504);
    assert.equal(res.data.error.code, 'MODEL_TIMEOUT');
  } finally {
    await gw.close(); await mock.close();
  }
});

test('session continuation reuses session', async () => {
  const mock = await startMockOpenCode();
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const first = await postJson(`${gw.baseUrl}/api/chat`, { message: 'first' }, { 'X-API-Key': 'test-key' });
    assert.equal(first.status, 200);
    const sid = first.data.sessionId;
    const second = await postJson(`${gw.baseUrl}/api/chat`, { message: 'second', sessionId: sid }, { 'X-API-Key': 'test-key' });
    assert.equal(second.status, 200);
    assert.equal(second.data.sessionId, sid);
    // both messages should be in the same mock session
    const sess = mock.state.sessions.get(sid);
    assert.ok(sess);
    const userTexts = sess.messages.filter(m => m.type === 'user').map(m => m.text);
    assert.deepEqual(userTexts, ['first', 'second']);
  } finally {
    await gw.close(); await mock.close();
  }
});

test('unknown session returns SESSION_NOT_FOUND', async () => {
  const mock = await startMockOpenCode();
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const res = await postJson(`${gw.baseUrl}/api/chat`, { message: 'hi', sessionId: 'ses_does_not_exist' }, { 'X-API-Key': 'test-key' });
    assert.equal(res.status, 404);
    assert.equal(res.data.error.code, 'SESSION_NOT_FOUND');
  } finally {
    await gw.close(); await mock.close();
  }
});

test('concurrent independent sessions are isolated', async () => {
  const mock = await startMockOpenCode();
  const gw = await startGateway({ OPENCODE_URL: mock.url });
  try {
    const [a, b] = await Promise.all([
      postJson(`${gw.baseUrl}/api/chat`, { message: 'alpha' }, { 'X-API-Key': 'test-key' }),
      postJson(`${gw.baseUrl}/api/chat`, { message: 'beta' }, { 'X-API-Key': 'test-key' }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.notEqual(a.data.sessionId, b.data.sessionId);
    assert.equal(a.data.response, 'ECHO:alpha');
    assert.equal(b.data.response, 'ECHO:beta');
  } finally {
    await gw.close(); await mock.close();
  }
});

test('session persists across gateway restart (store reload)', async () => {
  const mock = await startMockOpenCode();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-gw-persist-'));
  const storePath = path.join(tmp, 'sessions.json');
  const gw1 = await startGateway({ OPENCODE_URL: mock.url, SESSION_STORE_PATH: storePath });
  let sid;
  try {
    const first = await postJson(`${gw1.baseUrl}/api/chat`, { message: 'before restart' }, { 'X-API-Key': 'test-key' });
    assert.equal(first.status, 200);
    sid = first.data.sessionId;
  } finally {
    await gw1.close();
  }

  // "Restart" gateway with same store path
  const gw2 = await startGateway({ OPENCODE_URL: mock.url, SESSION_STORE_PATH: storePath });
  try {
    const second = await postJson(`${gw2.baseUrl}/api/chat`, { message: 'after restart', sessionId: sid }, { 'X-API-Key': 'test-key' });
    assert.equal(second.status, 200);
    assert.equal(second.data.sessionId, sid);
    assert.equal(second.data.response, 'ECHO:after restart');
  } finally {
    await gw2.close(); await mock.close();
  }
});
