import config from '../config/index.js';

export class OpenCodeError extends Error {
  constructor(message, { code = 'OPENCODE_ERROR', status = 502, details = null, cause = null } = {}) {
    super(message);
    this.name = 'OpenCodeError';
    this.code = code;
    this.status = status;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

export class OpenCodeClient {
  constructor(opts = {}) {
    this.baseUrl = (opts.url || config.opencode.url).replace(/\/+$/, '');
    this.username = opts.username ?? config.opencode.username;
    this.password = opts.password ?? config.opencode.password;
    this.directory = opts.directory ?? config.opencode.directory;
    this.model = opts.model ?? config.opencode.model;
    this.timeoutMs = opts.timeoutMs ?? config.requestTimeoutMs;
  }

  _authHeader() {
    if (!this.password) return null;
    const user = this.username || 'opencode';
    const token = Buffer.from(`${user}:${this.password}`).toString('base64');
    return `Basic ${token}`;
  }

  async _request(method, path, { body, timeoutMs, signal } = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = { Accept: 'application/json' };
    const auth = this._authHeader();
    if (auth) headers.Authorization = auth;

    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const ac = new AbortController();
    const timeout = timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => ac.abort(new Error('timeout')), timeout);
    const onAbort = () => ac.abort(signal?.reason || new Error('aborted'));
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: payload,
        signal: ac.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) {
        const reason = ac.signal.reason;
        const isTimeout = reason?.message === 'timeout' || String(reason).includes('timeout');
        if (isTimeout) {
          throw new OpenCodeError('The OpenCode request timed out.', {
            code: 'MODEL_TIMEOUT',
            status: 504,
            cause: err,
          });
        }
        throw new OpenCodeError('The request was aborted.', {
          code: 'REQUEST_ABORTED',
          status: 499,
          cause: err,
        });
      }
      throw new OpenCodeError('The OpenCode service is unavailable.', {
        code: 'OPENCODE_UNAVAILABLE',
        status: 502,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      throw this._httpError(res.status, data);
    }
    return data;
  }

  _httpError(status, data) {
    const message = extractErrorMessage(data) || `OpenCode request failed with status ${status}.`;
    const tag = data && typeof data === 'object' ? data._tag : null;

    if (status === 401 || status === 403) {
      return new OpenCodeError('Authentication with the OpenCode service failed.', {
        code: 'OPENCODE_AUTH_ERROR',
        status: 502,
        details: safeDetails({ status, tag }),
      });
    }
    if (status === 404) {
      return new OpenCodeError('The requested OpenCode resource was not found.', {
        code: 'OPENCODE_NOT_FOUND',
        status: 404,
        details: safeDetails({ status, tag, message }),
      });
    }
    if (status === 409) {
      return new OpenCodeError(message, {
        code: 'OPENCODE_CONFLICT',
        status: 409,
        details: safeDetails({ status, tag }),
      });
    }
    if (status >= 400 && status < 500) {
      return new OpenCodeError(message, {
        code: 'OPENCODE_BAD_REQUEST',
        status: 502,
        details: safeDetails({ status, tag }),
      });
    }
    return new OpenCodeError('The OpenCode service returned an error.', {
      code: 'OPENCODE_UPSTREAM_ERROR',
      status: 502,
      details: safeDetails({ status, tag }),
    });
  }

  async healthCheck() {
    // /api/info is lightweight and confirms the server is reachable/authenticated.
    const data = await this._request('GET', '/api/info', { timeoutMs: Math.min(this.timeoutMs, 10000) });
    return data;
  }

  async createSession({ title } = {}) {
    const body = {};
    if (title) body.title = title;
    if (this.directory) body.location = { directory: this.directory };
    // Intentionally do not set model here: the gateway must use the model configured in OpenCode.
    // (Session model is optional; OpenCode uses its configured/default model.)
    const data = await this._request('POST', '/api/session', { body });
    const session = data?.data;
    if (!session?.id) {
      throw new OpenCodeError('OpenCode returned an invalid session response.', {
        code: 'OPENCODE_BAD_RESPONSE',
        status: 502,
      });
    }
    return session;
  }

  async getSession(sessionId) {
    const data = await this._request('GET', `/api/session/${encodeURIComponent(sessionId)}`);
    return data?.data || null;
  }

  async prompt(sessionId, text, { signal } = {}) {
    const body = { text };
    // Do not pass model/agent overrides - use OpenCode's configured model/agent.
    const data = await this._request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      body,
      signal,
    });
    return data?.data || null;
  }

  async waitForIdle(sessionId, { timeoutMs, signal, pollIntervalMs = 400, afterMessageId = null } = {}) {
    const deadline = Date.now() + (timeoutMs ?? this.timeoutMs);
    let lastErr = null;
    let sawWait404 = false;

    while (Date.now() < deadline) {
      throwIfAborted(signal);
      const remaining = Math.max(1, deadline - Date.now());

      // First try the documented wait endpoint as an efficient blocking mechanism.
      if (!sawWait404) {
        try {
          await this._request('POST', `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`, {
            body: {},
            timeoutMs: Math.min(remaining, 15000),
            signal,
          });
          // Wait returned: session is idle. Confirm we have a response if we know the prompt id.
          if (!afterMessageId) return;
          const context = await this.getContext(sessionId, { signal });
          if (hasAssistantReply(context, { afterMessageId })) return;
          // If no assistant reply yet (race), fall through to polling.
        } catch (err) {
          if (err instanceof OpenCodeError && (err.code === 'OPENCODE_NOT_FOUND' || err.status === 404)) {
            // Transient race observed in practice; fall back to polling.
            sawWait404 = true;
            lastErr = err;
          } else if (err instanceof OpenCodeError && err.code === 'MODEL_TIMEOUT') {
            // wait call timed out; check whether we're actually done.
            lastErr = err;
          } else {
            throw err;
          }
        }
      }

      // Polling fallback / confirmation.
      try {
        const context = await this.getContext(sessionId, { signal, timeoutMs: Math.min(remaining, 10000) });
        if (hasAssistantReply(context, { afterMessageId })) {
          return;
        }
        // Also detect assistant error early.
        const errMsg = extractAssistantError(context, { afterMessageId });
        if (errMsg) return; // let caller surface it
      } catch (err) {
        if (err instanceof OpenCodeError && err.code === 'MODEL_TIMEOUT') {
          lastErr = err;
        } else {
          throw err;
        }
      }

      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())), signal);
    }

    throw new OpenCodeError('The AI response timed out.', {
      code: 'MODEL_TIMEOUT',
      status: 504,
      cause: lastErr,
    });
  }

  async getContext(sessionId, { signal, timeoutMs } = {}) {
    const data = await this._request('GET', `/api/session/${encodeURIComponent(sessionId)}/context`, { signal, timeoutMs });
    return Array.isArray(data?.data) ? data.data : [];
  }

  async sendMessage({ sessionId = null, message, signal } = {}) {
    const text = String(message ?? '');
    let session = null;
    let created = false;

    if (sessionId) {
      try {
        session = await this.getSession(sessionId);
      } catch (err) {
        if (err instanceof OpenCodeError && err.code === 'OPENCODE_NOT_FOUND') {
          throw new OpenCodeError('The specified session was not found.', {
            code: 'SESSION_NOT_FOUND',
            status: 404,
          });
        }
        throw err;
      }
      if (!session) {
        throw new OpenCodeError('The specified session was not found.', {
          code: 'SESSION_NOT_FOUND',
          status: 404,
        });
      }
    } else {
      session = await this.createSession({ title: 'API Gateway session' });
      created = true;
    }

    const promptResult = await this.prompt(session.id, text, { signal });
    const promptId = promptResult?.id || null;

    await this.waitForIdle(session.id, { signal, timeoutMs: this.timeoutMs, afterMessageId: promptId });

    const context = await this.getContext(session.id, { signal });
    const responseText = extractAssistantReply(context, { afterMessageId: promptId });

    if (responseText === null) {
      // Check for an assistant error to surface a clear message.
      const errMsg = extractAssistantError(context, { afterMessageId: promptId });
      if (errMsg) {
        throw new OpenCodeError(errMsg, {
          code: 'MODEL_ERROR',
          status: 502,
        });
      }
      throw new OpenCodeError('The model returned an empty response.', {
        code: 'EMPTY_RESPONSE',
        status: 502,
      });
    }

    return {
      sessionId: session.id,
      response: responseText,
      created,
    };
  }
}

export function hasAssistantReply(messages, { afterMessageId = null } = {}) {
  if (!Array.isArray(messages)) return false;
  let startIndex = 0;
  if (afterMessageId) {
    const idx = messages.findIndex((m) => m && m.id === afterMessageId);
    if (idx >= 0) startIndex = idx + 1;
  }
  // Look at the last assistant message after the prompt.
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const m = messages[i];
    if (!m || m.type !== 'assistant') continue;
    const parts = Array.isArray(m.content) ? m.content : [];
    const hasText = parts.some((p) => p && p.type === 'text' && typeof p.text === 'string' && p.text.length > 0);
    if (hasText) return true;
    if (m.error || m.finish === 'error') return true;
    // Finished but no text.
    if (m.finish && m.finish !== 'tool-calls' && m.finish !== 'unknown') return true;
    // If it's the latest assistant but not finished yet, keep waiting.
    return false;
  }
  return false;
}

export function extractAssistantReply(messages, { afterMessageId = null } = {}) {
  if (!Array.isArray(messages)) return null;

  let startIndex = 0;
  if (afterMessageId) {
    const idx = messages.findIndex((m) => m && m.id === afterMessageId);
    if (idx >= 0) startIndex = idx + 1;
  }

  // Find the last assistant message after the prompt. If none found after the marker,
  // fall back to the last assistant message overall.
  let target = null;
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const m = messages[i];
    if (m && m.type === 'assistant') {
      target = m;
      break;
    }
  }
  if (!target && afterMessageId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && m.type === 'assistant') {
        target = m;
        break;
      }
    }
  }
  if (!target) return null;

  // If the assistant finished with an error and no text, signal error via null.
  const parts = Array.isArray(target.content) ? target.content : [];
  const textParts = parts
    .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text);

  if (textParts.length === 0) {
    return null;
  }

  const joined = textParts.join('');
  return joined;
}

export function extractAssistantError(messages, { afterMessageId = null } = {}) {
  if (!Array.isArray(messages)) return null;
  let startIndex = 0;
  if (afterMessageId) {
    const idx = messages.findIndex((m) => m && m.id === afterMessageId);
    if (idx >= 0) startIndex = idx + 1;
  }
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const m = messages[i];
    if (m && m.type === 'assistant') {
      if (m.error) {
        return formatStructuredError(m.error);
      }
      if (m.finish === 'error') {
        return 'The model encountered an error while generating a response.';
      }
      return null;
    }
  }
  return null;
}

function formatStructuredError(err) {
  if (!err || typeof err !== 'object') return 'The model encountered an error.';
  const tag = err._tag || err.name;
  const msg = err.message;
  if (typeof msg === 'string' && msg.trim()) {
    // Keep it safe/concise; do not leak internal stacks.
    return `Model error: ${msg.slice(0, 500)}`;
  }
  if (tag === 'ProviderModelNotFoundError') {
    return 'The configured model was not found. Ensure the OpenCode model configuration is available.';
  }
  if (tag === 'ProviderAuthError') {
    return 'The configured model provider authentication failed.';
  }
  if (tag === 'ModelAccessDeniedError') {
    return 'Access to the configured model was denied.';
  }
  if (tag === 'RateLimitError') {
    return 'The model provider rate-limited the request. Please try again later.';
  }
  return tag ? `Model error (${tag}).` : 'The model encountered an error.';
}

function extractErrorMessage(data) {
  if (!data) return null;
  if (typeof data === 'string') return data.slice(0, 500);
  if (typeof data === 'object') {
    if (typeof data.message === 'string') return data.message;
    if (typeof data.error === 'string') return data.error;
    if (data.error && typeof data.error.message === 'string') return data.error.message;
  }
  return null;
}

function safeDetails(obj) {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return null;
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createOpenCodeClient(opts = {}) {
  return new OpenCodeClient(opts);
}

export default OpenCodeClient;
