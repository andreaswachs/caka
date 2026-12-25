# cloud-agents (caka) — kagent frontend + BFF

## Architecture

```
Browser ── SSE/REST ── Bun BFF (this repo) ── gRPC-Web ── kagent-controller:8083
   │                        │
   │                        └── NATS JetStream (event queue: turn fan-out, reconnect safety)
   └── static React app (served by same BFF, same origin)
```

- **BFF owns auth**: OIDC (Dex) or static dev API key. Browser gets httpOnly session cookie.
- **BFF is the only kagent client**: talks gRPC-Web (plain fetch, HTTP/1.1 — verified working, incl. server-streaming) to the controller, using `x-user-id: <oidc email>` so sessions are per-user scoped.
- **NATS JetStream**: turn events published per session subject `chat.session.<id>`; browser SSE subscribes via BFF; JetStream persists so a dropped browser connection replays from last ack. Simple single-app setup with user/pass auth (creds in env/secrets).
- Chat flow: browser POST /api/chat/sessions/:id/messages → BFF calls A2A SendStreamingMessage → publishes frames to NATS → SSE forwards. Reconnect: SSE replays missed events from JetStream by last-received event id.

## Repo layout
```
src/server/          # BFF (Bun)
  index.ts           # Bun.serve: static + /api/* + /auth/*
  auth.ts            # OIDC (Dex) + dev API key modes
  kagent.ts          # gRPC-Web client to kagent controller (vendored protos)
  nats.ts            # JetStream wrapper: streams, consumers, publish/subscribe
  sessions.ts        # REST: agents/sessions/chat orchestration
src/generated/       # vendored protobuf-es files from kagent v1.0.1
src/                 # React frontend (App, chat UI)
deploy/
  docker-compose.yml # local full stack (app + nats) against port-forwarded controller
  Dockerfile
homelab/             # manifests to copy into ../homelab (release dir)
```

## Frontend design plan (premium, clean, developer-focused)

Visual direction: "control room, not terminal". Deep ink-blue/charcoal canvas, warm paper-white text,
one copper accent. Not hackerman-green-on-black; not SaaS-card grey. Font pairing:
- Display/UI: **Sora** (geometric, technical but warm)
- Mono: **IBM Plex Mono** (chat metadata, ids, code) 
- Body: Sora for UI chrome; chat prose uses system serif? No — keep Sora for legibility, mono for code.

Palette:
- `--bg0 #101418` ink, `--bg1 #171C22` raised, `--bg2 #1F262E` surface
- `--text #E8E6E1` paper, `--text-dim #9BA3AD`
- `--accent #D98E4A` copper (one accent, used for user turns + primary buttons)
- `--agent #7FA8C9` steel blue (agent turns + status)
- borders: hairline `#2A323B`

Layout: 3-pane workspace —
```
┌──────────────────────────────────────────────────────┐
│ ◉ caka   [agents ▾]                    ◔ andreas  ⏻  │  56px top bar
├──────────────┬───────────────────────────────────────┤
│ Conversations│  Agent: mini-greeter-agent            │
│              │ ┌───────────────────────────────────┐ │
│ + New chat   │ │                                   │ │
│ ● Session A  │ │         chat transcript            │ │
│ ○ Session B  │ │   (user right/copper, agent left)   │ │
│              │ │                                   │ │
│              │ └───────────────────────────────────┘ │
│              │ ┌───────────────────────────────────┐ │
│ ─────────    │ │ message composer        [send ⏎]   │ │
│ System: kagent 1.0.1 · controller online           │  status strip
└──────────────┴───────────────────────────────────────┘
```

Left rail 280px (collapsible), main pane flex. Sessions grouped by date. Session rows show agent
name + last activity + state dot (● ready ◐ working ○ suspended ✕ failed). Chat: streaming text
with typing indicator (agent "thinking" state), per-message token usage chips (from
kagent.dev/a2a/usage), timeline ordering. Empty states invite action. Errors are direct, not
apologetic.
