/**
 * Tracks BFF-owned turn ids → kagent task ids.
 *
 * The POST /messages returns a BFF-generated turn id immediately (before the
 * kagent SendMessage call completes — waking the session actor takes seconds),
 * so SSE events can all be keyed by the turn id the client already knows.
 * The kagent task id only exists once SendMessage returns; this map lets the
 * cancel route translate a turn id back to the cancellable task.
 *
 * Single-replica in-memory state: a BFF restart loses the binding (cancel
 * then fails gracefully); turn completion itself never depended on it.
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
