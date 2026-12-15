import { describe, expect, it, vi } from "vitest";
import { RuntimeRegistry } from "./runtime-registry.js";
import { dispatchContextForTurn, fenceAdapterEvent } from "./types.js";
import type { ProviderAdapter, TurnOutcome } from "./types.js";

const context = dispatchContextForTurn("turn", { hostOwnerId: "owner", hostOwnerGeneration: 1, sessionId: "session", flyxTurnId: "turn", runtimeId: "runtime", runtimeGeneration: 1, attemptId: "attempt" });
function adapter(outcome: TurnOutcome): ProviderAdapter { return { provider: "claude", workspace: "/tmp/test", status: async () => { throw new Error("not called"); }, preflight: async () => { throw new Error("not called"); }, runTurn: async () => outcome,
  interrupt: async () => "accepted", respondApproval: vi.fn(() => true) }; }

describe("runtime evidence and ownership", () => {
  it.each(["completed", "failed", "cancelled"] as const)("does not treat an unproven %s return as a native terminal", async (status) => {
    const registry = new RuntimeRegistry(); registry.register("runtime", adapter(status === "completed" ? { status, providerSessionId: "native" } : status === "failed" ? { status, error: "stream lost" } : { status }));
    const outcome = await registry.begin(context, { prompt: "actual" }).outcome;
    expect(outcome).toMatchObject({ status: "outcome_unknown", evidence: { kind: "unknown" } }); registry.finish(context, outcome); expect(registry.isBusy("runtime")).toBe(true);
  });
  it("accepts explicit not-dispatched proof and then releases only that runtime binding", async () => {
    const registry = new RuntimeRegistry(); registry.register("runtime", adapter({ status: "failed", error: "prepare", evidence: { kind: "not-dispatched" } }));
    const outcome = await registry.begin(context, { prompt: "actual" }).outcome; expect(outcome.evidence.kind).toBe("not-dispatched"); registry.finish(context, outcome); expect(registry.isBusy("runtime")).toBe(false);
  });
  it("ignores late ACKs and terminal observations with a different attempt", async () => {
    let settle!: (outcome: TurnOutcome) => void;
    const driver = adapter({ status: "failed", error: "unused" }); driver.runTurn = () => new Promise((resolve) => { settle = resolve; });
    const registry = new RuntimeRegistry(); registry.register("runtime", driver); const run = registry.begin(context, { prompt: "actual" });
    registry.observe(fenceAdapterEvent({ ...context, attemptId: "old-attempt" }, { kind: "turn_completed", result: "late", costUsd: 0, numTurns: 1 }));
    settle({ status: "completed", providerSessionId: "native" }); expect((await run.outcome).status).toBe("outcome_unknown");
  });
  it("clears an unknown binding only through explicit verified recovery for its original context", async () => {
    const registry = new RuntimeRegistry(); registry.register("runtime", adapter({ status: "outcome_unknown", error: "possible send" }));
    const run = registry.begin(context, { prompt: "actual" }); registry.finish(context, await run.outcome);
    const verified = { status: "completed" as const, providerSessionId: "native", evidence: { kind: "native-terminal" as const, sourceId: "recovery-native-result" } };
    registry.finish(context, verified); expect(registry.isBusy("runtime")).toBe(true);
    expect(() => registry.reconcileVerified({ ...context, attemptId: "wrong-attempt" }, verified)).toThrow("RUNTIME_RECOVERY_CONTEXT_MISMATCH");
    expect(() => registry.reconcileVerified(context, { status: "outcome_unknown", error: "unverified", evidence: { kind: "unknown", reason: "unverified" } })).toThrow("RUNTIME_RECOVERY_EVIDENCE_REQUIRED");
    registry.reconcileVerified(context, verified); expect(registry.isBusy("runtime")).toBe(false);
  });
  it("releases proved stopped execution after acknowledgment while preserving the unknown outcome", async () => {
    const driver = adapter({ status: "outcome_unknown", error: "possible send", evidence: { kind: "unknown", reason: "possible send" } });
    const registry = new RuntimeRegistry(); registry.register("runtime", driver);
    const outcome = await registry.begin(context, { prompt: "actual" }).outcome;
    Object.freeze(outcome.evidence); Object.freeze(outcome);
    registry.finish(context, outcome); registry.retainBinding(context);
    expect(() => registry.reconcileVerified(context, outcome)).toThrow("RUNTIME_RECOVERY_EVIDENCE_REQUIRED");
    registry.reconcileStopped(context, { kind: "execution-stopped", sourceId: "committed-acknowledgment-stop-proof" });
    expect(registry.matches(context)).toBe(false); expect(registry.isBusy("runtime")).toBe(false);
    expect(outcome).toEqual({ status: "outcome_unknown", error: "possible send", evidence: { kind: "unknown", reason: "possible send" } });
    const next = dispatchContextForTurn("next-turn", { ...context, flyxTurnId: "next-turn", attemptId: "next-attempt", runtimeGeneration: 2 });
    driver.runTurn = async () => ({ status: "failed", error: "next preparation", evidence: { kind: "not-dispatched" } });
    const nextOutcome = await registry.begin(next, { prompt: "next" }).outcome;
    expect(nextOutcome.status).toBe("failed"); registry.finish(next, nextOutcome);
    expect(registry.isBusy("runtime")).toBe(false);
  });
  it.each([
    { hostOwnerId: "different-owner" }, { hostOwnerGeneration: 2 }, { sessionId: "different-session" },
    { flyxTurnId: "different-turn" }, { runtimeId: "different-runtime" }, { runtimeGeneration: 2 }, { attemptId: "different-attempt" },
  ])("rejects stop evidence for a different immutable dispatch fence %j", (different) => {
    const registry = new RuntimeRegistry(); registry.register("runtime", adapter({ status: "outcome_unknown", error: "possible send" }));
    registry.retainUnknown(context);
    expect(() => registry.reconcileStopped({ ...context, ...different }, { kind: "execution-stopped", sourceId: "proof" })).toThrow("RUNTIME_RECOVERY_CONTEXT_MISMATCH");
    expect(registry.matches(context)).toBe(true); expect(registry.isBusy("runtime")).toBe(true);
  });
  it.each([
    undefined, null, {}, { kind: "native-terminal", sourceId: "native-result" }, { kind: "local-delivery", sourceId: "delivery" },
    { kind: "execution-stopped" }, { kind: "execution-stopped", sourceId: "" }, { kind: "execution-stopped", sourceId: "  " },
    { kind: "execution-stopped", sourceId: 1 },
  ])("rejects missing or unproved stop evidence %j without clearing retention", (evidence) => {
    const registry = new RuntimeRegistry(); registry.register("runtime", adapter({ status: "outcome_unknown", error: "possible send" }));
    registry.retainUnknown(context);
    expect(() => registry.reconcileStopped(context, evidence as Parameters<RuntimeRegistry["reconcileStopped"]>[1])).toThrow("RUNTIME_STOP_EVIDENCE_REQUIRED");
    expect(registry.matches(context)).toBe(true); expect(registry.isBusy("runtime")).toBe(true);
  });
  it("requires an independently retained binding before stopped acknowledgment can clear it", async () => {
    const known = { status: "completed" as const, providerSessionId: "native", evidence: { kind: "native-terminal" as const, sourceId: "native-result" } };
    const registry = new RuntimeRegistry(); registry.register("runtime", adapter(known));
    const run = registry.begin(context, { prompt: "actual" });
    expect(() => registry.reconcileStopped(context, { kind: "execution-stopped", sourceId: "proof" })).toThrow("RUNTIME_RETENTION_REQUIRED");
    expect(registry.matches(context)).toBe(true);
    registry.finish(context, await run.outcome); expect(registry.isBusy("runtime")).toBe(false);
  });
  it("keeps a known business outcome separate from an independently retained execution binding", async () => {
    const known = { status: "completed" as const, providerSessionId: "native", evidence: { kind: "native-terminal" as const, sourceId: "native-result" } };
    const registry = new RuntimeRegistry(); registry.register("runtime", adapter(known)); registry.begin(context, { prompt: "actual" });
    registry.retainBinding(context); expect(registry.classify(context, known).status).toBe("completed");
    registry.finish(context, known); expect(registry.isBusy("runtime")).toBe(true); expect(registry.matches(context)).toBe(true);
    registry.reconcileVerified(context, known); expect(registry.isBusy("runtime")).toBe(false);
  });
  it.each(["native-terminal", "execution-stopped"] as const)("does not let an old outcome recovered with %s reject the next attempt's ACK or retain its binding", async (recovery) => {
    const settlements: Array<(outcome: TurnOutcome) => void> = [];
    const driver: ProviderAdapter = { ...adapter({ status: "failed", error: "unused" }), provider: "codex" };
    driver.runTurn = () => new Promise((resolve) => { settlements.push(resolve); });
    const registry = new RuntimeRegistry(); registry.register("runtime", driver);
    const oldRun = registry.begin(context, { prompt: "old" }); void oldRun.accepted?.catch(() => undefined);
    registry.retainUnknown(context);
    const known = { status: "completed" as const, providerSessionId: "native", evidence: { kind: "native-terminal" as const, sourceId: "verified-result" } };
    if (recovery === "native-terminal") registry.reconcileVerified(context, known);
    else registry.reconcileStopped(context, { kind: "execution-stopped", sourceId: "committed-acknowledgment-stop-proof" });
    const next = dispatchContextForTurn("next-turn", { ...context, flyxTurnId: "next-turn", attemptId: "next-attempt", runtimeGeneration: 2 });
    const nextRun = registry.begin(next, { prompt: "next" });
    const nextAccepted = expect(nextRun.accepted).resolves.toMatchObject({ nativeSessionId: "next-native-session", nativeTurnId: "next-native-turn" });
    settlements[0]!(known);
    expect(await oldRun.outcome).toMatchObject({ status: "outcome_unknown", error: "RUNTIME_CONTEXT_CHANGED" });
    registry.retainBinding(context); registry.retainUnknown(context);
    registry.observe(fenceAdapterEvent(next, { kind: "native_binding", nativeSessionId: "next-native-session", nativeTurnId: "next-native-turn" }));
    await nextAccepted;
    settlements[1]!(known);
    const nextOutcome = await nextRun.outcome; expect(nextOutcome.status).toBe("completed");
    registry.finish(next, nextOutcome); expect(registry.isBusy("runtime")).toBe(false);
  });
  it("records an actual terminal event and keeps boolean approval delivery at local evidence", async () => {
    let settle!: (outcome: TurnOutcome) => void;
    const driver = adapter({ status: "failed", error: "unused" }); driver.runTurn = () => new Promise((resolve) => { settle = resolve; });
    const registry = new RuntimeRegistry(); registry.register("runtime", driver); const run = registry.begin(context, { prompt: "actual" });
    expect(await registry.control(context, { kind: "respond_approval", approvalId: "approval", action: "allow_once" })).toEqual({ status: "delivered", evidence: { kind: "local-delivery" } });
    registry.observe(fenceAdapterEvent(context, { kind: "turn_completed", result: "actual terminal", costUsd: 0, numTurns: 1 }));
    settle({ status: "completed", providerSessionId: "native" }); expect((await run.outcome).evidence.kind).toBe("native-terminal");
  });
  it("fences steer by attempt and preserves the original native terminal after an unconfirmed steer", async () => {
    let settle!: (outcome: TurnOutcome) => void;
    const driver = adapter({ status: "failed", error: "unused" });
    driver.runTurn = () => new Promise((resolve) => { settle = resolve; });
    const steer = vi.fn(async () => { throw new Error("Unconfirmed native delivery"); });
    const registry = new RuntimeRegistry();
    registry.register(context.runtimeId, driver);
    const run = registry.begin(context, { prompt: "original" });
    await expect(registry.steerTurn(context, "clarification")).resolves.toMatchObject({ status: "not_dispatched", error: "STEER_UNSUPPORTED" });
    driver.steerTurn = steer;

    await expect(registry.steerTurn({ ...context, attemptId: "old-attempt" }, "stale")).resolves.toMatchObject({ status: "not_dispatched" });
    expect(steer).not.toHaveBeenCalled();
    await expect(registry.steerTurn(context, "clarification")).resolves.toMatchObject({ status: "outcome_unknown", evidence: { kind: "unknown" } });
    expect(steer).toHaveBeenCalledExactlyOnceWith(context, "clarification");

    const terminal = { kind: "native-terminal", sourceId: "native-result" } as const;
    registry.observe(fenceAdapterEvent(context, { kind: "turn_completed", result: "original result", costUsd: 0, numTurns: 1, terminalEvidence: terminal }));
    await expect(registry.steerTurn(context, "late")).resolves.toMatchObject({ status: "already_terminal", evidence: terminal });
    expect(steer).toHaveBeenCalledTimes(1);
    settle({ status: "completed", providerSessionId: "native" });
    const outcome = await run.outcome;
    expect(outcome).toMatchObject({ status: "completed", evidence: terminal });
    registry.finish(context, outcome);
    expect(registry.isBusy(context.runtimeId)).toBe(false);
  });
});
