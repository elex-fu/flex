import { describe, expect, it, vi } from "vitest";
import { ClientError } from "@flyx/client-core";
import type { ClientState, DraftCommandOptions, DraftKey, SessionReplicaState } from "@flyx/client-core";
import { SESSION_CATALOG_CAPABILITY, type ProjectedItem, type SessionSummaryV2 } from "@flyx/mvp-protocol";
import { nativeChildTaskSelection, nativeInterruptTarget, nativeOriginalTurnAnchors, nativeSessionClient, nativeSteerTarget, readSessionSnapshot, sendTaskFromDraft, sessionCanCompose, sessionIsIdle } from "./session";

const summary = (sessionId = "session-a", activityState: SessionSummaryV2["activityState"] = "idle"): SessionSummaryV2 => ({
  sessionId, workspaceId: "workspace-a", providerInstanceId: "provider-a", provider: "claude", title: "A", status: "active", activityState,
  headSequence: 1, revision: 1, residency: "loaded", nativeSessionAvailable: true, createdAt: "2026-10-15T00:00:00Z", updatedAt: "2026-10-15T00:00:00Z",
});
const snapshot = (sessionId = "session-a", activity: SessionSummaryV2["activityState"] = "idle") => ({ session: summary(sessionId, activity), pendingApprovals: [] });
function port(enabled = true) {
  let response: unknown = { sessionId: "session-a", turnId: "turn-a", status: "accepted", receipt: { commandId: "native-command", targetSessionId: "session-a", state: "accepted" } };
  const order: string[] = [];
  const request = vi.fn(async (_method: string, _value?: unknown) => ({ sessions: [summary()] }));
  const atomic = vi.fn(async (_method: string, _value: unknown, _key: DraftKey, options?: DraftCommandOptions) => {
    order.push("persist"); options?.onPersisted?.({ commandId: options.commandId!, hostId: "host-a", method: "session.startTurn", payloadHash: "hash", payload: _value, createdAt: "now", state: "queued", dispatchState: "not_dispatched" }); order.push("response"); return response;
  });
  const client: Parameters<typeof sendTaskFromDraft>[0] = {
    supportsCapability: (name) => enabled && name === SESSION_CATALOG_CAPABILITY,
    request: <T>(method: string, value?: unknown) => request(method, value) as Promise<T>,
    commandFromDraft: <T>(method: string, value: unknown, key: DraftKey, options?: DraftCommandOptions) => atomic(method, value, key, options) as Promise<T>,
  };
  return { client, request, atomic, order, reply: (value: unknown) => { response = value; } };
}
const key = { hostId: "host-a", sessionId: "session-a" };
const input = { sessionId: "session-a", prompt: "Task", clientMessageId: "message-a" };

it("selects a steer target only from the current synced Host connection and canonical running Turn", () => {
  const connection: ClientState = { connection: "online", profile: { hostId: "host-a", label: "A", fingerprint: "fingerprint", hostPublicKey: "key", signingPublicKey: "key", endpoints: [] }, sync: "synced", transportGeneration: 3, pairingRequired: false };
  const activeTurn = { id: "turn-a", sessionId: "session-a", commandId: "command-a", status: "running", prompt: "Task", steerAvailable: true };
  const view = { ...snapshot("session-a", "running"), activeTurn };
  const replica: SessionReplicaState = {
    sessionId: "session-a", replicaGeneration: 6, transportGeneration: 3, mode: "canonical", sync: "synced", stale: false,
    interactionsAuthoritative: true, items: [], loadedWindow: { hasOlder: false }, snapshot: view,
  };
  expect(nativeSteerTarget(connection, replica)).toEqual({ hostId: "host-a", sessionId: "session-a", turnId: "turn-a", transportGeneration: 3, replicaGeneration: 6 });
  expect(nativeSteerTarget({ ...connection, transportGeneration: 4 }, replica)).toBeUndefined();
  expect(nativeSteerTarget({ ...connection, pairingRequired: true }, replica)).toBeUndefined();
  expect(nativeSteerTarget(connection, { ...replica, sessionId: "session-b" })).toBeUndefined();
  expect(nativeSteerTarget(connection, { ...replica, mode: "legacy" })).toBeUndefined();
  expect(nativeSteerTarget(connection, { ...replica, stale: true })).toBeUndefined();
  expect(nativeSteerTarget(connection, { ...replica, interactionsAuthoritative: false })).toBeUndefined();
  for (const patch of [{ steerAvailable: false }, { steerAvailable: undefined }, { sessionId: "session-b" }, { status: "completed" }]) {
    expect(nativeSteerTarget(connection, { ...replica, snapshot: { ...view, activeTurn: { ...activeTurn, ...patch } } })).toBeUndefined();
  }
  expect(nativeSteerTarget(connection, { ...replica, snapshot: { ...view, session: { ...view.session, residency: "blocked" } } })).toBeUndefined();
});

it("only offers the displayed active Turn for interrupt on the current authoritative mobile Session", () => {
  const connection: ClientState = { connection: "online", profile: { hostId: "host-a", label: "A", fingerprint: "fingerprint", hostPublicKey: "key", signingPublicKey: "key", endpoints: [] }, sync: "synced", transportGeneration: 3, pairingRequired: false };
  const activeTurn = { id: "original-turn", sessionId: "session-a", commandId: "command-a", status: "running", prompt: "Task" };
  const view = { ...snapshot("session-a", "running"), activeTurn };
  const replica: SessionReplicaState = { sessionId: "session-a", replicaGeneration: 6, transportGeneration: 3, mode: "canonical", sync: "synced", stale: false,
    interactionsAuthoritative: true, items: [], loadedWindow: { hasOlder: false }, snapshot: view };
  const target = { hostId: "host-a", sessionId: "session-a", turnId: "original-turn", transportGeneration: 3, replicaGeneration: 6 };
  expect(nativeInterruptTarget(connection, replica)).toEqual(target);
  expect(nativeInterruptTarget(connection, { ...replica, snapshot: { ...view, activeTurn: { ...activeTurn, status: "queued" } } })).toEqual(target);
  expect(nativeInterruptTarget(connection, { ...replica, snapshot: { ...snapshot("session-a", "waiting_approval"), activeTurn: { ...activeTurn, status: "waiting_approval" } } })).toEqual(target);
  for (const status of ["interrupting", "outcome_unknown", "completed", "failed", "cancelled"]) {
    expect(nativeInterruptTarget(connection, { ...replica, snapshot: { ...view, activeTurn: { ...activeTurn, status } } })).toBeUndefined();
  }
  expect(nativeInterruptTarget({ ...connection, transportGeneration: 4 }, replica)).toBeUndefined();
  expect(nativeInterruptTarget({ ...connection, sync: "catching_up" }, replica)).toBeUndefined();
  expect(nativeInterruptTarget(connection, { ...replica, stale: true })).toBeUndefined();
  expect(nativeInterruptTarget(connection, { ...replica, sessionId: "session-b" })).toBeUndefined();
  expect(nativeInterruptTarget(connection, { ...replica, snapshot: { ...view, activeTurn: { ...activeTurn, sessionId: "session-b" } } })).toBeUndefined();
  expect(nativeInterruptTarget(connection, { ...replica, snapshot: { ...view, session: { ...view.session, status: "archived" } } })).toBeUndefined();
  expect(nativeInterruptTarget(connection, { ...replica, snapshot: { ...view, session: { ...view.session, residency: "blocked" } } })).toBeUndefined();
});

it("binds child task choices to the original running or completed turn in the authoritative session", () => {
  const connection: ClientState = { connection: "online", profile: { hostId: "host-a", label: "A", fingerprint: "fingerprint", hostPublicKey: "key", signingPublicKey: "key", endpoints: [] }, sync: "synced", transportGeneration: 3, pairingRequired: false };
  const item = (itemId: string, kind: ProjectedItem["kind"], status: string, turnId: string, text?: string): ProjectedItem => ({
    itemId, kind, status, sessionId: "session-a", revision: 1, displaySequence: 1, updatedAt: "now", content: { inline: { turnId, text } },
  });
  const original = "initial-turn", active = "current-turn", earlier = "earlier-turn";
  const view = { ...snapshot("session-a", "running"), activeTurn: { id: active, sessionId: "session-a", commandId: "cmd", status: "running", prompt: "Current task" } };
  const replica: SessionReplicaState = {
    sessionId: "session-a", replicaGeneration: 6, transportGeneration: 3, mode: "canonical", sync: "synced", stale: false,
    interactionsAuthoritative: true, loadedWindow: { hasOlder: false }, snapshot: view,
    items: [item(`result-${earlier}`, "system", "completed", earlier), item(`user-${original}`, "user_message", "completed", original, "Original task"),
      item(`result-${original}`, "system", "completed", original), item("user-steer-another", "user_message", "completed", "unproven-turn", "Steer"),
      { ...item("user-foreign", "user_message", "completed", "foreign", "Foreign"), sessionId: "session-b" }],
  };
  const all = nativeChildTaskSelection(connection, replica);
  expect(all).toMatchObject({ hostId: "host-a", sessionId: "session-a", workspaceId: "workspace-a", writable: true });
  expect(all?.parents).toEqual([{ turnId: active, label: "Current task" }, { turnId: original, label: "Original task" }, { turnId: earlier }]);
  expect(nativeChildTaskSelection(connection, { ...replica, snapshot: snapshot() })?.parents[0]?.turnId).toBe(original);
  expect(nativeChildTaskSelection(connection, { ...replica, snapshot: { ...view, session: { ...view.session, status: "archived" } } })?.writable).toBe(false);
  expect(nativeChildTaskSelection(connection, { ...replica, snapshot: { ...view, activeTurn: { ...view.activeTurn, sessionId: "session-b" } } })).toBeUndefined();
  expect(nativeChildTaskSelection(connection, { ...replica, stale: true })).toBeUndefined();
  expect(nativeChildTaskSelection(connection, { ...replica, transportGeneration: 2 })).toBeUndefined();
  expect(nativeChildTaskSelection({ ...connection, connection: "connecting" }, replica)).toBeUndefined();
});

it("offers an exact original Turn anchor only inside the loaded, authoritative host/session/generation", () => {
  const connection: ClientState = { connection: "online", profile: { hostId: "host-a", label: "A", fingerprint: "fingerprint", hostPublicKey: "key", signingPublicKey: "key", endpoints: [] }, sync: "synced", transportGeneration: 3, pairingRequired: false };
  const original: ProjectedItem = { itemId: "user-queued-turn", kind: "user_message", status: "completed", sessionId: "session-a",
    revision: 1, displaySequence: 1, updatedAt: "now", content: { inline: { turnId: "queued-turn", text: "Run the queued task" } } };
  const result: ProjectedItem = { ...original, itemId: "result-queued-turn", kind: "system" };
  const reply: ProjectedItem = { ...original, itemId: "assistant-queued-turn", kind: "assistant_message" };
  const steer: ProjectedItem = { ...original, itemId: "user-steer-later", content: { inline: { turnId: "later", text: "Steer later" } } };
  const replica: SessionReplicaState = {
    sessionId: "session-a", replicaGeneration: 6, transportGeneration: 3, mode: "canonical", sync: "synced", stale: false,
    interactionsAuthoritative: true, loadedWindow: { hasOlder: true }, snapshot: snapshot(), items: [original, result, reply, steer],
  };
  const anchors = nativeOriginalTurnAnchors(connection, replica);
  expect(anchors).toEqual({ hostId: "host-a", sessionId: "session-a", transportGeneration: 3, replicaGeneration: 6, anchors: new Map([["queued-turn", original.itemId]]) });
  expect(nativeOriginalTurnAnchors(connection, { ...replica, items: [result] })?.anchors.get("queued-turn")).toBe(result.itemId);
  expect(nativeOriginalTurnAnchors(connection, { ...replica, items: [reply, steer, { ...original, sessionId: "session-b" }] })?.anchors.size).toBe(0);
  expect(nativeOriginalTurnAnchors(connection, { ...replica, stale: true })).toBeUndefined();
  expect(nativeOriginalTurnAnchors(connection, { ...replica, transportGeneration: 4 })).toBeUndefined();
  expect(nativeOriginalTurnAnchors(connection, { ...replica, sessionId: "session-b" })).toBeUndefined();
});

describe("native authoritative session selection", () => {
  it("accepts the full canonical DTO and the explicit legacy facade", () => {
    expect(readSessionSnapshot({ ...snapshot("session-a", "waiting_approval"), activeTurn: { id: "turn-a", sessionId: "session-a", commandId: "turn-command", status: "running", prompt: "Task" } }, "session-a")).toEqual({ sessionId: "session-a", activityState: "waiting_approval", activeTurnId: "turn-a" });
    expect(sessionIsIdle({ session: { id: "session-a", activityState: "idle" } }, "session-a")).toBe(true);
    expect(sessionIsIdle(snapshot("session-a", "running"), "session-a")).toBe(false);
  });
  it("rejects incomplete canonical data, ambiguity, or a foreign Session/Turn", () => {
    expect(sessionIsIdle(snapshot("session-b"), "session-a")).toBe(false);
    expect(sessionIsIdle({ ...snapshot(), session: { ...summary(), id: "session-b" } }, "session-a")).toBe(false);
    expect(sessionIsIdle({ session: { sessionId: "session-a", activityState: "idle" } }, "session-a")).toBe(false);
    expect(sessionIsIdle({ session: { activityState: "idle" } }, "session-a")).toBe(false);
    expect(sessionIsIdle({ ...snapshot(), activeTurn: { id: "turn-b", sessionId: "session-b", commandId: "turn-command", status: "running", prompt: "Task" } }, "session-a")).toBe(false);
    expect(sessionIsIdle({ session: { id: "session-a", activityState: "idle" }, activeTurn: { id: "turn-b", sessionId: "session-b" } }, "session-a")).toBe(false);
  });
  it("blocks archived/recovery-gated/closing idle snapshots without inventing first-runtime readiness", () => {
    expect(sessionCanCompose(snapshot(), "session-a")).toBe(true);
    expect(sessionCanCompose({ ...snapshot(), session: { ...summary(), residency: "unloaded", nativeSessionAvailable: false } }, "session-a")).toBe(true);
    for (const change of [{ status: "archived" }, { residency: "blocked" }, { residency: "closing" }]) {
      const value = { ...snapshot(), session: { ...summary(), ...change } };
      expect(sessionIsIdle(value, "session-a")).toBe(true);
      expect(sessionCanCompose(value, "session-a")).toBe(false);
    }
    expect(sessionCanCompose(snapshot("session-b"), "session-a")).toBe(false);
  });
  it("requires no active Turn even if idle is reported, including the explicit legacy facade", () => {
    for (const status of ["queued", "running", "waiting_approval", "interrupting", "outcome_unknown"]) {
      expect(sessionCanCompose({ ...snapshot(), activeTurn: { id: "turn-a", sessionId: "session-a", commandId: "command-a", prompt: "Task", status } }, "session-a")).toBe(false);
    }
    expect(sessionCanCompose({ ...snapshot(), activeTurn: { id: "turn-a", sessionId: "session-a", commandId: "command-a", prompt: "Task", status: "completed" } }, "session-a")).toBe(true);
    expect(sessionCanCompose({ session: { id: "session-a", activityState: "idle" }, activeTurn: { id: "turn-a", status: "running" } }, "session-a")).toBe(false);
    expect(sessionCanCompose({ session: { id: "session-a", activityState: "idle" } }, "session-a")).toBe(true);
  });
  it("reads through the public negotiated SessionClient port and never probes a missing catalog", async () => {
    const enabled = port(), command = vi.fn();
    expect((await nativeSessionClient({ ...enabled.client, command: <T>() => command() as Promise<T> }).list({ limit: 1 })).sessions[0]?.sessionId).toBe("session-a");
    const unsupported = port(false);
    await expect(nativeSessionClient({ ...unsupported.client, command: <T>() => command() as Promise<T> }).list()).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(unsupported.request).not.toHaveBeenCalled(); expect(command).not.toHaveBeenCalled();
  });
  it("keeps command identity and the persisted callback on the atomic draft port", async () => {
    const f = port();
    await sendTaskFromDraft(f.client, input, key, { commandId: "native-command", draftUpdatedAt: 42, onPersisted: (command) => { expect(command.dispatchState).toBe("not_dispatched"); f.order.push("clear visible draft"); } });
    expect(f.order).toEqual(["persist", "clear visible draft", "response"]);
    expect(f.atomic).toHaveBeenCalledWith("session.startTurn", input, key, expect.objectContaining({ commandId: "native-command", draftUpdatedAt: 42 }));
    expect(f.request).not.toHaveBeenCalled();
  });
  it("rejects invalid input/target before persistence and retains the draft when storage fails", async () => {
    const f = port(), persisted = vi.fn();
    await expect(sendTaskFromDraft(f.client, { ...input, prompt: "" }, key, {})).rejects.toThrow();
    await expect(sendTaskFromDraft(f.client, { ...input, sessionId: "session-b" }, key, {})).rejects.toMatchObject({ code: "DRAFT_SESSION_MISMATCH" });
    expect(f.atomic).not.toHaveBeenCalled();
    f.atomic.mockRejectedValue(new ClientError("STORAGE_WRITE_FAILED", "storage unavailable"));
    await expect(sendTaskFromDraft(f.client, input, key, { commandId: "native-command", onPersisted: persisted })).rejects.toMatchObject({ code: "STORAGE_WRITE_FAILED" });
    expect(persisted).not.toHaveBeenCalled();
  });
  it("does not accept a typed response for another command or Session after persistence", async () => {
    const f = port();
    f.reply({ sessionId: "session-a", status: "accepted", receipt: { commandId: "other-command", targetSessionId: "session-a", state: "accepted" } });
    await expect(sendTaskFromDraft(f.client, input, key, { commandId: "native-command" })).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
    f.reply({ sessionId: "session-b", status: "accepted", receipt: { commandId: "native-command", targetSessionId: "session-b", state: "accepted" } });
    await expect(sendTaskFromDraft(f.client, input, key, { commandId: "native-command" })).rejects.toMatchObject({ code: "SESSION_TARGET_MISMATCH" });
    expect(f.atomic).toHaveBeenCalledTimes(2); expect(f.request).not.toHaveBeenCalled();
  });
  it("keeps explicit legacy execution on the same atomic port without inventing a V2 receipt", async () => {
    const f = port(false); f.reply({ turnId: "legacy-turn", status: "accepted" });
    await expect(sendTaskFromDraft(f.client, input, key, { commandId: "native-command" })).resolves.toMatchObject({ turnId: "legacy-turn" });
    expect(f.atomic).toHaveBeenCalledTimes(1); expect(f.request).not.toHaveBeenCalled();
  });
});
