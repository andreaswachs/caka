/**
 * REST + SSE API routes for the chat frontend.
 *
 * All routes are under /api. The BFF is the only kagent client; requests
 * carry the session cookie (oidc) or dev key, and every kagent call is made
 * with the caller's identity as x-user-id, so kagent sessions stay scoped
 * to their creator.
 *
 * Chat turn flow:
 *   POST /api/chat/sessions/:id/messages
 *     → kagent SendMessage (returnImmediately) or SendStreamingMessage
 *     → BFF consumes the A2A event stream, publishes ChatEvents to NATS
 *   GET /api/chat/sessions/:id/stream (SSE, Last-Event-ID aware)
 *     → durable JetStream consumer replaying + following
 *
 * The publish-side of a turn runs in the background task started by the
 * POST; the SSE side is what the browser listens on. This separation means
 * a browser reload mid-turn doesn't cancel the turn — the stream continues
 * into NATS and the reattached SSE replays what it missed.
 */

import { KagentApi, GrpcError, GRPC_STATUS, type Session, type Task } from "./kagent/api";
import { activeTurns, type TurnTracker } from "./turns";
import { EventBus, type ChatEvent, type Usage } from "./nats";
import type { Auth, AuthSession } from "./auth";
import type { Artifact, Part, Message as A2AMessage } from "@/generated/a2a_pb";
import { timestampDate } from "./time";

export type ServerDeps = {
  api: (user: string) => KagentApi;
  bus: EventBus;
  auth: Auth;
  turns: TurnTracker;
};

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const jsonHeaders = { "content-type": "application/json" };

function errBody(e: unknown) {
  if (e instanceof GrpcError) {
    return { error: e.message, code: e.code };
  }
  if (e instanceof HttpError) {
    return { error: e.message, code: e.status };
  }
  console.error("[api] unhandled:", e);
  return { error: "internal error", code: 500 };
}

// ── serialization helpers ─────────────────────────────────────────────

function sessionJson(s: Session) {
  const agent = s.agent?.ref;
  return {
    id: s.id,
    name: s.name || "",
    creator: s.creator,
    state: s.state,
    operation: s.operation,
    contextId: s.contextId,
    createdAt: timestampDate(s.createdAt).toISOString(),
    updatedAt: timestampDate(s.updatedAt).toISOString(),
    agent: agent ? { namespace: agent.namespace, name: agent.name } : null,
    failure: s.failure ? { reason: s.failure.reason, message: s.failure.message } : null,
  };
}

function taskJson(t: Task) {
  return {
    id: t.id,
    contextId: t.contextId,
    state: t.status?.state,
    statusMessage: messageJson(t.status?.message),
    timestamp: timestampDate(t.status?.timestamp).toISOString(),
    artifacts: (t.artifacts ?? []).map(artifactJson),
    history: (t.history ?? []).map(messageJson),
    metadata: t.metadata ?? {},
  };
}

function artifactJson(a: Artifact) {
  return {
    id: a.artifactId,
    name: a.name ?? "",
    parts: (a.parts ?? []).map(partJson),
    metadata: a.metadata ?? {},
  };
}

function partJson(p: Part) {
  const c = p.content;
  switch (c?.case) {
    case "text":
      return { kind: "text", text: c.value };
    case "data":
      return { kind: "data", data: c.value };
    case "raw":
      return { kind: "raw", mediaType: p.mediaType ?? "", filename: p.filename ?? "" };
    case "url":
      return { kind: "url", url: c.value, mediaType: p.mediaType ?? "" };
    default:
      return { kind: "empty" };
  }
}

function messageJson(m: A2AMessage | undefined) {
  if (!m) return null;
  return {
    id: m.messageId,
    role: m.role,
    parts: (m.parts ?? []).map(partJson),
    metadata: m.metadata ?? {},
  };
}

/** Extract display text from a task's artifacts (the agent's reply). */
function artifactText(a: Artifact): string {
  let out = "";
  for (const p of a.parts ?? []) {
    if (p.content?.case === "text") out += p.content.value;
  }
  return out;
}

function taskUsage(t: Task): Usage | undefined {
  const usage = (t.metadata as Record<string, any>)?.["https://kagent.dev/extensions/usage/v1"];
  if (!usage) return undefined;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens: usage.reasoningTokens,
    cachedInputTokens: usage.cachedInputTokens,
  };
}

function taskStateName(state: unknown): string {
  const names = ["unknown", "submitted", "working", "completed", "failed", "canceled", "input_required", "rejected", "auth_required"];
  if (typeof state === "number" && state >= 0 && state < names.length) return names[state]!;
  return "unknown";
}

// ── route handlers ────────────────────────────────────────────────────

type Route = {
  method: string;
  pattern: RegExp;
  handler: (req: Request, params: Record<string, string>, session: AuthSession, deps: ServerDeps, url: URL) => Promise<Response>;
};

function route(method: string, path: string, handler: Route["handler"]): Route {
  const pattern = new RegExp(
    "^" +
      path
        .split("/")
        .map(seg => (seg.startsWith(":") ? `(?<${seg.slice(1)}>[^/]+)` : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        .join("/") +
      "$",
  );
  return { method, pattern, handler };
}

export function apiRoutes(deps: ServerDeps): Route[] {
  // ── system ──────────────────────────────────────────────────────

  const version = route("GET", "/api/version", async (_req, _p, _s, d) => {
    const v = await d.api(_s.user).getVersion();
    return Response.json({ kagentVersion: v.version, kagentCommit: v.commit });
  });

  const me = route("GET", "/api/me", async (_req, _p, s) => {
    return Response.json({ user: s.user, name: s.name });
  });

  // ── agents ──────────────────────────────────────────────────────

  const listAgents = route("GET", "/api/agents", async (_req, _p, s, d) => {
    const api = d.api(s.user);
    const agents = await api.listAgents();
    return Response.json({
      agents: agents.map(a => {
        const info = api.agentInfo(a);
        return { ...info, ref: { namespace: info.namespace, name: info.name } };
      }),
    });
  });

  // ── sessions ────────────────────────────────────────────────────

  const listSessions = route("GET", "/api/sessions", async (req, _p, s, d, url) => {
    const all = url.searchParams.get("all") === "1";
    const sessions = await d.api(s.user).listSessions(all);
    return Response.json({ sessions: sessions.map(sessionJson) });
  });

  const createSession = route("POST", "/api/sessions", async (req, _p, s, d) => {
    const body = (await req.json().catch(() => ({}))) as { name?: string; agentNamespace?: string; agentName?: string };
    if (!body.agentNamespace || !body.agentName) {
      throw new HttpError(400, "agentNamespace and agentName are required");
    }
    const session = await d.api(s.user).createSession(body.name ?? "", {
      namespace: body.agentNamespace,
      name: body.agentName,
    }, crypto.randomUUID());
    return Response.json({ session: sessionJson(session) }, { status: 201 });
  });

  const getSession = route("GET", "/api/sessions/:id", async (_req, p, s, d) => {
    const session = await d.api(s.user).getSession(p.id!);
    return Response.json({ session: sessionJson(session) });
  });

  const deleteSession = route("DELETE", "/api/sessions/:id", async (_req, p, s, d) => {
    await d.api(s.user).deleteSession(p.id!);
    return new Response(null, { status: 204 });
  });

  const renameSession = route("PATCH", "/api/sessions/:id", async (req, p, s, d) => {
    const body = (await req.json().catch(() => ({}))) as { name?: string };
    if (!body.name) throw new HttpError(400, "name is required");
    const session = await d.api(s.user).renameSession(p.id!, body.name);
    return Response.json({ session: sessionJson(session) });
  });

  // ── chat history ────────────────────────────────────────────────

  const history = route("GET", "/api/sessions/:id/history", async (_req, p, s, d) => {
    const api = d.api(s.user);
    const session = await api.getSession(p.id!);
    const tasks = await api.listTasks(session);
    // Build a flat, ordered transcript from tasks: user history messages and
    // agent artifacts interleaved by the tasks' timeline.
    type Entry = {
      kind: "user" | "agent";
      text: string;
      taskId: string;
      ts?: string;
      usage?: Usage;
      state?: string;
    };
    const entries: Entry[] = [];
    // Only terminal tasks appear in history — an in-flight turn is rendered
    // live from its event stream (turn_start carries the user text, deltas
    // the streaming reply); including it here would double-render both.
    const terminal = new Set(["completed", "failed", "canceled", "rejected", "auth_required", "input_required"]);
    for (const t of tasks) {
      const state = taskStateName(t.status?.state);
      if (!terminal.has(state)) continue;
      for (const m of t.history ?? []) {
        if (m.role === 1 /* ROLE_USER */) {
          entries.push({ kind: "user", text: partsText(m), taskId: t.id, ts: timelineTs(m), state });
        }
      }
      // Final artifact text = agent reply (skip empty)
      const reply = (t.artifacts ?? []).map(artifactText).join("\n").trim();
      if (reply) {
        entries.push({ kind: "agent", text: reply, taskId: t.id, ts: timestampDate(t.status?.timestamp).toISOString(), usage: taskUsage(t), state });
      }
    }
    return Response.json({ entries });
  });

  // ── chat turns ──────────────────────────────────────────────────

  const sendMessage = route("POST", "/api/sessions/:id/messages", async (req, p, s, d) => {
    const body = (await req.json().catch(() => ({}))) as { text?: string };
    const text = (body.text ?? "").trim();
    if (!text) throw new HttpError(400, "text is required");

    const api = d.api(s.user);
    // Verify the session exists and belongs to this user before accepting.
    const session = await api.getSession(p.id!);
    const sessionId = session.id;

    // Accept the turn instantly with a BFF turn id. Waking the session
    // actor (SendMessage to a suspended kagent session) takes seconds —
    // blocking the POST on it reads as dead UI, so the kagent call runs
    // in the background and its outcome (or failure) arrives as events
    // on the SSE stream the client is already subscribed to.
    const turnId = crypto.randomUUID();
    d.turns.register(turnId, sessionId);
    void acceptTurn(d, api, session, turnId, text);

    return Response.json({ turnId, state: "submitted" }, { status: 202 });
  });

  // ── SSE ──────────────────────────────────────────────────────────

  const streamEvents = route("GET", "/api/sessions/:id/stream", async (req, p, s, d, url) => {
    const sessionId = p.id!;
    const api = d.api(s.user);
    // Validate session exists & belongs to user.
    const session = await api.getSession(sessionId);

    const lastEventId = req.headers.get("last-event-id") ?? url.searchParams.get("lastEventId");
    const fromSeq = lastEventId ? Number(lastEventId) + 1 : 1;

    // Client key distinguishes browser tabs; sent by the client or generated.
    const clientKey = url.searchParams.get("client") ?? crypto.randomUUID().slice(0, 12);

    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let stopper: Awaited<ReturnType<EventBus["subscribe"]>> | undefined;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const enc = new TextEncoder();
        const send = (event: string, data: unknown, id?: string) => {
          const payload =
            (id ? `id: ${id}\n` : "") + `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
          controller.enqueue(enc.encode(payload));
        };
        send("open", { sessionId, fromSeq });
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(enc.encode(": ping\n\n"));
          } catch {
            /* closing */
          }
        }, 15_000);

        // Re-adopt orphaned turns: if the BFF pod was replaced (or a pump
        // crashed) while a turn ran, no one republishes its remaining
        // events — the user's SSE reconnects and goes silent until they
        // switch sessions. The durable TURNS registry (NATS, 24h TTL) holds
        // the session's current turn pointer across pod restarts; read it,
        // check whether the kagent task is still live, and re-attach a pump.
        {
          const [reg] = await d.bus.recentTurns(sessionId).catch(() => []);
          if (reg && !activeTurns.active(sessionId).some(a => a.turnId === reg.turnId)) {
            const task = await api.getTask(session, reg.taskId, -1).catch(() => null);
            const state = task ? taskStateName(task.status?.state) : "";
            if (task && ["submitted", "working", "unknown"].includes(state)) {
              activeTurns.start({
                turnId: reg.turnId,
                sessionId,
                userText: reg.userText,
                text: "",
                state,
                session,
                startedAt: Date.now(),
              });
              void pumpTurn(d.bus, api, session, reg.turnId, reg.taskId).catch(() => {});
            }
          }
        }

        // Re-emit in-flight turns first: a reconnecting tab (refresh,
        // sleep/wake) has a brand-new consumer, and under interest retention
        // the events published while it was gone are already dropped. The
        // registry holds the turn's current state — user text, streamed text
        // so far — so the transcript rebuilds instantly and the live stream
        // continues from here.
        for (const t of activeTurns.active(sessionId)) {
          const seq = -Date.now(); // synthetic: never collides with stream seqs
          send("turn_start", {
            type: "turn_start",
            taskId: t.turnId,
            contextId: t.session.contextId || t.session.id,
            text: t.userText,
            seq,
          });
          if (t.text) {
            send("delta", {
              type: "delta",
              taskId: t.turnId,
              artifactId: "replay",
              text: t.text,
              append: false,
              seq: seq - 1,
            });
          }
          send("status", { type: "status", taskId: t.turnId, state: t.state, seq: seq - 2 });
        }

        try {
          stopper = await d.bus.subscribe(
            sessionId,
            clientKey,
            fromSeq,
            (event, seq) => send(event.type, { ...event, seq }, String(seq)),
            err => {
              console.error("[sse] consumer error:", err.message);
              send("error", { message: "event stream interrupted; reconnecting..." });
            },
          );
        } catch (e) {
          send("error", { message: "event stream unavailable" });
          controller.close();
        }

        req.signal.addEventListener("abort", () => {
          clearInterval(heartbeat);
          stopper?.stop().catch(() => {});
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        });
      },
      cancel() {
        clearInterval(heartbeat);
        stopper?.stop().catch(() => {});
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  });

  const cancelTask = route("POST", "/api/sessions/:id/tasks/:taskId/cancel", async (_req, p, s, d) => {
    const api = d.api(s.user);
    const session = await api.getSession(p.id!);
    // The client sends the BFF turn id; translate to the kagent task id
    // once SendMessage has returned it (before that there is nothing the
    // controller can cancel — the wake is already in flight).
    const taskId = d.turns.taskId(p.taskId!) ?? p.taskId!;
    const task = await api.cancelTask(session, taskId);
    return Response.json({ state: taskStateName(task.status?.state) });
  });

  return [
    version,
    me,
    listAgents,
    listSessions,
    createSession,
    getSession,
    deleteSession,
    renameSession,
    history,
    sendMessage,
    streamEvents,
    cancelTask,
  ];
}

// ── turn acceptance: optimistic ack → kagent call → pump ───────────────

/**
 * The background half of POST /messages: call kagent SendMessage (which may
 * take seconds while the session actor wakes), then hand the task to the
 * pump. Every failure path publishes to the session's event stream so the
 * client sees it — a turn that never surfaces its failure would leave the
 * UI stuck on "working" forever.
 */
async function acceptTurn(
  d: ServerDeps,
  api: KagentApi,
  session: Session,
  turnId: string,
  text: string,
) {
  const sessionId = session.id;
  const bus = d.bus;
  // Registered before the first publish so an SSE attach racing the very
  // first event still finds the turn.
  activeTurns.start({
    turnId,
    sessionId,
    userText: text,
    text: "",
    state: "submitted",
    session,
    startedAt: Date.now(),
  });
  try {
    // Publish turn_start immediately — the UI shows the user's message and
    // the typing indicator from this, not from the HTTP response. The text
    // rides along so a reconnected tab renders the user's message from the
    // replay; history only carries it once the task is terminal.
    await bus.publish(sessionId, {
      type: "turn_start",
      taskId: turnId,
      contextId: session.contextId || session.id,
      text,
    });

    // Narrate the ATE wake: SendMessage blocks while the Substrate resumes
    // the session's actor — fetching its snapshot from object storage,
    // restoring the gVisor sandbox, and probing the runtime until it answers.
    // That is 5-15s of silence on a cold session, so tell the user what is
    // happening instead of showing bare typing dots. A timer keeps the
    // narration honest while the call is in flight, and one phase event is
    // published when the wake completes (with its measured duration).
    const turnStart = Date.now();
    const phase = (phase: string, detail?: string) =>
      bus.publish(sessionId, {
        type: "phase",
        taskId: turnId,
        phase,
        detail,
        elapsedMs: Date.now() - turnStart,
      });
    await phase("queued", "Turn accepted");

    const wakeTimer = setTimeout(() => {
      void phase(
        "waking",
        "Restoring the sandbox: snapshot download, gVisor sandbox restore, runtime wakeup",
      );
    }, 600);
    let task;
    try {
      task = await api.sendMessage(session, text, true);
    } finally {
      clearTimeout(wakeTimer);
    }
    const wakeMs = Date.now() - turnStart;
    await phase(
      "sandbox_ready",
      wakeMs > 2500
        ? `Sandbox restored in ${(wakeMs / 1000).toFixed(1)}s`
        : `Sandbox already warm (${(wakeMs / 1000).toFixed(1)}s)`,
    );
    d.turns.bindTask(turnId, task.id!);
    // Durable registry: a replacement pod reads this to re-adopt the turn
    // when it connects — the in-memory TurnTracker dies with this pod.
    await bus.recordTurn(sessionId, turnId, task.id!, text).catch(() => {});

    await pumpTurn(bus, api, session, turnId, task.id!);
    activeTurns.end(sessionId, turnId);
    d.turns.cleanup(turnId);
  } catch (e) {
    const message =
      e instanceof GrpcError
        ? e.code === GRPC_STATUS.FAILED_PRECONDITION
          ? "The session is busy with another turn. Wait for it to finish, then send again."
          : e.message
        : e instanceof Error
          ? e.message
          : String(e);
    console.error("[turn] send failed:", message);
    await bus.publish(sessionId, { type: "error", taskId: turnId, message });
    await bus.publish(sessionId, { type: "turn_end", taskId: turnId, state: "failed" });
    activeTurns.end(sessionId, turnId);
    d.turns.cleanup(turnId);
  }
}

// ── turn pump: A2A events → NATS ──────────────────────────────────────

/**
 * Attach to a running task (SendMessage was already called by the route with
 * returnImmediately=true) and translate its A2A events into ChatEvents on
 * the session's NATS subject. Attach uses SubscribeToTask — the controller's
 * server-streaming follow — and falls back to GetTask polling on stream
 * failure, so a proxy hiccup cannot lose the tail of a turn.
 */
/**
 * Follow a running task and translate its A2A events into ChatEvents on the
 * session's NATS subject. `turnId` is the BFF id the client already saw in
 * the 202 + turn_start; `taskId` is the kagent task the controller knows.
 * All published events carry the turnId so tabs that reconnected mid-turn
 * still correlate events with the turn they belong to.
 */
export async function pumpTurn(
  bus: EventBus,
  api: KagentApi,
  session: Session,
  turnId: string,
  taskId: string,
) {
  const sessionId = session.id;
  try {
    await pumpViaSubscribe(bus, api, session, turnId, taskId);
  } catch (e) {
    console.error("[pump] attach failed, falling back to polling:", e);
    try {
      await pumpViaPolling(bus, api, session, turnId, taskId);
    } catch (e2) {
      console.error("[pump] polling failed:", e2);
      await bus.publish(sessionId, { type: "error", taskId: turnId, message: e2 instanceof Error ? e2.message : String(e2) });
      await bus.publish(sessionId, { type: "turn_end", taskId: turnId, state: "failed" });
    }
  }
}

async function pumpViaSubscribe(bus: EventBus, api: KagentApi, session: Session, turnId: string, taskId: string) {
  const sessionId = session.id;
  const artifactBuffers = new Map<string, string>();
  const track = (text: string, state: string) =>
    activeTurns.update(sessionId, turnId, { text, state });

  for await (const ev of api.subscribeToTask(session, taskId)) {
    switch (ev.case) {
      case "task": {
        const t = ev.value as Task;
        const state = taskStateName(t.status?.state);
        await bus.publish(sessionId, { type: "status", taskId: turnId, state, message: statusText(t) });
        if (isTerminal(state)) {
          await publishArtifactsAsDeltas(bus, sessionId, turnId, t, artifactBuffers);
          await bus.publish(sessionId, { type: "turn_end", taskId: turnId, state, usage: taskUsage(t) });
          return;
        }
        break;
      }
      case "statusUpdate": {
        const u = ev.value as { status?: { state?: unknown; message?: A2AMessage } };
        const state = taskStateName(u.status?.state);
        const msg = u.status?.message;
        await bus.publish(sessionId, {
          type: "status",
          taskId: turnId,
          state,
          message: msg ? partsText(msg) || undefined : undefined,
        });
        if (isTerminal(state)) {
          await bus.publish(sessionId, { type: "turn_end", taskId: turnId, state });
          return;
        }
        break;
      }
      case "artifactUpdate": {
        const u = ev.value as TaskArtifactUpdate;
        if (!u.artifact) break;
        const aid = u.artifact.artifactId;
        const full = artifactText(u.artifact);
        if (u.append) {
          await bus.publish(sessionId, { type: "delta", taskId: turnId, artifactId: aid, text: full, append: true });
          artifactBuffers.set(aid, (artifactBuffers.get(aid) ?? "") + full);
          track(artifactBuffers.get(aid) ?? "", "working");
        } else {
          const prev = artifactBuffers.get(aid) ?? "";
          const delta = full.startsWith(prev) ? full.slice(prev.length) : full;
          if (delta) {
            await bus.publish(sessionId, { type: "delta", taskId: turnId, artifactId: aid, text: delta, append: prev.length > 0 });
          }
          artifactBuffers.set(aid, full);
          track(full, "working");
        }
        break;
      }
      case "message": {
        const m = ev.value as A2AMessage;
        const text = partsText(m);
        if (text) await bus.publish(sessionId, { type: "delta", taskId: turnId, artifactId: "msg", text, append: false });
        break;
      }
    }
  }
  // Stream ended without a terminal event: reconcile with one poll.
  await pumpViaPolling(bus, api, session, turnId, taskId, true);
}

async function pumpViaPolling(
  bus: EventBus,
  api: KagentApi,
  session: Session,
  turnId: string,
  taskId: string,
  quickCheck = false,
) {
  const sessionId = session.id;
  const artifactBuffers = new Map<string, string>();
  const terminalStates = new Set(["completed", "failed", "canceled", "rejected", "auth_required"]);
  const deadline = Date.now() + (quickCheck ? 30_000 : 10 * 60_000);

  while (Date.now() < deadline) {
    const task = await api.getTask(session, taskId, -1).catch(e => {
      if (e instanceof GrpcError && e.code === GRPC_STATUS.NOT_FOUND) return null;
      throw e;
    });
    if (task) {
      const state = taskStateName(task.status?.state);
      await bus.publish(sessionId, { type: "status", taskId: turnId, state, message: statusText(task) });
      await publishArtifactsAsDeltas(bus, sessionId, turnId, task, artifactBuffers);
      if (terminalStates.has(state)) {
        await bus.publish(sessionId, { type: "turn_end", taskId: turnId, state, usage: taskUsage(task) });
        return;
      }
    }
    await sleep(700);
  }
  await bus.publish(sessionId, { type: "error", taskId: turnId, message: "turn did not finish in time" });
  await bus.publish(sessionId, { type: "turn_end", taskId: turnId, state: "failed" });
}

async function publishArtifactsAsDeltas(
  bus: EventBus,
  sessionrId: string,
  turnId: string,
  task: Task,
  artifactBuffers: Map<string, string>,
) {
  for (const a of task.artifacts ?? []) {
    const aid = a.artifactId;
    const full = artifactText(a);
    const prev = artifactBuffers.get(aid) ?? "";
    if (full.length > prev.length) {
      const delta = full.slice(prev.length);
      artifactBuffers.set(aid, full);
      await bus.publish(sessionrId, { type: "delta", taskId: turnId, artifactId: aid, text: delta, append: prev.length > 0 });
    }
  }
}

type TaskArtifactUpdate = {
  artifact?: Artifact;
  append: boolean;
  lastChunk: boolean;
};

function isTerminal(state: string): boolean {
  return ["completed", "failed", "canceled", "rejected", "auth_required"].includes(state);
}

function statusText(task: Task): string | undefined {
  const m = task.status?.message;
  if (!m) return undefined;
  return partsText(m) || undefined;
}

function partsText(m: A2AMessage): string {
  let out = "";
  for (const p of m.parts ?? []) {
    if (p.content?.case === "text") out += p.content.value;
  }
  return out;
}

function timelineTs(m: A2AMessage): string | undefined {
  const meta = m.metadata as Record<string, any> | undefined;
  const ts = meta?.["kagent.dev/a2a/timeline-position"];
  return typeof ts === "string" ? ts : undefined;
}

function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms));
}

// ── dispatcher ────────────────────────────────────────────────────────

export async function handleApi(req: Request, deps: ServerDeps): Promise<Response | null> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/")) return null;

  // Auth: every /api route requires a session.
  const auth = deps.auth.sessionFrom(req);
  if (!auth) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: jsonHeaders });
  }

  for (const r of apiRoutes(deps)) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.pattern);
    if (!m) continue;
    try {
      return await r.handler(req, m.groups ?? {}, auth, deps, url);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof GrpcError ? grpcStatusToHttp(e.code) : 500;
      if (status >= 500) console.error("[api]", req.method, url.pathname, e);
      return Response.json(errBody(e), { status, headers: jsonHeaders });
    }
  }
  return Response.json({ error: "not found" }, { status: 404, headers: jsonHeaders });
}

function grpcStatusToHttp(code: number): number {
  switch (code) {
    case GRPC_STATUS.INVALID_ARGUMENT:
      return 400;
    case GRPC_STATUS.NOT_FOUND:
      return 404;
    case GRPC_STATUS.PERMISSION_DENIED:
    case GRPC_STATUS.UNAUTHENTICATED:
      return 403;
    case GRPC_STATUS.FAILED_PRECONDITION:
      return 409;
    case GRPC_STATUS.DEADLINE_EXCEEDED:
      return 504;
    case GRPC_STATUS.UNAVAILABLE:
      return 503;
    case GRPC_STATUS.CANCELED:
      return 499;
    default:
      return 500;
  }
}
