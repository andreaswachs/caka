/**
 * The chat workspace: transcript on top, composer at the bottom.
 *
 * Transcript entries come from two sources:
 *  - history (server-truth, from GET /history) — user prompts and completed
 *    agent replies, with usage chips
 *  - live turns (SSE turn state) — in-flight turns with their accumulated
 *    delta text and a typing indicator while the agent works
 *
 * The composer is a textarea that submits on Enter (Shift+Enter for a real
 * newline) and stays focused after sending.
 */

import { useLayoutEffect, useRef, useState } from "react";
import type { HistoryEntry, SessionInfo } from "../client/api";
import type { TurnState } from "../App";

export function ChatWorkspace({
  session,
  history,
  turns,
  pendingMessage,
  turnError,
  activeTurn,
  onSend,
  onCancelTurn,
  offline,
}: {
  session: SessionInfo | null;
  history: HistoryEntry[];
  turns: Map<string, TurnState>;
  /** The optimistic user echo between Send and the SSE turn_start. */
  pendingMessage: { id: string; text: string } | null;
  /** A send-side error shown inline above the composer. */
  turnError: string | null;
  /** The in-flight turn; the composer disables while it runs. */
  activeTurn: TurnState | null;
  onSend: (text: string) => void;
  onCancelTurn: (taskId: string) => void;
  offline: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const liveTurns = [...turns.values()];

  // Keep the view pinned to the bottom while the user hasn't scrolled up.
  useLayoutEffect(() => {
    if (pinned && scroller.current) {
      scroller.current.scrollTop = scroller.current.scrollHeight;
    }
  }, [history, liveTurns.map(t => t.text.length).join(","), pinned]);

  const onScroll = () => {
    const el = scroller.current!;
    setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  };

  if (!session) {
    return <EmptyWorkspace agentCount={0} offline={offline} />;
  }

  return (
    <main className="flex-1 flex flex-col min-w-0 min-h-0">
      <header className="h-12 shrink-0 border-b border-border flex items-center px-5 gap-3">
        <h1 className="text-[14px] font-medium truncate max-w-[60%]">{session.name || "Untitled chat"}</h1>
        <span className="text-[11px] text-muted-foreground font-mono truncate">
          {session.agent ? `${session.agent.namespace}/${session.agent.name}` : ""}
        </span>
        <div className="flex-1" />
        <span className="text-[11px] text-muted-foreground/70 font-mono">
          {new Date(session.createdAt).toLocaleString()}
        </span>
      </header>

      <div ref={scroller} onScroll={onScroll} className="flex-1 overflow-y-auto min-h-0">
        <div className="max-w-3xl mx-auto w-full px-6 py-8 space-y-6">
          {history.length === 0 && liveTurns.length === 0 && (
            <EmptyConversation agentName={session.agent?.name} />
          )}

          {history.map((entry, i) =>
            entry.kind === "user" ? (
              <UserBubble key={`h-${i}`} text={entry.text} />
            ) : (
              <AgentBubble key={`h-${i}`} text={entry.text} usage={entry.usage} state={entry.state} ts={entry.ts} />
            ),
          )}

          {pendingMessage && (
            <div className="flex justify-end opacity-70" aria-live="polite">
              <div className="max-w-[85%] rounded-lg rounded-br-sm bg-primary/12 border border-primary/20 px-4 py-2.5">
                <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground/95">{pendingMessage.text}</p>
                <p className="text-[11px] text-muted-foreground/60 font-mono mt-1">sending…</p>
              </div>
            </div>
          )}

          {liveTurns.map(t => (
            <LiveTurn key={t.taskId} turn={t} onCancel={() => onCancelTurn(t.taskId)} />
          ))}
        </div>
      </div>

      {turnError && (
        <div className="max-w-3xl mx-auto w-full px-6 pt-3">
          <div className="rounded-md border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-[12.5px] text-destructive" role="alert">
            {turnError}
          </div>
        </div>
      )}

      <Composer onSend={onSend} disabled={offline || !!activeTurn} busy={!!activeTurn} />
    </main>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-lg rounded-br-sm bg-primary/12 border border-primary/20 px-4 py-2.5">
        <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground/95">{text}</p>
      </div>
    </div>
  );
}

function AgentBubble({
  text,
  usage,
  state,
  ts,
}: {
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  state?: string;
  ts?: string;
}) {
  const failed = state === "failed" || state === "canceled";
  return (
    <div className="flex gap-3">
      <div className="w-7 shrink-0">
        <div className="size-7 rounded-md bg-surface border border-border grid place-items-center">
          <svg width="14" height="14" viewBox="0 0 32 32" aria-hidden>
            <path d="M8 22c6-1 10-5 11-11-4 1-7 4-8 7z" fill="#7fa8c9" />
          </svg>
        </div>
      </div>
      <div className="min-w-0 max-w-[85%]">
        <p className={`text-[13.5px] leading-relaxed whitespace-pre-wrap break-words ${failed ? "text-destructive" : "text-foreground/90"}`}>
          {text}
        </p>
        <div className="flex items-center gap-3 mt-1.5">
          {failed && <span className="text-[11px] text-destructive font-mono">{state}</span>}
          {usage && usage.totalTokens != null && (
            <span className="text-[11px] text-muted-foreground/70 font-mono" title={`${usage.inputTokens ?? 0} in / ${usage.outputTokens ?? 0} out`}>
              {usage.totalTokens.toLocaleString()} tok
            </span>
          )}
          {ts && !usage && <span className="text-[11px] text-muted-foreground/50 font-mono">{formatTime(ts)}</span>}
        </div>
      </div>
    </div>
  );
}

function LiveTurn({ turn, onCancel }: { turn: TurnState; onCancel: () => void }) {
  const working = turn.state === "submitted" || turn.state === "working" || turn.state === "unknown" || turn.state === "";
  return (
    <div className="space-y-6">
      {turn.userText && <UserBubble text={turn.userText} />}
      {turn.error && (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-[12.5px] text-destructive">
          {turn.error}
        </div>
      )}
      <div className="flex gap-3">
        <div className="w-7 shrink-0">
          <div className="size-7 rounded-md bg-surface border border-border grid place-items-center">
            <svg width="14" height="14" viewBox="0 0 32 32" aria-hidden>
              <path d="M8 22c6-1 10-5 11-11-4 1-7 4-8 7z" fill="#7fa8c9" />
            </svg>
          </div>
        </div>
        <div className="min-w-0 max-w-[85%]">
          {turn.text ? (
            <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
              {turn.text}
              {working && <span className="inline-block w-1.5 h-4 bg-agent/70 ml-0.5 align-text-bottom animate-pulse" aria-hidden />}
            </p>
          ) : (
            working && (
              <div className="flex flex-col gap-1.5 py-1" role="status" aria-label="Agent is working">
                <div className="flex items-center gap-2">
                  <span className="flex gap-1">
                    <span className="typing-dot size-1.5 rounded-full bg-agent inline-block" />
                    <span className="typing-dot size-1.5 rounded-full bg-agent inline-block" />
                    <span className="typing-dot size-1.5 rounded-full bg-agent inline-block" />
                  </span>
                  <span className="text-[12px] text-muted-foreground font-mono">
                    {turn.phase?.phase === "waking"
                      ? "restoring sandbox…"
                      : turn.phase?.phase === "sandbox_ready"
                        ? turn.phase.detail?.toLowerCase() ?? "sandbox ready"
                        : turn.phase?.phase === "queued"
                          ? "queued…"
                          : (turn.state || "working")}
                  </span>
                </div>
                {turn.phase?.phase === "waking" && turn.phase.detail && (
                  <p className="text-[11px] text-muted-foreground/60 font-mono max-w-md leading-relaxed border-l border-border pl-2">
                    {turn.phase.detail}
                  </p>
                )}
              </div>
            )
          )}
          {working && (
            <button
              onClick={onCancel}
              className="mt-2 text-[11px] text-muted-foreground hover:text-destructive font-mono transition-colors"
            >
              cancel
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Composer({ onSend, disabled, busy }: { onSend: (text: string) => void; disabled: boolean; busy: boolean }) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);

  const submit = () => {
    const t = text.trim();
    if (!t || disabled) return;
    onSend(t);
    setText("");
    requestAnimationFrame(() => ref.current?.focus());
  };

  return (
    <div className="shrink-0 border-t border-border">
      <div className="max-w-3xl mx-auto w-full px-6 py-4">
        <div className="rounded-lg border border-border bg-surface/70 focus-within:border-primary/40 transition-colors">
          <textarea
            ref={ref}
            value={text}
            rows={Math.min(8, Math.max(1, text.split("\n").length))}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={busy ? "Agent is working — press Escape in the transcript to cancel" : "Message the agent… (Shift+Enter for a new line)"}
            className="w-full bg-transparent px-4 py-3 text-[13.5px] leading-relaxed placeholder:text-muted-foreground/50 outline-none resize-none"
          />
          <div className="flex items-center justify-between px-3 pb-2.5">
            <span className="text-[11px] text-muted-foreground/50 font-mono">a2a · kagent</span>
            <button
              onClick={submit}
              disabled={!text.trim() || disabled}
              className="h-7 px-3.5 rounded-md bg-primary text-primary-foreground text-[12px] font-medium hover:bg-primary/90 disabled:opacity-30 transition-colors"
            >
              Send
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function EmptyWorkspace({ offline }: { agentCount: number; offline: boolean }) {
  return (
    <main className="flex-1 grid place-items-center">
      <div className="text-center space-y-3 px-6">
        <svg width="44" height="44" viewBox="0 0 32 32" className="mx-auto opacity-40" aria-hidden>
          <path d="M8 22c6-1 10-5 11-11-4 1-7 4-8 7z" fill="#d98e4a" />
          <path d="M12 24c5-2 8-6 9-13" stroke="#7fa8c9" strokeWidth="1.6" fill="none" strokeLinecap="round" />
        </svg>
        <h2 className="text-[15px] font-medium text-foreground/80">Select a chat</h2>
        <p className="text-[13px] text-muted-foreground max-w-xs leading-relaxed">
          {offline
            ? "The controller is unreachable. Check the connection and reload."
            : "Pick a conversation from the rail, or start a new one."}
        </p>
      </div>
    </main>
  );
}

function EmptyConversation({ agentName }: { agentName?: string }) {
  return (
    <div className="pt-16 pb-8 text-center space-y-2">
      <h2 className="text-[17px] font-medium text-foreground/85">
        {agentName ? `Talking to ${agentName}` : "New conversation"}
      </h2>
      <p className="text-[13px] text-muted-foreground">
        Send the first message to begin the turn.
      </p>
    </div>
  );
}

function formatTime(ts?: string): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}
