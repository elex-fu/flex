import { AttentionClient, type FlyxClient } from "@flyx/client-core";
import type { AttentionSummary, Interaction } from "@flyx/mvp-protocol";
import type { Snapshot } from "./timeline.js";

export function webAttentionClient(client: Pick<FlyxClient, "request"> & Partial<Pick<FlyxClient, "supportsCapability">>, hostId: string): AttentionClient {
  return new AttentionClient({ hostId, request: (method, payload) => client.request(method, payload),
    supportsCapability: (capability) => client.supportsCapability?.(capability) === true });
}

export function actionableAttention(item: AttentionSummary, now = Date.now()): boolean {
  return !item.stale && Date.parse(item.expiresAt) > now && ((item.kind === "recovery_blocked" && !item.interactionId) ||
    ((item.kind === "approval" || item.kind === "question") && Boolean(item.interactionId && item.turnId)));
}

export function matchesAttentionItem(expected: AttentionSummary, current: AttentionSummary): boolean {
  return current.attentionId === expected.attentionId && current.hostId === expected.hostId && current.sessionId === expected.sessionId
    && current.turnId === expected.turnId && current.interactionId === expected.interactionId && current.kind === expected.kind && current.version === expected.version;
}

export function matchesAttentionInteraction(item: AttentionSummary, interaction: Interaction): boolean {
  return interaction.interactionId === item.interactionId && interaction.sessionId === item.sessionId
    && interaction.turnId === item.turnId && interaction.kind === item.kind && interaction.version === item.version;
}

export function currentRecoveryAttention(item: AttentionSummary, snapshot: Snapshot | null): boolean {
  return item.kind === "recovery_blocked" && actionableAttention(item) && snapshot?.session.id === item.sessionId
    && (!item.turnId || item.turnId === snapshot.activeTurn?.id)
    && (snapshot.session.residency === "blocked" || ["outcome_unknown", "runtime_unavailable"].includes(snapshot.session.activityState));
}
