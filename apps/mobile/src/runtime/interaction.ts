import { ClientError } from "@flyx/client-core";
import type { FlyxClient, PendingCommand } from "@flyx/client-core";
import { InteractionSchema, InteractionRespondApprovalRequestSchema, QuestionRespondRequestSchema, validateQuestionAnswers } from "@flyx/mvp-protocol";
import type { Interaction, QuestionAnswers } from "@flyx/mvp-protocol";
import { z } from "zod";

const staleResponseCodes = new Set([
  "INTERACTION_STALE", "INTERACTION_VERSION_CONFLICT", "INTERACTION_RESPONDING", "INTERACTION_EXPIRED",
  "INTERACTION_NOT_FOUND", "INTERACTION_SUPERSEDED", "RECOVERY_BLOCKED",
]);
const responseTarget = z.object({ sessionId: z.string(), interactionId: z.string(), expectedVersion: z.number() });
const responding = new WeakSet<FlyxClient>();

export function interactionDecision(commands: readonly PendingCommand[], hostId: string | undefined, interaction: Interaction): PendingCommand | undefined {
  if (!hostId) return;
  const method = interaction.kind === "approval" ? "interaction.respondApproval" : "question.respond";
  return commands.find((command) => {
    if (command.hostId !== hostId || command.method !== method || (command.state === "terminal" && command.error && !command.outcomeUnknown)) return false;
    const target = responseTarget.safeParse(command.payload).data;
    return !!target && target.sessionId === interaction.sessionId && target.interactionId === interaction.interactionId && target.expectedVersion === interaction.version;
  });
}

export function interactionAvailable(client: FlyxClient, interaction: Interaction, scopes: string[]): boolean {
  const state = client.getState(), replica = client.replica.getState();
  return state.connection === "online" && replica.sync === "synced" && !replica.stale && replica.interactionsAuthoritative && replica.sessionId === interaction.sessionId && scopes.includes("approval:write") && interaction.status === "pending" && interaction.responseAvailable && Date.parse(interaction.expiresAt) > Date.now();
}
export async function respondInteraction(client: FlyxClient, shown: Interaction, scopes: string[], response: "allow_once" | "deny" | QuestionAnswers): Promise<void> {
  if (responding.has(client)) throw new ClientError("INTERACTION_RESPONSE_IN_PROGRESS", "A decision is already being submitted to this Host");
  const fence = client.replica.currentFence();
  responding.add(client);
  try {
    if (!interactionAvailable(client, shown, scopes)) throw new ClientError("INTERACTION_STALE", "Refresh this interaction before responding");
    const pending = await client.listPendingCommands();
    if (interactionDecision(pending, client.getState().profile?.hostId, shown))
      throw new ClientError("INTERACTION_DECISION_RECORDED", "Check the saved decision before responding");
    if (!fence || !client.replica.isCurrent(fence)) throw new ClientError("INTERACTION_STALE", "This interaction has changed");
    const current = InteractionSchema.parse(await client.request("interaction.get", { sessionId: shown.sessionId, interactionId: shown.interactionId }));
    if (!client.replica.isCurrent(fence) || current.interactionId !== shown.interactionId || current.sessionId !== shown.sessionId || current.turnId !== shown.turnId || current.kind !== shown.kind || current.version !== shown.version || !interactionAvailable(client, current, scopes)) throw new ClientError("INTERACTION_STALE", "This interaction has changed");
    if (current.kind === "approval") {
      if (typeof response !== "string" || !current.allowedActions.includes(response)) throw new ClientError("INVALID_RESPONSE", "This approval action is not available");
      await client.command("interaction.respondApproval", InteractionRespondApprovalRequestSchema.parse({ sessionId: current.sessionId, interactionId: current.interactionId, expectedVersion: current.version, action: response }));
    } else {
      if (typeof response === "string") throw new ClientError("INVALID_RESPONSE", "Answer the current question");
      const answers = validateQuestionAnswers(current.request, response);
      await client.command("question.respond", QuestionRespondRequestSchema.parse({ sessionId: current.sessionId, interactionId: current.interactionId, expectedVersion: current.version, answers }));
    }
  } catch (error) {
    if (error instanceof ClientError && staleResponseCodes.has(error.code) && fence?.sessionId === shown.sessionId
      && client.replica.isCurrent(fence) && client.getState().connection === "online") {
      await client.retrySynchronization().catch(() => undefined);
    }
    throw error;
  } finally {
    responding.delete(client);
  }
}
