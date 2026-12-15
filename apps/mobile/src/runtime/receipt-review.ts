import type { ClientState, PendingCommand } from "@flyx/client-core";
import { matchesChildTaskTarget } from "@flyx/client-core";
import { CancelQueuedTurnRequestSchema, CreateChildTaskRequestSchema, CreateChildTaskResponseSchema, EditQueuedTurnRequestSchema, InteractionResponseSchema, InterruptTurnV2Schema, MoveQueuedTurnRequestSchema, QueueTurnRequestSchema, ResumeQueuedTurnsRequestSchema, SessionExecutionResponseV2Schema, SteerTurnV2Schema, TurnQueueItemResponseSchema } from "@flyx/mvp-protocol";
import { z } from "zod";

const commandSessionSchema = z.object({ sessionId: z.string() });

export function commandSession(command: PendingCommand): string | undefined {
  return commandSessionSchema.safeParse(command.payload).data?.sessionId;
}

export function interactionReceiptStatus(command: PendingCommand): string | undefined {
  if (command.method !== "interaction.respondApproval" && command.method !== "question.respond") return;
  return InteractionResponseSchema.safeParse(command.result).data?.status;
}

export function queueRequestPending(commands: readonly PendingCommand[], hostId: string | undefined, sessionId: string | undefined): boolean {
  if (!hostId || !sessionId) return false;
  return commands.some((command) => command.hostId === hostId && command.method === "session.queueTurn"
    && commandSession(command) === sessionId && (command.state !== "terminal" || command.outcomeUnknown));
}

const itemControlSchemas = {
  "session.cancelQueuedTurn": CancelQueuedTurnRequestSchema,
  "session.editQueuedTurn": EditQueuedTurnRequestSchema,
  "session.moveQueuedTurn": MoveQueuedTurnRequestSchema,
};
export type QueueControlAction = { method: keyof typeof itemControlSchemas; queueId: string } | { method: "session.resumeQueuedTurns" };

export function canSubmitSavedCommand(command: PendingCommand): boolean {
  return command.state === "queued" && command.dispatchState === "not_dispatched" && !command.outcomeUnknown;
}

function preferReceiptReview(commands: PendingCommand[]): PendingCommand | undefined {
  return commands.find((command) => !canSubmitSavedCommand(command)) ?? commands[0];
}

export function findPendingQueueControl(commands: readonly PendingCommand[], target: { hostId: string; sessionId: string } & QueueControlAction): PendingCommand | undefined {
  const matching = commands.filter((command) => {
    if (command.hostId !== target.hostId || command.method !== target.method || command.state === "terminal" && !command.outcomeUnknown) return false;
    if (target.method === "session.resumeQueuedTurns") return ResumeQueuedTurnsRequestSchema.safeParse(command.payload).data?.sessionId === target.sessionId;
    const input = itemControlSchemas[target.method].safeParse(command.payload).data;
    return input?.sessionId === target.sessionId && input.queueId === target.queueId;
  });
  // Installations that sent an earlier duplicate can have more than one local record.
  return preferReceiptReview(matching);
}

export function childTaskCommandTarget(command: PendingCommand) {
  if (command.method === "session.createChildTask") return CreateChildTaskRequestSchema.safeParse(command.payload).data;
}

export function findPendingChildTask(commands: readonly PendingCommand[], target: { hostId: string; sessionId: string; parentTurnId: string }): PendingCommand | undefined {
  return preferReceiptReview(commands.filter((command) => {
    if (command.hostId !== target.hostId || command.state === "terminal" && !command.outcomeUnknown) return false;
    const input = childTaskCommandTarget(command);
    return input?.sessionId === target.sessionId && input.parentTurnId === target.parentTurnId;
  }));
}

export function confirmedChildCreation(command: PendingCommand, target: { hostId: string; sessionId: string; parentTurnId: string }): boolean {
  if (command.hostId !== target.hostId || command.state !== "terminal" || command.outcomeUnknown || command.error) return false;
  const input = childTaskCommandTarget(command);
  if (input?.sessionId !== target.sessionId || input.parentTurnId !== target.parentTurnId) return false;
  const result = CreateChildTaskResponseSchema.safeParse(command.result).data;
  return !!result && matchesChildTaskTarget(result, input)
    && result.receipt.commandId === command.commandId && result.receipt.state === "completed";
}

export function confirmedQueuedPrompt(commands: readonly PendingCommand[], hostId: string | undefined, sessionId: string | undefined, clientMessageId: string): string | undefined {
  if (!hostId || !sessionId || !clientMessageId) return;
  for (const command of commands) {
    if (command.hostId !== hostId || command.method !== "session.queueTurn" || command.state !== "terminal" || command.outcomeUnknown || command.error) continue;
    const input = QueueTurnRequestSchema.safeParse(command.payload).data;
    if (!input || input.sessionId !== sessionId || input.clientMessageId !== clientMessageId) continue;
    const result = TurnQueueItemResponseSchema.safeParse(command.result).data;
    if (result?.sessionId === sessionId && result.receipt.commandId === command.commandId && result.receipt.state === "completed") return input.prompt;
  }
}

export function steerCommandTarget(command: PendingCommand) {
  if (command.method === "session.steerTurn") return SteerTurnV2Schema.safeParse(command.payload).data;
}

export function steerRequestPending(commands: readonly PendingCommand[], target: { hostId: string; sessionId: string; turnId: string }): boolean {
  return commands.some((command) => {
    if (command.hostId !== target.hostId) return false;
    const input = steerCommandTarget(command);
    return input?.sessionId === target.sessionId && input.turnId === target.turnId
      && (command.outcomeUnknown || command.state === "receipt_unknown" || command.state !== "terminal" && command.dispatchState !== "not_dispatched");
  });
}

function steerReceipt(command: PendingCommand) {
  const input = steerCommandTarget(command);
  if (!input) return;
  const result = SessionExecutionResponseV2Schema.safeParse(command.result).data;
  if (result?.sessionId === input.sessionId && result.turnId === input.turnId && result.receipt.commandId === command.commandId) return result;
}

export function steerCanRestoreDraft(command: PendingCommand): boolean {
  if (!steerCommandTarget(command) || command.outcomeUnknown || command.state === "receipt_unknown") return false;
  return command.dispatchState === "not_dispatched" || (command.state === "terminal"
    && (command.error?.code === "STEER_TARGET_NOT_ACTIVE" || command.error?.code === "TURN_STEER_UNAVAILABLE"
      || steerReceipt(command)?.status === "not_dispatched"));
}

export function steerReceiptStatus(command: PendingCommand): string | undefined {
  if (command.method !== "session.steerTurn") return;
  if (command.outcomeUnknown || command.state === "receipt_unknown") return "Outcome unknown";
  if (command.error?.code === "STEER_TARGET_NOT_ACTIVE") return "Target turn ended";
  const result = steerReceipt(command);
  if (command.state === "terminal" && result?.status === "not_dispatched" && result.receipt.state === "failed"
    && (result.reasonCode === "STEER_TARGET_NOT_ACTIVE" || result.reasonCode === "STEER_TURN_ENDED")) return "Target turn ended";
  if (steerCanRestoreDraft(command)) return "Instruction not sent";
  if (command.state === "terminal" && !command.error && result?.receipt.state === "completed" && result.status === "delivered") return "Instruction delivered";
  if (command.state === "terminal" && (command.error || result?.receipt.state === "failed" || result?.receipt.state === "cancelled")) return "Failed";
  return "Awaiting confirmation";
}

export function interruptCommandTarget(command: PendingCommand) {
  if (command.method === "session.interrupt") return InterruptTurnV2Schema.safeParse(command.payload).data;
}

export function findPendingInterrupt(commands: readonly PendingCommand[], target: { hostId: string; sessionId: string; turnId: string }): PendingCommand | undefined {
  return preferReceiptReview(commands.filter((command) => {
    if (command.hostId !== target.hostId || command.method !== "session.interrupt" || command.state === "terminal" && !command.outcomeUnknown) return false;
    const input = interruptCommandTarget(command);
    const sessionId = input?.sessionId ?? commandSession(command);
    if (sessionId !== undefined && sessionId !== target.sessionId) return false;
    return input?.turnId === target.turnId || (input?.turnId === undefined && !canSubmitSavedCommand(command));
  }));
}

function interruptReceipt(command: PendingCommand) {
  const input = interruptCommandTarget(command);
  if (!input?.turnId) return;
  const result = SessionExecutionResponseV2Schema.safeParse(command.result).data;
  if (result?.sessionId === input.sessionId && result.turnId === input.turnId && result.receipt.commandId === command.commandId) return result;
}

export function interruptReceiptStatus(command: PendingCommand): string | undefined {
  if (command.method !== "session.interrupt") return;
  if (command.outcomeUnknown || command.state === "receipt_unknown") return "Original outcome unknown";
  if (command.error?.code === "INTERRUPT_TARGET_NOT_ACTIVE") return "Original Turn is no longer active";
  if (canSubmitSavedCommand(command)) return "Saved on this device";
  if (command.error) return "Interrupt failed";
  const result = interruptReceipt(command);
  if (result?.status === "not_dispatched" && result.receipt.state === "failed") return "Interrupt was not sent";
  if (command.state === "terminal" && result?.receipt.state === "completed") {
    if (result.status === "cancelled") return "Turn cancelled";
    if (result.status === "already_terminal") return "Original Turn already ended";
    return "Original Turn settled";
  }
  return "Awaiting original Turn result";
}

export function nativeReceiptCommands(commands: readonly PendingCommand[], hostId?: string, sessionId?: string): PendingCommand[] {
  const hostCommands = commands.filter((command) => {
    if (command.hostId !== hostId) return false;
    if (!["session.steerTurn", "session.interrupt", "session.createChildTask"].includes(command.method)) return true;
    const originalSession = commandSession(command);
    return originalSession === sessionId || (command.method === "session.interrupt" && originalSession === undefined);
  });
  // The Outbox returns commands in creation order, including settled receipts.
  const latestResponse = sessionId ? hostCommands.filter((command) =>
    command.state === "terminal" && !command.outcomeUnknown && !command.error
      && commandSession(command) === sessionId && interactionReceiptStatus(command) !== undefined
  ).at(-1) : undefined;
  const latestSteer = hostCommands.filter((command) => steerReceiptStatus(command) === "Instruction delivered").at(-1);
  const latestInterrupt = hostCommands.filter((command) => command.state === "terminal" && interruptReceipt(command) !== undefined).at(-1);
  return hostCommands.filter((command) =>
    command === latestResponse || command === latestSteer || command === latestInterrupt || command.state !== "terminal" || command.outcomeUnknown || command.error || steerCanRestoreDraft(command)
  );
}

export interface NativeReceiptPort {
  getState(): ClientState;
  replica: { getState(): { sessionId?: string | undefined; replicaGeneration: number } };
  queryCommandReceipt(commandId: string): Promise<PendingCommand>;
  retrySynchronization(): Promise<unknown>;
}
/** Receipt review only reads the original command, then refreshes live authority.
 * A cached receipt cannot locally release a Session or trigger a resend. */
export async function reviewNativeReceipt(client: NativeReceiptPort, commandId: string, stillSelected: () => boolean): Promise<PendingCommand | undefined> {
  const original = client.getState(), selection = client.replica.getState();
  const hostId = original.profile?.hostId, transportGeneration = original.transportGeneration, sessionId = selection.sessionId, replicaGeneration = selection.replicaGeneration;
  const current = (requireOriginalReplica: boolean) => {
    const state = client.getState(), replica = client.replica.getState();
    return stillSelected() && state.connection === "online" && state.profile?.hostId === hostId && state.transportGeneration === transportGeneration && replica.sessionId === sessionId && (!requireOriginalReplica || replica.replicaGeneration === replicaGeneration);
  };
  const command = await client.queryCommandReceipt(commandId);
  if (!current(true)) return;
  if (/^(?:session|checkpoint|worktree|interaction|question)\./.test(command.method)) await client.retrySynchronization();
  return current(false) ? command : undefined;
}
