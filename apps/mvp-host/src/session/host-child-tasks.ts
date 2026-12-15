import { randomUUID } from "node:crypto";
import { CHILD_TASK_LIMIT, CHILD_TASK_RESULT_EXCERPT_LIMIT, CreateChildTaskResponseSchema,
  type ChildTaskSummary, type CreateChildTaskResponse, type ListChildTasksResponse, type SessionEvent } from "@flyx/mvp-protocol";
import { CommandEngine } from "../orchestration/command-engine.js";
import { CatalogError, hashCatalogRequest, type CatalogCommand, type CatalogStore, type ProviderInstanceRecord, type WorkspaceRecord } from "../storage/catalog-store.js";
import type { CommandReceiptRow } from "../storage/db.js";
import { ExecutionStore } from "../storage/execution-store.js";
import type { HostTurnQueue } from "./host-turn-queue.js";

const CREATE = "session.createChildTask";
const QUEUE = "session.queueTurn";
const COMMAND_FORMAT = 2 as const;
const childRows = `SELECT c.*, s.workspace_id, s.active_turn_id, s.recovery_state,
  q.state AS queue_state, q.turn_id AS queue_turn_id, q.reason_code, q.auth_subject_id, q.start_command_id
  FROM host_child_tasks c JOIN sessions s ON s.id = c.child_session_id
  JOIN host_turn_queue q ON q.queue_id = c.queue_id AND q.session_id = c.child_session_id`;

type ChildTarget = { sessionId: string; parentTurnId: string };
type Destination = { workspace: WorkspaceRecord; provider: ProviderInstanceRecord };
type ChildRow = {
  child_session_id: string;
  parent_session_id: string;
  parent_turn_id: string;
  workspace_id: string;
  queue_id: string;
  created_at: string;
  active_turn_id: string | null;
  recovery_state: "idle" | "blocked";
  queue_state: "queued" | "blocked" | "cancelled" | "started";
  queue_turn_id: string | null;
  reason_code: string | null;
  auth_subject_id: string;
  start_command_id: string;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Stores only the relationship. The ordinary queued Turn owns execution and its result. */
export class HostChildTasks {
  private readonly engine: CommandEngine;
  private readonly execution: ExecutionStore;

  constructor(private readonly catalog: CatalogStore, private readonly queue: HostTurnQueue,
    private readonly publish: (events: readonly SessionEvent[]) => void) {
    this.engine = new CommandEngine(catalog.store);
    this.execution = new ExecutionStore(catalog.store);
  }

  private get db() { return this.catalog.db; }
  private get store() { return this.catalog.store; }

  isChildSession(sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM host_child_tasks WHERE child_session_id = ?").get(sessionId));
  }

  create(command: CatalogCommand & { requestHash: string }, input: ChildTarget & { prompt: string },
    resolveDestination: () => Destination, assertChildAccess: (sessionId: string) => void): CreateChildTaskResponse {
    const request = { ...command, method: CREATE, targetSessionId: input.sessionId, requestFormatVersion: COMMAND_FORMAT };
    const receipt = { commandId: command.commandId, targetSessionId: input.sessionId, state: "completed" as const };
    let childEvents: readonly SessionEvent[] = [];
    try {
      const committed = this.engine.commitRequest(request, (facts) => {
        this.assertParentTurn(input);
        if (facts.session?.status !== "active") throw new CatalogError("SESSION_ARCHIVED");
        const { count } = this.db.prepare("SELECT COUNT(*) AS count FROM host_child_tasks WHERE parent_session_id = ? AND parent_turn_id = ?")
          .get(input.sessionId, input.parentTurnId) as { count: number };
        if (count >= CHILD_TASK_LIMIT) throw new CatalogError("CHILD_TASK_LIMIT_REACHED");

        const destination = resolveDestination();
        const { workspaceId } = destination.workspace;
        const { providerInstanceId, provider } = destination.provider;
        const child = this.catalog.create({ ...command, commandId: `child-session:${randomUUID()}` }, {
          workspaceId, providerInstanceId, title: "Child task",
        }, destination);
        const sessionId = child.summary.sessionId;
        const queuedInput = { sessionId, prompt: input.prompt };
        const queued = this.queue.enqueueInTransaction({ ...command, commandId: `child-queue:${randomUUID()}`,
          requestHash: hashCatalogRequest(QUEUE, queuedInput, { sessionId, workspaceId, providerInstanceId, provider }),
        }, queuedInput);
        const { queueId, queuedAt } = queued.result.item;
        this.db.prepare(`INSERT INTO host_child_tasks (child_session_id, parent_session_id, parent_turn_id, queue_id, created_at)
          VALUES (?, ?, ?, ?, ?)`).run(sessionId, input.sessionId, input.parentTurnId, queueId, queuedAt);
        assertChildAccess(sessionId);
        childEvents = [...child.events, ...queued.events];

        const result: CreateChildTaskResponse = {
          sessionId: input.sessionId, receipt,
          child: { sessionId, parentTurnId: input.parentTurnId, workspaceId, queueId, createdAt: queuedAt, state: "queued" },
        };
        return { result, events: [{ type: "session.child.created", payload: { parentTurnId: input.parentTurnId } }],
          receipts: [{ ...request, state: receipt.state, response: result }] };
      });
      if (committed.reused) {
        const original = this.assertReceiptResponse(input.sessionId, command.commandId, committed.result);
        assertChildAccess(original.child.sessionId);
        return original;
      }
      try { this.publish([...childEvents, ...committed.events]); } catch { /* The stored events can be replayed. */ }
      this.queue.wake();
      return committed.result;
    } catch (error) {
      if (error instanceof Error && error.message === "COMMAND_ID_REUSED") throw new CatalogError(error.message);
      throw error;
    }
  }

  readCreateReceipt(receipt: CommandReceiptRow, assertChildAccess: (sessionId: string) => void): CreateChildTaskResponse {
    if (receipt.method !== CREATE || receipt.requestFormatVersion !== COMMAND_FORMAT || receipt.state !== "completed" || !receipt.targetSessionId) {
      throw new CatalogError("CHILD_TASK_RECEIPT_INVALID");
    }
    const result = this.assertReceiptResponse(receipt.targetSessionId, receipt.commandId, receipt.response);
    assertChildAccess(result.child.sessionId);
    return result;
  }

  list(input: ChildTarget, canReadChild: (sessionId: string) => boolean,
    projectText: (sessionId: string, text: string) => string): ListChildTasksResponse {
    this.assertParentTurn(input);
    const rows = this.db.prepare(`${childRows} WHERE c.parent_session_id = ? AND c.parent_turn_id = ?
      ORDER BY c.created_at, c.child_session_id LIMIT ?`).all(input.sessionId, input.parentTurnId, CHILD_TASK_LIMIT) as ChildRow[];
    const children = rows.filter((row) => canReadChild(row.child_session_id)).map((row) => this.project(row, projectText));
    return { ...input, children };
  }

  private assertParentTurn(input: ChildTarget): void {
    if (this.store.getTurn(input.parentTurnId)?.sessionId !== input.sessionId) throw new CatalogError("CHILD_PARENT_TURN_NOT_FOUND");
  }

  private assertReceiptResponse(sessionId: string, commandId: string, value: unknown): CreateChildTaskResponse {
    const parsed = CreateChildTaskResponseSchema.safeParse(value);
    if (!parsed.success || parsed.data.sessionId !== sessionId || parsed.data.receipt.commandId !== commandId
      || parsed.data.receipt.state !== "completed") throw new CatalogError("CHILD_TASK_RECEIPT_INVALID");
    const { child } = parsed.data;
    const row = this.db.prepare(`${childRows} WHERE c.child_session_id = ? AND c.parent_session_id = ?`)
      .get(child.sessionId, sessionId) as ChildRow | undefined;
    if (!row || row.parent_turn_id !== child.parentTurnId || row.queue_id !== child.queueId || row.workspace_id !== child.workspaceId
      || row.created_at !== child.createdAt || this.store.getTurn(row.parent_turn_id)?.sessionId !== sessionId) {
      throw new CatalogError("CHILD_TASK_RECEIPT_INVALID");
    }
    return parsed.data;
  }

  private project(row: ChildRow, projectText: (sessionId: string, text: string) => string): ChildTaskSummary {
    const base = { sessionId: row.child_session_id, parentTurnId: row.parent_turn_id, workspaceId: row.workspace_id,
      queueId: row.queue_id, createdAt: row.created_at };
    const receipt = this.store.getCommandReceipt(row.auth_subject_id, row.start_command_id);
    const response = asRecord(receipt?.response);
    const receiptTurnId = typeof response?.turnId === "string" ? response.turnId : undefined;
    const turnId = row.queue_turn_id ?? receiptTurnId;
    const turn = turnId ? this.store.getTurn(turnId) : undefined;

    if (!receipt && row.queue_state !== "started") {
      return { ...base, state: row.queue_state, ...(row.reason_code ? { reasonCode: row.reason_code } : {}) };
    }
    if (!turn || turn.sessionId !== row.child_session_id || turn.authSubjectId !== row.auth_subject_id || turn.commandId !== row.start_command_id
      || !receipt || receipt.targetSessionId !== row.child_session_id || receipt.method !== "session.startTurn"
      || receipt.requestFormatVersion !== COMMAND_FORMAT || receipt.requestHash !== turn.requestHash || receiptTurnId !== turn.id) {
      return { ...base, state: "outcome_unknown", reasonCode: "CHILD_START_RECEIPT_UNVERIFIED" };
    }
    const original = { ...base, turnId: turn.id };
    // A later Turn may block the same Session. Only recovery of this original Turn qualifies its result.
    const requiresRecovery = row.recovery_state === "blocked" && row.active_turn_id === turn.id;
    if (turn.status === "completed" || turn.status === "failed" || turn.status === "cancelled") {
      const intents = this.execution.forCommand(row.auth_subject_id, row.start_command_id);
      if (receipt.state !== turn.status || !intents.some((intent) => intent.kind === "start_turn")
        || intents.some((intent) => intent.state !== "settled" || intent.turnId !== turn.id || intent.sessionId !== turn.sessionId
          || intent.requestHash !== turn.requestHash || intent.requestFormatVersion !== COMMAND_FORMAT)) {
        return { ...original, state: "outcome_unknown", reasonCode: "CHILD_OUTCOME_UNVERIFIED" };
      }
      const result = turn.status === "completed" ? this.completedText(turn.sessionId, turn.id, response) : undefined;
      const resultExcerpt = result ? projectText(turn.sessionId, result).slice(0, CHILD_TASK_RESULT_EXCERPT_LIMIT) : undefined;
      return { ...original, state: turn.status, ...(resultExcerpt ? { resultExcerpt } : {}),
        ...(requiresRecovery ? { reasonCode: "RECOVERY_BLOCKED" } : {}) };
    }
    if (requiresRecovery || turn.status === "outcome_unknown" || receipt.state !== "accepted") {
      return { ...original, state: "outcome_unknown", reasonCode: requiresRecovery ? "RECOVERY_BLOCKED" : "CHILD_OUTCOME_UNVERIFIED" };
    }
    return { ...original, state: turn.status === "interrupting" ? "running" : turn.status };
  }

  private completedText(sessionId: string, turnId: string, response: Record<string, unknown> | undefined): string | undefined {
    if (typeof response?.result === "string" && response.result) return response.result;
    const item = this.store.getTimelineItem(sessionId, `result-${turnId}`);
    const message = item?.kind === "system" && item.status === "completed" ? asRecord(item.content)?.message : undefined;
    return typeof message === "string" ? message : undefined;
  }
}
