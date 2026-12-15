import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionCapability, SESSION_CATALOG_CAPABILITY, SESSION_DIRECTORY_DELTA_CAPABILITY, SESSION_DIRECTORY_WATCH_CAPABILITY } from "@flyx/mvp-protocol";
import type { AttentionSummary, SessionSummaryV2 } from "@flyx/mvp-protocol";
import { ClientError } from "./common.js";
import { deferred } from "./platform-test-support.js";
import { SessionOverview } from "./session-overview.js";
import type { SessionReplicaState } from "./session-replica.js";
import type { ClientState, HostProfile } from "./types.js";

const date = "2026-12-10T00:00:00.000Z";
const summary = (sessionId: string, activityState: SessionSummaryV2["activityState"] = "idle"): SessionSummaryV2 => ({
  sessionId, activityState, workspaceId: "work", title: `Session ${sessionId}`, status: "active", provider: "codex",
  providerInstanceId: "codex-1", residency: "unloaded", nativeSessionAvailable: false, headSequence: 1, revision: 1,
  createdAt: date, updatedAt: date,
});
const profile = (hostId: string): HostProfile => ({
  hostId, fingerprint: `fingerprint-${hostId}`, label: hostId, hostPublicKey: "", signingPublicKey: "", endpoints: [],
});
const replica = (row: SessionSummaryV2): SessionReplicaState => ({
  sessionId: row.sessionId, replicaGeneration: 1, transportGeneration: 1, sync: "synced", mode: "canonical",
  stale: false, snapshot: { session: row }, items: [], loadedWindow: { hasOlder: false }, interactionsAuthoritative: true,
});
const attention = (kind: AttentionSummary["kind"], overrides: Partial<AttentionSummary> = {}): AttentionSummary => ({
  v: 1, hostId: "host-a", attentionId: `item-${kind}`, sessionId: "b", turnId: "turn-b",
  interactionId: `interaction-${kind}`, version: 1, expiresAt: new Date(Date.now() + 120_000).toISOString(),
  kind, createdAt: date, acknowledged: false, stale: false, deliveryState: "none", ...overrides,
});

function fixture({ pageSize = 20, watchDirectory = false, delta = false }: { pageSize?: number; watchDirectory?: boolean; delta?: boolean } = {}) {
  let state: ClientState = {
    connection: "online", sync: "synced", profile: profile("host-a"), transportGeneration: 1, pairingRequired: false,
  };
  let replicaState = replica(summary("a"));
  let catalogSupport: "supported" | "negotiating" | "unsupported" = "supported";
  const states = new Set<(value: ClientState) => void>();
  const replicas = new Set<(value: SessionReplicaState) => void>();
  const directory = new Set<(generation: number, sessions?: readonly SessionSummaryV2[]) => void>();
  const data: { sessions: SessionSummaryV2[]; attention: AttentionSummary[]; workspaceLabel: string } = {
    sessions: [summary("a"), summary("b", "running")], attention: [], workspaceLabel: "App checkout",
  };
  const request = vi.fn(async (method: string, payload: unknown): Promise<unknown> => {
    if (method === "session.watchDirectory") return { watching: (payload as { enabled: boolean }).enabled };
    if (method === "session.list") {
      const input = payload as { limit: number; afterSessionId?: string };
      const remaining = data.sessions.filter((row) => row.sessionId > (input.afterSessionId ?? ""));
      const sessions = remaining.slice(0, input.limit);
      return { sessions, ...(remaining.length > sessions.length ? { nextSessionId: sessions.at(-1)!.sessionId } : {}) };
    }
    if (method === "workspace.list") return { workspaces: [{ workspaceId: "work", label: data.workspaceLabel, kind: "worktree", state: "active", repositoryId: "repo" }] };
    if (method === "attention.list") {
      const { sessionId } = payload as { sessionId?: string };
      const items = data.attention.filter((item) => sessionId === undefined || item.sessionId === sessionId);
      return { items, nextAfter: items.length, hasMore: false, unavailable: true };
    }
    throw new Error(`Unexpected read: ${method}`);
  });
  const command = vi.fn(async () => { throw new Error("Unexpected write"); });
  const capabilities = () => catalogSupport === "supported"
    ? [SESSION_CATALOG_CAPABILITY, AttentionCapability,
      ...(watchDirectory || delta ? [SESSION_DIRECTORY_WATCH_CAPABILITY] : []), ...(delta ? [SESSION_DIRECTORY_DELTA_CAPABILITY] : [])] : [];
  const overview = new SessionOverview({
    supportsCapability: (name) => capabilities().some((value) => value === name),
    getNegotiatedHello: () => catalogSupport === "negotiating" ? undefined : {
      type: "server.hello", hostId: state.profile!.hostId, hostFingerprint: state.profile!.fingerprint,
      protocolVersion: 2, capabilities: capabilities(), leaseId: "lease", heartbeatIntervalMs: 15_000,
      maxFrameBytes: 262_144, transportGeneration: state.transportGeneration,
    },
    getState: () => state,
    onState: (listener) => { states.add(listener); listener(state); return () => { states.delete(listener); }; },
    onReplica: (listener) => { replicas.add(listener); listener(replicaState); return () => { replicas.delete(listener); }; },
    onSessionDirectoryChanged: (listener) => { directory.add(listener); return () => { directory.delete(listener); }; },
    request: <T>(method: string, payload?: unknown) => request(method, payload) as Promise<T>,
    command: <T>() => command() as Promise<T>,
  }, { pageSize });
  return {
    overview, data, request, command, states, replicas, directory,
    setCatalogSupport: (value: typeof catalogSupport) => { catalogSupport = value; },
    change: (patch: Partial<ClientState>) => {
      state = { ...state, ...patch };
      for (const listener of states) listener(state);
    },
    showReplica: (next: SessionReplicaState) => {
      replicaState = next;
      for (const listener of replicas) listener(next);
    },
    directoryChanged: (generation: number, sessions?: readonly SessionSummaryV2[]) => {
      for (const listener of directory) listener(generation, sessions);
    },
    reads: (method: string) => request.mock.calls.filter(([called]) => called === method).length,
    directoryPages: () => request.mock.calls.filter(([method]) => method === "session.list").map(([, payload]) => payload),
    watches: () => request.mock.calls.filter(([method]) => method === "session.watchDirectory").map(([, payload]) => payload),
  };
}

afterEach(() => vi.useRealTimers());

describe("Session overview", () => {
  it("keeps the last directory while transport replacement clears negotiation before changing online state", async () => {
    const f = fixture({ watchDirectory: true });
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      f.setCatalogSupport("negotiating");
      f.change({ transportGeneration: 2 });
      expect(f.overview.getState()).toMatchObject({ status: "stale", rows: [{ sessionId: "a" }, { sessionId: "b" }] });
      f.change({ connection: "reconnecting" });
      expect(f.overview.getState().rows).toHaveLength(2);

      f.data.sessions = [summary("b")];
      f.setCatalogSupport("supported");
      f.change({ connection: "online" });
      await f.overview.refresh();
      expect(f.overview.getState()).toMatchObject({ status: "ready", rows: [{ sessionId: "b" }] });

      f.setCatalogSupport("unsupported");
      f.change({ transportGeneration: 3 });
      expect(f.overview.getState()).toMatchObject({ status: "unsupported", rows: [] });
    } finally { off(); }
  });

  it("reads lightweight pages and keeps acknowledged, current pending items across all displayed sessions", async () => {
    const f = fixture({ pageSize: 1 });
    f.data.attention = [
      attention("approval", { acknowledged: true }),
      attention("approval", { attentionId: "duplicate-approval" }),
      attention("question", { stale: true }),
      attention("question", { expiresAt: new Date(Date.now() - 1000).toISOString() }),
      attention("question", { attentionId: "active-question" }),
      attention("completion"),
    ];
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      expect(f.overview.getState()).toMatchObject({ status: "ready", nextSessionId: "a", rows: [{ sessionId: "a", workspaceLabel: "App checkout" }] });
      f.data.workspaceLabel = "Renamed checkout";
      f.data.attention.push(attention("question", { attentionId: "question-on-a", sessionId: "a", turnId: "turn-a" }));
      await f.overview.loadMore();
      expect(f.overview.getState()).toMatchObject({
        status: "ready",
        rows: [
          { sessionId: "a", workspaceLabel: "Renamed checkout", attention: ["question"] },
          { sessionId: "b", workspaceLabel: "Renamed checkout", activityState: "running", attention: ["approval", "question"] },
        ],
      });
      expect(f.overview.getState().nextSessionId).toBeUndefined();
      expect(f.directoryPages()).toEqual([{ limit: 1, includeArchived: false }, { limit: 1, includeArchived: false, afterSessionId: "a" }]);
      expect(f.reads("workspace.list")).toBe(2);
      expect(f.reads("attention.list")).toBe(2);
      expect(f.request.mock.calls.every(([method]) => ["session.list", "workspace.list", "attention.list"].includes(method))).toBe(true);
      expect(f.request).toHaveBeenCalledWith("attention.list", { after: 0, limit: 50, includeAcknowledged: true });
      expect(f.command).not.toHaveBeenCalled();

      f.data.sessions = [summary("b", "waiting_approval"), summary("c")];
      await f.overview.refresh();
      expect(f.overview.getState().rows.map(({ sessionId }) => sessionId)).toEqual(["b", "c"]);
      expect(f.directoryPages().at(-1)).toEqual({ limit: 2, includeArchived: false });
    } finally { off(); }
  });

  it("refreshes a loaded prefix using the largest bounded pages and removes archived rows", async () => {
    const f = fixture({ pageSize: 75 });
    f.data.sessions = Array.from({ length: 230 }, (_, index) => summary(`s${String(index).padStart(3, "0")}`));
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      await f.overview.loadMore();
      await f.overview.loadMore();
      expect(f.directoryPages()).toEqual([
        { limit: 75, includeArchived: false },
        { limit: 75, includeArchived: false, afterSessionId: "s074" },
        { limit: 75, includeArchived: false, afterSessionId: "s149" },
      ]);
      expect(f.overview.getState().rows).toHaveLength(225);

      f.data.sessions.shift();
      f.data.sessions[0] = { ...summary("s001", "outcome_unknown"), title: "Recovered original", residency: "blocked" };
      await f.overview.refresh();
      expect(f.directoryPages().slice(3)).toEqual([
        { limit: 200, includeArchived: false },
        { limit: 25, includeArchived: false, afterSessionId: "s200" },
      ]);
      expect(f.overview.getState().rows.map(({ sessionId }) => sessionId)).toEqual(f.data.sessions.slice(0, 225).map(({ sessionId }) => sessionId));
      expect(f.overview.getState().rows[0]).toEqual({
        sessionId: "s001", title: "Recovered original", workspaceId: "work", workspaceLabel: "App checkout",
        activityState: "outcome_unknown", residency: "blocked", attention: [],
      });
      expect(f.request.mock.calls.every(([method]) => ["session.list", "workspace.list", "attention.list"].includes(method))).toBe(true);
    } finally { off(); }
  });

  it("keeps a reduced catalog page limit when the Host reports a truncated response", async () => {
    const f = fixture({ pageSize: 4 });
    f.data.sessions = Array.from({ length: 8 }, (_, index) => summary(`session-${index}`));
    const request = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, payload) => method === "session.list" && (payload as { limit: number }).limit > 4
      ? Promise.resolve({ boundedContent: { truncated: true, requiresUpgrade: true, originalBytes: 200_000 } })
      : request(method, payload));
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      await f.overview.loadMore();
      await f.overview.refresh();
      await f.overview.refresh();
      expect(f.directoryPages().slice(2)).toEqual([
        { limit: 8, includeArchived: false },
        { limit: 4, includeArchived: false },
        { limit: 4, includeArchived: false, afterSessionId: "session-3" },
        { limit: 4, includeArchived: false },
        { limit: 4, includeArchived: false, afterSessionId: "session-3" },
      ]);
      expect(f.overview.getState()).toMatchObject({ status: "ready", rows: f.data.sessions.map(({ sessionId }) => ({ sessionId })) });
    } finally { off(); }
  });

  it("holds the last directory when a next page repeats an earlier row or its cursor", async () => {
    const f = fixture({ pageSize: 2 });
    f.request.mockResolvedValueOnce({ sessions: [summary("c"), summary("a")], nextSessionId: "a" });
    f.data.sessions = [summary("a"), summary("b"), summary("c")];
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      const first = f.overview.getState();
      expect(first).toMatchObject({ status: "ready", rows: [{ sessionId: "c" }, { sessionId: "a" }], nextSessionId: "a" });
      await f.overview.loadMore();
      expect(f.overview.getState()).toMatchObject({ status: "stale", rows: first.rows, nextSessionId: "a" });
      f.request.mockResolvedValueOnce({ sessions: [], nextSessionId: "a" });
      await f.overview.loadMore();
      expect(f.overview.getState()).toMatchObject({ status: "stale", rows: first.rows, nextSessionId: "a" });
      expect(f.reads("session.list")).toBe(3);
      await f.overview.refresh();
      expect(f.overview.getState()).toMatchObject({ status: "ready", rows: [{ sessionId: "a" }, { sessionId: "b" }], nextSessionId: "b" });
    } finally { off(); }
  });

  it("ignores a late append after hiding and clears old rows on explicit read revocation", async () => {
    const f = fixture({ pageSize: 1 });
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      const late = deferred<unknown>();
      f.request.mockImplementationOnce(() => late.promise);
      const more = f.overview.loadMore();
      await Promise.resolve();
      f.overview.setVisible(false);
      await f.overview.loadMore();
      await f.overview.refresh();
      expect(f.reads("session.list")).toBe(2);

      const request = f.request.getMockImplementation()!;
      f.request.mockImplementation((method, payload) => method === "attention.list"
        ? Promise.reject(new ClientError("DEVICE_REVOKED", "Connection access expired")) : request(method, payload));
      f.overview.setVisible(true);
      await f.overview.refresh();
      late.resolve({ sessions: [summary("old-page")] });
      await more;
      expect(f.overview.getState()).toEqual({ hostId: "host-a", status: "error", rows: [], error: "Connection access expired" });
    } finally { off(); }
  });

  it("keeps same-Host rows stale through reconnect and ignores the old transport and Host", async () => {
    const f = fixture();
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      const first = deferred<unknown>();
      f.request.mockImplementationOnce(() => first.promise);
      const obsolete = f.overview.refresh();
      await Promise.resolve();
      f.change({ connection: "reconnecting", transportGeneration: 2, sync: "catching_up" });
      expect(f.overview.getState()).toMatchObject({ status: "stale", rows: [{ sessionId: "a" }, { sessionId: "b" }] });
      f.change({ connection: "online" });
      f.data.sessions = [summary("new")];
      await f.overview.refresh();
      first.resolve({ sessions: [summary("obsolete")] });
      await obsolete;
      expect(f.overview.getState()).toMatchObject({ status: "ready", rows: [{ sessionId: "new" }] });

      f.change({ connection: "reconnecting", profile: profile("host-b") });
      expect(f.overview.getState()).toEqual({ hostId: "host-b", status: "idle", rows: [] });
    } finally { off(); }
  });

  it("refreshes on a visible selected status change and polls other sessions only in the foreground", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.overview.setVisible(false);
    const off = f.overview.observe(() => {});
    try {
      expect(f.request).not.toHaveBeenCalled();
      f.overview.setVisible(true);
      await f.overview.refresh();
      f.showReplica(replica({ ...summary("a"), headSequence: 500, revision: 500 }));
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(1);
      f.data.sessions[0] = summary("a", "waiting_approval");
      f.showReplica(replica(f.data.sessions[0]));
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(2);
      expect(f.overview.getState().rows[0]?.activityState).toBe("waiting_approval");
      f.data.sessions[1] = summary("b", "outcome_unknown");
      f.directoryChanged(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(2);
      expect(f.watches()).toEqual([]);
      await vi.advanceTimersByTimeAsync(9_900);
      expect(f.overview.getState().rows[1]?.activityState).toBe("outcome_unknown");
      f.overview.setVisible(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.reads("session.list")).toBe(3);
      expect(f.overview.getState().status).toBe("stale");
    } finally { off(); }
    expect(f.states.size).toBe(0);
    expect(f.replicas.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces directory hints to refresh unopened sessions without opening a Timeline", async () => {
    vi.useFakeTimers();
    const f = fixture({ watchDirectory: true });
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      expect(f.request.mock.calls[0]).toEqual(["session.watchDirectory", { enabled: true }]);
      f.data.sessions[1] = summary("b", "waiting_approval");
      f.data.attention = [attention("approval")];
      f.directoryChanged(1);
      await vi.advanceTimersByTimeAsync(75);
      f.directoryChanged(1);
      expect(f.reads("session.list")).toBe(1);
      await vi.advanceTimersByTimeAsync(25);
      expect(f.reads("session.list")).toBe(2);
      expect(f.overview.getState().rows).toMatchObject([
        { sessionId: "a", activityState: "idle", attention: [] },
        { sessionId: "b", activityState: "waiting_approval", attention: ["approval"] },
      ]);
      expect(f.request.mock.calls.every(([method]) => ["session.list", "workspace.list", "attention.list", "session.watchDirectory"].includes(method))).toBe(true);
      expect(f.command).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it("updates a single visible row and its Attention without rereading 225 summaries", async () => {
    vi.useFakeTimers();
    const f = fixture({ pageSize: 200, delta: true });
    const id = "session-019";
    f.data.sessions = Array.from({ length: 225 }, (_, index) => summary(`session-${String(index).padStart(3, "0")}`));
    f.data.attention = [attention("question", { sessionId: "session-020" })];
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      await f.overview.loadMore();
      expect(f.overview.getState().rows).toHaveLength(225);
      const changed = { ...summary(id, "waiting_approval"), headSequence: 2 };
      f.data.sessions[19] = changed;
      f.data.attention.push(attention("approval", { sessionId: id }));
      f.directoryChanged(0, [summary(id, "runtime_unavailable")]);
      f.directoryChanged(1, [changed]);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(2);
      expect(f.reads("workspace.list")).toBe(2);
      expect(f.request.mock.calls.at(-1)).toEqual(["attention.list", { sessionId: id, after: 0, limit: 50, includeAcknowledged: true }]);
      expect(f.overview.getState().rows.slice(19, 21)).toMatchObject([
        { sessionId: id, activityState: "waiting_approval", attention: ["approval"] },
        { sessionId: "session-020", attention: ["question"] },
      ]);

      await vi.advanceTimersByTimeAsync(9_700);
      f.directoryChanged(1, [changed]);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(4);
      expect(f.overview.getState().rows).toHaveLength(225);
    } finally { off(); }
  });

  it("repairs the directory after a delta overlaps the initial read and after a membership change", async () => {
    vi.useFakeTimers();
    const f = fixture({ delta: true });
    const fallback = f.request.getMockImplementation()!;
    const first = deferred<unknown>();
    let firstList = true;
    f.request.mockImplementation((method, payload) => {
      if (method !== "session.list" || !firstList) return fallback(method, payload);
      firstList = false;
      return first.promise;
    });
    const off = f.overview.observe(() => {});
    try {
      const loading = f.overview.refresh();
      await vi.advanceTimersByTimeAsync(0);
      f.data.sessions[1] = summary("b", "waiting_approval");
      f.directoryChanged(1, [f.data.sessions[1]]);
      first.resolve({ sessions: [summary("a"), summary("b", "running")] });
      await loading;
      await vi.advanceTimersByTimeAsync(100);
      expect(f.overview.getState().rows[1]?.activityState).toBe("waiting_approval");

      f.data.sessions = [summary("a")];
      f.directoryChanged(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(3);
      expect(f.overview.getState().rows.map(({ sessionId }) => sessionId)).toEqual(["a"]);
    } finally { off(); }
  });

  it("subscribes only while observed and visible, and never disables a replacement transport", async () => {
    vi.useFakeTimers();
    const f = fixture({ watchDirectory: true });
    f.overview.setVisible(false);
    const offFirst = f.overview.observe(() => {});
    const offLast = f.overview.observe(() => {});
    try {
      expect(f.request).not.toHaveBeenCalled();
      f.overview.setVisible(true);
      await f.overview.refresh();
      expect(f.watches()).toEqual([{ enabled: true }]);
      offFirst();
      expect(f.watches()).toEqual([{ enabled: true }]);

      f.overview.setVisible(false);
      expect(f.watches()).toEqual([{ enabled: true }, { enabled: false }]);
      expect(f.overview.getState().status).toBe("stale");
      f.directoryChanged(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.reads("session.list")).toBe(1);

      f.overview.setVisible(true);
      await f.overview.refresh();
      f.change({ connection: "reconnecting", transportGeneration: 2, sync: "catching_up" });
      expect(f.overview.getState().status).toBe("stale");
      expect(f.watches()).toEqual([{ enabled: true }, { enabled: false }, { enabled: true }]);
      f.data.sessions = [summary("b", "idle")];
      f.change({ connection: "online", sync: "synced" });
      await f.overview.refresh();
      expect(f.overview.getState().rows).toMatchObject([{ sessionId: "b", activityState: "idle" }]);
      f.directoryChanged(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(3);
      f.directoryChanged(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(4);

      f.change({ profile: profile("host-b"), transportGeneration: 3 });
      f.data.sessions = [summary("other")];
      await f.overview.refresh();
      expect(f.overview.getState()).toMatchObject({ hostId: "host-b", rows: [{ sessionId: "other" }] });
      expect(f.watches()).toEqual([{ enabled: true }, { enabled: false }, { enabled: true }, { enabled: true }, { enabled: true }]);
    } finally { offFirst(); offLast(); }
    expect(f.watches().at(-1)).toEqual({ enabled: false });
    expect(f.directory.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("queues one trailing refresh when several hints arrive during a directory read", async () => {
    vi.useFakeTimers();
    const f = fixture({ watchDirectory: true });
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      const oldList = deferred<unknown>();
      f.request.mockImplementationOnce(() => oldList.promise);
      const pending = f.overview.refresh();
      await Promise.resolve();
      f.directoryChanged(1);
      f.directoryChanged(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(2);
      oldList.resolve({ sessions: f.data.sessions });
      await pending;
      f.data.sessions = [summary("b", "idle")];
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(3);
      expect(f.overview.getState().rows).toMatchObject([{ sessionId: "b", activityState: "idle" }]);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.reads("session.list")).toBe(3);
    } finally { off(); }
  });

  it("keeps the directory usable after an invalid Attention scan and clears rows when read access fails", async () => {
    const f = fixture();
    const request = f.request.getMockImplementation()!;
    f.request.mockImplementation((method, payload) => method === "attention.list"
      ? Promise.resolve({ items: [], nextAfter: 0, hasMore: true, unavailable: false })
      : request(method, payload));
    const off = f.overview.observe(() => {});
    try {
      await f.overview.refresh();
      expect(f.overview.getState()).toMatchObject({ status: "ready", attentionIncomplete: true, rows: [{ sessionId: "a" }, { sessionId: "b" }] });

      f.request.mockRejectedValueOnce(new ClientError("FORBIDDEN", "Session read is no longer available"));
      await f.overview.refresh();
      expect(f.overview.getState()).toMatchObject({ status: "error", rows: [], error: "Session read is no longer available" });
      f.change({ pairingRequired: true });
      expect(f.overview.getState()).toEqual({ status: "idle", rows: [] });
    } finally { off(); }
  });
});
