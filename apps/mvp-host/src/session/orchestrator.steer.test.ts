import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hashCommandRequest } from "../orchestration/command-engine.js";
import { settleAbandonedSteers } from "../orchestration/steer-command.js";
import { fenceAdapterEvent, type DispatchContext, type ProviderAdapter, type ProviderOutcome } from "../provider/types.js";
import { SessionOrchestrator, type OrchestratorOptions } from "./orchestrator.js";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

function fixture(executionHooks?: OrchestratorOptions["executionHooks"]) {
  const workspace = mkdtempSync(join(tmpdir(), "flyx-steer-"));
  execFileSync("git", ["init", "-q", workspace]);
  const starts: Array<{ context: DispatchContext; complete(outcome: ProviderOutcome): void }> = [];
  const steerNative = vi.fn<NonNullable<ProviderAdapter["steerTurn"]>>().mockResolvedValue({
    status: "delivered", evidence: { kind: "native-ack", sourceId: "fixture-steer-ack" },
  });
  const adapter: ProviderAdapter = {
    provider: "codex", workspace,
    status: async () => ({ provider: "codex", workspace, transport: "deterministic", adapterVersion: "fixture",
      executable: "fixture", runtimeVersion: "fixture", sandboxRequired: true }),
    preflight: async () => { throw new Error("Fixture cannot launch a Provider"); },
    runTurn: (_id, _prompt, _resume, context) => new Promise((complete) => { starts.push({ context: context!, complete }); }),
    interrupt: async () => "unavailable", respondApproval: () => false, steerTurn: steerNative,
  };
  const assertSteerReady = vi.fn();
  const host = new SessionOrchestrator({ workspace, adapter, assertSteerReady, canReleaseWorkspace: () => true,
    ...(executionHooks ? { executionHooks } : {}) });
  const authSubjectId = "fixture-writer";
  const submit = (commandId: string, turnId: string, prompt = "Use the existing checkout") => {
    const method = "session.steerTurn";
    const input = { sessionId: host.sessionId, turnId, prompt };
    return host.steerTurn(authSubjectId, commandId, input, { authSubjectId, commandId, method, targetSessionId: host.sessionId,
      requestFormatVersion: 2, requestHash: hashCommandRequest(method, input) });
  };
  const start = async (commandId: string) => {
    const result = await host.startTurn(authSubjectId, commandId, "Original task");
    await vi.waitFor(() => expect(starts.at(-1)?.context.flyxTurnId).toBe(result.turnId));
    return result.turnId;
  };
  const current = (turnId: string) => starts.find((value) => value.context.flyxTurnId === turnId)!;
  const bind = async (turnId: string) => {
    const { context } = current(turnId);
    host.ingestAdapterEvent(fenceAdapterEvent(context, { kind: "native_binding", nativeSessionId: "native-thread", nativeTurnId: `native-${turnId}` }));
    await host.ingestion.drain();
    return context;
  };
  const complete = (turnId: string) => current(turnId).complete({
    status: "completed", providerSessionId: "native-thread", evidence: { kind: "native-terminal", sourceId: `terminal-${turnId}` },
  });
  const receipt = (commandId: string) => host.store.getCommandReceipt(authSubjectId, commandId);
  const intent = (commandId: string) => host.execution.forCommand(authSubjectId, commandId)[0];
  const close = async () => {
    for (const { context } of starts) complete(context.flyxTurnId);
    try { await host.worker.drainOperations(); await host.closeAndWait(); }
    finally { rmSync(workspace, { force: true, recursive: true }); }
  };
  return { host, start, bind, complete, submit, receipt, intent, steerNative, assertSteerReady, close };
}

describe("the original Turn's steer command", () => {
  it("requires a native-bound attempt and deduplicates delivered and changed requests", async () => {
    const f = fixture();
    try {
      const turn = await f.start("original");
      expect(f.host.canSteerTurn(turn)).toBe(false);
      await expect(f.submit("no-binding", turn)).rejects.toMatchObject({ code: "TURN_STEER_UNAVAILABLE" });
      expect(f.receipt("no-binding")).toBeUndefined();
      const context = await f.bind(turn);
      expect(f.host.canSteerTurn(turn)).toBe(true);
      expect(await f.submit("steer", turn)).toMatchObject({ turnId: turn, status: "accepted" });
      await f.host.worker.drainDispatch();
      expect(f.steerNative).toHaveBeenCalledExactlyOnceWith(context, "Use the existing checkout");
      expect(f.receipt("steer")).toMatchObject({ state: "completed", response: { turnId: turn, status: "delivered" } });
      expect(f.intent("steer")).toMatchObject({ state: "settled", kind: "steer_turn", dispatchContext: context });
      expect((await f.submit("steer", turn)).status).toBe("delivered");
      await expect(f.submit("steer", turn, "Different input")).rejects.toMatchObject({ code: "COMMAND_ID_REUSED" });
      expect(f.steerNative).toHaveBeenCalledTimes(1);
      expect(f.host.store.getSnapshot(f.host.sessionId)?.activeTurn?.id).toBe(turn);
      expect(f.host.store.getTimelineItem(f.host.sessionId, `user-steer-${f.intent("steer")!.id}`)?.content)
        .toMatchObject({ turnId: turn, text: "Use the existing checkout" });
    } finally { await f.close(); }
  });

  it("keeps an uncertain steer receipt while the original operation completes normally", async () => {
    const f = fixture();
    try {
      const turn = await f.start("original");
      const context = await f.bind(turn);
      f.steerNative.mockRejectedValueOnce(new Error("Transport closed before ACK"));
      await f.submit("lost-ack", turn);
      await f.host.worker.drainDispatch();
      expect(f.receipt("lost-ack")).toMatchObject({ state: "outcome_unknown", response: { turnId: turn, status: "outcome_unknown" } });
      expect(f.intent("lost-ack")?.state).toBe("settled");
      expect(f.host.runtimes.matches(context)).toBe(true);
      expect(f.host.store.getTurn(turn)?.status).toBe("running");
      expect(f.receipt("original")?.state).toBe("accepted");
      f.complete(turn);
      await f.host.worker.drainOperations();
      expect(f.receipt("original")?.state).toBe("completed");
      expect((await f.submit("lost-ack", turn)).status).toBe("outcome_unknown");
      expect(f.steerNative).toHaveBeenCalledTimes(1);
    } finally { await f.close(); }
  });

  it("revalidates a held steer after the original Turn ends and a later Turn starts", async () => {
    const marked = gate();
    const release = gate();
    const f = fixture({ stage: async (stage, intent) => {
      if (stage !== "after_marker" || intent.kind !== "steer_turn") return;
      marked.open();
      await release.wait;
    } });
    try {
      const turn = await f.start("original");
      const context = await f.bind(turn);
      await f.submit("late", turn);
      await marked.wait;
      f.complete(turn);
      await vi.waitFor(() => expect(f.host.runtimes.matches(context)).toBe(false));
      const later = await f.start("later");
      await f.bind(later);
      release.open();
      await f.host.worker.drainDispatch();
      expect(f.steerNative).not.toHaveBeenCalled();
      expect(f.receipt("late")).toMatchObject({ state: "failed", response: {
        turnId: turn, status: "not_dispatched", reason: "STEER_TARGET_NOT_ACTIVE",
      } });
      expect((await f.submit("late", turn)).status).toBe("not_dispatched");
      expect(f.host.store.getTurn(later)?.status).toBe("running");
    } finally { release.open(); await f.close(); }
  });

  it("rechecks policy at dispatch without changing a live original Turn", async () => {
    const marked = gate();
    const release = gate();
    const f = fixture({ stage: async (stage, intent) => {
      if (stage !== "after_marker" || intent.kind !== "steer_turn") return;
      marked.open();
      await release.wait;
    } });
    try {
      const turn = await f.start("original");
      await f.bind(turn);
      await f.submit("policy-changed", turn);
      await marked.wait;
      f.assertSteerReady.mockImplementation(() => { throw new Error("TURN_STEER_UNAVAILABLE"); });
      release.open();
      await f.host.worker.drainDispatch();
      expect(f.steerNative).not.toHaveBeenCalled();
      expect(f.receipt("policy-changed")).toMatchObject({ state: "failed",
        response: { turnId: turn, status: "not_dispatched", reason: "TURN_STEER_UNAVAILABLE" } });
      expect(f.host.store.getTurn(turn)?.status).toBe("running");
    } finally { release.open(); await f.close(); }
  });

  it.each(["before_claim", "after_marker"] as const)("seals previous-owner input at %s without redispatching the start", async (stage) => {
    const paused = gate();
    const resume = gate();
    const f = fixture({ stage: async (observed, intent) => {
      if (observed !== stage || intent.kind !== "steer_turn") return;
      paused.open();
      await resume.wait;
    } });
    try {
      const turn = await f.start("original");
      await f.bind(turn);
      await f.submit("abandoned", turn);
      await paused.wait;
      settleAbandonedSteers(f.host.store, { id: "new-owner", generation: f.host.owner.generation + 1 });
      expect(f.intent("abandoned")?.state).toBe("settled");
      expect(f.receipt("abandoned")).toMatchObject({
        state: stage === "before_claim" ? "failed" : "outcome_unknown", response: { turnId: turn, reason: "STEER_OWNER_ENDED" },
      });
      expect(f.receipt("original")?.state).toBe("accepted");
      expect(f.steerNative).not.toHaveBeenCalled();
    } finally { resume.open(); await f.close(); }
  });
});
