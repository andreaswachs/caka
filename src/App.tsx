/**
 * caka app shell.
 *
 * Layout: a fixed 56px top bar (identity, agent count, connection state),
 * a 280px session rail, and the chat workspace. The workspace holds the
 * transcript (scrollable) and the composer pinned to its bottom.
 *
 * Routing is deliberately minimal: sessions are the only "pages". The
 * selected session id lives in the URL hash so refreshes land where you
 * were; a full history fetch rebuilds the transcript, and the SSE stream
 * appends live events to it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, setDevKey, clearDevKey, getDevKey, subscribeSession, type ChatEvent, type SessionInfo, type AgentInfo, type HistoryEntry, UnauthorizedError } from "./client/api";
import { SessionRail } from "./components/SessionRail";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { LoginGate } from "./components/LoginGate";

export type ConnectionState = "connecting" | "online" | "offline" | "unauthorized";

export type TurnState = {
  taskId: string;
  state: string;
  /** The user's message for this turn (from turn_start; carries across reloads). */
  userText: string;
  /** Accumulated agent text for this turn. */
  text: string;
  /** kagent lifecycle narration: what ATE is doing (waking, sandbox_ready…). */
  phase?: { phase: string; detail?: string; elapsedMs: number };
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  error?: string;
};

export function App() {
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [user, setUser] = useState<string | null>(null);
  const [version, setVersion] = useState<{ kagentVersion: string; kagentCommit: string } | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [turns, setTurns] = useState<Map<string, TurnState>>(new Map());
  const [needsLogin, setNeedsLogin] = useState(false);
  /** The user's message echo between pressing Send and the SSE turn_start. */
  const [pendingMessage, setPendingMessage] = useState<{ id: string; text: string } | null>(null);
  /** A send-side error to surface inline (SSE errors arrive as turn state). */
  const [turnError, setTurnError] = useState<string | null>(null);

  const selected = useMemo(
    () => sessions.find(s => s.id === selectedId) ?? null,
    [sessions, selectedId],
  );

  /** The in-flight turn, if any — disables the composer while set. */
  const activeTurn = useMemo(() => {
    for (const t of turns.values()) {
      if (["submitted", "working", "unknown", ""].includes(t.state)) return t;
    }
    return null;
  }, [turns]);

  // ── bootstrap: who am I, what agents exist ────────────────────────
  const bootstrap = useCallback(async () => {
    try {
      const [me, v, a, s] = await Promise.all([
        api.me(),
        api.version(),
        api.agents(),
        api.sessions(),
      ]);
      setUser(me.user);
      setVersion(v);
      setAgents(a.agents);
      setSessions(s.sessions);
      setConnection("online");
      setNeedsLogin(false);
    } catch (e) {
      if (e instanceof UnauthorizedError) {
        setConnection("unauthorized");
        setNeedsLogin(true);
      } else {
        setConnection("offline");
      }
    }
  }, []);

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  // hash-based session selection
  useEffect(() => {
    const applyHash = () => {
      const id = location.hash.replace(/^#\/sessions\/?/, "") || null;
      setSelectedId(prev => (prev === id ? prev : id));
    };
    applyHash();
    addEventListener("hashchange", applyHash);
    return () => removeEventListener("hashchange", applyHash);
  }, []);

  const selectSession = useCallback((id: string | null) => {
    if (id) location.hash = `#/sessions/${id}`;
    else location.hash = "";
    setSelectedId(id);
  }, []);

  // History loads on selection change. Stale responses are dropped (a slow
  // response for session A must not wipe session B's transcript), and a
  // failed load leaves live turns rendered — the next turn_end retries it.
  useEffect(() => {
    if (!selectedId) {
      setHistory([]);
      setTurns(new Map());
      setPendingMessage(null);
      return;
    }
    setTurns(new Map());
    setPendingMessage(null);
    let live = true;
    api.history(selectedId).then(h => {
      if (live) setHistory(h.entries);
    }).catch(() => {
      // keep whatever is rendered; turn_end refreshes history again
    });
    return () => {
      live = false;
    };
  }, [selectedId]);

  // refresh the session list (after create/delete/rename)
  const refreshSessions = useCallback(async () => {
    try {
      const s = await api.sessions();
      setSessions(s.sessions);
    } catch {
      /* keep old list */
    }
  }, []);

  // ── SSE: live events for the selected session ─────────────────────
  const esRef = useRef<EventSource | null>(null);
  const lastSeqRef = useRef<number>(0);
  /** JetStream seqs already applied — redeliveries are dropped. */
  const appliedSeqsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    esRef.current?.close();
    lastSeqRef.current = 0;
    appliedSeqsRef.current = new Set();
    if (!selectedId) return;

    const applyEvent = (ev: ChatEvent) => {
      if (typeof ev.seq === "number") {
        // JetStream redelivers un-acked events after AckWait; applying one
        // twice duplicates replies in the transcript. Seqs are monotonic
        // per stream, so a seen-seq means a redelivery — drop it.
        if (appliedSeqsRef.current.has(ev.seq)) return;
        appliedSeqsRef.current.add(ev.seq);
        lastSeqRef.current = ev.seq;
      }
      if (ev.type === "turn_start") {
        setPendingMessage(null);
        setTurnError(null);
      }
      if (ev.type === "error" && ev.message) setTurnError(ev.message);
      setTurns(prev => {
        const next = new Map(prev);
        switch (ev.type) {
          case "turn_start": {
            next.set(ev.taskId!, {
              taskId: ev.taskId!,
              state: "submitted",
              userText: (ev as { text?: string }).text ?? "",
              text: "",
            });
            break;
          }
          case "status": {
            const t = next.get(ev.taskId!) ?? { taskId: ev.taskId!, state: "", userText: "", text: "" };
            next.set(ev.taskId!, { ...t, state: ev.state ?? t.state, error: ev.type === "status" && ev.state === "failed" ? ev.message ?? t.error : t.error });
            break;
          }
          case "phase": {
            const t = next.get(ev.taskId!) ?? { taskId: ev.taskId!, state: "submitted", userText: "", text: "" };
            next.set(ev.taskId!, {
              ...t,
              phase: {
                phase: (ev as { phase?: string }).phase ?? "",
                detail: (ev as { detail?: string }).detail,
                elapsedMs: Number((ev as { elapsedMs?: number }).elapsedMs ?? 0),
              },
            });
            break;
          }
          case "delta": {
            const t = next.get(ev.taskId!) ?? { taskId: ev.taskId!, state: "working", userText: "", text: "" };
            next.set(ev.taskId!, { ...t, state: "working", text: t.text + (ev.text ?? "") });
            break;
          }
          case "turn_end": {
            const t = next.get(ev.taskId!) ?? { taskId: ev.taskId!, state: ev.state ?? "completed", userText: "", text: "" };
            next.set(ev.taskId!, { ...t, state: ev.state ?? "completed", usage: ev.usage as TurnState["usage"] });
            // After a completed turn, the canonical history is the server's.
            // Drop only turns that are terminal so a concurrent live turn
            // from another device/tab is not wiped mid-flight.
            api.history(selectedId!).then(h => {
              setHistory(h.entries);
              setTurns(prevTurns => {
                const survivors = new Map<string, TurnState>();
                for (const [id, turn] of prevTurns) {
                  if (!["completed", "failed", "canceled", "rejected", "auth_required"].includes(turn.state)) {
                    survivors.set(id, turn);
                  }
                }
                return survivors;
              });
            }).catch(() => {});
            refreshSessions();
            break;
          }
          case "error": {
            const t = next.get(ev.taskId ?? "") ?? { taskId: ev.taskId ?? "", state: "failed", userText: "", text: "" };
            next.set(t.taskId, { ...t, state: "failed", error: ev.message ?? "turn failed" });
            break;
          }
        }
        return next;
      });
    };

    const es = subscribeSession(selectedId, {
      onEvent: applyEvent,
      onError: () => setConnection("offline"),
      onOpen: () => setConnection("online"),
    });
    esRef.current = es;
    return () => {
      es.close();
    };
  }, [selectedId, refreshSessions]);

  // ── actions ────────────────────────────────────────────────────────

  const sendMessage = useCallback(
    async (text: string) => {
      if (!selectedId) return;
      // One turn at a time: kagent rejects a concurrent SendMessage on the
      // same session (gRPC 9 resource conflict). The guard makes the wait
      // visible instead of surfacing as an error after a silent 11s block.
      if (activeTurn) return;
      // Optimistic: show the message immediately; the SSE turn_start event
      // replaces this local echo when it arrives (same taskId keying).
      const optimisticId = `local-${crypto.randomUUID()}`;
      setPendingMessage({ id: optimisticId, text });
      try {
        await api.send(selectedId, text);
      } catch (e) {
        setPendingMessage(null);
        if (e instanceof UnauthorizedError) {
          setNeedsLogin(true);
        } else {
          setTurnError(e instanceof Error ? e.message : "send failed");
        }
      }
    },
    [selectedId, activeTurn],
  );

  const createSession = useCallback(
    async (name: string, agent: AgentInfo) => {
      try {
        const { session } = await api.createSession(name || "New chat", agent.namespace, agent.name);
        await refreshSessions();
        selectSession(session.id);
        return session;
      } catch (e) {
        console.error("create failed:", e);
        return null;
      }
    },
    [refreshSessions, selectSession],
  );

  const deleteSession = useCallback(
    async (id: string) => {
      try {
        await api.deleteSession(id);
        if (selectedId === id) selectSession(null);
        await refreshSessions();
      } catch (e) {
        console.error("delete failed:", e);
      }
    },
    [selectedId, selectSession, refreshSessions],
  );

  const renameSession = useCallback(
    async (id: string, name: string) => {
      try {
        await api.renameSession(id, name);
        await refreshSessions();
      } catch (e) {
        console.error("rename failed:", e);
      }
    },
    [refreshSessions],
  );

  const cancelTurn = useCallback(
    async (taskId: string) => {
      if (!selectedId) return;
      try {
        await api.cancelTask(selectedId, taskId);
      } catch (e) {
        console.error("cancel failed:", e);
      }
    },
    [selectedId],
  );

  const loginDev = useCallback(
    async (key: string) => {
      setDevKey(key);
      const ok = await bootstrap().then(() => true).catch(() => false);
      if (!ok) clearDevKey();
      return ok;
    },
    [bootstrap],
  );

  if (needsLogin && connection === "unauthorized") {
    return (
      <LoginGate
        onDevKey={loginDev}
        hasDevKey={!!getDevKey()}
        onClearKey={() => {
          clearDevKey();
          location.reload();
        }}
      />
    );
  }

  return (
    <div className="h-screen flex flex-col">
      <TopBar
        user={user}
        version={version}
        connection={connection}
        agentCount={agents.length}
        sessionCount={sessions.length}
      />
      <div className="flex flex-1 min-h-0">
        <SessionRail
          sessions={sessions}
          agents={agents}
          selectedId={selectedId}
          onSelect={selectSession}
          onCreate={createSession}
          onDelete={deleteSession}
          onRename={renameSession}
        />
        <ChatWorkspace
          session={selected}
          history={history}
          turns={turns}
          pendingMessage={pendingMessage}
          turnError={turnError}
          activeTurn={activeTurn}
          onSend={sendMessage}
          onCancelTurn={cancelTurn}
          offline={connection === "offline"}
        />
      </div>
    </div>
  );
}

function TopBar({
  user,
  version,
  connection,
  agentCount,
  sessionCount,
}: {
  user: string | null;
  version: { kagentVersion: string; kagentCommit: string } | null;
  connection: ConnectionState;
  agentCount: number;
  sessionCount: number;
}) {
  const dot =
    connection === "online"
      ? "bg-ok"
      : connection === "connecting"
        ? "bg-warn"
        : "bg-destructive";
  const label =
    connection === "online" ? "controller online" : connection === "connecting" ? "connecting" : "offline";

  return (
    <header className="h-14 shrink-0 border-b border-border flex items-center px-4 gap-4">
      <div className="flex items-center gap-2.5">
        <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden>
          <rect width="32" height="32" rx="7" fill="#171c22" />
          <path d="M8 22c6-1 10-5 11-11-4 1-7 4-8 7z" fill="#d98e4a" />
          <path d="M12 24c5-2 8-6 9-13" stroke="#7fa8c9" strokeWidth="1.6" fill="none" strokeLinecap="round" />
        </svg>
        <span className="font-semibold tracking-tight text-[15px]">Cloud Agents</span>
      </div>

      <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground font-mono">
        <span className={`size-1.5 rounded-full ${dot} shrink-0`} aria-hidden />
        <span>{label}</span>
        {version && (
          <>
            <span className="text-border">/</span>
            <span>kagent {version.kagentVersion}</span>
          </>
        )}
      </div>

      <div className="flex-1" />

      <div className="text-[12px] text-muted-foreground font-mono hidden sm:block">
        {agentCount} agents · {sessionCount} chats
      </div>
      {user && (
        <div className="flex items-center gap-2 pl-4 border-l border-border">
          <div className="size-6 rounded-full bg-surface grid place-items-center text-[11px] font-semibold text-foreground/80 uppercase">
            {user.slice(0, 2)}
          </div>
          <span className="text-[13px] text-foreground/80 max-w-40 truncate" title={user}>
            {user}
          </span>
          <a href="/auth/logout" className="text-[12px] text-muted-foreground hover:text-foreground transition-colors">
            Sign out
          </a>
        </div>
      )}
    </header>
  );
}
