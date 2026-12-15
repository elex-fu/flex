import { createHash, randomUUID } from "node:crypto";
import type { ListQueuedTurnsResponse, ResumeQueuedTurnsResponse, SessionEvent, TurnQueueItem, TurnQueueItemResponse } from "@flyx/mvp-protocol";
import { CommandEngine } from "../orchestration/command-engine.js";
import type { CommandCommit, CommandFacts, DecisionClock } from "../orchestration/command-contract.js";
import type { SqliteStore } from "../storage/db.js";

const PAUSE_KEY_PREFIX = "host-turn-queue-paused/v1/";
const MAX_PENDING = 25;
const RECENT_TERMINAL = 50;
const MAX_PROMOTING = 8;
const PROMPT_EXCERPT_LENGTH = 256;
const QUEUE_CHANGED = { type: "session.turn_queue.changed", payload: {} };

export type PendingTurnQueueItem = { queueId: string; sessionId: string; authSubjectId: string; prompt: string; startCommandId: string; itemRevision: number };
export type TurnQueuePromotion = { status: "started"; turnId: string }
  | { status: "defer"; reasonCode?: string } | { status: "blocked"; reasonCode: string };
type HostTurnQueueOptions = {
  store: SqliteStore;
  promote: (item: PendingTurnQueueItem) => Promise<TurnQueuePromotion>;
  admissionReady?: () => boolean;
  publish?: (event: SessionEvent) => void;
  pollMs?: number;
};
type QueueCommand = { authSubjectId: string; commandId: string; requestHash: string };
type EnqueueInput = { sessionId: string; prompt: string; expectedRevision?: number };
type QueueReceipt = TurnQueueItemResponse["receipt"];
type QueueMutation = "session.queueTurn" | "session.cancelQueuedTurn" | "session.resumeQueuedTurns" | "session.editQueuedTurn" | "session.moveQueuedTurn";
type RawItem = {
  ordinal: number; position: number; item_revision: number; queue_id: string; session_id: string; auth_subject_id: string; start_command_id: string;
  prompt: string | null; state: TurnQueueItem["state"]; turn_id: string | null; reason_code: string | null; queued_at: string;
};

export class TurnQueueError extends Error {
  constructor(readonly code: string) { super(code); }
}

function itemView(row: RawItem): TurnQueueItem {
  return { queueId: row.queue_id, sessionId: row.session_id, queuedAt: row.queued_at, state: row.state,
    ...(row.turn_id ? { turnId: row.turn_id } : {}), ...(row.reason_code ? { reasonCode: row.reason_code } : {}) };
}

function reason(code: string | undefined): string | null {
  return code && /^[A-Z][A-Z0-9_]{0,127}$/.test(code) ? code : null;
}

function fingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function queueVersion(sessionId: string, queued: readonly RawItem[]): string {
  return fingerprint([sessionId, queued.map((item) => [item.queue_id, item.item_revision])]);
}

function samePendingItem(row: RawItem | undefined, item: PendingTurnQueueItem): row is RawItem {
  return row?.state === "queued" && row.auth_subject_id === item.authSubjectId && row.start_command_id === item.startCommandId
    && row.item_revision === item.itemRevision && row.prompt === item.prompt;
}

/** Owns queued input only. The original Session command/intent owns native execution and recovery. */
export class HostTurnQueue {
  private readonly store: SqliteStore;
  private readonly engine: CommandEngine;
  private readonly promotions = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private detachCommit: (() => void) | undefined;
  private scanCursor = 0;
  private wakeScheduled = false;
  private stopping = false;
  private sealed = false;

  constructor(private readonly options: HostTurnQueueOptions) {
    this.store = options.store;
    this.engine = new CommandEngine(options.store);
  }

  list(sessionId: string, projectPrompt?: (prompt: string) => string): ListQueuedTurnsResponse {
    const pending = this.store.db.prepare(`SELECT * FROM host_turn_queue
      WHERE session_id = ? AND state IN ('queued', 'blocked') ORDER BY position, ordinal`).all(sessionId) as RawItem[];
    const recent = this.store.db.prepare(`SELECT * FROM host_turn_queue
      WHERE session_id = ? AND state IN ('started', 'cancelled') ORDER BY ordinal DESC LIMIT ?`).all(sessionId, RECENT_TERMINAL) as RawItem[];
    const pauseVersion = this.pauseVersion(sessionId);
    const paused = pauseVersion !== undefined;
    if (!projectPrompt) return { sessionId, paused, items: [...pending, ...recent].map(itemView) };
    const items = pending.map((row) => {
      const item = itemView(row);
      const editable = row.state === "queued" && !this.startReceipt(row);
      return { ...item, ...(editable ? { itemRevision: row.item_revision } : {}),
        ...(row.prompt === null ? {} : { promptExcerpt: projectPrompt(row.prompt).slice(0, PROMPT_EXCERPT_LENGTH) }) };
    });
    return { sessionId, paused, ...(paused ? { pauseVersion } : {}),
      queueVersion: queueVersion(sessionId, pending.filter((row) => row.state === "queued")), items: [...items, ...recent.map(itemView)] };
  }

  hasPending(sessionId: string): boolean {
    return Boolean(this.store.db.prepare("SELECT 1 FROM host_turn_queue WHERE session_id = ? AND state = 'queued' LIMIT 1").get(sessionId));
  }

  enqueue(command: QueueCommand, input: EnqueueInput): TurnQueueItemResponse {
    return this.finishMutation(this.commitEnqueue(command, input));
  }

  /** The surrounding transaction publishes these events and wakes the queue after COMMIT. */
  enqueueInTransaction(command: QueueCommand, input: EnqueueInput): CommandCommit<TurnQueueItemResponse> {
    if (!this.store.db.inTransaction) throw new TurnQueueError("QUEUE_OUTER_TRANSACTION_REQUIRED");
    return this.commitEnqueue(command, input);
  }

  private commitEnqueue(command: QueueCommand, input: EnqueueInput): CommandCommit<TurnQueueItemResponse> {
    const { sessionId } = input;
    return this.commit("session.queueTurn", command, sessionId, (facts, clock, receipt) => {
      if (facts.session?.status === "archived") throw new TurnQueueError("SESSION_ARCHIVED");
      if (input.expectedRevision !== undefined && facts.session?.revision !== input.expectedRevision) throw new TurnQueueError("SESSION_REVISION_CONFLICT");
      const { count } = this.store.db.prepare(`SELECT COUNT(*) AS count FROM host_turn_queue
        WHERE session_id = ? AND state IN ('queued', 'blocked')`).get(sessionId) as { count: number };
      if (count >= MAX_PENDING) throw new TurnQueueError("TURN_QUEUE_FULL");
      const queueId = randomUUID(), queuedAt = clock.now();
      // Separate unguessable identity for the same actor's original start command.
      const startCommandId = `queue-start:${randomUUID()}`;
      this.store.db.prepare(`INSERT INTO host_turn_queue
        (queue_id, session_id, auth_subject_id, start_command_id, prompt, state, queued_at, position)
        VALUES (?, ?, ?, ?, ?, 'queued', ?, (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM host_turn_queue))`)
        .run(queueId, sessionId, command.authSubjectId, startCommandId, input.prompt, queuedAt);
      return { sessionId, item: { queueId, sessionId, queuedAt, state: "queued" }, receipt };
    });
  }

  cancel(command: QueueCommand, input: { sessionId: string; queueId: string }): TurnQueueItemResponse {
    return this.finishMutation(this.commit("session.cancelQueuedTurn", command, input.sessionId, (_facts, _clock, receipt) => {
      const row = this.get(input.queueId, input.sessionId);
      if (!row) throw new TurnQueueError("QUEUE_ITEM_NOT_FOUND");
      if (row.state === "started") throw new TurnQueueError("QUEUE_ITEM_ALREADY_STARTED");
      if (this.startReceipt(row)) throw new TurnQueueError("QUEUE_ITEM_PROMOTING");
      this.store.db.prepare("UPDATE host_turn_queue SET state = 'cancelled', prompt = NULL, reason_code = NULL WHERE queue_id = ?").run(row.queue_id);
      return { sessionId: input.sessionId, item: itemView({ ...row, state: "cancelled", reason_code: null }), receipt };
    }));
  }

  edit(command: QueueCommand, input: { sessionId: string; queueId: string; prompt: string; expectedItemRevision: number }): TurnQueueItemResponse {
    return this.finishMutation(this.commit("session.editQueuedTurn", command, input.sessionId, (facts, _clock, receipt) => {
      if (facts.session?.status === "archived") throw new TurnQueueError("SESSION_ARCHIVED");
      const row = this.editableItem(input.queueId, input.sessionId);
      if (row.item_revision !== input.expectedItemRevision) throw new TurnQueueError("QUEUE_ITEM_REVISION_CONFLICT");
      this.store.db.prepare(`UPDATE host_turn_queue SET prompt = ?, item_revision = item_revision + 1, reason_code = NULL
        WHERE queue_id = ?`).run(input.prompt, row.queue_id);
      return { sessionId: input.sessionId, item: itemView({ ...row, reason_code: null }), receipt };
    }));
  }

  move(command: QueueCommand, input: { sessionId: string; queueId: string; beforeQueueId: string | null; expectedQueueVersion: string }): TurnQueueItemResponse {
    const { sessionId, queueId, beforeQueueId, expectedQueueVersion } = input;
    return this.finishMutation(this.commit("session.moveQueuedTurn", command, sessionId, (facts, _clock, receipt) => {
      if (facts.session?.status === "archived") throw new TurnQueueError("SESSION_ARCHIVED");
      const row = this.editableItem(queueId, sessionId);
      const queued = this.store.db.prepare(`SELECT * FROM host_turn_queue WHERE session_id = ? AND state = 'queued'
        ORDER BY position, ordinal`).all(sessionId) as RawItem[];
      if (queueVersion(sessionId, queued) !== expectedQueueVersion) throw new TurnQueueError("QUEUE_ORDER_CONFLICT");
      if (queueId === beforeQueueId) return { sessionId, item: itemView(row), receipt };
      const reordered = queued.filter((item) => item.queue_id !== queueId);
      const before = beforeQueueId === null ? reordered.length : reordered.findIndex((item) => item.queue_id === beforeQueueId);
      if (before < 0) throw new TurnQueueError("QUEUE_MOVE_ANCHOR_NOT_PENDING");
      reordered.splice(before, 0, row);
      const changed = reordered.map((item, index) => ({ item, position: queued[index]!.position }))
        .filter(({ item, position }) => item.position !== position);
      const update = this.store.db.prepare(`UPDATE host_turn_queue SET position = ?, item_revision = item_revision + 1, reason_code = NULL
        WHERE queue_id = ?`);
      for (const { item, position } of changed) {
        if (this.startReceipt(item)) throw new TurnQueueError("QUEUE_ITEM_PROMOTING");
        update.run(position, item.queue_id);
      }
      return { sessionId, item: itemView(this.get(queueId, sessionId)!), receipt };
    }));
  }

  resume(command: QueueCommand, input: { sessionId: string; expectedPauseVersion?: string }): ResumeQueuedTurnsResponse {
    return this.finishMutation(this.commit("session.resumeQueuedTurns", command, input.sessionId, (facts, _clock, receipt) => {
      if (facts.session?.status === "archived") throw new TurnQueueError("SESSION_ARCHIVED");
      const currentVersion = this.pauseVersion(input.sessionId);
      if (currentVersion !== undefined && input.expectedPauseVersion === undefined) throw new TurnQueueError("QUEUE_PAUSE_VERSION_REQUIRED");
      if (currentVersion !== input.expectedPauseVersion) throw new TurnQueueError("QUEUE_PAUSE_CONFLICT");
      if (currentVersion !== undefined) this.store.db.prepare("DELETE FROM host_state WHERE key = ?").run(PAUSE_KEY_PREFIX + input.sessionId);
      return { sessionId: input.sessionId, paused: false, receipt };
    }));
  }

  pause(sessionId: string): void {
    this.store.assertWriterOwner();
    if (this.hasPending(sessionId)) {
      this.store.db.prepare(`INSERT INTO host_state(key, value_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
        .run(PAUSE_KEY_PREFIX + sessionId, JSON.stringify(randomUUID()), new Date().toISOString());
    }
  }

  /** Recheck inside the normal Session start command's synchronous commit. */
  assertPromotable(item: PendingTurnQueueItem): void {
    if (this.stopping) throw new TurnQueueError("HOST_DRAINING");
    const row = this.get(item.queueId, item.sessionId);
    if (!samePendingItem(row, item) || !this.isHead(item)) {
      throw new TurnQueueError("QUEUE_ITEM_NOT_PENDING");
    }
    if (this.pauseVersion(item.sessionId) !== undefined) throw new TurnQueueError("QUEUE_PAUSED");
  }

  start(): void {
    if (this.timer || this.stopping) return;
    this.detachCommit = this.store.registerCommitHook((events, { sessionId }) => {
      if (events.some((event) => event.type === "turn.interrupt.requested" || (event.type === "turn.cancelled"
        && Boolean(event.payload && typeof event.payload === "object" && "reason" in event.payload && event.payload.reason === "cancelled_before_dispatch")))) {
        this.pause(sessionId);
      }
      if (events.some((event) => ["turn.completed", "turn.failed", "turn.cancelled", "turn.reconciled"].includes(event.type))) this.wake();
    });
    this.timer = setInterval(() => this.wake(), this.options.pollMs ?? 375);
    this.timer.unref();
    this.wake();
  }

  wake(): void {
    if (!this.timer || this.stopping || this.wakeScheduled) return;
    this.wakeScheduled = true;
    queueMicrotask(() => {
      this.wakeScheduled = false;
      if (!this.stopping && this.store.db.open) {
        try { this.scan(); } catch { /* A fresh scan retries from durable facts. */ }
      }
    });
  }

  async drain(deadlineMs = 5000): Promise<boolean> {
    this.stopAdmission();
    if (this.promotions.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all(this.promotions.values()).then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadlineMs)); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  seal(): void {
    this.stopAdmission();
    this.sealed = true;
    this.detachCommit?.();
    this.detachCommit = undefined;
  }

  stopAdmission(): void {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private get(queueId: string, sessionId: string): RawItem | undefined {
    return this.store.db.prepare("SELECT * FROM host_turn_queue WHERE queue_id = ? AND session_id = ?").get(queueId, sessionId) as RawItem | undefined;
  }

  private startReceipt(item: RawItem) {
    return this.store.getCommandReceipt(item.auth_subject_id, item.start_command_id);
  }

  private editableItem(queueId: string, sessionId: string): RawItem {
    const row = this.get(queueId, sessionId);
    if (!row) throw new TurnQueueError("QUEUE_ITEM_NOT_FOUND");
    if (row.state === "started") throw new TurnQueueError("QUEUE_ITEM_ALREADY_STARTED");
    if (row.state !== "queued") throw new TurnQueueError("QUEUE_ITEM_NOT_PENDING");
    if (this.startReceipt(row)) throw new TurnQueueError("QUEUE_ITEM_PROMOTING");
    return row;
  }

  private pauseVersion(sessionId: string): string | undefined {
    const marker = this.store.db.prepare("SELECT value_json, updated_at FROM host_state WHERE key = ?")
      .get(PAUSE_KEY_PREFIX + sessionId) as { value_json: string; updated_at: string } | undefined;
    // Includes the original timestamp so pre-upgrade boolean markers also have a stable token.
    return marker && fingerprint([sessionId, marker.value_json, marker.updated_at]);
  }

  private isHead(item: PendingTurnQueueItem): boolean {
    const head = this.store.db.prepare(`SELECT queue_id FROM host_turn_queue WHERE session_id = ? AND state = 'queued'
      ORDER BY position, ordinal LIMIT 1`).get(item.sessionId) as { queue_id: string } | undefined;
    return head?.queue_id === item.queueId;
  }

  private commit<T extends TurnQueueItemResponse | ResumeQueuedTurnsResponse>(method: QueueMutation, command: QueueCommand, sessionId: string,
    decide: (facts: CommandFacts, clock: DecisionClock, receipt: QueueReceipt) => T): CommandCommit<T> {
    const request = { ...command, method, targetSessionId: sessionId, requestFormatVersion: 2 as const };
    const receipt = { commandId: command.commandId, targetSessionId: sessionId, state: "completed" as const };
    try {
      return this.engine.commitRequest(request, (facts, clock) => {
        const result = decide(facts, clock, receipt);
        return { result, events: [QUEUE_CHANGED],
          receipts: [{ ...request, state: receipt.state, response: result }] };
      });
    } catch (error) {
      if (error instanceof Error && error.message === "COMMAND_ID_REUSED") throw new TurnQueueError(error.message);
      throw error;
    }
  }

  private finishMutation<T>(committed: CommandCommit<T>): T {
    this.publish(committed.events);
    this.wake();
    return committed.result;
  }

  private publish(events: readonly SessionEvent[]): void {
    for (const event of events) {
      try { this.options.publish?.(event); } catch { /* The stored event can be replayed. */ }
    }
  }

  private scan(): void {
    if (this.promotions.size >= MAX_PROMOTING) return;
    const allowNew = this.options.admissionReady?.() ?? true;
    // Walk the head of each Session. Advance past unavailable Sessions so
    // they cannot keep a different workspace from being considered.
    const rows = this.store.db.prepare(`SELECT q.* FROM host_turn_queue q
      WHERE q.state = 'queued' AND q.ordinal > ?
        AND NOT EXISTS (SELECT 1 FROM host_turn_queue earlier WHERE earlier.session_id = q.session_id AND earlier.state = 'queued'
          AND (earlier.position, earlier.ordinal) < (q.position, q.ordinal))
        AND ((? AND NOT EXISTS (SELECT 1 FROM host_state WHERE key = ? || q.session_id))
          OR EXISTS (SELECT 1 FROM command_receipts WHERE auth_subject_id = q.auth_subject_id AND command_id = q.start_command_id))
      ORDER BY q.ordinal LIMIT ?`).all(this.scanCursor, Number(allowNew), PAUSE_KEY_PREFIX, MAX_PROMOTING) as RawItem[];
    for (const row of rows) {
      this.scanCursor = row.ordinal;
      if (this.promotions.has(row.session_id)) continue;
      const settled = Promise.resolve().then(() => this.promote(row))
        .catch(() => { /* The original receipt can still be reconciled on the next scan or restart. */ })
        .finally(() => this.promotions.delete(row.session_id));
      this.promotions.set(row.session_id, settled);
      if (this.promotions.size >= MAX_PROMOTING) return;
    }
    if (rows.length < MAX_PROMOTING) this.scanCursor = 0;
  }

  private async promote(row: RawItem): Promise<void> {
    if (this.stopping || row.prompt === null) return;
    const pauseVersion = this.pauseVersion(row.session_id);
    const item: PendingTurnQueueItem = { queueId: row.queue_id, sessionId: row.session_id, authSubjectId: row.auth_subject_id,
      startCommandId: row.start_command_id, prompt: row.prompt, itemRevision: row.item_revision };
    let result: TurnQueuePromotion;
    try { result = await this.options.promote(item); }
    catch (error) { result = { status: "defer", reasonCode: error instanceof TurnQueueError ? error.code : "QUEUE_PROMOTION_DEFERRED" }; }
    if (this.sealed || !this.store.db.open) return;
    const committed = this.store.commitCommand({ sessionId: item.sessionId, build: () => {
      const changed = this.applyPromotion(item, result, pauseVersion);
      return changed ? { result: undefined, events: [QUEUE_CHANGED] } : undefined;
    } });
    this.publish(committed?.events ?? []);
  }

  private applyPromotion(item: PendingTurnQueueItem, result: TurnQueuePromotion, pauseVersion: string | undefined): boolean {
    const row = this.get(item.queueId, item.sessionId);
    if (!samePendingItem(row, item)) return false;
    const receipt = this.startReceipt(row);
    if (result.status === "started") {
      const turn = this.store.getTurn(result.turnId);
      if (turn?.sessionId === item.sessionId && turn.authSubjectId === item.authSubjectId && turn.commandId === item.startCommandId
        && receipt?.targetSessionId === item.sessionId && receipt.method === "session.startTurn" && receipt.requestFormatVersion === 2
        && receipt.requestHash === turn.requestHash && turn.prompt === item.prompt
        && receipt.response && typeof receipt.response === "object" && "turnId" in receipt.response && receipt.response.turnId === result.turnId) {
        return this.store.db.prepare(`UPDATE host_turn_queue SET state = 'started', turn_id = ?, prompt = NULL, reason_code = NULL
          WHERE queue_id = ? AND state = 'queued'`).run(result.turnId, item.queueId).changes === 1;
      }
      result = { status: "defer", reasonCode: "QUEUE_START_RECEIPT_INVALID" };
    }
    if (!this.isHead(item) || this.pauseVersion(item.sessionId) !== pauseVersion) return false;
    if (result.status === "blocked" && !receipt) {
      return this.store.db.prepare(`UPDATE host_turn_queue SET state = 'blocked', reason_code = ?
        WHERE queue_id = ? AND state = 'queued'`).run(reason(result.reasonCode) ?? "QUEUE_PROMOTION_BLOCKED", item.queueId).changes === 1;
    }
    const reasonCode = reason(result.reasonCode);
    return this.store.db.prepare("UPDATE host_turn_queue SET reason_code = ? WHERE queue_id = ? AND state = 'queued' AND reason_code IS NOT ?")
      .run(reasonCode, item.queueId, reasonCode).changes === 1;
  }
}
