import { afterEach, expect, it, vi } from "vitest";
import type { HostCatalog } from "../catalog/host-catalog.js";
import { CommandEngine } from "../orchestration/command-engine.js";
import { decideInterrupt } from "../orchestration/decider.js";
import { CatalogError, hashCatalogRequest } from "../storage/catalog-store.js";
import { SqliteStore } from "../storage/db.js";
import type { Job } from "./autoloop/job.js";
import type { RouterConfig } from "./config.js";
import { RouterHandoffs, stableId } from "./handoffs.js";
import type { RouterTransport } from "./router-client.js";
import { RouterWorker } from "./worker.js";

const opened: Array<{ worker: RouterWorker; store: SqliteStore }> = [];
afterEach(async () => {
  for (const { worker, store } of opened.splice(0)) { await worker.drain(); store.close(); }
});

function fixture() {
  const store = new SqliteStore(":memory:", { mode: "owned" });
  store.setHostIdentityMirror({ hostId: "fixture-host", fingerprint: "fixture-fingerprint" });
  const { id: sessionId, revision } = store.createSession("/fixture", "codex");
  const target = { sessionId, workspaceId: "workspace", providerInstanceId: "provider", provider: "codex" as const };
  const config: RouterConfig = { id: "fixture", url: "https://router.invalid", workerKeyFile: "fixture", ownerKeyFile: "fixture",
    ownerDeviceIds: ["owner"], bindings: [{ rule: "develop", agent: "agent", workspaceId: target.workspaceId, providerInstanceId: target.providerInstanceId }] };
  const handoffs = new RouterHandoffs(store, config.id, config.url);
  const dispatch = vi.fn<HostCatalog["dispatchCatalog"]>();
  const hashRequest = (method: string, payload: unknown) => hashCatalogRequest(method, payload, target);
  const catalog = { store, registry: { resolve: () => ({ session: target }), hashRequest }, dispatchCatalog: dispatch } as unknown as HostCatalog;
  const result = vi.fn<RouterTransport["result"]>().mockResolvedValue(undefined);
  const router: RouterTransport = { result, work: async () => ({ job: null, cancel: [1] }), started: async () => {},
    state: async () => {}, trace: async () => {}, control: async () => {} };
  const worker = new RouterWorker(config, catalog, handoffs, router, () => {});
  opened.push({ worker, store });
  const job: Job = { run: 1, attempt: 1, token: "fixture", rule: { name: "develop", cwd: "/fixture" },
    agent: { id: "agent", name: "Agent", use: "codex", access: "edit" }, session: null, askFirst: [],
    context: { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] } };
  const handoff = handoffs.accept(job);
  const turnId = "original-turn", prompt = "fixture input";
  const commandId = stableId(config.id, job.run, job.attempt, "turn", 0);
  const stopId = stableId(config.id, job.run, job.attempt, "stop", turnId);
  const startHash = hashRequest("session.startTurn", { sessionId, prompt, expectedRevision: revision });
  store.acceptTurn({ authSubjectId: worker.actorId, commandId, sessionId, turnId, prompt, generation: 1,
    requestHash: startHash, requestFormatVersion: 2 });
  handoffs.save({ ...handoff, sessionId, binding: { workspaceId: target.workspaceId, providerInstanceId: target.providerInstanceId },
    started: true, turns: [{ commandId, prompt, expectedRevision: revision, turnId }] });
  const finish = (status: "completed" | "cancelled") => store.commitEvent(sessionId, `turn.${status}`, { turnId }, {
    turnId, turnStatus: status, activityState: "idle",
    commandReceipt: { authSubjectId: worker.actorId, commandId, requestHash: startHash, state: status, response: { turnId, status } },
  });
  return { store, handoffs, dispatch, worker, job, sessionId, turnId, stopId, hashRequest, result, finish };
}

it("scopes a delayed Router stop to the original Turn and re-reads it after a target conflict", async () => {
  const f = fixture(), newer = "newer-turn";
  f.dispatch.mockImplementationOnce(async () => {
    f.finish("completed");
    f.store.acceptTurn({ authSubjectId: "editor", commandId: "follow-up", sessionId: f.sessionId,
      turnId: newer, prompt: "another Turn", generation: 2, requestHash: "follow-up-hash" });
    throw new CatalogError("INTERRUPT_TARGET_NOT_ACTIVE");
  });
  f.worker.start();
  await f.worker.tick();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ id: f.stopId, method: "session.interrupt", commandId: f.stopId,
    payload: { sessionId: f.sessionId, turnId: f.turnId } }, expect.objectContaining({ subjectId: f.worker.actorId }));
  expect(f.store.getActiveTurn(f.sessionId)).toMatchObject({ id: newer, status: "queued" });
  expect(f.store.getCommandReceipt(f.worker.actorId, f.stopId)).toBeUndefined();
  expect(f.handoffs.forRun(1)).toMatchObject({ deliveredAt: expect.any(String), turns: [{ turnId: f.turnId }] });
  expect(f.result).toHaveBeenCalledExactlyOnceWith(f.job, { outcome: "cancelled", session: f.sessionId, summary: "Execution stopped" });
});

it("recognizes an accepted Session-only stop receipt and waits for terminal proof", async () => {
  const f = fixture();
  const stopHash = f.hashRequest("session.interrupt", { sessionId: f.sessionId });
  const legacy = { authSubjectId: f.worker.actorId, commandId: f.stopId, method: "session.interrupt", requestHash: stopHash,
    requestFormatVersion: 2 as const, targetSessionId: f.sessionId };
  new CommandEngine(f.store).commitRequest(legacy, (facts, clock) => decideInterrupt(facts, legacy, clock));
  f.worker.start();
  await f.worker.tick();
  expect(f.handoffs.forRun(1)).toMatchObject({ cancelRequested: true });
  expect(f.handoffs.forRun(1)?.error).toBeUndefined();
  expect(f.result).not.toHaveBeenCalled();
  expect(f.store.getCommandReceipt(f.worker.actorId, f.stopId)).toMatchObject({ state: "accepted", requestHash: stopHash });

  f.finish("cancelled");
  f.store.updateCommandReceipt(f.worker.actorId, f.stopId, "completed", { status: "completed", turnId: f.turnId });
  await f.worker.tick();
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.result).toHaveBeenCalledTimes(1);
  expect(f.handoffs.forRun(1)?.deliveredAt).toBeTruthy();
  expect(f.store.getCommandReceipt(f.worker.actorId, f.stopId)?.requestHash).toBe(stopHash);
});

it("reconciles an exact stop when its acceptance reply is lost", async () => {
  const f = fixture();
  const input = { sessionId: f.sessionId, turnId: f.turnId };
  const request = { authSubjectId: f.worker.actorId, commandId: f.stopId, method: "session.interrupt",
    requestHash: f.hashRequest("session.interrupt", input), requestFormatVersion: 2 as const, targetSessionId: f.sessionId };
  f.dispatch.mockImplementationOnce(async (frame) => {
    expect(frame.payload).toEqual(input);
    new CommandEngine(f.store).commitRequest(request, (facts, clock) => decideInterrupt(facts, request, clock));
    throw new Error("SIMULATED_REPLY_LOSS");
  });
  f.worker.start();
  await f.worker.tick();
  expect(f.handoffs.forRun(1)?.error).toBe("SIMULATED_REPLY_LOSS");
  expect(f.store.getCommandReceipt(f.worker.actorId, f.stopId)).toMatchObject({ state: "accepted", requestHash: request.requestHash });

  await f.worker.tick();
  expect(f.handoffs.forRun(1)?.error).toBeUndefined();
  expect(f.result).not.toHaveBeenCalled();
  f.finish("cancelled");
  f.store.updateCommandReceipt(f.worker.actorId, f.stopId, "completed", { status: "completed", turnId: f.turnId });
  await f.worker.tick();
  expect(f.dispatch).toHaveBeenCalledTimes(1);
  expect(f.result).toHaveBeenCalledTimes(1);
  expect(f.handoffs.forRun(1)?.deliveredAt).toBeTruthy();
});
