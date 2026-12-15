import type { SessionEvent } from "@flyx/mvp-protocol";
import type { ProviderControlOutcome } from "../provider/types.js";
import type { SqliteStore } from "../storage/db.js";
import { ExecutionStore } from "../storage/execution-store.js";
import { assertReceiptRequest, type CommandPlan, type ExecutionIntentRow } from "./command-contract.js";

export function steerPayload(intent: ExecutionIntentRow) {
  const { turnId, prompt, nativeSessionId, nativeTurnId } = (intent.payload ?? {}) as Record<string, unknown>;
  if (typeof turnId !== "string" || turnId !== intent.turnId || turnId !== intent.resourceId
    || typeof prompt !== "string" || typeof nativeSessionId !== "string" || typeof nativeTurnId !== "string")
    throw new Error("INTENT_PAYLOAD_INVALID");
  return { turnId, prompt, nativeSessionId, nativeTurnId };
}

/** Settle the input independently of the Turn's state and original start receipt. */
export function settleSteer(store: SqliteStore, intent: ExecutionIntentRow, outcome: ProviderControlOutcome): readonly SessionEvent[] {
  const receipt = store.getCommandReceipt(intent.authSubjectId, intent.commandId);
  if (!receipt || receipt.state !== "accepted") return [];
  const request = { authSubjectId: intent.authSubjectId, commandId: intent.commandId, method: "session.steerTurn",
    targetSessionId: intent.sessionId, requestHash: intent.requestHash, requestFormatVersion: intent.requestFormatVersion ?? 2 };
  assertReceiptRequest(receipt, request);
  const { turnId, prompt } = steerPayload(intent);
  const delivered = outcome.status === "delivered" && outcome.evidence.kind === "native-ack" && Boolean(outcome.evidence.sourceId);
  const notDispatched = outcome.status === "not_dispatched" && outcome.evidence.kind === "not-dispatched"
    || outcome.status === "already_terminal" && outcome.evidence.kind === "native-terminal";
  const state = delivered ? "completed" : notDispatched ? "failed" : "outcome_unknown";
  const status = delivered ? "delivered" : notDispatched ? "not_dispatched" : "outcome_unknown";
  const code = outcome.error ?? (outcome.evidence.kind === "unknown" ? outcome.evidence.reason : undefined);
  const reason = code && /^[A-Z0-9_]{1,96}$/.test(code) ? code : undefined;
  const evidence = delivered || notDispatched ? outcome.evidence : { kind: "unknown", reason: reason ?? "STEER_OUTCOME_UNKNOWN" };
  const response = { turnId, status, evidence, ...(reason ? { reason } : {}) };
  const events: NonNullable<CommandPlan<void>["events"]> = [
    { type: "turn.steer.settled", payload: { ...response, commandId: intent.commandId } },
  ];
  if (delivered) {
    const itemId = `user-steer-${intent.id}`;
    const content = { turnId, itemId, text: prompt };
    events.unshift({ type: "user.message.created", payload: content,
      options: { timeline: { itemId, kind: "user_message", status: "completed", content } } });
  }
  return store.commitCommand({ sessionId: intent.sessionId, build: () => ({
    result: undefined, events, receiptUpdates: [{ ...request, state, response, required: true }],
    // The receipt preserves uncertainty while closing this one-shot input to dispatch.
    ...(state === "outcome_unknown" ? { intentUpdates: [{ id: intent.id, expectedStates: ["outcome_unknown" as const],
      state: "settled" as const, resultCode: state, result: response }] } : {}),
  }) })?.events ?? [];
}

/** Resolve previous-owner input markers before Catalog readiness checks. */
export function settleAbandonedSteers(store: SqliteStore, owner: { id: string; generation: number }): void {
  const execution = new ExecutionStore(store);
  const rows = store.db.prepare(`SELECT id FROM execution_intents WHERE kind = 'steer_turn'
    AND state IN ('pending', 'claimed', 'dispatching', 'acknowledged', 'outcome_unknown')`).all() as Array<{ id: string }>;
  for (const { id } of rows) {
    const intent = execution.get(id);
    const context = intent?.dispatchContext;
    if (!intent || !context || context.hostOwnerId === owner.id && context.hostOwnerGeneration === owner.generation) continue;
    if (intent.state === "pending" || intent.state === "claimed") {
      settleSteer(store, intent, { status: "not_dispatched", evidence: { kind: "not-dispatched" }, error: "STEER_OWNER_ENDED" });
    } else {
      settleSteer(store, intent, { status: "outcome_unknown", evidence: { kind: "unknown", reason: "STEER_OWNER_ENDED" } });
    }
  }
}
