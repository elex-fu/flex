import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@flyx/mvp-protocol";
import { ContentStore } from "../content/content-store.js";
import { SqliteStore } from "../storage/db.js";
import { TimelineProjector } from "../timeline/projector.js";
import { HostTurnQueue, type PendingTurnQueueItem, type TurnQueuePromotion } from "./host-turn-queue.js";

const roots: string[] = [], stores: SqliteStore[] = [], queues: HostTurnQueue[] = [];
afterEach(async () => {
  for (const queue of queues.splice(0)) { queue.seal(); await queue.drain(100); }
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(path = ":memory:") {
  const store = new SqliteStore(path, { mode: "owned" }); stores.push(store);
  return store;
}

function turnQueue(store: SqliteStore, promote: (item: PendingTurnQueueItem) => Promise<TurnQueuePromotion>, admissionReady?: () => boolean) {
  const queue = new HostTurnQueue({ store, promote, pollMs: 10, ...(admissionReady ? { admissionReady } : {}) });
  queues.push(queue);
  return queue;
}

function command(commandId: string, authSubjectId = "device-a", requestHash = commandId) {
  return { commandId, authSubjectId, requestHash };
}

function controls(queue: HostTurnQueue, sessionId: string) {
  return queue.list(sessionId, (prompt) => prompt);
}

function turnIds(store: SqliteStore, sessionId: string): string[] {
  return (store.db.prepare("SELECT id FROM turns WHERE session_id = ? ORDER BY generation").all(sessionId) as Array<{ id: string }>).map(({ id }) => id);
}

function accept(store: SqliteStore, item: PendingTurnQueueItem, id = `turn:${item.queueId}`): TurnQueuePromotion {
  const { turn } = store.acceptTurn({ authSubjectId: item.authSubjectId, commandId: item.startCommandId, sessionId: item.sessionId,
    turnId: id, prompt: item.prompt, generation: turnIds(store, item.sessionId).length + 1, requestFormatVersion: 2, requestHash: "bound-prompt" });
  return { status: "started", turnId: turn.id };
}

describe("Host Turn queue", () => {
  it("commits queue mutations with actor-scoped receipts, revision checks, and a bounded public view", () => {
    const store = open();
    const session = store.createSession("/fixture", "codex", "original"), other = store.createSession("/other", "codex", "other");
    const queue = turnQueue(store, async () => ({ status: "defer" }));
    const input = { sessionId: session.id, expectedRevision: session.revision, prompt: "private queued input" };
    const first = queue.enqueue(command("enqueue"), input);
    expect(store.getCommandReceipt("device-a", "enqueue")).toMatchObject({ method: "session.queueTurn", state: "completed", targetSessionId: session.id, response: first });
    expect(queue.enqueue(command("enqueue"), input)).toEqual(first);
    expect(() => queue.enqueue(command("stale"), input)).toThrow("SESSION_REVISION_CONFLICT");
    expect(() => queue.enqueue(command("enqueue", "device-a", "different"), input)).toThrow("COMMAND_ID_REUSED");
    expect(() => queue.enqueue(command("enqueue"), { ...input, sessionId: other.id })).toThrow("COMMAND_ID_REUSED");
    expect(() => queue.cancel(command("wrong"), { sessionId: other.id, queueId: first.item.queueId })).toThrow("QUEUE_ITEM_NOT_FOUND");
    expect(store.getCommandReceipt("device-a", "wrong")).toBeUndefined();
    expect(queue.list(session.id)).toEqual({ sessionId: session.id, paused: false, items: [first.item] });
    expect(first.item).not.toHaveProperty("prompt");
    expect(first.item).not.toHaveProperty("startCommandId");
    for (let ordinal = 1; ordinal < 25; ordinal++) queue.enqueue(command(`enqueue-${ordinal}`), { sessionId: session.id, prompt: "queued" });
    expect(() => queue.enqueue(command("full"), { sessionId: session.id, prompt: "outside limit" })).toThrow("TURN_QUEUE_FULL");
    expect(store.getCommandReceipt("device-a", "full")).toBeUndefined();
    const target = { sessionId: session.id, queueId: first.item.queueId };
    const cancelled = queue.cancel(command("cancel", "device-b"), target);
    expect(queue.cancel(command("cancel", "device-b"), target)).toEqual(cancelled);
    expect(cancelled.item.state).toBe("cancelled");
    expect(store.getCommandReceipt("device-b", "cancel")?.response).toEqual(cancelled);
    expect(store.db.prepare("SELECT prompt FROM host_turn_queue WHERE queue_id = ?").get(first.item.queueId)).toEqual({ prompt: null });
    expect(queue.enqueue(command("enqueue", "device-b"), { sessionId: session.id, prompt: "same id from different writer" }).item.queueId).not.toBe(first.item.queueId);
  });

  it("publishes one redacted source event per new mutation while advancing the Timeline cursor", () => {
    const store = open(), session = store.createSession("/fixture", "codex", "original");
    const workspaceForSession = () => session.workspacePath;
    const content = new ContentStore(store.db, { workspaceForSession });
    const projector = new TimelineProjector(store.db, content, { workspaceForSession });
    const detach = projector.attach(store);
    const publish = vi.fn();
    const queue = new HostTurnQueue({ store, promote: async () => ({ status: "defer" }), publish });
    try {
      const input = { sessionId: session.id, prompt: "private queued input", expectedRevision: session.revision };
      const first = queue.enqueue(command("enqueue"), input);
      const receipt = store.getCommandReceipt("device-a", "enqueue")!;
      const event = store.listEvents(session.id, 0).events[0]!;
      expect(event).toMatchObject({ type: "session.turn_queue.changed", sequence: 1, payload: {} });
      expect(receipt).toMatchObject({ sourceSequence: event.sequence, response: first });
      expect(publish).toHaveBeenCalledExactlyOnceWith(event);
      expect(queue.enqueue(command("enqueue"), input)).toEqual(first);
      expect(publish).toHaveBeenCalledOnce();
      expect(store.getSession(session.id)).toMatchObject({ revision: session.revision + 1, headSequence: 1 });
      queue.cancel(command("cancel"), { sessionId: session.id, queueId: first.item.queueId });
      queue.resume(command("resume"), { sessionId: session.id });
      expect(store.getSession(session.id)).toMatchObject({ revision: session.revision + 3, headSequence: 3 });
      expect(projector.activeEpoch(session.id)?.indexedSequence).toBe(3);
      expect(store.db.prepare("SELECT item_id FROM timeline_item_versions WHERE session_id = ?").all(session.id)).toEqual([]);
    } finally { detach(); queue.seal(); }
  });

  it("lets a containing transaction commit or roll back the queue input and source event together", () => {
    const store = open(), sessionId = store.createSession("/fixture", "codex", "original").id;
    const publish = vi.fn();
    const queue = new HostTurnQueue({ store, promote: async () => ({ status: "defer" }), publish });
    const input = { sessionId, prompt: "private child input" };
    expect(() => queue.enqueueInTransaction(command("nested"), input)).toThrow("QUEUE_OUTER_TRANSACTION_REQUIRED");
    expect(() => store.db.transaction(() => {
      expect(queue.enqueueInTransaction(command("nested"), input).events).toHaveLength(1);
      expect(store.getCommandReceipt("device-a", "nested")).toBeDefined();
      expect(publish).not.toHaveBeenCalled();
      throw new Error("rollback containing command");
    })()).toThrow("rollback containing command");
    expect(queue.list(sessionId).items).toEqual([]);
    expect(store.getCommandReceipt("device-a", "nested")).toBeUndefined();
    expect(store.listEvents(sessionId, 0).events).toEqual([]);
    const committed = store.db.transaction(() => queue.enqueueInTransaction(command("nested"), input))();
    expect(committed.events).toEqual(store.listEvents(sessionId, 0).events);
    expect(queue.list(sessionId).items).toEqual([committed.result.item]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("requires the observed pause even for old records and ignores replay against a newer pause", () => {
    const root = mkdtempSync(join(tmpdir(), "flyx-queue-pause-")); roots.push(root);
    const path = join(root, "host.sqlite"), store = open(path), sessionId = store.createSession("/fixture", "codex", "original").id;
    const queue = turnQueue(store, async () => ({ status: "defer" }));
    const original = queue.enqueue(command("enqueue"), { sessionId, prompt: "pending input" }).item;
    store.db.prepare("INSERT INTO host_state(key, value_json, updated_at) VALUES (?, 'true', ?)")
      .run(`host-turn-queue-paused/v1/${sessionId}`, "2026-12-12T00:00:00.000Z");
    const legacyPause = controls(queue, sessionId).pauseVersion!;
    expect(legacyPause).toBeTruthy();
    expect(queue.list(sessionId)).toEqual({ sessionId, paused: true, items: [original] });
    store.close();

    const reopened = open(path), current = turnQueue(reopened, async () => ({ status: "defer" }));
    expect(controls(current, sessionId)).toMatchObject({ paused: true, pauseVersion: legacyPause });
    expect(() => current.resume(command("legacy-no-token"), { sessionId })).toThrow("QUEUE_PAUSE_VERSION_REQUIRED");
    expect(reopened.getCommandReceipt("device-a", "legacy-no-token")).toBeUndefined();
    const resume = { sessionId, expectedPauseVersion: legacyPause };
    const decision = current.resume(command("original-resume", "device-b"), resume);
    expect(controls(current, sessionId)).not.toHaveProperty("pauseVersion");
    current.pause(sessionId);
    const renewed = controls(current, sessionId).pauseVersion!;
    expect(renewed).toBeTruthy();
    expect(renewed).not.toBe(legacyPause);
    expect(current.resume(command("original-resume", "device-b"), resume)).toEqual(decision);
    expect(() => current.resume(command("late-resume"), resume)).toThrow("QUEUE_PAUSE_CONFLICT");
    expect(() => current.resume(command("legacy-late"), { sessionId })).toThrow("QUEUE_PAUSE_VERSION_REQUIRED");
    expect(controls(current, sessionId)).toMatchObject({ paused: true, pauseVersion: renewed });
    expect(current.resume(command("current-resume"), { sessionId, expectedPauseVersion: renewed }).paused).toBe(false);
  });

  it("publishes a changed promotion reason only after the queue and its event commit together", async () => {
    const store = open(), session = store.createSession("/fixture", "codex", "original");
    const promote = vi.fn(async (): Promise<TurnQueuePromotion> => ({ status: "defer", reasonCode: "TURN_BUSY" }));
    const publish = vi.fn((event: SessionEvent) => ({ event, items: queue.list(session.id).items, inTransaction: store.db.inTransaction }));
    const queue: HostTurnQueue = new HostTurnQueue({ store, promote, publish, pollMs: 10 });
    queues.push(queue);
    const { item } = queue.enqueue(command("enqueue"), { sessionId: session.id, prompt: "private queued input" });
    let rejections = 0;
    const rejectPromotion = store.registerCommitHook(() => { rejections++; throw new Error("rollback fixture"); });
    queue.start();
    try {
      await vi.waitFor(() => expect(rejections).toBeGreaterThan(0));
      expect(queue.list(session.id).items).toEqual([item]);
      expect(store.getSession(session.id)?.headSequence).toBe(1);
      expect(publish).toHaveBeenCalledOnce();
    } finally { rejectPromotion(); }

    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(publish.mock.results[1]?.value).toMatchObject({
      event: { type: "session.turn_queue.changed", sequence: 2, payload: {} },
      items: [{ queueId: item.queueId, state: "queued", reasonCode: "TURN_BUSY" }],
      inTransaction: false,
    });
    const scans = promote.mock.calls.length;
    await vi.waitFor(() => expect(promote.mock.calls.length).toBeGreaterThan(scans));
    expect(store.getSession(session.id)?.headSequence).toBe(2);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("promotes Session heads in order while an unrelated Session can progress", async () => {
    const store = open();
    const slow = store.createSession("/slow", "codex", "slow"), fast = store.createSession("/fast", "codex", "fast");
    let releaseSlow!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const promote = vi.fn(async (item: PendingTurnQueueItem): Promise<TurnQueuePromotion> => {
      if (item.prompt === "first") await gate;
      if (store.getSession(item.sessionId)?.activeTurnId) return { status: "defer", reasonCode: "TURN_BUSY" };
      queue.assertPromotable(item);
      return accept(store, item);
    });
    const queue = turnQueue(store, promote);
    const first = queue.enqueue(command("first"), { sessionId: slow.id, prompt: "first" }).item;
    const second = queue.enqueue(command("second"), { sessionId: slow.id, prompt: "second" }).item;
    const third = queue.enqueue(command("third"), { sessionId: fast.id, prompt: "third" }).item;
    queue.start();
    await vi.waitFor(() => expect(queue.list(fast.id).items).toMatchObject([{ queueId: third.queueId, state: "started" }]));
    expect(promote.mock.calls.filter(([item]) => item.sessionId === slow.id).map(([item]) => item.queueId)).toEqual([first.queueId]);
    releaseSlow();
    await vi.waitFor(() => expect(queue.list(slow.id).items.find((item) => item.queueId === second.queueId)).toMatchObject({ state: "queued", reasonCode: "TURN_BUSY" }));
    const turnId = store.getSession(slow.id)!.activeTurnId!;
    store.commitEvent(slow.id, "turn.completed", { turnId }, { turnId, turnStatus: "completed", activityState: "idle" });
    await vi.waitFor(() => expect(queue.list(slow.id).items.find((item) => item.queueId === second.queueId)?.state).toBe("started"));
  });

  it("lets another writer cancel during asynchronous promotion readiness before a start receipt exists", async () => {
    const store = open(), session = store.createSession("/fixture", "codex", "original");
    let release!: () => void;
    const readiness = new Promise<void>((resolve) => { release = resolve; });
    const promote = vi.fn(async (item: PendingTurnQueueItem): Promise<TurnQueuePromotion> => {
      await readiness;
      queue.assertPromotable(item);
      return accept(store, item);
    });
    const queue = turnQueue(store, promote);
    const { item } = queue.enqueue(command("enqueue"), { sessionId: session.id, prompt: "unused input" });
    queue.start();
    await vi.waitFor(() => expect(promote).toHaveBeenCalledOnce());
    expect(queue.cancel(command("cancel", "device-b"), { sessionId: session.id, queueId: item.queueId }).item.state).toBe("cancelled");
    release();
    await expect(promote.mock.results[0]!.value).rejects.toThrow("QUEUE_ITEM_NOT_PENDING");
    expect(turnIds(store, session.id)).toEqual([]);
    expect(queue.list(session.id).items).toMatchObject([{ queueId: item.queueId, state: "cancelled" }]);
  });

  it("edits the same queued input and discards a denied promotion from its old revision", async () => {
    const store = open(), sessionId = store.createSession("/fixture", "codex", "original").id;
    let release!: () => void;
    const readiness = new Promise<void>((resolve) => { release = resolve; });
    const promote = vi.fn(async (item: PendingTurnQueueItem): Promise<TurnQueuePromotion> => {
      if (item.prompt === "original") {
        await readiness;
        return { status: "blocked", reasonCode: "DEVICE_REVOKED" };
      }
      queue.assertPromotable(item);
      return accept(store, item);
    });
    const queue = turnQueue(store, promote);
    const original = queue.enqueue(command("enqueue"), { sessionId, prompt: "original" }).item;
    const target = { sessionId, queueId: original.queueId, expectedItemRevision: 0 };
    expect(controls(queue, sessionId).items).toMatchObject([{ ...original, itemRevision: 0, promptExcerpt: "original" }]);
    queue.start();
    await vi.waitFor(() => expect(promote).toHaveBeenCalledOnce());
    const input = { ...target, prompt: "edited from mobile" };
    const update = queue.edit(command("edit", "device-b"), input);
    expect(update.item).toEqual(original);
    expect(queue.edit(command("edit", "device-b"), input)).toEqual(update);
    expect(() => queue.edit(command("stale-edit"), { ...target, prompt: "desktop stale text" })).toThrow("QUEUE_ITEM_REVISION_CONFLICT");
    expect(store.getCommandReceipt("device-a", "stale-edit")).toBeUndefined();
    expect(controls(queue, sessionId).items).toMatchObject([{ itemRevision: 1, promptExcerpt: input.prompt }]);
    expect(() => queue.assertPromotable(promote.mock.calls[0]![0])).toThrow("QUEUE_ITEM_NOT_PENDING");
    release();
    await vi.waitFor(() => expect(queue.list(sessionId).items).toMatchObject([{ queueId: original.queueId, state: "started" }]));
    const [turnId] = turnIds(store, sessionId);
    expect(turnIds(store, sessionId)).toHaveLength(1);
    expect(store.getTurn(turnId!)).toMatchObject({ authSubjectId: "device-a", prompt: input.prompt });
    expect(promote.mock.calls.map(([item]) => [item.startCommandId, item.prompt, item.itemRevision])).toEqual([
      [store.getTurn(turnId!)!.commandId, "original", 0], [store.getTurn(turnId!)!.commandId, input.prompt, 1],
    ]);
  });

  it("dispatches the current head after a reorder and rejects a stale order on another device", async () => {
    const store = open(), sessionId = store.createSession("/fixture", "codex", "original").id;
    let release!: () => void;
    const readiness = new Promise<void>((resolve) => { release = resolve; });
    const promote = vi.fn(async (item: PendingTurnQueueItem): Promise<TurnQueuePromotion> => {
      if (item.prompt === "first") await readiness;
      if (store.getSession(sessionId)?.activeTurnId) return { status: "defer", reasonCode: "TURN_BUSY" };
      queue.assertPromotable(item);
      return accept(store, item);
    });
    const queue = turnQueue(store, promote);
    const first = queue.enqueue(command("enqueue-first"), { sessionId, prompt: "first" }).item;
    const second = queue.enqueue(command("enqueue-second"), { sessionId, prompt: "second" }).item;
    const initial = controls(queue, sessionId).queueVersion!;
    const identities = () => store.db.prepare(`SELECT ordinal, queue_id, start_command_id, auth_subject_id FROM host_turn_queue ORDER BY ordinal`).all();
    const original = identities();
    queue.start();
    await vi.waitFor(() => expect(promote).toHaveBeenCalledOnce());
    const move = { sessionId, queueId: second.queueId, beforeQueueId: first.queueId, expectedQueueVersion: initial };
    const changed = queue.move(command("move", "device-b"), move);
    expect(queue.move(command("move", "device-b"), move)).toEqual(changed);
    expect(() => queue.move(command("stale-order"), { ...move, beforeQueueId: null })).toThrow("QUEUE_ORDER_CONFLICT");
    expect(identities()).toEqual(original);
    expect(controls(queue, sessionId).items.map((item) => item.queueId)).toEqual([second.queueId, first.queueId]);
    release();
    await expect(promote.mock.results[0]!.value).rejects.toThrow("QUEUE_ITEM_NOT_PENDING");
    await vi.waitFor(() => expect(queue.list(sessionId).items).toMatchObject([
      { queueId: first.queueId, state: "queued" }, { queueId: second.queueId, state: "started" },
    ]));
    expect(turnIds(store, sessionId)).toEqual([`turn:${second.queueId}`]);
  });

  it("persists the interrupt hold and reconciles an accepted start when promotion loses the result", async () => {
    const root = mkdtempSync(join(tmpdir(), "flyx-queue-reopen-")); roots.push(root);
    const path = join(root, "host.sqlite"), store = open(path), session = store.createSession("/fixture", "codex", "original");
    let releaseOriginal!: () => void;
    const afterAccept = new Promise<void>((resolve) => { releaseOriginal = resolve; });
    let original!: PendingTurnQueueItem;
    const firstQueue = turnQueue(store, async (item) => {
      firstQueue.assertPromotable(item);
      original = item;
      const started = accept(store, item, "original-turn");
      await afterAccept;
      return started;
    });
    const first = firstQueue.enqueue(command("enqueue-one"), { sessionId: session.id, prompt: "original input" }).item;
    const second = firstQueue.enqueue(command("enqueue-two"), { sessionId: session.id, prompt: "following input" }).item;
    firstQueue.start();
    await vi.waitFor(() => expect(store.getTurn("original-turn")).toBeDefined());
    expect(() => firstQueue.cancel(command("too-late"), { sessionId: session.id, queueId: first.queueId })).toThrow("QUEUE_ITEM_PROMOTING");
    const accepted = controls(firstQueue, session.id);
    expect(accepted.items[0]).not.toHaveProperty("itemRevision");
    expect(() => firstQueue.edit(command("late-edit"), { sessionId: session.id, queueId: first.queueId, expectedItemRevision: 0, prompt: "replacement" }))
      .toThrow("QUEUE_ITEM_PROMOTING");
    expect(() => firstQueue.move(command("jump-accepted"), { sessionId: session.id, queueId: second.queueId, beforeQueueId: first.queueId,
      expectedQueueVersion: accepted.queueVersion! })).toThrow("QUEUE_ITEM_PROMOTING");
    expect(controls(firstQueue, session.id).queueVersion).toBe(accepted.queueVersion);
    const interrupt = () => store.commitEvent(session.id, "turn.cancelled", { turnId: "original-turn", reason: "cancelled_before_dispatch" },
      { turnId: "original-turn", turnStatus: "cancelled", activityState: "idle" });
    const rejectInterrupt = store.registerCommitHook(() => { throw new Error("rollback fixture"); });
    expect(interrupt).toThrow("rollback fixture"); rejectInterrupt();
    expect(firstQueue.list(session.id).paused).toBe(false);
    interrupt();
    expect(firstQueue.list(session.id).paused).toBe(true);
    firstQueue.seal(); releaseOriginal(); await firstQueue.drain();
    expect(firstQueue.list(session.id).items.map((item) => item.state)).toEqual(["queued", "queued"]);
    store.close();

    const reopened = open(path);
    let ready = false;
    const promote = vi.fn(async (item: PendingTurnQueueItem): Promise<TurnQueuePromotion> => {
      const existing = reopened.getCommandReceipt(item.authSubjectId, item.startCommandId);
      if (existing) return { status: "started", turnId: (existing.response as { turnId: string }).turnId };
      resumed.assertPromotable(item);
      return accept(reopened, item, "following-turn");
    });
    const resumed = turnQueue(reopened, promote, () => ready);
    resumed.start();
    await vi.waitFor(() => expect(resumed.list(session.id).items.find((item) => item.queueId === first.queueId)).toMatchObject({ state: "started", turnId: "original-turn" }));
    expect(promote.mock.calls.map(([item]) => item)).toEqual([original]);
    expect(resumed.list(session.id)).toMatchObject({ paused: true, items: [{ queueId: second.queueId, state: "queued" }, { queueId: first.queueId }] });
    expect(turnIds(reopened, session.id)).toEqual(["original-turn"]);
    ready = true;
    expect(resumed.resume(command("resume"), { sessionId: session.id, expectedPauseVersion: controls(resumed, session.id).pauseVersion! }).paused).toBe(false);
    await vi.waitFor(() => expect(resumed.list(session.id).items.find((item) => item.queueId === second.queueId)).toMatchObject({ state: "started", turnId: "following-turn" }));
    expect(turnIds(reopened, session.id)).toEqual(["original-turn", "following-turn"]);
  });

  it("keeps a late eligibility failure from settling a queued item during a new pause", async () => {
    const store = open(), sessionId = store.createSession("/fixture", "codex", "original").id;
    let release!: () => void;
    const readiness = new Promise<void>((resolve) => { release = resolve; });
    const promote = vi.fn(async (): Promise<TurnQueuePromotion> => {
      await readiness;
      return { status: "blocked", reasonCode: "DEVICE_REVOKED" };
    });
    const queue = turnQueue(store, promote);
    const original = queue.enqueue(command("enqueue"), { sessionId, prompt: "pending input" }).item;
    queue.start();
    await vi.waitFor(() => expect(promote).toHaveBeenCalledOnce());
    queue.pause(sessionId);
    release();
    expect(await queue.drain()).toBe(true);
    expect(queue.list(sessionId)).toEqual({ sessionId, paused: true, items: [original] });
  });

  it("leaves a permanently denied item visible and cancelable while continuing its Session FIFO", async () => {
    const store = open(), session = store.createSession("/fixture", "codex", "original");
    const published = vi.fn(() => queue.list(session.id).items.map((item) => item.state));
    const queue: HostTurnQueue = new HostTurnQueue({ store, pollMs: 10, publish: published, promote: async (item) => {
      if (item.authSubjectId === "revoked") return { status: "blocked", reasonCode: "DEVICE_REVOKED" };
      queue.assertPromotable(item);
      return accept(store, item);
    } });
    queues.push(queue);
    const denied = queue.enqueue(command("denied", "revoked"), { sessionId: session.id, prompt: "old input" }).item;
    const allowed = queue.enqueue(command("allowed"), { sessionId: session.id, prompt: "valid input" }).item;
    queue.start();
    await vi.waitFor(() => expect(queue.list(session.id).items).toMatchObject([
      { queueId: denied.queueId, state: "blocked", reasonCode: "DEVICE_REVOKED" }, { queueId: allowed.queueId, state: "started" },
    ]));
    expect(published.mock.results.map(({ value }) => value)).toEqual([
      ["queued"], ["queued", "queued"], ["blocked", "queued"], ["blocked", "started"],
    ]);
    expect(store.listEvents(session.id, 0).events.filter((event) => event.type === "session.turn_queue.changed").map((event) => event.payload))
      .toEqual([{}, {}, {}, {}]);
    expect(queue.hasPending(session.id)).toBe(false);
    expect(store.db.prepare("SELECT prompt FROM host_turn_queue WHERE queue_id = ?").get(denied.queueId)).toEqual({ prompt: "old input" });
    expect(queue.cancel(command("remove-denied"), { sessionId: session.id, queueId: denied.queueId }).item.state).toBe("cancelled");
  });
});
