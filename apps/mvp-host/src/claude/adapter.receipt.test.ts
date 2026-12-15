import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAdapter, type ClaudeNativeTerminalReceipt } from "./adapter.js";
import { ManagedProcessRegistry } from "../lifecycle/managed-process-registry.js";
import { digest } from "../storage/recovery-store.js";
import type { ManagedRuntimeOptions } from "../provider/managed-runtime.js";
import type { AdapterEvent, DispatchContext } from "../provider/types.js";

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: queryMock }));
beforeEach(() => queryMock.mockReset());

const workspace = resolve(process.cwd(), "../../packages/claude-fixtures");
const context: DispatchContext = { hostOwnerId: "owner", hostOwnerGeneration: 1, sessionId: "session", flyxTurnId: "turn", runtimeId: "runtime", runtimeGeneration: 4, attemptId: "attempt" };

function message(value: unknown): SDKMessage { return value as SDKMessage; }

function query(result: () => SDKMessage): Query {
  return { async *[Symbol.asyncIterator]() {
    yield message({ type: "system", subtype: "init", session_id: "native-session", claude_code_version: "fixture", model: "fixture", tools: [] });
    yield result();
  }, interrupt: async () => {}, close: () => {} } as unknown as Query;
}

function managedFixture() {
  const boundarySpawn = vi.fn((): never => { throw new Error("Fixture must not spawn an OS process"); });
  const processSpawn = vi.fn((): never => { throw new Error("Fixture must not spawn an OS process"); });
  const options: ManagedRuntimeOptions = {
    executionBoundary: async () => ({ ready: true, proof: { verifiedPrivateReadBoundary: true, verifiedDescendantStop: true }, boundary: { spawn: boundarySpawn } }),
    processRegistryFactory: (fixed) => new ManagedProcessRegistry({ journal: { save() {} }, context: () => fixed, spawn: processSpawn }),
  };
  return { options, boundarySpawn, processSpawn };
}

describe("Claude adapter native terminal receipt", () => {
  it("forwards the configured model, effort, turn count and budget to the SDK", async () => {
    queryMock.mockReturnValue(query(() => message({ type: "result", subtype: "success", session_id: "native-session", uuid: "result-uuid", result: "done", total_cost_usd: 0, num_turns: 1 })));
    const adapter = new ClaudeAdapter({ ...managedFixture().options, workspace, model: "fixture-model", effort: "xhigh", maxTurns: 6, maxBudgetUsd: 0.5, turnTimeoutMs: 120_000 });
    await expect(adapter.runTurn("turn", "task", undefined, context)).resolves.toMatchObject({ status: "completed" });
    expect(queryMock.mock.calls[0]![0].options).toMatchObject({ model: "fixture-model", effort: "xhigh", maxTurns: 6, maxBudgetUsd: 0.5, permissionMode: "default", strictMcpConfig: true });
    expect(await adapter.closeAndWait()).toMatchObject({ stopped: true });
    expect(() => new ClaudeAdapter({ workspace, effort: "ultra" })).toThrow("CLAUDE_EFFORT_UNSUPPORTED");
  });

  it("uses the configured timeout and waits for native termination before reporting failure", async () => {
    let release!: () => void;
    const terminal = new Promise<void>((done) => { release = done; });
    const interrupt = vi.fn(async () => { setTimeout(release, 0); });
    queryMock.mockReturnValue({ async *[Symbol.asyncIterator]() {
      yield message({ type: "system", subtype: "init", session_id: "native-session", claude_code_version: "fixture", model: "fixture", tools: [] });
      await terminal;
      yield message({ type: "result", subtype: "success", terminal_reason: "aborted_streaming", session_id: "native-session", uuid: "timeout-uuid", result: "", total_cost_usd: 0, num_turns: 1 });
    }, interrupt, close: () => {} } as unknown as Query);
    const events: AdapterEvent[] = [];
    const adapter = new ClaudeAdapter({ ...managedFixture().options, workspace, turnTimeoutMs: 20, onEvent: (event) => events.push(event) });
    await expect(adapter.runTurn("turn", "task", undefined, context)).resolves.toMatchObject({ status: "failed", evidence: { kind: "native-terminal", sourceId: "timeout-uuid" } });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(events.find((event) => event.kind === "turn_failed")).toMatchObject({ subtype: "turn_timeout" });
    expect(await adapter.closeAndWait()).toMatchObject({ stopped: true });
  });

  it.each(["error_max_turns", "error_max_budget_usd"])("preserves a trusted SDK %s terminal as failure", async (subtype) => {
    queryMock.mockReturnValue(query(() => message({ type: "result", subtype, session_id: "native-session", uuid: "limit-uuid", errors: ["Configured limit reached"], total_cost_usd: 0, num_turns: 1 })));
    const events: AdapterEvent[] = [];
    const adapter = new ClaudeAdapter({ ...managedFixture().options, workspace, maxTurns: 1, maxBudgetUsd: 0.25, onEvent: (event) => events.push(event) });
    await expect(adapter.runTurn("turn", "task", undefined, context)).resolves.toMatchObject({ status: "failed", evidence: { kind: "native-terminal", sourceId: "limit-uuid" } });
    expect(events.find((event) => event.kind === "turn_failed")).toMatchObject({ subtype });
    expect(await adapter.closeAndWait()).toMatchObject({ stopped: true });
  });

  it("journals the trusted receipt when the actual SDK result arrives", async () => {
    const resultMessage = { type: "result", subtype: "success", session_id: "native-session", uuid: "result-uuid", result: "done", total_cost_usd: 0, num_turns: 1 };
    queryMock.mockReturnValue(query(() => message(resultMessage)));
    const receipts: ClaudeNativeTerminalReceipt[] = [];
    const adapter = new ClaudeAdapter({ ...managedFixture().options, workspace, onEvent: () => {}, onNativeTerminalReceipt: (receipt) => receipts.push(receipt) });
    const turn = adapter.runTurn("turn", "task", undefined, context);
    await expect(turn).resolves.toMatchObject({ status: "completed", providerSessionId: "native-session" });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toEqual({
      turnId: "turn", attemptId: "attempt", sessionId: "session", nativeSessionId: "native-session",
      contextDigest: digest(context), resultUuid: "result-uuid", resultDigest: digest(resultMessage),
    });
    // The receipt digest is the canonical recovery-store digest of the exact
    // SDK result message, independent of key order in the transcript line.
    expect(receipts[0]!.resultDigest).toBe(digest(JSON.parse(JSON.stringify(resultMessage))));
    expect(await adapter.closeAndWait()).toMatchObject({ stopped: true, treeStopped: true, records: [] });
  });

  it("survives a refused receipt write; the anchor is simply absent", async () => {
    queryMock.mockReturnValue(query(() => message({ type: "result", subtype: "success", session_id: "native-session", uuid: "result-uuid", result: "done", total_cost_usd: 0, num_turns: 1 })));
    const events: AdapterEvent[] = [];
    const adapter = new ClaudeAdapter({ ...managedFixture().options, workspace, onEvent: (event) => events.push(event), onNativeTerminalReceipt: () => { throw new Error("refused"); } });
    const turn = adapter.runTurn("turn", "task", undefined, context);
    await expect(turn).resolves.toMatchObject({ status: "completed", providerSessionId: "native-session" });
    expect(await adapter.closeAndWait()).toMatchObject({ stopped: true, treeStopped: true, records: [] });
  });

  it("emits no receipt when the result carries no native uuid; the turn stays unknown", async () => {
    queryMock.mockReturnValue(query(() => message({ type: "result", subtype: "success", session_id: "native-session", result: "done", total_cost_usd: 0, num_turns: 1 })));
    const receipts: ClaudeNativeTerminalReceipt[] = [];
    const adapter = new ClaudeAdapter({ ...managedFixture().options, workspace, onEvent: () => {}, onNativeTerminalReceipt: (receipt) => receipts.push(receipt) });
    const turn = adapter.runTurn("turn", "task", undefined, context);
    // Without a native uuid the SDK result is not a trusted terminal fact.
    await expect(turn).resolves.toMatchObject({ status: "outcome_unknown" });
    expect(receipts).toHaveLength(0);
    expect(await adapter.closeAndWait()).toMatchObject({ stopped: true, treeStopped: true, records: [] });
  });

  it.each([{ reason: "host test", status: "cancelled", kind: "turn_cancelled" }, { reason: "turn_timeout", status: "failed", kind: "turn_failed" }])("records acknowledged $reason as $status only after the terminal result", async ({ reason, status, kind }) => {
    const receipts: ClaudeNativeTerminalReceipt[] = [];
    const events: AdapterEvent[] = [];
    queryMock.mockReturnValue({ async *[Symbol.asyncIterator]() {
      yield message({ type: "system", subtype: "init", session_id: "native-session", claude_code_version: "fixture", model: "fixture", tools: [] });
      // The SDK acknowledgement resolves before the terminal result surfaces.
      await new Promise((r) => setTimeout(r, 50));
      yield message({ type: "result", subtype: "success", terminal_reason: "aborted_tools", session_id: "native-session", uuid: "result-uuid", result: "", total_cost_usd: 0, num_turns: 1 });
    }, interrupt: async () => {}, close: () => {} } as unknown as Query);
    const adapter = new ClaudeAdapter({ ...managedFixture().options, workspace, onEvent: (event) => events.push(event), onNativeTerminalReceipt: (receipt) => receipts.push(receipt) });
    const turn = adapter.runTurn("turn", "task", undefined, context);
    await new Promise((r) => setTimeout(r, 10));
    await expect(adapter.interrupt(reason)).resolves.toBe("accepted");
    expect(events.some((event) => event.kind === "turn_cancelled" || event.kind === "turn_failed")).toBe(false);
    await expect(turn).resolves.toMatchObject({ status });
    expect(events.some((event) => event.kind === kind)).toBe(true);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.interruptAcknowledged).toBe(true);
    expect(await adapter.closeAndWait()).toMatchObject({ stopped: true, treeStopped: true, records: [] });
  });
});
