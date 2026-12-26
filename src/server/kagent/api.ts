/**
 * Typed kagent API surface on top of the raw gRPC-Web transport.
 *
 * Only what the frontend needs: agents, sessions, and the A2A chat flow.
 * Mirrors the controller's proto services (kagent.api.v1.*, lf.a2a.v1.A2AService).
 */

import { create } from "@bufbuild/protobuf";
import { KagentClient, A2A_HEADERS, agentTenant, GrpcError, GRPC_STATUS } from "./grpc";
import {
  ListAgentsRequestSchema,
  ListAgentsResponseSchema,
  type Agent,
} from "@/generated/kagent/api/v1/agents_pb";
import {
  ListSessionsRequestSchema,
  ListSessionsResponseSchema,
  CreateSessionRequestSchema,
  CreateSessionResponseSchema,
  GetSessionRequestSchema,
  GetSessionResponseSchema,
  DeleteSessionRequestSchema,
  DeleteSessionResponseSchema,
  UpdateSessionNameRequestSchema,
  UpdateSessionNameResponseSchema,
  RevertSessionRequestSchema,
  RevertSessionResponseSchema,
  type Session,
} from "@/generated/kagent/api/v1/sessions_pb";
import {
  GetVersionRequestSchema,
  GetVersionResponseSchema,
} from "@/generated/kagent/api/v1/system_pb";
import {
  ListCheckpointsRequestSchema,
  ListCheckpointsResponseSchema,
  CreateCheckpointRequestSchema,
  CreateCheckpointResponseSchema,
} from "@/generated/kagent/api/v1/checkpoints_pb";
import {
  MessageSchema,
  PartSchema,
  SubscribeToTaskRequestSchema,
  SendMessageRequestSchema,
  SendMessageResponseSchema,
  GetTaskRequestSchema,
  TaskSchema,
  ListTasksRequestSchema,
  ListTasksResponseSchema,
  CancelTaskRequestSchema,
  StreamResponseSchema,
  Role,
  TaskState,
  type Task,
  type Artifact,
  type Part,
  type Message as A2AMessage,
} from "@/generated/a2a_pb";

export type { Agent, Session, Task, Artifact, Part, A2AMessage };
export { Role, TaskState, GrpcError, GRPC_STATUS, agentTenant };

const AGENT_SVC = "kagent.api.v1.AgentService";
const SESSION_SVC = "kagent.api.v1.SessionService";
const SYSTEM_SVC = "kagent.api.v1.SystemService";
const CHECKPOINT_SVC = "kagent.api.v1.CheckpointService";
const A2A_SVC = "lf.a2a.v1.A2AService";

export type KagentApiConfig = {
  baseUrl: string;
  userId: string;
  token?: string;
};

export class KagentApi {
  private client: KagentClient;

  constructor(cfg: KagentApiConfig) {
    this.client = new KagentClient({ baseUrl: cfg.baseUrl, userId: cfg.userId, token: cfg.token });
  }

  // ── System ─────────────────────────────────────────────────────────

  async getVersion(): Promise<{ version: string; commit: string }> {
    const res = await this.client.unary(
      SYSTEM_SVC,
      "GetVersion",
      GetVersionRequestSchema,
      GetVersionResponseSchema,
      create(GetVersionRequestSchema, {}),
    );
    return { version: res.kagentVersion, commit: res.gitCommit };
  }

  // ── Agents ─────────────────────────────────────────────────────────

  async listAgents(): Promise<Agent[]> {
    const res = await this.client.unary(
      AGENT_SVC,
      "ListAgents",
      ListAgentsRequestSchema,
      ListAgentsResponseSchema,
      create(ListAgentsRequestSchema, {}),
    );
    return res.agents;
  }

  /** Human-readable info extracted from an Agent's StructuredObject. */
  agentInfo(agent: Agent): {
    namespace: string;
    name: string;
    displayName: string;
    description?: string;
    model?: string;
  } {
    const meta = (agent.resource?.value as Record<string, any> | undefined) ?? {};
    const spec = (meta.spec ?? {}) as Record<string, any>;
    const metadata = (meta.metadata ?? {}) as Record<string, any>;
    return {
      namespace: agent.ref?.namespace ?? "",
      name: agent.ref?.name ?? "",
      displayName: (spec.displayName as string) || metadata.name || agent.ref?.name || "",
      description: spec.description as string | undefined,
      model: (spec.modelConfig?.name as string) || undefined,
    };
  }

  // ── Sessions ───────────────────────────────────────────────────────

  async listSessions(allCreators = false): Promise<Session[]> {
    const res = await this.client.unary(
      SESSION_SVC,
      "ListSessions",
      ListSessionsRequestSchema,
      ListSessionsResponseSchema,
      create(ListSessionsRequestSchema, { allCreators }),
    );
    return res.sessions;
  }

  async createSession(
    name: string,
    agentRef: { namespace: string; name: string },
    requestId: string,
  ): Promise<Session> {
    const res = await this.client.unary(
      SESSION_SVC,
      "CreateSession",
      CreateSessionRequestSchema,
      CreateSessionResponseSchema,
      create(CreateSessionRequestSchema, {
        requestId,
        agent: { namespace: agentRef.namespace, name: agentRef.name },
        name: name || "",
      }),
    );
    return res.session!;
  }

  async getSession(sessionId: string): Promise<Session> {
    const res = await this.client.unary(
      SESSION_SVC,
      "GetSession",
      GetSessionRequestSchema,
      GetSessionResponseSchema,
      create(GetSessionRequestSchema, { sessionId }),
    );
    return res.session!;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.client.unary(
      SESSION_SVC,
      "DeleteSession",
      DeleteSessionRequestSchema,
      DeleteSessionResponseSchema,
      create(DeleteSessionRequestSchema, { sessionId }),
      undefined,
      { retries: 5 },
    );
  }

  async renameSession(sessionId: string, name: string): Promise<Session> {
    const res = await this.client.unary(
      SESSION_SVC,
      "UpdateSessionName",
      UpdateSessionNameRequestSchema,
      UpdateSessionNameResponseSchema,
      create(UpdateSessionNameRequestSchema, { sessionId, name }),
    );
    return res.session!;
  }

  async revertSession(sessionId: string): Promise<Session> {
    const res = await this.client.unary(
      SESSION_SVC,
      "RevertSession",
      RevertSessionRequestSchema,
      RevertSessionResponseSchema,
      create(RevertSessionRequestSchema, { sessionId }),
    );
    return res.session!;
  }

  async listCheckpoints(sessionId: string) {
    const res = await this.client.unary(
      CHECKPOINT_SVC,
      "ListCheckpoints",
      ListCheckpointsRequestSchema,
      ListCheckpointsResponseSchema,
      create(ListCheckpointsRequestSchema, { sessionId }),
    );
    return res.checkpoints;
  }

  async createCheckpoint(sessionId: string, name: string) {
    const res = await this.client.unary(
      CHECKPOINT_SVC,
      "CreateCheckpoint",
      CreateCheckpointRequestSchema,
      CreateCheckpointResponseSchema,
      create(CreateCheckpointRequestSchema, { sessionId, requestId: crypto.randomUUID() }),
    );
    return res.checkpoint!;
  }

  // ── A2A chat ────────────────────────────────────────────────────────

  private a2aTenant(session: Session): string {
    const ref = session.agent?.ref;
    if (!ref) throw new GrpcError(GRPC_STATUS.INVALID_ARGUMENT, "session has no agent reference");
    return agentTenant(ref.namespace, ref.name);
  }

  private userMessage(session: Session, text: string): A2AMessage {
    return create(MessageSchema, {
      messageId: crypto.randomUUID(),
      contextId: session.contextId || session.id,
      role: Role.USER,
      parts: [create(PartSchema, { content: { case: "text", value: text } })],
    });
  }

  /**
   * Send a user message; returns the task immediately (not waiting for the turn).
   * A `FAILED_PRECONDITION` (the session's actor is mid-lifecycle — e.g. the
   * placement that follows session creation, or an actor resume still settling)
   * is retried for up to 20s: the wake window. Callers see the error only when
   * the session is genuinely stuck.
   */
  async sendMessage(session: Session, text: string, returnImmediately = true): Promise<Task> {
    const req = create(SendMessageRequestSchema, {
      tenant: this.a2aTenant(session),
      message: this.userMessage(session, text),
      configuration: { returnImmediately },
    });
    const deadline = Date.now() + 20_000;
    let lastErr: unknown;
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      try {
        const res = await this.client.unary(
          A2A_SVC,
          "SendMessage",
          SendMessageRequestSchema,
          SendMessageResponseSchema,
          req,
          A2A_HEADERS,
        );
        if (res.payload.case === "task" && res.payload.value) return res.payload.value;
        throw new GrpcError(GRPC_STATUS.INTERNAL, "send returned a message, not a task");
      } catch (e) {
        lastErr = e;
        const retryable = e instanceof GrpcError && e.code === GRPC_STATUS.FAILED_PRECONDITION;
        if (!retryable) throw e;
        // fresh message id per retry — the old id is already rejected
        req.message = this.userMessage(session, text);
        await new Promise(r => setTimeout(r, attempt < 5 ? 500 * (attempt + 1) : 2000));
      }
    }
    throw lastErr ?? new GrpcError(GRPC_STATUS.FAILED_PRECONDITION, "send: session busy for over 20s");
  }

  /**
   * Send a user message and stream the agent's progress as A2A events.
   * Yields each StreamResponse payload (task | statusUpdate | artifactUpdate).
   */
  async *sendStreamingMessage(
    session: Session,
    text: string,
  ): AsyncGenerator<{ case: string; value?: any }, void, unknown> {
    const req = create(SendMessageRequestSchema, {
      tenant: this.a2aTenant(session),
      message: this.userMessage(session, text),
    });
    for await (const res of this.client.stream(
      A2A_SVC,
      "SendStreamingMessage",
      SendMessageRequestSchema,
      StreamResponseSchema,
      req,
      A2A_HEADERS,
    )) {
      yield { case: res.payload.case ?? "", value: res.payload.value };
    }
  }

  /** Follow a running task's A2A events (task/statusUpdate/artifactUpdate frames). */
  async *subscribeToTask(
    session: Session,
    taskId: string,
  ): AsyncGenerator<{ case: string; value?: any }, void, unknown> {
    const req = create(SubscribeToTaskRequestSchema, {
      tenant: this.a2aTenant(session),
      id: taskId,
    });
    for await (const res of this.client.stream(
      A2A_SVC,
      "SubscribeToTask",
      SubscribeToTaskRequestSchema,
      StreamResponseSchema,
      req,
      A2A_HEADERS,
    )) {
      yield { case: res.payload.case ?? "", value: res.payload.value };
    }
  }

  async getTask(session: Session, taskId: string, historyLength?: number): Promise<Task> {
    const res = await this.client.unary(
      A2A_SVC,
      "GetTask",
      GetTaskRequestSchema,
      TaskSchema,
      create(GetTaskRequestSchema, {
        tenant: this.a2aTenant(session),
        id: taskId,
        historyLength,
      }),
      A2A_HEADERS,
    );
    return res;
  }

  /** Full conversation history for a session (follows all pages). */
  async listTasks(
    session: Session,
    opts?: { historyLength?: number; includeArtifacts?: boolean },
  ): Promise<Task[]> {
    const tenant = this.a2aTenant(session);
    const tasks: Task[] = [];
    let pageToken: string | undefined;
    let guard = 0;
    do {
      const res = await this.client.unary(
        A2A_SVC,
        "ListTasks",
        ListTasksRequestSchema,
        ListTasksResponseSchema,
        create(ListTasksRequestSchema, {
          tenant,
          contextId: session.contextId || session.id,
          pageToken,
          pageSize: 100,
          historyLength: opts?.historyLength ?? -1,
          includeArtifacts: opts?.includeArtifacts ?? true,
        }),
        A2A_HEADERS,
      );
      tasks.push(...res.tasks);
      pageToken = res.nextPageToken || undefined;
    } while (pageToken && ++guard < 50);
    return tasks;
  }

  async cancelTask(session: Session, taskId: string): Promise<Task> {
    const res = await this.client.unary(
      A2A_SVC,
      "CancelTask",
      CancelTaskRequestSchema,
      TaskSchema,
      create(CancelTaskRequestSchema, {
        tenant: this.a2aTenant(session),
        id: taskId,
      }),
      A2A_HEADERS,
    );
    return res;
  }
}
