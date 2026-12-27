# OpenCode API Gateway

A small Node.js (Express) HTTP API that forwards messages to an already-installed OpenCode instance and returns the model's actual response.

It is designed to run alongside an existing OpenCode installation (v2.x) and expose a simple API for external users/applications. The gateway **does not** install or modify OpenCode and **does not** call model providers directly.

## What this was verified against

- Installed OpenCode CLI: `opencode v2.5.0` (`opencode --version`)
- Local OpenCode service: `opencode service status` (v2 service, HTTP API)
- API surface inspected from the running service OpenAPI document: `GET /openapi.json` (authenticated)
- Integration tested end-to-end against the local OpenCode service using the configured `opencode/iceman-free` model (see "Testing / Verification" below)

> If your OpenCode version differs, inspect its OpenAPI (`/openapi.json`) and adjust only if needed. This gateway uses the v2 session API (`/api/session`, `/api/session/{id}/prompt`, `/api/experimental/session/{id}/wait`, `/api/session/{id}/context`).

## Architecture

```
External User / Application
          |
          v
    Public HTTP API (this gateway)
          |
          v
    Node.js + Express
          |
          v
    OpenCode HTTP API (existing local install)
          |
          v
    Installed OpenCode CLI/service
          |
          v
    Configured model (Iceman Free in your OpenCode setup)
          |
          v
    Generated AI response
          |
          v
    JSON response to client
```

## Prerequisites

- Linux host with OpenCode already installed and configured
- Node.js 20+ (Node 22 LTS recommended) for local (non-Docker) runs
- Docker + Docker Compose plugin for containerized runs
- An OpenCode server/service reachable from the gateway

## OpenCode connectivity (important)

The gateway talks to OpenCode over HTTP. You have two common options:

### Option A: Use the existing OpenCode background service (recommended)
Check the service:

```bash
opencode service status
```

It prints a local URL like `http://127.0.0.1:49374`. The service uses HTTP basic auth; the password is stored in:

```bash
cat ~/.config/opencode/service.json
```

(Keep this secret. Do not expose it via the gateway.)

Use these values for the gateway:

- `OPENCODE_URL=http://127.0.0.1:49374` (or your actual service URL)
- `OPENCODE_USERNAME=opencode`
- `OPENCODE_PASSWORD=<password from service.json>`

### Option B: Run an OpenCode server explicitly

```bash
opencode serve --hostname 127.0.0.1 --port 4096
```

Then point `OPENCODE_URL` to that address. If you enable server auth/password in your OpenCode setup, configure the same credentials in the gateway.

### Docker networking note
If the OpenCode service listens only on `127.0.0.1` (common for the local service), a Docker container in bridge mode cannot reach it via `localhost` (localhost inside the container is the container). This repo's `docker-compose.yml` defaults to **`network_mode: host`** on Linux so the container can reach `127.0.0.1:<opencode-port>` on the host.

If you prefer bridge networking:
1. Comment out `network_mode: host` in `docker-compose.yml` and enable the `ports` + `extra_hosts` section.
2. Make sure OpenCode listens on an address reachable from the container (not only loopback), or use an SSH/tunnel/proxy.
3. Set `OPENCODE_URL=http://host.docker.internal:<port>`.

## Configuration

Copy the example env file and edit it:

```bash
cp .env.example .env
```

Required/important variables:

| Variable | Description | Default |
|---|---|---|
| `PORT` | Gateway listen port | `3000` |
| `HOST` | Gateway bind address | `0.0.0.0` |
| `API_KEY` | API key required from clients (unless disabled) | *(empty)* |
| `REQUIRE_API_KEY` | Require API key auth | `true` |
| `OPENCODE_URL` | Base URL of the OpenCode server/service | `http://127.0.0.1:4096` |
| `OPENCODE_USERNAME` | Basic auth username for OpenCode server | `opencode` |
| `OPENCODE_PASSWORD` | Basic auth password for OpenCode server | *(empty)* |
| `OPENCODE_DIRECTORY` | Optional directory/location for new OpenCode sessions | *(empty)* |
| `REQUEST_TIMEOUT_MS` | Overall request/wait timeout | `120000` |
| `MAX_MESSAGE_LENGTH` | Max message length (chars) | `32000` |
| `BODY_LIMIT` | JSON body size limit | `64kb` |
| `RATE_LIMIT_WINDOW_MS` | Rate limit window | `60000` |
| `RATE_LIMIT_MAX` | Max requests per IP per window | `60` |
| `CORS_ORIGINS` | Comma-separated allowed origins, or `*` | `*` |
| `SESSION_STORE_PATH` | Local session map persistence file | `/app/data/sessions.json` |
| `TRUST_PROXY` | Trust `X-Forwarded-For` when behind proxy | `false` |

**Security note:** set a strong `API_KEY` before exposing the service. Do not commit `.env`.

## Run locally (without Docker)

```bash
npm install
cp .env.example .env
# edit .env (set API_KEY, OPENCODE_URL, OPENCODE_PASSWORD)
npm start
```

The server listens on `http://0.0.0.0:3000` by default.

## Run with Docker

Build and start:

```bash
cp .env.example .env
# edit .env (set API_KEY, OPENCODE_URL, OPENCODE_PASSWORD)
docker compose up -d --build
```

View logs:

```bash
docker compose logs -f
```

Stop:

```bash
docker compose down
```

Stop and remove the persisted session mapping volume:

```bash
docker compose down -v
```

## API authentication

All endpoints except `GET /health` require an API key when `REQUIRE_API_KEY=true`.

Send the key using either:

- `X-API-Key: <your-key>` (recommended)
- `Authorization: Bearer <your-key>`

`GET` also accepts `?api_key=` for convenience, but prefer headers in production (query strings may be logged by proxies/browsers).

## API endpoints

### GET /health
Returns gateway health and OpenCode connectivity. No API key required.

```bash
curl -s http://localhost:3000/health
```

Example response:

```json
{
  "success": true,
  "status": "ok",
  "opencode": { "ok": true, "version": "2.5.0" },
  "timestamp": "2026-01-01T00:00:00.000Z"
}
```

### GET /?message=...
Convenience endpoint for simple integrations.

```bash
curl -sG "http://localhost:3000/" \
  -H "X-API-Key: $API_KEY" \
  --data-urlencode "message=Hello, who are you?"
```

Example response:

```json
{
  "success": true,
  "sessionId": "ses_...",
  "response": "Hello! How can I help you?"
}
```

### POST /api/chat
Recommended for production.

```bash
curl -s http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{"message":"Explain how C compilers work"}'
```

Response:

```json
{
  "success": true,
  "sessionId": "ses_...",
  "response": "A C compiler..."
}
```

## Session management

- Omit `sessionId` to start a new conversation (a new OpenCode session is created).
- Include `sessionId` to continue an existing conversation.
- The gateway returns `sessionId` in every successful chat response.
- Session IDs are persisted to `SESSION_STORE_PATH` (mounted as a Docker volume) so the gateway can recognize them after restarts.
- Concurrent requests to the same `sessionId` are serialized by the gateway to avoid corrupting the conversation.

Example (continue a session):

```bash
# First message (creates a session)
curl -s http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{"message":"What is C?"}'

# Follow-up (replace SESSION_ID)
curl -s http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{"message":"How does its compiler work?","sessionId":"SESSION_ID"}'
```

If a session ID is unknown/expired, the API returns `404` with `SESSION_NOT_FOUND`.

## Error format

Errors return a consistent JSON shape:

```json
{
  "success": false,
  "error": {
    "code": "INVALID_MESSAGE",
    "message": "A \"message\" is required."
  }
}
```

Common codes: `INVALID_MESSAGE`, `INVALID_SESSION_ID`, `UNAUTHORIZED`, `RATE_LIMITED`, `SESSION_NOT_FOUND`, `OPENCODE_UNAVAILABLE`, `OPENCODE_AUTH_ERROR`, `MODEL_TIMEOUT`, `MODEL_ERROR`, `EMPTY_RESPONSE`.

## How it works (OpenCode integration)

The gateway uses the OpenCode v2 HTTP API (verified against v2.5.0):

1. `POST /api/session` – create a session (uses OpenCode's configured/default model; no model override)
2. `POST /api/session/{sessionID}/prompt` – send the user message (`{ "text": "..." }`)
3. `POST /api/experimental/session/{sessionID}/wait` – wait until the session is idle (with polling fallback)
4. `GET /api/session/{sessionID}/context` – read session messages and extract the latest assistant text parts

Only assistant `text` parts are returned to clients (reasoning/tool metadata is not returned).

## Testing / Verification

### Automated tests (no real OpenCode required)

The test suite uses Node's built-in test runner and a mock OpenCode HTTP server:

```bash
npm test
```

### Manual end-to-end test (real OpenCode + real model)

1. Make sure OpenCode is running (`opencode service status` or `opencode serve ...`).
2. Set `.env` with the real `OPENCODE_URL`/credentials and an `API_KEY`.
3. Start the gateway (`npm start` or `docker compose up -d --build`).
4. Send a real request:

```bash
curl -s http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{"message":"Reply with the word PONG only."}'
```

You should get a JSON response whose `response` contains the model's actual answer.

## Troubleshooting

- **`OPENCODE_UNAVAILABLE` / connection refused**: check `OPENCODE_URL`. From Docker, `localhost` is the container. On Linux with a loopback-bound OpenCode service, use `network_mode: host` (default) and `OPENCODE_URL=http://127.0.0.1:<port>`.
- **`OPENCODE_AUTH_ERROR`**: verify `OPENCODE_USERNAME`/`OPENCODE_PASSWORD` match the OpenCode server (for the local service, see `~/.config/opencode/service.json`).
- **`MODEL_TIMEOUT`**: increase `REQUEST_TIMEOUT_MS`; also confirm the configured model is available (`opencode models`) and OpenCode can reach its provider.
- **`MODEL_ERROR`**: the model/provider returned an error (e.g. model unavailable). The gateway surfaces the error; fix the OpenCode/model configuration.
- **401 from gateway**: missing/invalid `X-API-Key`.
- **Docker healthcheck failing**: check `docker compose logs -f` and confirm `OPENCODE_URL` is reachable from inside the container.

## Security notes

- Keep the OpenCode server private; expose only this gateway.
- Use a strong `API_KEY` and HTTPS (terminate TLS at a reverse proxy/load balancer).
- Prefer `POST /api/chat` over GET for sensitive prompts.
- The gateway does not log message contents or secrets.
