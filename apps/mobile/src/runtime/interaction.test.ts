import { describe, expect, it, vi } from "vitest";
import { InteractionSchema } from "@flyx/mvp-protocol";
import { ClientError, type FlyxClient, type PendingCommand } from "@flyx/client-core";
import { interactionAvailable, interactionDecision, respondInteraction } from "./interaction";
function fixture(kind: "question" | "approval" = "question") {
  const common = { interactionId: "interaction-a", sessionId: "session-a", turnId: "turn-a", version: 2, status: "pending", deliveryState: "none", evidenceKind: "native_request", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), responseAvailable: true };
  const shown = InteractionSchema.parse(kind === "approval"
    ? { ...common, kind, allowedActions: ["allow_once", "deny"], request: { toolName: "fixture" } }
    : { ...common, kind, allowedActions: ["answer"], request: { blocking: true, questions: [{ questionId: "q-a", header: "Choice", question: "Choose one", options: [{ optionId: "option-a", label: "A", description: "" }], multiSelect: false, allowFreeText: false, secret: false }] } });
  const replica = { sessionId: "session-a", sync: "synced", stale: false, interactionsAuthoritative: true }; const sent: { method: string; payload: unknown }[] = []; let current = shown, currentFence = true;
  const commands: PendingCommand[] = [];
  let failure: ClientError | undefined;
  const retrySynchronization = vi.fn(async () => {});
  const request = vi.fn(async () => current);
  const client = { getState: () => ({ connection: "online", profile: { hostId: "host-a" } }), replica: { getState: () => replica, currentFence: () => ({ sessionId: "session-a" }), isCurrent: () => currentFence }, request, listPendingCommands: async () => commands, command: async (method: string, payload: unknown) => { sent.push({ method, payload }); if (failure) throw failure; }, retrySynchronization } as unknown as FlyxClient;
  return { client, shown, replica, sent, commands, request, retrySynchronization, change: () => { current = { ...shown, version: 3 }; }, replace: () => { currentFence = false; }, fail: (code: string) => { failure = new ClientError(code, "Response superseded"); } };
}
describe("native Interaction actions query current authority", () => {
  it("requires synced live authority and exact question IDs", async () => {
    const f = fixture(); f.replica.stale = true; expect(interactionAvailable(f.client, f.shown, ["approval:write"])).toBe(false); f.replica.stale = false;
    await expect(respondInteraction(f.client, f.shown, ["approval:write"], [{ questionId: "q-a", optionIds: ["A"] }])).rejects.toThrow("QUESTION_ANSWER_INVALID"); expect(f.sent).toEqual([]);
    await respondInteraction(f.client, f.shown, ["approval:write"], [{ questionId: "q-a", optionIds: ["option-a"] }]); expect(f.sent[0]).toMatchObject({ method: "question.respond", payload: { expectedVersion: 2 } });
  });
  it("rejects updated or generation-replaced records before any mutation", async () => {
    const f = fixture(); f.change(); await expect(respondInteraction(f.client, f.shown, ["approval:write"], [{ questionId: "q-a", optionIds: ["option-a"] }])).rejects.toMatchObject({ code: "INTERACTION_STALE" }); expect(f.sent).toEqual([]); expect(f.retrySynchronization).toHaveBeenCalledOnce();
    const g = fixture(); g.replace(); await expect(respondInteraction(g.client, g.shown, ["approval:write"], [{ questionId: "q-a", optionIds: ["option-a"] }])).rejects.toMatchObject({ code: "INTERACTION_STALE" }); expect(g.sent).toEqual([]); expect(g.retrySynchronization).not.toHaveBeenCalled();
    expect(interactionAvailable(g.client, { ...g.shown, responseAvailable: false }, ["approval:write"])).toBe(false); expect(interactionAvailable(g.client, { ...g.shown, expiresAt: new Date(Date.now() - 1).toISOString() }, ["approval:write"])).toBe(false);
  });
  it.each(["INTERACTION_VERSION_CONFLICT", "INTERACTION_EXPIRED"])("refreshes the selected Session after %s without retrying the write", async (code) => {
    const f = fixture();
    f.fail(code);
    await expect(respondInteraction(f.client, f.shown, ["approval:write"], [{ questionId: "q-a", optionIds: ["option-a"] }])).rejects.toMatchObject({ code });
    expect(f.sent).toHaveLength(1);
    expect(f.retrySynchronization).toHaveBeenCalledOnce();
  });
  it("keeps a possibly dispatched approval on its original receipt, even if the Host still reports pending", async () => {
    const f = fixture("approval");
    const prior: PendingCommand = {
      commandId: "original-decision", hostId: "host-a", method: "interaction.respondApproval", payloadHash: "hash",
      payload: { sessionId: "session-a", interactionId: "interaction-a", expectedVersion: 2, action: "allow_once" },
      createdAt: new Date().toISOString(), state: "receipt_unknown", dispatchState: "possibly_dispatched", outcomeUnknown: true,
    };
    f.commands.push(prior);
    expect(interactionDecision(f.commands, "host-a", f.shown)).toBe(prior);
    expect(interactionDecision(f.commands, "host-b", f.shown)).toBeUndefined();
    expect(interactionDecision(f.commands, "host-a", { ...f.shown, version: 3 })).toBeUndefined();
    await expect(respondInteraction(f.client, f.shown, ["approval:write"], "deny")).rejects.toMatchObject({ code: "INTERACTION_DECISION_RECORDED" });
    expect(f.sent).toEqual([]);
  });
  it("lets only one concurrent approval action proceed to submission", async () => {
    const f = fixture("approval");
    const first = respondInteraction(f.client, f.shown, ["approval:write"], "allow_once");
    await expect(respondInteraction(f.client, f.shown, ["approval:write"], "deny")).rejects.toMatchObject({ code: "INTERACTION_RESPONSE_IN_PROGRESS" });
    await first;
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.sent).toEqual([{ method: "interaction.respondApproval", payload: { sessionId: "session-a", interactionId: "interaction-a", expectedVersion: 2, action: "allow_once" } }]);
  });
});
