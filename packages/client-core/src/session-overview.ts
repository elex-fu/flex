import { AttentionCapability, SESSION_CATALOG_CAPABILITY, SESSION_DIRECTORY_WATCH_CAPABILITY, SESSION_DIRECTORY_DELTA_CAPABILITY, SESSION_DIRECTORY_DELTA_LIMIT } from "@flyx/mvp-protocol";
import type { AttentionSummary, ListSessionsV2Response, SessionSummaryV2 } from "@flyx/mvp-protocol";
import { AttentionClient } from "./attention-client.js";
import { ClientError, errorInfo, isRecord } from "./common.js";
import type { FlyxClient } from "./client.js";
import { SessionClient } from "./session-client.js";
import type { SessionReplicaState } from "./session-replica.js";
import type { ClientState, Unsubscribe } from "./types.js";

type OverviewPort = Pick<FlyxClient, "request" | "command" | "supportsCapability" | "getState" | "onState" | "onReplica">
  & Partial<Pick<FlyxClient, "getNegotiatedHello" | "onSessionDirectoryChanged">>;
type Scope = {
  hostId: string;
  fingerprint: string;
  transportGeneration: number;
  directoryWatch: boolean;
  directoryDelta: boolean;
  catalogPageLimit: number;
  fullRefreshAt: number;
};
type OverviewAttention = Exclude<AttentionSummary["kind"], "completion">;

export type SessionOverviewRow = {
  sessionId: string;
  title: string;
  workspaceId: string;
  workspaceLabel: string;
  activityState: SessionSummaryV2["activityState"];
  residency: SessionSummaryV2["residency"];
  attention: OverviewAttention[];
};

export type SessionOverviewState = {
  hostId?: string;
  status: "idle" | "loading" | "ready" | "stale" | "error" | "unsupported";
  rows: SessionOverviewRow[];
  nextSessionId?: string;
  attentionIncomplete?: boolean;
  error?: string;
};

const REFRESH_MS = 10_000;
const CHANGE_DELAY_MS = 100;
const ATTENTION_PAGES = 3;
const CATALOG_PAGE_LIMIT = 200;
const READ_ACCESS_ERRORS = new Set(["FORBIDDEN", "DEVICE_REVOKED", "AUTHENTICATION_REQUIRED", "CREDENTIAL_EXPIRED", "PAIRING_REQUIRED"]);

function attentionKind(item: AttentionSummary, now: number): OverviewAttention | undefined {
  if (item.stale || !(Date.parse(item.expiresAt) > now) || item.kind === "completion") return;
  if (item.kind === "recovery_blocked" ? !item.interactionId : item.interactionId && item.turnId) return item.kind;
}

// Only react to changes the overview can show. Timeline cursors also move on token deltas.
function replicaSummary(replica: SessionReplicaState): string | undefined {
  if (replica.stale || replica.sync !== "synced" || !isRecord(replica.snapshot) || !isRecord(replica.snapshot.session)) return;
  const session = replica.snapshot.session;
  if ((session.sessionId ?? session.id) !== replica.sessionId) return;
  const interactions = replica.interactions?.items.filter(isRecord).map((item) =>
    [item.interactionId ?? item.approvalId, item.kind, item.status, item.version]);
  return JSON.stringify([replica.sessionId, session.title, session.workspaceId, session.activityState,
    session.residency, session.status, interactions]);
}

/** Reads the selected Host's directory without opening a view or starting a Provider. */
export class SessionOverview {
  private readonly sessions: SessionClient;
  private readonly pageSize: number;
  private state: SessionOverviewState = { status: "idle", rows: [] };
  private listeners = new Set<(state: SessionOverviewState) => void>();
  private unsubscribers: Unsubscribe[] = [];
  private identity?: string | undefined;
  private scope?: Scope | undefined;
  private visible = true;
  private verified = false;
  private visibleLimit: number;
  private summary?: string | undefined;
  private timer?: { handle: ReturnType<typeof setTimeout>; at: number } | undefined;
  private work?: { completion: Promise<void>; more: boolean; patch: boolean } | undefined;
  private readonly directoryUpdates = new Map<string, SessionSummaryV2>();
  private refreshPending = false;

  constructor(private readonly client: OverviewPort, { pageSize = 20 }: { pageSize?: number } = {}) {
    this.sessions = new SessionClient(client);
    this.pageSize = Math.max(1, Math.min(CATALOG_PAGE_LIMIT, Math.floor(pageSize)));
    this.visibleLimit = this.pageSize;
  }

  getState(): SessionOverviewState {
    return structuredClone(this.state);
  }

  observe(listener: (state: SessionOverviewState) => void): Unsubscribe {
    this.listeners.add(listener);
    listener(this.getState());
    if (this.listeners.size === 1) {
      const stopWatching = this.client.onSessionDirectoryChanged?.((generation, sessions) => this.updateDirectory(generation, sessions));
      this.unsubscribers = [
        ...(stopWatching ? [stopWatching] : []),
        this.client.onState((state) => this.updateConnection(state)),
        this.client.onReplica((replica) => this.updateReplica(replica)),
      ];
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size) return;
      for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
      this.invalidate();
      this.markStale();
    };
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (this.listeners.size) this.updateConnection(this.client.getState());
  }

  refresh(): Promise<void> {
    if (!this.scope) return Promise.resolve();
    return this.work?.completion ?? this.load(this.scope);
  }

  async loadMore(): Promise<void> {
    const scope = this.scope;
    if (!scope || !this.state.nextSessionId) return;
    if (this.work?.more) return this.work.completion;
    if (this.work) await this.work.completion;
    const afterSessionId = this.state.nextSessionId;
    if (this.scope !== scope || !afterSessionId) return;
    return this.work?.completion ?? this.load(scope, afterSessionId);
  }

  private publish(state: SessionOverviewState): void {
    this.state = state;
    for (const listener of this.listeners) listener(this.getState());
  }

  private invalidate(): void {
    const scope = this.scope;
    this.cancelTimer();
    this.scope = undefined;
    this.work = undefined;
    this.directoryUpdates.clear();
    this.refreshPending = false;
    if (scope?.directoryWatch) {
      const { connection, pairingRequired, profile, transportGeneration } = this.client.getState();
      if (connection === "online" && !pairingRequired && profile?.hostId === scope.hostId
        && profile.fingerprint === scope.fingerprint && transportGeneration === scope.transportGeneration) {
        void this.sessions.watchDirectory(false).catch(() => { /* The watch also closes with its transport. */ });
      }
    }
  }

  private markStale(): void {
    const status = this.verified ? "stale" : this.state.status === "unsupported" ? "unsupported" : "idle";
    if (status !== this.state.status) this.publish({ ...this.state, status });
  }

  private updateConnection({ profile, connection, transportGeneration, pairingRequired }: ClientState): void {
    const identity = profile && !pairingRequired ? JSON.stringify([profile.hostId, profile.fingerprint]) : undefined;
    if (identity !== this.identity) {
      this.invalidate();
      this.identity = identity;
      this.verified = false;
      this.visibleLimit = this.pageSize;
      this.summary = undefined;
      this.publish({ status: "idle", rows: [], ...(identity && profile ? { hostId: profile.hostId } : {}) });
    }
    if (!identity || !profile || connection !== "online" || !this.visible) {
      this.invalidate();
      this.markStale();
      return;
    }
    if (!this.client.supportsCapability(SESSION_CATALOG_CAPABILITY)) {
      this.invalidate();
      // The supervisor fences the generation before it publishes reconnecting.
      // Missing negotiation in that interval says nothing about Host support.
      if (this.client.getNegotiatedHello && !this.client.getNegotiatedHello()) {
        this.markStale();
        return;
      }
      this.verified = false;
      this.visibleLimit = this.pageSize;
      if (this.state.status !== "unsupported") this.publish({ hostId: profile.hostId, status: "unsupported", rows: [] });
      return;
    }
    if (this.scope?.transportGeneration === transportGeneration) return;
    this.invalidate();
    this.markStale();
    const directoryWatch = Boolean(this.client.onSessionDirectoryChanged && this.client.supportsCapability(SESSION_DIRECTORY_WATCH_CAPABILITY));
    const scope: Scope = { hostId: profile.hostId, fingerprint: profile.fingerprint, transportGeneration, directoryWatch,
      directoryDelta: directoryWatch && this.client.supportsCapability(SESSION_DIRECTORY_DELTA_CAPABILITY), catalogPageLimit: CATALOG_PAGE_LIMIT, fullRefreshAt: 0 };
    this.scope = scope;
    if (directoryWatch) void this.sessions.watchDirectory(true).catch(() => { scope.directoryDelta = false; });
    void this.refresh();
  }

  private updateReplica(replica: SessionReplicaState): void {
    if (!this.identity) return;
    const summary = replicaSummary(replica);
    if (summary === undefined || summary === this.summary) return;
    const changed = this.summary !== undefined;
    this.summary = summary;
    if (!changed || replica.transportGeneration !== this.scope?.transportGeneration || this.scope.directoryDelta) return;
    this.queueRefresh();
  }

  private updateDirectory(transportGeneration: number, sessions?: readonly SessionSummaryV2[]): void {
    const scope = this.scope;
    if (!scope?.directoryWatch || scope.transportGeneration !== transportGeneration || this.refreshPending) return;
    if (!scope.directoryDelta || !sessions || this.state.status !== "ready" || (this.work && !this.work.patch)) {
      this.queueRefresh();
      return;
    }
    const visible = new Map(this.state.rows.map((row) => [row.sessionId, row.workspaceId]));
    for (const summary of sessions) {
      const workspaceId = visible.get(summary.sessionId);
      if (workspaceId === undefined) continue;
      if (summary.status !== "active" || summary.workspaceId !== workspaceId) {
        this.queueRefresh();
        return;
      }
      this.directoryUpdates.set(summary.sessionId, summary);
    }
    if (this.directoryUpdates.size > SESSION_DIRECTORY_DELTA_LIMIT) this.queueRefresh();
    else if (!this.work && this.directoryUpdates.size) this.schedule(CHANGE_DELAY_MS);
  }

  private queueRefresh(): void {
    this.refreshPending = true;
    this.directoryUpdates.clear();
    if (!this.work) this.schedule(CHANGE_DELAY_MS);
  }

  private cancelTimer(): void {
    clearTimeout(this.timer?.handle);
    this.timer = undefined;
  }

  private schedule(delay: number): void {
    const at = Date.now() + delay;
    if (this.timer && this.timer.at <= at) return;
    this.cancelTimer();
    this.timer = { at, handle: setTimeout(() => {
      this.timer = undefined;
      const scope = this.scope;
      if (!scope) return;
      if (this.refreshPending || Date.now() >= scope.fullRefreshAt || !this.directoryUpdates.size || this.state.status !== "ready") {
        void this.refresh();
      } else {
        void this.load(scope, undefined, new Map(this.directoryUpdates));
      }
    }, delay) };
  }

  private load(scope: Scope, afterSessionId?: string, updates?: ReadonlyMap<string, SessionSummaryV2>): Promise<void> {
    this.cancelTimer();
    this.refreshPending = Boolean(afterSessionId && (this.refreshPending || this.directoryUpdates.size));
    this.directoryUpdates.clear();
    const attentionSessionId = updates?.size === 1 ? updates.keys().next().value : undefined;
    const completion = Promise.resolve().then(async () => {
      if (this.scope !== scope) return;
      if (!this.verified) this.publish({ hostId: scope.hostId, status: "loading", rows: [] });
      try {
        const [catalog, workspaces, attention] = await Promise.all([
          updates ? undefined : this.readCatalog(scope, afterSessionId),
          updates ? undefined : this.sessions.listWorkspaces(),
          this.readAttention(scope, attentionSessionId),
        ]);
        if (this.scope !== scope || (!updates && !catalog)) return;
        const labels = new Map(workspaces?.workspaces.map((workspace) => [workspace.workspaceId, workspace.label]));
        const visible = updates ? this.state.rows : [...(afterSessionId ? this.state.rows : []), ...(catalog?.sessions ?? [])];
        const rows = visible.map((row): SessionOverviewRow => {
          const session = updates?.get(row.sessionId) ?? row;
          return {
            sessionId: session.sessionId,
            title: session.title,
            workspaceId: session.workspaceId,
            workspaceLabel: labels.get(session.workspaceId) ?? ("workspaceLabel" in row ? row.workspaceLabel : row.workspaceId),
            activityState: session.activityState,
            residency: session.residency,
            attention: attentionSessionId && row.sessionId !== attentionSessionId && "attention" in row
              ? row.attention : [...(attention.kinds.get(row.sessionId) ?? [])],
          };
        });
        this.verified = true;
        if (afterSessionId) this.visibleLimit = Math.max(this.visibleLimit, rows.length);
        const nextSessionId = updates ? this.state.nextSessionId : catalog?.nextSessionId;
        const attentionIncomplete = attention.incomplete || (attentionSessionId && this.state.attentionIncomplete);
        this.publish({ hostId: scope.hostId, status: "ready", rows,
          ...(nextSessionId ? { nextSessionId } : {}),
          ...(attentionIncomplete ? { attentionIncomplete: true } : {}),
        });
      } catch (cause) {
        if (this.scope !== scope) return;
        const { code, message } = errorInfo(cause);
        if (READ_ACCESS_ERRORS.has(code)) {
          this.verified = false;
          this.visibleLimit = this.pageSize;
          this.publish({ hostId: scope.hostId, status: "error", rows: [], error: message });
        } else {
          this.publish({ ...this.state, status: this.verified ? "stale" : "error", error: message });
        }
      }
    }).finally(() => {
      if (this.scope !== scope) return;
      this.work = undefined;
      if (!updates && !afterSessionId) scope.fullRefreshAt = Date.now() + REFRESH_MS;
      const untilFull = Math.max(0, scope.fullRefreshAt - Date.now());
      this.schedule(this.refreshPending || this.directoryUpdates.size ? Math.min(untilFull, CHANGE_DELAY_MS) : untilFull);
    });
    this.work = { completion, more: afterSessionId !== undefined, patch: updates !== undefined };
    return completion;
  }

  private async readCatalog(scope: Scope, afterSessionId?: string) {
    let nextSessionId = afterSessionId;
    const target = afterSessionId ? this.pageSize : this.visibleLimit;
    const sessions: SessionSummaryV2[] = [];
    const seen = new Set(afterSessionId ? this.state.rows.map((row) => row.sessionId) : []);
    while (sessions.length < target) {
      const limit = Math.min(scope.catalogPageLimit, target - sessions.length);
      let result: ListSessionsV2Response;
      try {
        result = await this.sessions.list({ limit, ...(nextSessionId ? { afterSessionId: nextSessionId } : {}) });
      } catch (cause) {
        if (this.scope !== scope) return;
        if (limit <= 1 || errorInfo(cause).code !== "RESPONSE_TOO_LARGE") throw cause;
        // The request limit counts rows. Long titles can fill the Host's byte budget first.
        scope.catalogPageLimit = Math.floor(limit / 2);
        continue;
      }
      if (this.scope !== scope) return;
      for (const session of result.sessions) {
        if (seen.has(session.sessionId)) throw new ClientError("INVALID_RPC_RESPONSE", "Session directory repeated a row across pages");
        seen.add(session.sessionId);
        sessions.push(session);
      }
      nextSessionId = result.nextSessionId;
      if (afterSessionId || !nextSessionId) break;
    }
    return { sessions, nextSessionId };
  }

  private async readAttention(scope: Scope, sessionId?: string): Promise<{ kinds: Map<string, Set<OverviewAttention>>; incomplete?: boolean }> {
    const kinds = new Map<string, Set<OverviewAttention>>();
    if (!this.client.supportsCapability(AttentionCapability)) return { kinds };
    const attention = new AttentionClient({ hostId: scope.hostId, request: (method, payload) => this.client.request(method, payload),
      supportsCapability: (capability) => this.client.supportsCapability(capability) });
    let after = 0;
    try {
      for (let page = 0; page < ATTENTION_PAGES; page++) {
        const result = await attention.listActionable({ after, limit: 50, includeAcknowledged: true, ...(sessionId ? { sessionId } : {}) });
        if (this.scope !== scope) break;
        const now = Date.now();
        for (const item of result.items) {
          const kind = attentionKind(item, now);
          if (!kind) continue;
          const entry = kinds.get(item.sessionId) ?? new Set<OverviewAttention>();
          entry.add(kind);
          kinds.set(item.sessionId, entry);
        }
        if (!result.hasMore) return { kinds };
        if (result.nextAfter <= after) throw new ClientError("INVALID_RPC_RESPONSE", "Host attention cursor did not advance");
        after = result.nextAfter;
      }
      return { kinds, incomplete: true };
    } catch (cause) {
      if (READ_ACCESS_ERRORS.has(errorInfo(cause).code)) throw cause;
      return { kinds: new Map(), incomplete: true };
    }
  }
}
