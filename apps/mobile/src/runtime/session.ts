import { ClientError, SessionClient, interruptibleTurnId } from "@flyx/client-core";
import type { ClientState, DraftCommandOptions, DraftKey, FlyxClient, SessionClientPort, SessionReplicaState } from "@flyx/client-core";
import { SESSION_CATALOG_CAPABILITY, SessionSnapshotV2Schema, StartTurnV2Schema } from "@flyx/mvp-protocol";
import type { ProjectedItem } from "@flyx/mvp-protocol";
import { z } from "zod";

const legacySnapshot = z.object({
  session: z.object({ id: z.string().min(1), activityState: z.string() }).passthrough(),
  activeTurn: z.object({ id: z.string().min(1), sessionId: z.string().min(1).optional() }).passthrough().nullable().optional(),
}).passthrough();
/** The negotiated catalog uses its full public DTO. The explicit legacy facade
 * keeps id; neither supplies authority for another selected Session or Turn. */
function selectedSnapshot(value: unknown, expectedSessionId: string) {
  const scoped = z.object({ session: z.record(z.string(), z.unknown()) }).passthrough().parse(value);
  const parsed = Object.hasOwn(scoped.session, "sessionId") ? SessionSnapshotV2Schema.parse(value) : legacySnapshot.parse(value);
  const sessionId = "sessionId" in parsed.session ? parsed.session.sessionId : parsed.session.id;
  if (sessionId !== expectedSessionId || parsed.activeTurn?.sessionId !== undefined && parsed.activeTurn.sessionId !== expectedSessionId) throw new ClientError("SESSION_SNAPSHOT_MISMATCH", "Snapshot or Turn belongs to another Session");
  return parsed;
}
export function readSessionSnapshot(value: unknown, expectedSessionId: string) {
  const parsed = selectedSnapshot(value, expectedSessionId);
  return { sessionId: expectedSessionId, activityState: parsed.session.activityState, ...(parsed.activeTurn ? { activeTurnId: parsed.activeTurn.id } : {}) };
}
export function sessionIsIdle(value: unknown, expectedSessionId?: string): boolean {
  if (!expectedSessionId) return false;
  try { return readSessionSnapshot(value, expectedSessionId).activityState === "idle"; } catch { return false; }
}
/** Idle history alone cannot authorize a task while recovery/runtime closure is
 * gated. A new unloaded Session may legitimately acquire its first runtime. */
export function sessionCanCompose(value: unknown, expectedSessionId?: string): boolean {
  if (!expectedSessionId) return false;
  try {
    const parsed = selectedSnapshot(value, expectedSessionId);
    if (parsed.session.activityState !== "idle") return false;
    if (parsed.activeTurn && !["completed", "failed", "cancelled"].includes(String(parsed.activeTurn.status))) return false;
    if (parsed.session.status !== undefined && parsed.session.status !== "active") return false;
    return !["blocked", "closing"].includes(String(parsed.session.residency));
  } catch { return false; }
}

function authoritativeNativeView(connection: ClientState, replica?: SessionReplicaState) {
  const hostId = connection.profile?.hostId;
  if (!hostId || connection.connection !== "online" || connection.sync !== "synced" || connection.pairingRequired
    || !replica?.sessionId || replica.mode !== "canonical" || replica.sync !== "synced" || replica.stale
    || !replica.interactionsAuthoritative || connection.transportGeneration !== replica.transportGeneration) return;
  const snapshot = SessionSnapshotV2Schema.safeParse(replica.snapshot).data;
  if (!snapshot || snapshot.session.sessionId !== replica.sessionId || (snapshot.activeTurn && snapshot.activeTurn.sessionId !== replica.sessionId)) return;
  return { snapshot, hostId, sessionId: replica.sessionId,
    transportGeneration: replica.transportGeneration, replicaGeneration: replica.replicaGeneration };
}

export function nativeSteerTarget(connection: ClientState, replica?: SessionReplicaState) {
  const view = authoritativeNativeView(connection, replica);
  if (!view) return;
  const { snapshot, ...target } = view;
  if (snapshot.session.status !== "active" || snapshot.session.residency !== "loaded" || snapshot.session.activityState !== "running"
    || snapshot.activeTurn?.status !== "running" || snapshot.activeTurn.steerAvailable !== true) return;
  return { ...target, turnId: snapshot.activeTurn.id };
}

export function nativeInterruptTarget(connection: ClientState, replica?: SessionReplicaState) {
  const view = authoritativeNativeView(connection, replica);
  if (!view) return;
  const { snapshot, ...target } = view;
  const session = snapshot.session;
  if (session.status !== "active" || (session.activityState !== "running" && session.activityState !== "waiting_approval")
    || session.residency === "blocked" || session.residency === "closing") return;
  const turnId = interruptibleTurnId(snapshot, target.sessionId);
  if (turnId) return { ...target, turnId };
}

const projectedParentTurn = z.object({ turnId: z.string().min(1).max(256), text: z.string().optional() });
export type NativeChildTaskParent = { turnId: string; label?: string };

function projectedOriginalTurn(item: ProjectedItem, sessionId: string) {
  if (item.sessionId !== sessionId) return;
  const value = projectedParentTurn.safeParse("inline" in item.content ? item.content.inline : item.metadata).data;
  if (!value) return;
  const { turnId, text } = value;
  const originalRequest = item.kind === "user_message" && item.itemId === `user-${turnId}`;
  const originalResult = (item.kind === "system" && item.itemId === `result-${turnId}` && ["completed", "cancelled"].includes(item.status))
    || (item.kind === "error" && item.itemId === `error-${turnId}` && item.status === "failed");
  if (originalRequest || originalResult) return { turnId, text, originalRequest };
}

export function nativeOriginalTurnAnchors(connection: ClientState, replica?: SessionReplicaState) {
  const view = authoritativeNativeView(connection, replica);
  if (!view || !replica) return;
  const { snapshot: _snapshot, ...fence } = view;
  const anchors = new Map<string, string>();
  for (const item of replica.items) {
    const original = projectedOriginalTurn(item, fence.sessionId);
    if (original && (original.originalRequest || !anchors.has(original.turnId))) anchors.set(original.turnId, item.itemId);
  }
  return { ...fence, anchors };
}

export function nativeChildTaskSelection(connection: ClientState, replica?: SessionReplicaState) {
  const view = authoritativeNativeView(connection, replica);
  if (!view || !replica) return;
  const { snapshot, ...target } = view;
  const parents = new Map<string, NativeChildTaskParent>();
  const active = snapshot.activeTurn;
  if (active) parents.set(active.id, { turnId: active.id, label: active.prompt.slice(0, 80) });
  for (const item of [...replica.items].reverse()) {
    const value = projectedOriginalTurn(item, target.sessionId);
    if (!value) continue;
    const { turnId, text, originalRequest } = value;
    const existing = parents.get(turnId);
    if (!existing || (!existing.label && originalRequest && text)) parents.set(turnId, { turnId, ...(originalRequest && text ? { label: text.slice(0, 80) } : {}) });
  }
  return { ...target, workspaceId: snapshot.session.workspaceId, writable: snapshot.session.status === "active", parents: [...parents.values()] };
}

export function nativeSessionClient(client: SessionClientPort): SessionClient {
  return new SessionClient(client, { commandId: () => crypto.randomUUID() });
}
type DraftSessionPort = Pick<FlyxClient, "supportsCapability" | "request" | "commandFromDraft">;
/** Typed catalog execution keeps the same atomic SQL command/draft handoff.
 * Validation and negotiated gating happen before persistence can clear a draft. */
export async function sendTaskFromDraft(client: DraftSessionPort, input: unknown, key: DraftKey, options: DraftCommandOptions): Promise<unknown> {
  const payload = StartTurnV2Schema.parse(input);
  if (payload.sessionId !== key.sessionId) throw new ClientError("DRAFT_SESSION_MISMATCH", "Command targets another draft Session");
  if (!client.supportsCapability(SESSION_CATALOG_CAPABILITY)) return client.commandFromDraft("session.startTurn", payload, key, options);
  const service = new SessionClient({
    supportsCapability: (name) => client.supportsCapability(name),
    request: <T>(method: string, value?: unknown) => client.request<T>(method, value),
    command: <T>(method: string, value?: unknown, commandId?: string) => client.commandFromDraft<T>(method, value, key, { ...options, ...(commandId !== undefined ? { commandId } : {}) }),
  }, { commandId: () => crypto.randomUUID() });
  return service.startTurn(payload, options.commandId);
}
