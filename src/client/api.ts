/**
 * Frontend API client. All calls go to the BFF on the same origin; auth is
 * the session cookie (oidc) — in dev mode the key rides a cookie too, set
 * by the login screen via the BFF's dev-mode key exchange.
 *
 * Dev-mode key handling: the BFF accepts `?key=` for SSE but JSON calls use
 * the Authorization header; this client keeps the key in localStorage under
 * dev mode (set at the login screen) and attaches it to every call.
 */

export type AgentInfo = {
  namespace: string;
  name: string;
  displayName: string;
  description?: string;
  model?: string;
  ref: { namespace: string; name: string };
};

export type SessionInfo = {
  id: string;
  name: string;
  creator: string;
  state: number;
  operation: number;
  contextId: string;
  createdAt: string;
  updatedAt: string;
  agent: { namespace: string; name: string } | null;
  failure: { reason: string; message: string } | null;
};

export type HistoryEntry = {
  kind: "user" | "agent";
  text: string;
  taskId: string;
  ts?: string;
  usage?: Usage;
  state?: string;
};

export type Usage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
};

export type ChatEvent = {
  type: "turn_start" | "status" | "delta" | "turn_end" | "error" | string;
  taskId?: string;
  state?: string;
  message?: string;
  text?: string;
  artifactId?: string;
  append?: boolean;
  usage?: Usage;
  seq?: number;
  [k: string]: unknown;
};

const DEV_KEY_STORAGE = "caka.devkey";

export function setDevKey(key: string) {
  localStorage.setItem(DEV_KEY_STORAGE, key);
}
export function getDevKey(): string | null {
  return localStorage.getItem(DEV_KEY_STORAGE);
}
export function clearDevKey() {
  localStorage.removeItem(DEV_KEY_STORAGE);
}

function authHeaders(): Record<string, string> {
  const key = getDevKey();
  if (key) return { authorization: `Bearer ${key}` };
  return {};
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...authHeaders(),
      ...(init?.headers ?? {}),
    },
    credentials: "include",
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}
export class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized");
  }
}

export const api = {
  me: () => call<{ user: string; name?: string }>("/api/me"),
  version: () => call<{ kagentVersion: string; kagentCommit: string }>("/api/version"),
  agents: () => call<{ agents: AgentInfo[] }>("/api/agents"),
  sessions: () => call<{ sessions: SessionInfo[] }>("/api/sessions"),
  createSession: (name: string, agentNamespace: string, agentName: string) =>
    call<{ session: SessionInfo }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ name, agentNamespace, agentName }),
    }),
  session: (id: string) => call<{ session: SessionInfo }>(`/api/sessions/${id}`),
  deleteSession: (id: string) => call<void>(`/api/sessions/${id}`, { method: "DELETE" }),
  renameSession: (id: string, name: string) =>
    call<{ session: SessionInfo }>(`/api/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),
  history: (id: string) => call<{ entries: HistoryEntry[] }>(`/api/sessions/${id}/history`),
  send: (id: string, text: string) =>
    call<{ turnId: string; state: string }>(`/api/sessions/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  cancelTask: (id: string, turnId: string) =>
    call<{ state: string }>(`/api/sessions/${id}/tasks/${turnId}/cancel`, { method: "POST" }),
};

/**
 * SSE subscription for a session's chat events. EventSource cannot set
 * headers, so the dev key rides the `key` query parameter.
 */
export function subscribeSession(
  sessionId: string,
  handlers: {
    onEvent: (event: ChatEvent) => void;
    onOpen?: () => void;
    onError?: () => void;
  },
  lastEventId?: string,
): EventSource {
  const key = getDevKey();
  const params = new URLSearchParams({ client: clientId() });
  if (key) params.set("key", key);
  if (lastEventId) params.set("lastEventId", lastEventId);
  const es = new EventSource(`/api/sessions/${sessionId}/stream?${params}`, {
    withCredentials: true,
  });

  es.addEventListener("open", () => handlers.onOpen?.());
  for (const type of ["turn_start", "phase", "status", "delta", "turn_end", "error"]) {
    es.addEventListener(type, ev => {
      try {
        const data = JSON.parse((ev as MessageEvent).data);
        handlers.onEvent(data as ChatEvent);
      } catch {
        /* malformed frame */
      }
    });
  }
  es.addEventListener("error", () => {
    handlers.onError?.();
  });
  return es;
}

const CLIENT_KEY = "caka.client";
function clientId(): string {
  const existing = sessionStorage.getItem(CLIENT_KEY);
  if (existing) return existing;
  const id = crypto.randomUUID().slice(0, 12);
  sessionStorage.setItem(CLIENT_KEY, id);
  return id;
}
