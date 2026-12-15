import { describe, expect, it, vi } from "vitest";
import type { ClientState, PendingCommand } from "@flyx/client-core";
import { canSubmitSavedCommand, confirmedChildCreation, confirmedQueuedPrompt, findPendingChildTask, findPendingInterrupt, findPendingQueueControl, interruptReceiptStatus, nativeReceiptCommands, queueRequestPending, reviewNativeReceipt, steerCanRestoreDraft, steerReceiptStatus, steerRequestPending, type NativeReceiptPort } from "./receipt-review";

function fixture(method = "session.recovery.acknowledge") {
  const connection: ClientState = { connection: "online", sync: "synced", transportGeneration: 1, pairingRequired: false, profile: { hostId: "host", label: "Host", hostPublicKey: "public", signingPublicKey: "sign", fingerprint: "fingerprint", endpoints: [] } };
  const replica = { sessionId: "original-session", replicaGeneration: 1, activity: "outcome_unknown" };
  const command: PendingCommand = { commandId: "original-command", hostId: "host", method, payloadHash: "hash", payload: { sessionId: "original-session" }, createdAt: "2026-10-22", state: "terminal", result: { gate: "released" } };
  const queryCommandReceipt = vi.fn(async (_commandId: string) => command);
  const retrySynchronization = vi.fn(async () => { replica.replicaGeneration++; replica.activity = "idle"; });
  const port: NativeReceiptPort = { getState: () => connection, replica: { getState: () => replica }, queryCommandReceipt, retrySynchronization };
  return { connection, replica, command, port, queryCommandReceipt, retrySynchronization };
}
describe("native original receipt review", () => {
  it("refreshes authoritative recovery state after finding the original receipt, without executing a command", async () => {
    const f = fixture(); expect(f.replica.activity).toBe("outcome_unknown");
    expect(await reviewNativeReceipt(f.port, "original-command", () => true)).toBe(f.command);
    expect(f.queryCommandReceipt).toHaveBeenCalledExactlyOnceWith("original-command");
    expect(f.retrySynchronization).toHaveBeenCalledOnce(); expect(f.replica.activity).toBe("idle");
  });
  it.each(["interaction.respondApproval", "question.respond"])("refreshes the original session after checking %s", async (method) => {
    const f = fixture(method);
    const command = await reviewNativeReceipt(f.port, "original-command", () => true);
    expect(command).toBe(f.command);
    expect(f.queryCommandReceipt).toHaveBeenCalledExactlyOnceWith("original-command");
    expect(f.retrySynchronization).toHaveBeenCalledOnce();
  });
  it("reviews the original steer command without re-running its instruction", async () => {
    const f = fixture("session.steerTurn");
    f.command.state = "receipt_unknown";
    expect(await reviewNativeReceipt(f.port, f.command.commandId, () => true)).toBe(f.command);
    expect(f.queryCommandReceipt).toHaveBeenCalledExactlyOnceWith(f.command.commandId);
    expect(f.retrySynchronization).toHaveBeenCalledOnce();
  });
  it("checks the saved interrupt receipt and refreshes the Session without sending a stop", async () => {
    const f = fixture("session.interrupt");
    f.command.payload = { sessionId: f.replica.sessionId, turnId: "original-turn" };
    f.command.state = "receipt_unknown";
    expect(await reviewNativeReceipt(f.port, f.command.commandId, () => true)).toBe(f.command);
    expect(f.queryCommandReceipt).toHaveBeenCalledExactlyOnceWith(f.command.commandId);
    expect(f.retrySynchronization).toHaveBeenCalledOnce();
  });
  it.each(["host", "session", "transport", "replica", "selected"])("ignores receipt authority after %s changes", async (change) => {
    const f = fixture(); let finish!: (value: PendingCommand) => void; let selected = true;
    f.queryCommandReceipt.mockImplementation(() => new Promise((yes) => { finish = yes; }));
    const pending = reviewNativeReceipt(f.port, "original-command", () => selected);
    if (change === "host") f.connection.profile = { ...f.connection.profile!, hostId: "new-host" };
    if (change === "session") f.replica.sessionId = "new-session";
    if (change === "transport") f.connection.transportGeneration++;
    if (change === "replica") f.replica.replicaGeneration++;
    if (change === "selected") selected = false;
    finish(f.command); expect(await pending).toBeUndefined(); expect(f.retrySynchronization).not.toHaveBeenCalled();
  });
  it("keeps an unknown result unknown while using only receipt and snapshot reads", async () => {
    const f = fixture(); f.command.outcomeUnknown = true; f.command.state = "receipt_unknown";
    f.retrySynchronization.mockImplementation(async () => { f.replica.replicaGeneration++; });
    const command = await reviewNativeReceipt(f.port, "original-command", () => true);
    expect(command?.outcomeUnknown).toBe(true); expect(f.replica.activity).toBe("outcome_unknown");
    expect(f.queryCommandReceipt).toHaveBeenCalledOnce(); expect(f.retrySynchronization).toHaveBeenCalledOnce();
  });
  it.each(["session.cancelQueuedTurn", "session.resumeQueuedTurns"] as const)("reads the original queue control receipt for %s", async (method) => {
    const f = fixture(method);
    f.command.state = "receipt_unknown";
    f.command.outcomeUnknown = true;
    f.command.payload = method === "session.cancelQueuedTurn"
      ? { sessionId: f.replica.sessionId, queueId: "original-queue-item" }
      : { sessionId: f.replica.sessionId };
    expect(await reviewNativeReceipt(f.port, f.command.commandId, () => true)).toBe(f.command);
    expect(f.queryCommandReceipt).toHaveBeenCalledExactlyOnceWith("original-command");
    expect(f.retrySynchronization).toHaveBeenCalledOnce();
  });
});

it("identifies the originally submitted draft text only from a matching completed queue receipt", () => {
  const f = fixture("session.queueTurn");
  const sessionId = f.replica.sessionId;
  f.command.payload = { sessionId, prompt: "Run the next task", clientMessageId: "draft-message" };
  f.command.result = {
    sessionId, item: { sessionId, queueId: "queue", state: "queued", queuedAt: "2026-10-22" },
    receipt: { commandId: f.command.commandId, state: "completed", targetSessionId: sessionId },
  };
  const submitted = (command: PendingCommand, messageId = "draft-message") => confirmedQueuedPrompt([command], "host", sessionId, messageId);
  expect(submitted(f.command)).toBe("Run the next task");
  expect(submitted(f.command, "different-message")).toBeUndefined();
  expect(submitted({ ...f.command, hostId: "other" })).toBeUndefined();
  expect(submitted({ ...f.command, commandId: "wrong-command" })).toBeUndefined();
  expect(submitted({ ...f.command, state: "receipt_unknown" })).toBeUndefined();
  const uncertain: PendingCommand = { ...f.command, state: "receipt_unknown", outcomeUnknown: true };
  expect(queueRequestPending([uncertain], "host", sessionId)).toBe(true);
  expect(queueRequestPending([uncertain], "host", "other-session")).toBe(false);
  expect(queueRequestPending([f.command], "host", sessionId)).toBe(false);
});

it("scopes a lost cancellation receipt to its original Host, Session and item", () => {
  const { command, replica: { sessionId } } = fixture("session.cancelQueuedTurn");
  const target = { method: "session.cancelQueuedTurn", hostId: command.hostId, sessionId, queueId: "original-queue-item" } as const;
  const lost: PendingCommand = { ...command, state: "receipt_unknown", dispatchState: "possibly_dispatched",
    payload: { sessionId, queueId: target.queueId } };

  expect(findPendingQueueControl([lost], target)).toBe(lost);
  expect(canSubmitSavedCommand(lost)).toBe(false);
  expect(findPendingQueueControl([lost], { ...target, hostId: "other-host" })).toBeUndefined();
  expect(findPendingQueueControl([lost], { ...target, sessionId: "other-session" })).toBeUndefined();
  expect(findPendingQueueControl([lost], { ...target, queueId: "other-item" })).toBeUndefined();
  expect(findPendingQueueControl([lost], { method: "session.resumeQueuedTurns", hostId: target.hostId, sessionId })).toBeUndefined();
  expect(findPendingQueueControl([{ ...lost, state: "terminal" }], target)).toBeUndefined();
  expect(findPendingQueueControl([{ ...lost, payload: { sessionId } }], target)).toBeUndefined();
});

it("requires confirmation before repeating a resume, and can submit only the original unsent ID", () => {
  const { command, replica: { sessionId } } = fixture("session.resumeQueuedTurns");
  const target = { method: "session.resumeQueuedTurns", hostId: command.hostId, sessionId } as const;
  const unsent: PendingCommand = { ...command, state: "queued", dispatchState: "not_dispatched",
    payload: { sessionId, expectedPauseVersion: "original-pause" } };
  const lost: PendingCommand = { ...command, commandId: "other-attempt", state: "receipt_unknown", outcomeUnknown: true };

  const saved = findPendingQueueControl([unsent], target);
  expect(saved).toBe(unsent);
  expect(canSubmitSavedCommand(saved!)).toBe(true);
  expect(saved?.payload).toEqual({ sessionId, expectedPauseVersion: "original-pause" });
  expect(findPendingQueueControl([unsent, lost], target)).toBe(lost);
  expect(canSubmitSavedCommand(lost)).toBe(false);
  expect(findPendingQueueControl([lost], { ...target, sessionId: "unrelated" })).toBeUndefined();
  expect(findPendingQueueControl([lost], { ...target, hostId: "unrelated" })).toBeUndefined();
  expect(findPendingQueueControl([{ ...lost, state: "terminal", outcomeUnknown: false }], target)).toBeUndefined();
});

it.each([
  ["session.editQueuedTurn", { prompt: "Original replacement", expectedItemRevision: 3 }],
  ["session.moveQueuedTurn", { beforeQueueId: null, expectedQueueVersion: "original-order" }],
] as const)("retains the original %s command and rejects another target or action", (method, input) => {
  const f = fixture(method);
  const target = { method, hostId: f.command.hostId, sessionId: f.replica.sessionId, queueId: "original-item" };
  const payload = { sessionId: target.sessionId, queueId: target.queueId, ...input };
  const saved: PendingCommand = { ...f.command, payload, state: "queued", dispatchState: "not_dispatched" };
  const lost: PendingCommand = { ...saved, state: "receipt_unknown", dispatchState: "possibly_dispatched" };
  expect(findPendingQueueControl([saved], target)?.payload).toEqual(payload);
  expect(findPendingQueueControl([saved, lost], target)).toBe(lost);
  expect(canSubmitSavedCommand(lost)).toBe(false);
  expect(findPendingQueueControl([lost], { ...target, method: "session.cancelQueuedTurn" })).toBeUndefined();
  expect(findPendingQueueControl([lost], { ...target, sessionId: "other-session" })).toBeUndefined();
  expect(findPendingQueueControl([lost], { ...target, queueId: "other-item" })).toBeUndefined();
});

it("uses only the matching parent Turn and original child creation receipt to settle a submission", () => {
  const f = fixture("session.createChildTask");
  const target = { hostId: f.command.hostId, sessionId: f.replica.sessionId, parentTurnId: "original-turn" };
  f.command.payload = { sessionId: target.sessionId, parentTurnId: target.parentTurnId, prompt: "Child task", workspaceId: "original-workspace" };
  const lost: PendingCommand = { ...f.command, state: "receipt_unknown", outcomeUnknown: true };
  const child = { sessionId: "original-child", parentTurnId: target.parentTurnId, workspaceId: "original-workspace", queueId: "original-item", state: "queued", createdAt: "now" };
  const result = { sessionId: target.sessionId, child, receipt: { commandId: f.command.commandId, targetSessionId: target.sessionId, state: "completed" } };
  const confirmed = { ...f.command, result };

  expect(findPendingChildTask([lost], target)).toBe(lost);
  expect(canSubmitSavedCommand(lost)).toBe(false);
  expect(findPendingChildTask([lost], { ...target, parentTurnId: "later-turn" })).toBeUndefined();
  expect(findPendingChildTask([lost], { ...target, hostId: "other-host" })).toBeUndefined();
  expect(findPendingChildTask([lost], { ...target, sessionId: "other-session" })).toBeUndefined();
  expect(nativeReceiptCommands([lost], target.hostId, "other-session")).toEqual([]);
  expect(confirmedChildCreation(confirmed, target)).toBe(true);
  expect(confirmedChildCreation({ ...lost, result }, target)).toBe(false);
  expect(confirmedChildCreation({ ...confirmed, commandId: "another-command" }, target)).toBe(false);
  expect(confirmedChildCreation({ ...confirmed, result: { ...result, child: { ...child, parentTurnId: "later-turn" } } }, target)).toBe(false);
  expect(confirmedChildCreation({ ...confirmed, result: { ...result, child: { ...child, workspaceId: "other-workspace" } } }, target)).toBe(false);
});

it("keeps uncertain steer tied to one Host, Session and Turn until its original receipt is confirmed", () => {
  const { command, replica: { sessionId } } = fixture("session.steerTurn");
  const turnId = "original-turn", target = { hostId: command.hostId, sessionId, turnId };
  command.payload = { sessionId, turnId, prompt: "Use the existing implementation" };
  const uncertain: PendingCommand = { ...command, state: "receipt_unknown", dispatchState: "possibly_dispatched" };
  expect(steerRequestPending([uncertain], target)).toBe(true);
  expect(steerRequestPending([uncertain], { ...target, turnId: "replacement" })).toBe(false);
  expect(steerRequestPending([uncertain], { ...target, hostId: "other-host" })).toBe(false);
  expect(steerRequestPending([uncertain], { ...target, sessionId: "other-session" })).toBe(false);
  expect(steerCanRestoreDraft(uncertain)).toBe(false);
  expect(steerReceiptStatus(uncertain)).toBe("Outcome unknown");
  expect(nativeReceiptCommands([uncertain], target.hostId, target.sessionId)).toEqual([uncertain]);
  expect(nativeReceiptCommands([uncertain], target.hostId, "other-session")).toEqual([]);

  const result = { sessionId, turnId, status: "delivered", receipt: { commandId: command.commandId, state: "completed", targetSessionId: sessionId } };
  const completed = { ...command, result };
  expect(steerReceiptStatus(completed)).toBe("Instruction delivered");
  expect(nativeReceiptCommands([completed], target.hostId, target.sessionId)).toEqual([completed]);
  expect(steerRequestPending([completed], target)).toBe(false);
  expect(steerReceiptStatus({ ...completed, result: { ...result, turnId: "replacement" } })).not.toBe("Instruction delivered");
  expect(steerReceiptStatus({ ...completed, commandId: "other-command" })).not.toBe("Instruction delivered");
  expect(nativeReceiptCommands([{ ...completed, result: { ...result, turnId: "replacement" } }], target.hostId, target.sessionId)).toEqual([]);

  const unsent: PendingCommand = { ...command, dispatchState: "not_dispatched", error: { code: "STEER_TARGET_CHANGED", message: "Target changed" } };
  expect(steerCanRestoreDraft(unsent)).toBe(true);
  expect(steerReceiptStatus(unsent)).toBe("Instruction not sent");
  expect(steerRequestPending([unsent], target)).toBe(false);
  const notDispatched = { ...result, status: "not_dispatched", receipt: { ...result.receipt, state: "failed" } };
  expect(steerCanRestoreDraft({ ...command, result: notDispatched })).toBe(true);
  for (const reasonCode of ["STEER_TARGET_NOT_ACTIVE", "STEER_TURN_ENDED"]) {
    expect(steerReceiptStatus({ ...command, result: { ...notDispatched, reasonCode } })).toBe("Target turn ended");
    expect(steerReceiptStatus({ ...command, result: { ...notDispatched, reasonCode, turnId: "replacement" } })).not.toBe("Target turn ended");
  }
});

it("keeps an unknown stop on the original Turn and requires matching settlement before showing its result", () => {
  const f = fixture("session.interrupt");
  const { hostId, commandId } = f.command;
  const sessionId = f.replica.sessionId, turnId = "original-turn";
  const target = { hostId, sessionId, turnId };
  f.command.payload = { sessionId, turnId };
  const saved: PendingCommand = { ...f.command, state: "queued", dispatchState: "not_dispatched" };
  const unknown: PendingCommand = { ...saved, state: "receipt_unknown", dispatchState: "possibly_dispatched" };
  const unversioned = { ...unknown, payload: { sessionId } };
  expect(findPendingInterrupt([saved, unknown], target)).toBe(unknown);
  expect(findPendingInterrupt([unknown], { ...target, turnId: "new-turn" })).toBeUndefined();
  expect(findPendingInterrupt([unknown], { ...target, hostId: "other-host" })).toBeUndefined();
  expect(findPendingInterrupt([unknown], { ...target, sessionId: "other-session" })).toBeUndefined();
  expect(findPendingInterrupt([unversioned], target)).toBe(unversioned);
  const legacy = { ...unversioned, payload: {} };
  expect(findPendingInterrupt([legacy], target)).toBe(legacy);
  expect(findPendingInterrupt([{ ...saved, payload: { sessionId } }], target)).toBeUndefined();
  expect(interruptReceiptStatus(unknown)).toBe("Original outcome unknown");
  const accepted = { ...saved, state: "accepted" as const, result: { sessionId, turnId, status: "accepted", receipt: { commandId, targetSessionId: sessionId, state: "accepted" } } };
  expect(interruptReceiptStatus(accepted)).toBe("Awaiting original Turn result");
  const result = { ...accepted.result, status: "completed", receipt: { ...accepted.result.receipt, state: "completed" } };
  const settled = { ...f.command, result };
  expect(interruptReceiptStatus(settled)).toBe("Original Turn settled");
  expect(interruptReceiptStatus({ ...settled, result: { ...result, status: "cancelled" } })).toBe("Turn cancelled");
  expect(interruptReceiptStatus({ ...settled, result: { ...result, turnId: "new-turn", status: "cancelled" } })).toBe("Awaiting original Turn result");
  expect(interruptReceiptStatus({ ...settled, error: { code: "INTERRUPT_TARGET_NOT_ACTIVE", message: "Original Turn ended" } })).toBe("Original Turn is no longer active");
  expect(nativeReceiptCommands([settled], hostId, sessionId)).toEqual([settled]);
  expect(nativeReceiptCommands([unknown], hostId, "new-session")).toEqual([]);
});
