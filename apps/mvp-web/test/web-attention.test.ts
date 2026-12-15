import assert from "node:assert/strict";
import test from "node:test";
import type { PendingCommand } from "@flyx/client-core";
import { AttentionSummarySchema, InteractionSchema, type Interaction } from "@flyx/mvp-protocol";
import { actionableAttention, matchesAttentionInteraction, matchesAttentionItem } from "../src/web-attention.js";
import { verifyWebInteractionReply } from "../src/web-interactions.js";

const item = AttentionSummarySchema.parse({
  v: 1, kind: "approval", hostId: "host", attentionId: "attention", sessionId: "session", turnId: "turn", interactionId: "interaction",
  version: 3, createdAt: "2026-10-15T00:00:00Z", expiresAt: "2099-10-15T00:00:00Z",
  acknowledged: true, stale: false, deliveryState: "none",
});
const interaction = InteractionSchema.parse({
  kind: item.kind, interactionId: item.interactionId, sessionId: item.sessionId, turnId: item.turnId, version: item.version,
  status: "pending", deliveryState: "none", evidenceKind: "native_request", createdAt: item.createdAt, expiresAt: item.expiresAt,
  responseAvailable: true, allowedActions: ["allow_once", "deny"], request: { toolName: "Bash" },
});
const request = { sessionId: interaction.sessionId, interactionId: interaction.interactionId, expectedVersion: interaction.version, action: "allow_once" as const };

function fixture(latest: Interaction = interaction, scopes = ["session:read", "approval:write"], commands: PendingCommand[] = []) {
  const reads: Array<{ method: string; payload: unknown }> = [];
  const client = {
    async request<T>(method: string, payload: unknown): Promise<T> {
      reads.push({ method, payload });
      if (method === "interaction.get") return latest as T;
      assert.equal(method, "access.getSelf");
      return { deviceId: "device", hostId: item.hostId, scopes } as T;
    },
    async listPendingCommands() { return commands; },
  };
  return { client, reads };
}

test("inbox filters obsolete and completion facts and pins the exact Session, Turn and interaction version", () => {
  assert.equal(actionableAttention(item), true);
  assert.equal(actionableAttention({ ...item, stale: true }), false);
  assert.equal(actionableAttention({ ...item, expiresAt: item.createdAt }), false);
  assert.equal(actionableAttention({ ...item, kind: "completion" }), false);
  assert.equal(actionableAttention({ ...item, turnId: undefined }), false);
  assert.equal(matchesAttentionInteraction(item, interaction), true);
  assert.equal(matchesAttentionInteraction(item, { ...interaction, version: 4 }), false);
  assert.equal(matchesAttentionInteraction(item, { ...interaction, turnId: "another-turn" }), false);
  assert.equal(matchesAttentionItem(item, { ...item, hostId: "another-host" }), false);
});

test("a response verifies the fresh request and its own authority before using an approval-only device", async () => {
  const host = fixture();
  const verified = await verifyWebInteractionReply(host.client, item.hostId, interaction, request, () => true);
  assert.deepEqual(verified, { method: "interaction.respondApproval", payload: request });
  assert.deepEqual(host.reads, [
    { method: "interaction.get", payload: { sessionId: item.sessionId, interactionId: item.interactionId } },
    { method: "access.getSelf", payload: {} },
  ]);
});

test("changed, unavailable, or replaced requests cannot be prepared for response", async () => {
  for (const change of [{ version: 5 }, { turnId: "another" }, { status: "delivered" as const }, { responseAvailable: false }, { expiresAt: item.createdAt }]) {
    await assert.rejects(verifyWebInteractionReply(fixture({ ...interaction, ...change }).client, item.hostId, interaction, request, () => true), { code: "INTERACTION_STALE" });
  }
  let selectionOpen = true;
  const host = fixture();
  const reviewing = verifyWebInteractionReply(host.client, item.hostId, interaction, request, () => selectionOpen);
  selectionOpen = false;
  await assert.rejects(reviewing, { code: "INTERACTION_STALE" });
  await assert.rejects(verifyWebInteractionReply(fixture(interaction, ["session:read"]).client, item.hostId, interaction, request, () => true), { code: "FORBIDDEN" });
});

test("an uncertain reply directs the client to the original receipt", async () => {
  const host = fixture(interaction, undefined, [{
    commandId: "original", hostId: item.hostId, method: "interaction.respondApproval", payloadHash: "hash", payload: request,
    createdAt: item.createdAt, state: "receipt_unknown", outcomeUnknown: true,
  }]);
  await assert.rejects(verifyWebInteractionReply(host.client, item.hostId, interaction, request, () => true), { code: "COMMAND_REVIEW_REQUIRED" });
});
