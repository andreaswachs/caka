/**
 * In-memory registry of active (in-flight) turns per session.
 *
 * When a browser reconnects mid-turn (page refresh, laptop sleep, network
 * blip), its JetStream consumer is new and — under interest retention —
 * events published while nobody was watching are already gone. The SSE
 * attach path asks this registry for the turn's current state so it can
 * re-emit a synthetic turn_start (with the user's text) plus the replayed
 * delta text, making the reload seamless instead of losing the turn's head.
 *
 * Single-replica state: the pump and the SSE attach live in the same process,
 * so this is always coherent. A BFF restart mid-turn loses live follow (the
 * kagent task keeps running; history catches it at turn_end).
 */

import type { Session } from "./kagent/api";

/**
 * Maps BFF turn ids → kagent task ids (see acceptTurn in routes.ts: the 202
 * returns before SendMessage completes, so cancel needs the translation once
 * the task exists). Lost on restart — cancel then fails gracefully.
 */
export class TurnTracker {
  private map = new Map<string, { taskId?: string; sessionId: string }>();

  register(turnId: string, sessionId: string) {
    this.map.set(turnId, { sessionId });
  }

  bindTask(turnId: string, taskId: string) {
    const e = this.map.get(turnId);
    if (e) e.taskId = taskId;
  }

  /** The kagent task id for a turn, if SendMessage has completed. */
  taskId(turnId: string): string | undefined {
    return this.map.get(turnId)?.taskId;
  }

  cleanup(turnId: string) {
    this.map.delete(turnId);
  }
}

export type ActiveTurn = {
  turnId: string;
  sessionId: string;
  /** The user's message (carried on turn_start). */
  userText: string;
  /** Accumulated agent delta text so far. */
  text: string;
  state: string;
  /** The kagent session object the pump used (tenant/context for recovery). */
  session: Session;
  startedAt: number;
};

class ActiveTurnRegistry {
  private turns = new Map<string /* sessionId */, Map<string /* turnId */, ActiveTurn>>();

  start(t: ActiveTurn) {
    let per = this.turns.get(t.sessionId);
    if (!per) {
      per = new Map();
      this.turns.set(t.sessionId, per);
    }
    per.set(t.turnId, t);
  }

  update(sessionId: string, turnId: string, patch: Partial<Pick<ActiveTurn, "text" | "state">>) {
    const t = this.turns.get(sessionId)?.get(turnId);
    if (!t) return;
    if (patch.text !== undefined) t.text = patch.text;
    if (patch.state !== undefined) t.state = patch.state;
  }

  end(sessionId: string, turnId: string) {
    this.turns.get(sessionId)?.delete(turnId);
    if (this.turns.get(sessionId)?.size === 0) this.turns.delete(sessionId);
  }

  /** Active turns for a session (for SSE attach re-emission). */
  active(sessionId: string): ActiveTurn[] {
    return [...(this.turns.get(sessionId)?.values() ?? [])];
  }
}

export const activeTurns = new ActiveTurnRegistry();
