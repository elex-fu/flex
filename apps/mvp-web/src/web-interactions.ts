import { ClientError, type FlyxClient } from "@flyx/client-core";
import { InteractionSchema, QuestionRespondRequestSchema, validateQuestionAnswers, type Interaction, type InteractionRespondApprovalRequest, type QuestionRespondRequest } from "@flyx/mvp-protocol";
import { buildApprovalResponse } from "./components/interaction-card-helpers.js";
import { loadWebDeviceScopes } from "./device-rights.js";
import { isRecord } from "./timeline.js";

export type WebInteractionReply = InteractionRespondApprovalRequest | QuestionRespondRequest;

export async function readWebInteraction(client: Pick<FlyxClient, "request">, sessionId: string, interactionId: string): Promise<Interaction> {
  const interaction = InteractionSchema.parse(await client.request("interaction.get", { sessionId, interactionId }));
  if (interaction.sessionId !== sessionId || interaction.interactionId !== interactionId) throw new Error("INTERACTION_IDENTITY_MISMATCH");
  return interaction;
}

function pending(interaction: Interaction): boolean {
  return interaction.status === "pending" && interaction.responseAvailable && Date.parse(interaction.expiresAt) > Date.now();
}

export async function verifyWebInteractionReply(
  client: Pick<FlyxClient, "request" | "listPendingCommands">, hostId: string, shown: Interaction,
  request: WebInteractionReply, isCurrent: () => boolean, originalCommandId?: string,
): Promise<{ method: "interaction.respondApproval" | "question.respond"; payload: WebInteractionReply }> {
  const stale = () => new ClientError("INTERACTION_STALE", "Refresh this request before responding");
  if (!isCurrent() || !pending(shown) || request.sessionId !== shown.sessionId || request.interactionId !== shown.interactionId || request.expectedVersion !== shown.version) throw stale();
  const [latest, scopes, commands] = await Promise.all([
    readWebInteraction(client, request.sessionId, request.interactionId),
    loadWebDeviceScopes((method, payload) => client.request(method, payload), hostId),
    client.listPendingCommands(),
  ]);
  if (!isCurrent() || !pending(latest) || latest.version !== shown.version || latest.turnId !== shown.turnId || latest.kind !== shown.kind) throw stale();
  if (!scopes.includes("approval:write")) throw new ClientError("FORBIDDEN", "This device cannot respond to requests");
  const method = latest.kind === "approval" ? "interaction.respondApproval" : "question.respond";
  if (commands.some((command) => command.hostId === hostId && command.commandId !== originalCommandId && command.method === method
    && (command.state !== "terminal" || command.outcomeUnknown) && isRecord(command.payload)
    && command.payload.sessionId === latest.sessionId && command.payload.interactionId === latest.interactionId && command.payload.expectedVersion === latest.version)) {
    throw new ClientError("COMMAND_REVIEW_REQUIRED", "Check the previous response receipt");
  }
  if (latest.kind === "approval" && "action" in request) return { method, payload: buildApprovalResponse(latest, request.action) };
  if (latest.kind === "question" && "answers" in request) return { method, payload: QuestionRespondRequestSchema.parse({ ...request, answers: validateQuestionAnswers(latest.request, request.answers) }) };
  throw stale();
}
