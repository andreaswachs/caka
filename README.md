# caka — Cloud Agents

A chat frontend for [kagent](https://kagent.dev): create sessions with agents,
hold streaming conversations, and watch turns complete — a clean control-room
interface for the agent platform, not a terminal cosplay.

```
Browser ── REST/SSE ── BFF (Bun) ── gRPC-Web ── kagent-controller:8083
                          │
                          └── NATS JetStream (durable per-connection event queue)
```

## What it does

- **Agents & sessions** — list agents, create/rename/delete sessions, per-user
  session scoping (kagent sessions are scoped to their creator via `x-user-id`).
- **Streaming chat** — A2A `SendMessage` + `SubscribeToTask`/`GetTask` polling,
  token-level deltas for streaming agents, cancel mid-turn, token-usage chips.
- **Durable event queue** — turn events are published to NATS JetStream per
  session; an SSE reconnect with `Last-Event-ID` replays what arrived while
  the tab was away. A browser reload mid-turn does not lose the turn.
- **Auth** — OIDC (authorization-code flow against Dex) in the cluster, or a
  static dev API key for local development and scripted validation.

## Run locally (against the homelab kagent)

Prerequisite: a port-forward to the controller:

```sh
kubectl port-forward -n kagent svc/kagent-controller 18083:8083
```

Then:

```sh
docker compose up --build
open http://localhost:8090   # dev key: caka-local-dev-01
```

The compose stack runs a single-node NATS JetStream with per-user
authentication (app user + admin user; see `deploy/nats/nats.conf`) alongside
the app. Set `CAKA_DEV_API_KEY`, `CAKA_DEV_USER`, `CAKA_PORT` in `.env` or the
environment to override the defaults.

Bare-metal dev with hot reload:

```sh
bun install
bun dev     # :8090, HMR, expects NATS on localhost:4222 (or start only the nats service)
```

## Configuration

| Env | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP listen port |
| `KAGENT_API_URL` | `http://kagent-controller.kagent.svc:8083` | kagent controller gRPC endpoint |
| `NATS_URL` | `nats://127.0.0.1:4222` | NATS server (credentials in URL or separate fields) |
| `NATS_USER` / `NATS_PASSWORD` | — | NATS credentials |
| `AUTH_MODE` | `dev` | `oidc` or `dev` |
| `OIDC_ISSUER` | — | (oidc) issuer base URL, e.g. `https://dex.wachs.software` |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | — | (oidc) client credentials |
| `OIDC_REDIRECT_URI` | — | (oidc) `https://<host>/auth/callback` |
| `CAKA_COOKIE_SECRET` | — | (oidc) session cookie signing secret |
| `CAKA_DEV_API_KEY` | — | (dev) the static key clients present |
| `CAKA_DEV_USER` | `dev@local` | (dev) identity used for kagent calls |
| `CAKA_CORS_ORIGIN` | — | allow a different origin (dev servers) |

Bun loads `.env` automatically.

## API surface

| Route | What |
|---|---|
| `GET /api/me`, `GET /api/version` | identity, controller version |
| `GET /api/agents` | agents the controller knows |
| `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:id` | session CRUD |
| `GET /api/sessions/:id/history` | full transcript (tasks → entries) |
| `POST /api/sessions/:id/messages` | start a turn (202 + taskId) |
| `GET /api/sessions/:id/stream` | SSE: `turn_start`/`status`/`delta`/`turn_end`/`error`, `Last-Event-ID` replay |
| `POST /api/sessions/:id/tasks/:taskId/cancel` | cancel a running turn |
| `GET /auth/login`, `/auth/callback`, `/auth/logout` | OIDC flow endpoints |

## Architecture notes

- The BFF is the only kagent client. The browser never speaks gRPC; it gets
  JSON and SSE on the same origin as the app.
- gRPC-Web runs over plain HTTP/1.1 `fetch` (verified against the live
  controller, including incremental server-streaming reads). The A2A service
  requires the `a2a-version: 1.0` metadata on every call.
- Chat events flow through NATS JetStream (`chat.session.<id>`, interest
  retention, 24h max age): the turn pump publishes while the SSE connection
  subscribes; each browser tab owns a durable consumer, so replay positions
  survive reconnects.
- The vendored protobuf-es files under `src/generated/` come from kagent
  v1.0.1 (`ui/src/generated/`); regenerate when the controller version bumps.

## Deployment

The homelab release lives in `../homelab/platform/kubernetes/releases/cloud-agents/`
(namespace `cloud-agents`, public at `agents.wachs.software` behind envoy +
Dex OIDC). The image is built by this repo's CI → `ghcr.io/andreaswachs/caka`.

See `docs/PLAN.md` for the original design brief and layout rationale.
