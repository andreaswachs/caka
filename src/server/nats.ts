/**
 * NATS JetStream event bus for chat turns.
 *
 * Why a queue at all: a chat turn is a long-lived stream (tens of seconds to
 * minutes). If the browser tab disconnects mid-turn, the A2A stream from the
 * controller is still producing events — those events are published to NATS
 * under the session's subject and persist (per-consumer interest) until the
 * browser reconnects and replays them. Without this, every refresh mid-turn
 * loses the turn's tail; with it, the SSE endpoint can be reattached with
 * `Last-Event-ID` semantics via the JetStream consumer's stream sequence.
 *
 * Stream layout:
 *   stream  CHAT, subjects chat.session.>, interest retention, 24h max age.
 *   consumer per (session, client): durable name `sess-<session>-<clientKey>`
 *   subject: chat.session.<sessionId>
 *
 * The interest retention means: while a browser tab holds its consumer, the
 * turn's events are retained for it; once it acks through everything (or the
 * turn ends and it has consumed to the head), NATS drops them. A reconnect
 * with a different consumer picks up from the stream position it knows.
 *
 * Because a mid-turn disconnect is the exact case this exists for, each SSE
 * connection owns its consumer and deletes it on close — events published
 * while nobody is watching are not retained (nothing can attach to them
 * later anyway without having the position; history re-fetches go through
 * the controller's ListTasks, which is the source of truth).
 */

import {
  connect,
  AckPolicy,
  DeliverPolicy,
  RetentionPolicy,
  StorageType,
  type NatsConnection,
  type JetStreamManager,
  type JetStreamClient,
  type JsMsg,
} from "nats";

export const STREAM = "CHAT";
export const subject = (sessionId: string) => `chat.session.${sessionId}`;

export type ChatEvent =
  | { type: "turn_start"; taskId: string; contextId: string; text?: string }
  | {
      /** A lifecycle narration point: what kagent/ATE is doing for this turn. */
      type: "phase";
      taskId: string;
      phase: string;
      detail?: string;
      /** ms since turn_start — lets the UI show elapsed time per phase. */
      elapsedMs: number;
    }
  | { type: "status"; taskId: string; state: string; message?: string }
  | { type: "delta"; taskId: string; artifactId: string; text: string; append: boolean }
  | { type: "turn_end"; taskId: string; state: string; usage?: Usage }
  | { type: "error"; taskId?: string; message: string; code?: number };

export type Usage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
};

export type NatsConfig = {
  url: string;
  user?: string;
  password?: string;
};

export class EventBus {
  private nc!: NatsConnection;
  private jsm!: JetStreamManager;
  private js!: JetStreamClient;
  private _ready: Promise<void> | null = null;

  constructor(private cfg: NatsConfig) {}

  /** Connect and ensure the stream exists. Idempotent; safe to call repeatedly. */
  async ready(): Promise<void> {
    this._ready ??= this.init();
    return this._ready;
  }

  private async init() {
    // Credentials may arrive as separate fields (NATS_USER/NATS_PASSWORD) or
    // embedded in the URL. The URL parser trips on passwords containing "@" or
    // ":" — split them out so both forms work identically.
    let url = this.cfg.url;
    let user = this.cfg.user;
    let pass = this.cfg.password;
    const credMatch = /^(nats:\/\/)([^:/]+):([^@]*)@(.+)$/.exec(url);
    if (credMatch && !user) {
      user = credMatch[2];
      pass = credMatch[3];
      url = `${credMatch[1]}${credMatch[4]}`;
    }
    this.nc = await connect({
      servers: url,
      user,
      pass,
      maxReconnectAttempts: -1,
      reconnectTimeWait: 1000,
    });
    this.jsm = await this.nc.jetstreamManager();
    this.js = this.nc.jetstream();

    // (void)self-subscription so unhandled errors don't crash the process
    this.nc.closed().then(err => {
      if (err) console.error("[nats] connection closed:", err.message);
    }).catch(() => {});

    await this.ensureStream();
  }

  private async ensureStream() {
    const cfg = {
      name: STREAM,
      subjects: [`${subject("*")}`],
      retention: RetentionPolicy.Interest,
      storage: StorageType.File,
      max_age: 24 * 60 * 60 * 1e9, // 24h
      num_replicas: 1,
    };
    try {
      await this.jsm.streams.info(STREAM);
    } catch {
      await this.jsm.streams.add(cfg);
    }
  }

  /** Publish a chat event for a session. */
  async publish(sessionId: string, event: ChatEvent): Promise<void> {
    await this.ready();
    const data = new TextEncoder().encode(JSON.stringify(event));
    await this.js.publish(subject(sessionId), data);
  }

  /**
   * Subscribe to a session's events from a given stream sequence.
   * Returns the consumer handle; call `stop()` to close and delete it.
   * `onEvent` receives each event with its JetStream stream sequence.
   */
  async subscribe(
    sessionId: string,
    clientKey: string,
    fromSeq: number,
    onEvent: (event: ChatEvent, seq: number) => void,
    onError: (err: Error) => void,
  ): Promise<{ stop: () => Promise<void> }> {
    await this.ready();
    const durable = consumerName(sessionId, clientKey);
    const subj = subject(sessionId);

    // Create-or-update the durable consumer pinned to this client's position.
    try {
      await this.jsm.consumers.add(STREAM, {
        durable_name: durable,
        filter_subject: subj,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: fromSeq > 1 ? DeliverPolicy.StartSequence : DeliverPolicy.All,
        opt_start_seq: fromSeq > 1 ? fromSeq : undefined,
        inactive_threshold: 5 * 60 * 1e9, // auto-cleanup 5min after the tab goes away
      });
    } catch (e) {
      // If the consumer exists at a different position, recreate it.
      await this.jsm.consumers.delete(STREAM, durable).catch(() => {});
      await this.jsm.consumers.add(STREAM, {
        durable_name: durable,
        filter_subject: subj,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: fromSeq > 1 ? DeliverPolicy.StartSequence : DeliverPolicy.All,
        opt_start_seq: fromSeq > 1 ? fromSeq : undefined,
        inactive_threshold: 5 * 60 * 1e9,
      });
    }

    const consumer = await this.js.consumers.get(STREAM, durable);
    let running = true;
    const done = (async () => {
      try {
        const iter = await consumer.consume({ expires: 30_000 });
        for await (const m of iter as AsyncIterable<JsMsg>) {
          if (!running) break;
          try {
            const event = JSON.parse(new TextDecoder().decode(m.data)) as ChatEvent;
            onEvent(event, m.seq);
            m.ack();
          } catch {
            m.term();
          }
        }
      } catch (e) {
        if (running) onError(e instanceof Error ? e : new Error(String(e)));
      }
    })();

    return {
      stop: async () => {
        running = false;
        await consumer.delete().catch(() => {});
        await done.catch(() => {});
      },
    };
  }

  async close() {
    if (this.nc && !this.nc.isClosed()) await this.nc.drain();
  }
}

/** Durable consumer names are ASCII-safe and bounded. */
function consumerName(sessionId: string, clientKey: string): string {
  return `c-${sessionId}-${clientKey}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 220);
}
