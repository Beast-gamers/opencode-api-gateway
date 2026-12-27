const toInt = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const toBool = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).toLowerCase().trim();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
};

const parseList = (value, fallback = []) => {
  if (!value || !String(value).trim()) return fallback;
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
};

const config = {
  port: toInt(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  apiKey: process.env.API_KEY || '',
  requireApiKey: toBool(process.env.REQUIRE_API_KEY, true),

  opencode: {
    url: (process.env.OPENCODE_URL || 'http://127.0.0.1:4096').replace(/\/+$/, ''),
    username: process.env.OPENCODE_USERNAME || 'opencode',
    password: process.env.OPENCODE_PASSWORD || '',
    directory: process.env.OPENCODE_DIRECTORY || '',
    // optional: pin a model/provider; by default we use OpenCode's configured/default model
    model: process.env.OPENCODE_MODEL || '',
  },

  requestTimeoutMs: toInt(process.env.REQUEST_TIMEOUT_MS, 120000),
  maxMessageLength: toInt(process.env.MAX_MESSAGE_LENGTH, 32000),
  bodyLimit: process.env.BODY_LIMIT || '64kb',

  rateLimit: {
    windowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    max: toInt(process.env.RATE_LIMIT_MAX, 60),
  },

  corsOrigins: parseList(process.env.CORS_ORIGINS, ['*']),
  sessionStorePath: process.env.SESSION_STORE_PATH || '/app/data/sessions.json',
  logLevel: process.env.LOG_LEVEL || 'info',
  trustProxy: toBool(process.env.TRUST_PROXY, false),
};

export default config;
