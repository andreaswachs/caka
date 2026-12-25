/**
 * Left rail: the list of chats, grouped by their last activity date, plus
 * the "new chat" flow (pick an agent, name it).
 *
 * Rows carry a state dot mirroring the kagent runtime state:
 *   ● ready (ok green) ◐ working (warn amber) ○ suspended ✕ failed
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo, SessionInfo } from "../client/api";
import { api } from "../client/api";

const STATE_LABELS: Record<number, { label: string; dot: string }> = {
  0: { label: "unknown", dot: "bg-muted-foreground" },
  1: { label: "creating", dot: "bg-warn" },
  2: { label: "ready", dot: "bg-ok" },
  3: { label: "suspended", dot: "bg-muted-foreground" },
  4: { label: "failed", dot: "bg-destructive" },
  5: { label: "deleting", dot: "bg-warn" },
  6: { label: "deleted", dot: "bg-muted-foreground" },
};

export function SessionRail({
  sessions,
  agents,
  selectedId,
  onSelect,
  onCreate,
  onDelete,
  onRename,
}: {
  sessions: SessionInfo[];
  agents: AgentInfo[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onCreate: (name: string, agent: AgentInfo) => Promise<SessionInfo | null>;
  onDelete: (id: string) => void;
  onRename: (id: string, name: string) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const renameInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (renaming) renameInput.current?.select();
  }, [renaming]);

  const grouped = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const visible = needle
      ? sessions.filter(
          s =>
            s.name.toLowerCase().includes(needle) ||
            (s.agent?.name ?? "").toLowerCase().includes(needle),
        )
      : sessions;
    const groups = new Map<string, SessionInfo[]>();
    const now = new Date();
    for (const s of [...visible].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))) {
      const d = new Date(s.updatedAt);
      const key =
        now.toDateString() === d.toDateString()
          ? "Today"
          : new Date(now.getTime() - 86400_000).toDateString() === d.toDateString()
            ? "Yesterday"
            : d.toLocaleDateString(undefined, { month: "long", day: "numeric" });
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(s);
    }
    return [...groups.entries()];
  }, [sessions, filter]);

  return (
    <nav className="w-72 shrink-0 border-r border-border flex flex-col min-h-0" aria-label="Chats">
      <div className="p-3 flex flex-col gap-2">
        <button
          onClick={() => setCreating(true)}
          className="flex items-center justify-between px-3 h-9 rounded-md bg-primary/10 hover:bg-primary/15 text-primary border border-primary/20 transition-colors text-[13px] font-medium"
        >
          New chat
          <span className="font-mono text-[11px] text-primary/60">⌘K</span>
        </button>
        {sessions.length > 6 && (
          <input
            value={filter}
            onChange={e => setFilter(e.target.value)}
            placeholder="Filter chats"
            className="h-8 rounded-md bg-surface/60 border border-border px-2.5 text-[13px] placeholder:text-muted-foreground/60 outline-none focus:border-primary/40"
          />
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-2 pb-2">
        {grouped.length === 0 && (
          <div className="px-3 py-8 text-center text-[13px] text-muted-foreground">
            {sessions.length === 0 ? (
              <>
                No chats yet.
                <br />
                Start one to begin.
              </>
            ) : (
              "Nothing matches that filter."
            )}
          </div>
        )}
        {grouped.map(([label, items]) => (
          <section key={label} className="mb-2">
            <div className="px-2 py-1.5 text-[11px] text-muted-foreground/70 sticky top-0 bg-background/95 backdrop-blur-sm">
              {label}
            </div>
            {items.map(s => (
              <RailRow
                key={s.id}
                session={s}
                selected={s.id === selectedId}
                onSelect={() => onSelect(s.id)}
                onDelete={() => onDelete(s.id)}
                renaming={renaming === s.id}
                onRenameStart={() => setRenaming(s.id)}
                onRenameSubmit={name => {
                  setRenaming(null);
                  if (name && name !== s.name) onRename(s.id, name);
                }}
                renameRef={renameInput}
              />
            ))}
          </section>
        ))}
      </div>

      {creating && (
        <NewChatDialog
          agents={agents}
          onClose={() => setCreating(false)}
          onCreate={async (name, agent) => {
            const s = await onCreate(name, agent);
            if (s) setCreating(false);
            return s;
          }}
        />
      )}
    </nav>
  );
}

function RailRow({
  session,
  selected,
  onSelect,
  onDelete,
  renaming,
  onRenameStart,
  onRenameSubmit,
  renameRef,
}: {
  session: SessionInfo;
  selected: boolean;
  onSelect: () => void;
  onDelete: () => void;
  renaming: boolean;
  onRenameStart: () => void;
  onRenameSubmit: (name: string) => void;
  renameRef: React.RefObject<HTMLInputElement | null>;
}) {
  const state = STATE_LABELS[session.state] ?? STATE_LABELS[0]!;
  const [menuOpen, setMenuOpen] = useState(false);

  if (renaming) {
    return (
      <form
        className="px-2 py-1"
        onSubmit={e => {
          e.preventDefault();
          onRenameSubmit(renameRef.current?.value.trim() ?? "");
        }}
      >
        <input
          ref={renameRef}
          defaultValue={session.name}
          autoFocus
          onBlur={() => onRenameSubmit(renameRef.current?.value.trim() ?? "")}
          onKeyDown={e => {
            if (e.key === "Escape") onRenameSubmit("");
          }}
          className="w-full h-8 rounded-md bg-surface border border-primary/40 px-2.5 text-[13px] outline-none"
        />
      </form>
    );
  }

  return (
    <div className="relative group">
      <button
        onClick={onSelect}
        className={`w-full text-left px-2.5 py-2 rounded-md flex items-start gap-2.5 transition-colors ${
          selected ? "bg-surface" : "hover:bg-surface/60"
        }`}
      >
        <span className={`mt-1.5 size-1.5 rounded-full shrink-0 ${state.dot}`} title={state.label} aria-label={state.label} />
        <span className="min-w-0 flex-1">
          <span className={`block truncate text-[13px] leading-5 ${selected ? "text-foreground" : "text-foreground/85"}`}>
            {session.name || "Untitled chat"}
          </span>
          <span className="block truncate text-[11px] text-muted-foreground/70 font-mono mt-0.5">
            {session.agent?.name ?? "—"}
          </span>
        </span>
      </button>
      <button
        aria-label="Chat actions"
        onClick={e => {
          e.stopPropagation();
          setMenuOpen(o => !o);
        }}
        className={`absolute right-1.5 top-2 size-6 rounded grid place-items-center text-muted-foreground hover:text-foreground hover:bg-raised transition-all ${
          menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"
        }`}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden>
          <circle cx="8" cy="3" r="1.4" fill="currentColor" />
          <circle cx="8" cy="8" r="1.4" fill="currentColor" />
          <circle cx="8" cy="13" r="1.4" fill="currentColor" />
        </svg>
      </button>
      {menuOpen && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
          <div className="absolute right-1 top-8 z-20 rounded-md border border-border bg-raised shadow-lg py-1 min-w-32">
            <button
              className="w-full text-left px-3 py-1.5 text-[12px] hover:bg-surface"
              onClick={() => {
                setMenuOpen(false);
                onRenameStart();
              }}
            >
              Rename
            </button>
            <button
              className="w-full text-left px-3 py-1.5 text-[12px] text-destructive hover:bg-surface"
              onClick={() => {
                setMenuOpen(false);
                onDelete();
              }}
            >
              Delete
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function NewChatDialog({
  agents,
  onClose,
  onCreate,
}: {
  agents: AgentInfo[];
  onClose: () => void;
  onCreate: (name: string, agent: AgentInfo) => Promise<unknown>;
}) {
  const [name, setName] = useState("");
  const [agentIdx, setAgentIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async () => {
    if (agents.length === 0) return;
    setBusy(true);
    setError(null);
    const created = await onCreate(name.trim(), agents[agentIdx]!);
    setBusy(false);
    if (!created) setError("Could not create the chat. Try again.");
  };

  return (
    <div className="fixed inset-0 z-30 grid place-items-center bg-background/70 backdrop-blur-sm" role="dialog" aria-modal aria-label="New chat">
      <div className="w-[26rem] max-w-[90vw] rounded-lg border border-border bg-raised shadow-2xl">
        <div className="px-5 py-4 border-b border-border">
          <h2 className="text-[15px] font-semibold">New chat</h2>
          <p className="text-[12px] text-muted-foreground mt-0.5">
            Pick an agent and name the conversation.
          </p>
        </div>
        <div className="px-5 py-4 space-y-4">
          <label className="block">
            <span className="block text-[11px] text-muted-foreground mb-1.5">Name</span>
            <input
              autoFocus
              value={name}
              onChange={e => setName(e.target.value)}
              onKeyDown={e => e.key === "Enter" && submit()}
              placeholder="e.g. deploy review"
              className="w-full h-9 rounded-md bg-surface border border-border px-3 text-[13px] placeholder:text-muted-foreground/50 outline-none focus:border-primary/40"
            />
          </label>
          <div>
            <span className="block text-[11px] text-muted-foreground mb-1.5">Agent</span>
            {agents.length === 0 ? (
              <div className="text-[12px] text-muted-foreground py-2">
                No agents found. The controller may be unreachable.
              </div>
            ) : (
              <div className="grid gap-1.5">
                {agents.map((a, i) => (
                  <button
                    key={`${a.namespace}/${a.name}`}
                    onClick={() => setAgentIdx(i)}
                    className={`flex items-center justify-between px-3 py-2 rounded-md border text-left transition-colors ${
                      i === agentIdx
                        ? "border-primary/40 bg-primary/10"
                        : "border-border hover:bg-surface/70"
                    }`}
                  >
                    <span className="text-[13px]">{a.displayName || a.name}</span>
                    <span className="text-[11px] text-muted-foreground font-mono">
                      {a.namespace}/{a.name}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {error && <p className="text-[12px] text-destructive">{error}</p>}
        </div>
        <div className="px-5 py-3.5 border-t border-border flex justify-end gap-2">
          <button onClick={onClose} className="h-8 px-3 rounded-md text-[12px] text-muted-foreground hover:text-foreground hover:bg-surface transition-colors">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={busy || agents.length === 0}
            className="h-8 px-4 rounded-md bg-primary text-primary-foreground text-[12px] font-medium hover:bg-primary/90 disabled:opacity-40 transition-colors"
          >
            {busy ? "Creating…" : "Create chat"}
          </button>
        </div>
      </div>
    </div>
  );
}
