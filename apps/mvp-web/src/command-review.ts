import type { PendingCommand } from "@flyx/client-core";
import { isRecord } from "./timeline.js";

export function canSendSavedCommand(command: PendingCommand): boolean {
  return command.state === "queued" && command.dispatchState === "not_dispatched" && command.outcomeUnknown !== true
    && !command.method.startsWith("access.") && command.method !== "session.steerTurn";
}
export function needsCommandReview(command: PendingCommand): boolean { return command.state !== "terminal" || command.outcomeUnknown === true || command.error !== undefined; }

export function pendingSessionCommand(commands: readonly PendingCommand[], method: string, target: {
  hostId: string; sessionId: string; queueId?: string; parentTurnId?: string;
}): boolean {
  return commands.some((command) => command.hostId === target.hostId && command.method === method
    && (command.state !== "terminal" || command.outcomeUnknown === true)
    && isRecord(command.payload) && command.payload.sessionId === target.sessionId
    && (target.queueId === undefined || command.payload.queueId === target.queueId)
    && (target.parentTurnId === undefined || command.payload.parentTurnId === target.parentTurnId));
}

export function steerCommandFor(command: PendingCommand, hostId: string, sessionId: string, turnId?: string): boolean {
  return command.method === "session.steerTurn" && command.hostId === hostId && isRecord(command.payload)
    && command.payload.sessionId === sessionId && (turnId === undefined || command.payload.turnId === turnId);
}

export function pendingSteerCommand(commands: readonly PendingCommand[], hostId: string, sessionId: string, turnId: string): boolean {
  return commands.some((command) => steerCommandFor(command, hostId, sessionId, turnId)
    && (command.outcomeUnknown === true || command.state !== "terminal"
      && (command.state !== "queued" || command.dispatchState !== "not_dispatched")));
}
