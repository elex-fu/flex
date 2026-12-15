import { interruptibleTurnId, type SessionReplicaState } from "@flyx/client-core";
import { SESSION_CATALOG_CAPABILITY, SessionSnapshotV2Schema, type TimelineItem } from "@flyx/mvp-protocol";
import { isRecord, type Snapshot } from "./timeline.js";
export const WEB_SESSION_CATALOG_CAPABILITY = SESSION_CATALOG_CAPABILITY;

export function timelineUserTurnId(item: TimelineItem): string | undefined {
  const turnId = item.kind === "user_message" && isRecord(item.content) ? item.content.turnId : undefined;
  return typeof turnId === "string" && turnId && item.itemId === `user-${turnId}` ? turnId : undefined;
}

function currentWebSnapshot(replica: SessionReplicaState | null, sessionId: string, transportGeneration: number): unknown {
  if (!replica || replica.mode !== "canonical" || replica.sync !== "synced" || replica.stale || !replica.interactionsAuthoritative
    || replica.sessionId !== sessionId || replica.transportGeneration !== transportGeneration) return;
  return replica.snapshot;
}

export function currentWebSteerTurn(replica: SessionReplicaState | null, sessionId: string, transportGeneration: number): string | undefined {
  const snapshot = currentWebSnapshot(replica, sessionId, transportGeneration);
  if (!isRecord(snapshot) || !isRecord(snapshot.session) || !isRecord(snapshot.activeTurn)) return;
  const { session, activeTurn } = snapshot;
  if (session.sessionId !== sessionId || session.activityState !== "running" || activeTurn.sessionId !== sessionId
    || activeTurn.status !== "running" || activeTurn.steerAvailable !== true) return;
  return typeof activeTurn.id === "string" && activeTurn.id ? activeTurn.id : undefined;
}

export function currentWebInterruptTurn(replica: SessionReplicaState | null, sessionId: string, transportGeneration: number): string | undefined {
  return interruptibleTurnId(currentWebSnapshot(replica, sessionId, transportGeneration), sessionId);
}

/** The public V2 name is sessionId; the legacy presentation model uses id. */
export function normalizeWebSnapshot(value:unknown):Snapshot {
  if (!isRecord(value) || !isRecord(value.session)) throw new Error("SNAPSHOT_RESPONSE_INVALID");
  if (typeof value.session.sessionId === "string") {
    const parsed = SessionSnapshotV2Schema.parse(value);
    return {session:{id:parsed.session.sessionId,provider:parsed.session.provider,activityState:parsed.session.activityState,headSequence:parsed.session.headSequence,status:parsed.session.status,residency:parsed.session.residency,title:parsed.session.title},pendingApprovals:parsed.pendingApprovals as Snapshot["pendingApprovals"],...(parsed.activeTurn ? {activeTurn:{id:parsed.activeTurn.id,status:parsed.activeTurn.status,prompt:parsed.activeTurn.prompt}} : {})};
  }
  const session = value.session;
  if (typeof session.id !== "string" || (session.provider !== "claude" && session.provider !== "codex") || typeof session.activityState !== "string" || !Number.isSafeInteger(session.headSequence)) throw new Error("SNAPSHOT_RESPONSE_INVALID");
  return value as unknown as Snapshot;
}
