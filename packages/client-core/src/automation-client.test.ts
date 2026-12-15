import { describe, expect, it, vi } from "vitest";
import { AutomationClient, type AutomationClientPort } from "./automation-client.js";
import type { ClientState, PendingCommand } from "./types.js";

const input = { action: "run" as const, rule: "develop" };
const pending: PendingCommand = { commandId: "original-run", hostId: "host-a", method: "automation.control", payloadHash: "hash", payload: input,
  createdAt: "2026-11-18T00:00:00Z", state: "receipt_unknown", outcomeUnknown: true, dispatchState: "possibly_dispatched" };
const snapshot = { routerId: "local", online: true, observedAt: "2026-11-18T00:00:00Z", worker: { state: "idle" }, rules: [], runs: [], cards: [], timers: [], nextBefore: null, truncated: false };
function fixture() {
  const state: ClientState = { connection: "online", sync: "synced", transportGeneration: 1, pairingRequired: false,
    profile: { hostId: "host-a", label: "A", hostPublicKey: "key", signingPublicKey: "signing", fingerprint: "fingerprint", endpoints: [] } };
  const list = vi.fn(async (): Promise<PendingCommand[]> => []), query = vi.fn(async (): Promise<PendingCommand> => pending);
  const send = vi.fn(async (_method: string, _payload: unknown, commandId?: string): Promise<unknown> => ({ commandId, status: "completed" }));
  const request = vi.fn(async (): Promise<unknown> => snapshot);
  const port: AutomationClientPort = { getState: () => state, supportsCapability: () => true, listPendingCommands: list, queryCommandReceipt: query,
    command: async <T>(method: string, payload: unknown, commandId?: string) => await send(method, payload, commandId) as T,
    request: async <T>() => await request() as T };
  return { state, list, query, send, request, client: new AutomationClient(port) };
}
describe("Automation controls over the shared client", () => {
  it("reviews the original uncertain run without sending another run", async () => {
    const f = fixture(); f.list.mockResolvedValue([pending]);
    await expect(f.client.control(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(f.query).toHaveBeenCalledWith("original-run"); expect(f.send).not.toHaveBeenCalled();
    f.query.mockResolvedValue({ ...pending, state: "terminal", outcomeUnknown: false, result: { commandId: "original-run", status: "completed" } });
    await f.client.control(input); expect(f.send).not.toHaveBeenCalled();
  });
  it("does not send a control to a Host selected while checking pending operations", async () => {
    const f = fixture();
    f.list.mockImplementation(async () => { f.state.profile = { ...f.state.profile!, hostId: "host-b" }; return []; });
    await expect(f.client.control(input)).rejects.toMatchObject({ code: "CONNECTION_REPLACED" });
    expect(f.send).not.toHaveBeenCalled(); expect(f.query).not.toHaveBeenCalled();
  });
  it("rejects a late state response after reconnect and a mismatched command receipt", async () => {
    const f = fixture(); f.request.mockImplementation(async () => { ++f.state.transportGeneration; return snapshot; });
    await expect(f.client.state()).rejects.toMatchObject({ code: "CONNECTION_REPLACED" });
    f.send.mockResolvedValue({ commandId: "different-operation", status: "completed" });
    await expect(f.client.control(input)).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
    expect(f.query).not.toHaveBeenCalled();
  });
  it("fences diagnostics after reconnect and rejects trace data for another run", async () => {
    const f = fixture();
    f.request.mockImplementation(async () => { ++f.state.transportGeneration; return { observedAt: "now", ready: true, checks: [], pending: [] }; });
    await expect(f.client.diagnose()).rejects.toMatchObject({ code: "CONNECTION_REPLACED" });
    f.request.mockResolvedValue({ run: 2, rule: "develop", entries: [], nextBefore: null, truncated: false });
    await expect(f.client.trace(1)).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
    expect(f.send).not.toHaveBeenCalled();
  });
});
