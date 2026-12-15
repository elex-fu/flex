import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ClientError, CoreControls, SessionOverview, type ClientState, type FlyxClient, type HostProfile, type PendingCommand, type SessionOverviewState, type SessionReplicaState } from "@flyx/client-core";
import { AttentionCapability, HOST_CHILD_TASK_CAPABILITY, HOST_TURN_QUEUE_CAPABILITY, HOST_TURN_QUEUE_CONTROL_CAPABILITY, INTERACTION_CAPABILITY, TURN_INTERRUPT_TARGET_CAPABILITY, TURN_STEER_CAPABILITY, InteractionListResponseSchema, InteractionRespondApprovalRequestSchema, InteractionResponseSchema, QuestionRespondRequestSchema, type AttentionSummary, type Bootstrap, type Interaction, type InteractionResponse, type ListChildTasksResponse, type ListQueuedTurnsResponse, type SessionEvent, type TimelineItem } from "@flyx/mvp-protocol";
import { canonicalTimelineItem } from "./canonical-timeline.js";
import { WebDraftController } from "./draft-controller.js";
import { getWebHostRuntimes, type WebHostRuntimes } from "./host-runtimes.js";
import { WebSelectionFence, SelectedWebLoader, type WebLoadState, type WebSelection } from "./selection-loader.js";
import { currentWebInterruptTurn, currentWebSteerTurn, normalizeWebSnapshot, timelineUserTurnId, WEB_SESSION_CATALOG_CAPABILITY } from "./session-catalog.js";
import { expandWorkspaceDiff, parseWorkspaceDiff, type WebWorkspaceDiff } from "./workspace-diff.js";
import { loadWebDeviceScopes } from "./device-rights.js";
import { canSendSavedCommand, pendingSessionCommand, pendingSteerCommand } from "./command-review.js";
import { isRecord, projectSnapshot, timelineItemFromEvent, type Snapshot } from "./timeline.js";
import { actionableAttention, matchesAttentionInteraction, matchesAttentionItem, webAttentionClient } from "./web-attention.js";
import { readWebInteraction, verifyWebInteractionReply, type WebInteractionReply } from "./web-interactions.js";
import { isQueueMutation, queueWriteError } from "./web-turn-queue.js";

export type HostStatus = { provider: { provider: Bootstrap["provider"]; transport: string; adapterVersion: string; executable: string; runtimeVersion: string; workspace: string; sandboxRequired: boolean }; git: { branch?: string; dirty: boolean; files: Array<{path:string}> } };
export type Device = { id: string; hostId: string; displayName?: string; platform: string; credentialKind: string; scopes: string[]; createdAt: string; lastSeenAt?: string; revokedAt?: string };
export type DeviceList = { devices: Device[]; currentDeviceId: string };
export type WorkspaceDiff = WebWorkspaceDiff;
type InteractionView = { interactions: Interaction[]; hasMore: boolean; sourceRevision: number; approvalWrite: boolean };
type AttentionFocus = { item: AttentionSummary; transportGeneration: number; status: "opening" | "opened" | "stale" | "failed"; error?: string };
export type ChildTaskFocus = Pick<WebSelection, "hostId" | "sessionId"> & { parentTurnId: string };
export type WebInterruptTarget = WebSelection & { turnId: string };
type TimelineTurnFocus = Pick<WebInterruptTarget, "hostId" | "sessionId" | "turnId">;
type LocalForgetState = { status: "idle" | "removing" | "removed" | "failed"; label?: string; error?: string };
type RemoteRevokeState = { status: "idle" | "sending" | "acknowledged" | "unknown"; error?: string };
function errorMessage(cause: unknown): string { return cause instanceof Error ? cause.message : "操作失败，请检查连接后重试"; }
export async function webInterrupt(client: FlyxClient, controls: CoreControls, shown: WebInterruptTarget, assertCurrent: () => void): Promise<unknown> {
  const catalog = client.getNegotiatedHello()?.capabilities.includes(WEB_SESSION_CATALOG_CAPABILITY) ?? false;
  const targeted = client.supportsCapability(TURN_INTERRUPT_TARGET_CAPABILITY);
  const canonical = client.getProjectionMode() === "canonical";
  assertCurrent();
  if (targeted) {
    if (!catalog || !canonical) throw new ClientError("INTERRUPT_VIEW_REQUIRED", "正在核对当前轮次，请同步后再中止。");
    if (currentWebInterruptTurn(client.replica.getState(), shown.sessionId, shown.transportGeneration) !== shown.turnId) {
      throw new ClientError("INTERRUPT_TARGET_NOT_ACTIVE", "Displayed Turn is no longer active");
    }
  }
  if (catalog && canonical) {
    const result = targeted ? await controls.interrupt(shown.turnId) : await controls.interrupt();
    const { error, errorCode } = controls.getState();
    if (!result && error) throw new ClientError(errorCode ?? "INTERRUPT_FAILED", error);
    return result;
  }
  const commands = await client.listPendingCommands();
  assertCurrent();
  if (commands.some((command) => command.hostId === shown.hostId && command.method === "session.interrupt"
    && (command.state !== "terminal" || command.outcomeUnknown === true)
    && (!isRecord(command.payload) || command.payload.sessionId === undefined || command.payload.sessionId === shown.sessionId))) {
    throw new ClientError("COMMAND_REVIEW_REQUIRED", "请在命令回执核对中查询原中止命令。");
  }
  return client.command("session.interrupt", catalog ? { sessionId: shown.sessionId } : {});
}
export function connectionLabel(state: ClientState): string {
  if (state.error?.code === "DEVICE_REVOKED" || state.error?.code === "REVOKED") return "设备已撤销";
  if (state.pairingRequired) return "未配对";
  if (state.error?.code === "IDENTITY_MISMATCH" || state.error?.code === "HOST_KEY_MISMATCH") return "Host 身份不匹配";
  if (state.connection === "online") return state.sync === "synced" ? "已同步" : "补同步中";
  if (state.connection === "authenticating") return "验证设备中";
  if (state.connection === "reconnecting" || state.connection === "degraded") return "已断开，自动恢复中";
  if (state.connection === "failed") return "连接失败";
  if (state.connection === "closed") return "连接已关闭";
  return "连接中";
}

/** Observer only. The application entry owns bootstrap and the desired Host. */
export function useHost(runtimes: WebHostRuntimes = getWebHostRuntimes()) {
  const [client, setClient] = useState(() => runtimes.getCurrent());
  const [connection, setConnection] = useState<ClientState>(() => client.getState());
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [hostStatus, setHostStatus] = useState<HostStatus | null>(null);
  const [profiles, setProfiles] = useState<HostProfile[]>([]);
  const [pendingCommands, setPendingCommands] = useState<PendingCommand[]>([]);
  const [error, setError] = useState("");
  const [cacheError, setCacheError] = useState("");
  const [replicaState, setReplicaState] = useState<SessionReplicaState | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | undefined>(() => client.replica.getState().sessionId);
  const [deviceScopes, setDeviceScopes] = useState<string[]>([]);
  const [forgetState, setForgetState] = useState<LocalForgetState>({ status: "idle" });
  const [remoteRevokeState, setRemoteRevokeState] = useState<RemoteRevokeState>({ status: "idle" });
  const itemsRef = useRef<TimelineItem[]>([]), sessionIdRef = useRef<string | undefined>(selectedSessionId);
  const lifecycleRef = useRef(0), metadataGenerationRef = useRef<number | undefined>(undefined), replicaGenerationRef = useRef<number | undefined>(undefined);
  const resolvedContentRef = useRef(new Map<string, unknown>());
  const [fence] = useState(() => new WebSelectionFence());
  // Single CoreControls instance per runtime; use-core-controls and the unified interrupt path share it.
  const controls = useMemo(() => new CoreControls(client), [client]);
  const sessionOverview = useMemo(() => new SessionOverview(client), [client]);
  const [observedOverview, setObservedOverview] = useState(() => ({ overview: sessionOverview, state: sessionOverview.getState() }));
  const sessionOverviewState: SessionOverviewState = observedOverview.overview === sessionOverview
    && observedOverview.state.hostId === connection.profile?.hostId
    ? observedOverview.state : { status: "idle", rows: [] };
  const [drafts] = useState(() => new WebDraftController());
  const [draft, setDraft] = useState(() => drafts.getState());
  const [diffLoader] = useState(() => new SelectedWebLoader<WebWorkspaceDiff>(fence));
  const [diffState, setDiffState] = useState<WebLoadState<WebWorkspaceDiff>>({ status: "idle" });
  const [interactionLoader] = useState(() => new SelectedWebLoader<InteractionView>(fence));
  const [interactionState, setInteractionState] = useState<WebLoadState<InteractionView>>({ status: "idle" });
  const [queueLoader] = useState(() => new SelectedWebLoader<ListQueuedTurnsResponse>(fence));
  const [queueState, setQueueState] = useState<WebLoadState<ListQueuedTurnsResponse>>({ status: "idle" });
  const [queueWriting, setQueueWriting] = useState(false);
  const [queueError, setQueueError] = useState("");
  const queueWriteRef = useRef<object | undefined>(undefined);
  const [childTaskLoader] = useState(() => new SelectedWebLoader<ListChildTasksResponse>(fence));
  const [childTaskState, setChildTaskState] = useState<WebLoadState<ListChildTasksResponse>>({ status: "idle" });
  const [childTaskFocus, setChildTaskFocus] = useState<ChildTaskFocus>();
  const childTaskFocusRef = useRef<ChildTaskFocus | undefined>(undefined);
  const childTaskWriteRef = useRef<object | undefined>(undefined);
  const [childTaskWriting, setChildTaskWriting] = useState(false);
  const [childTaskError, setChildTaskError] = useState("");
  const interruptWriteRef = useRef<object | undefined>(undefined);
  const [interruptWriting, setInterruptWriting] = useState(false);
  const [interruptError, setInterruptError] = useState("");
  const [timelineTurnFocus, setTimelineTurnFocus] = useState<TimelineTurnFocus>();
  const olderTimelineReadRef = useRef<object | undefined>(undefined);
  const [olderTimelineLoading, setOlderTimelineLoading] = useState(false);
  const [attentionFocus, setAttentionFocus] = useState<AttentionFocus>();
  const attentionFocusRef = useRef<AttentionFocus | undefined>(undefined);
  const itemLoadersRef = useRef(new Map<string, SelectedWebLoader<unknown>>());
  const [itemLoads, setItemLoads] = useState<Record<string, WebLoadState<unknown>>>({});
  const interactionSignatureRef = useRef(""), interactionRevisionRef = useRef(0);
  const observedTransportRef = useRef<number | undefined>(undefined);
  const rememberAttention = useCallback((focus?: AttentionFocus) => {
    attentionFocusRef.current = focus; setAttentionFocus(focus);
  }, []);

  const resetChildTaskRead = useCallback(() => {
    childTaskLoader.reset(); childTaskWriteRef.current = undefined; setChildTaskWriting(false); setChildTaskError("");
  }, [childTaskLoader]);
  const closeChildTasks = useCallback(() => {
    childTaskFocusRef.current = undefined; setChildTaskFocus(undefined); resetChildTaskRead();
  }, [resetChildTaskRead]);
  const resetInterrupt = useCallback(() => {
    interruptWriteRef.current = undefined; setInterruptWriting(false); setInterruptError("");
  }, []);

  const resetProjection = useCallback(() => {
    fence.invalidate(); itemsRef.current = []; setItems([]); setSnapshot(null); setBootstrap(null); setHostStatus(null);
    resolvedContentRef.current.clear(); itemLoadersRef.current.clear(); setItemLoads({}); diffLoader.reset(); interactionLoader.reset(); interactionSignatureRef.current = "";
    queueLoader.reset(); queueWriteRef.current = undefined; setQueueWriting(false); setQueueError(""); resetChildTaskRead(); resetInterrupt();
    olderTimelineReadRef.current = undefined; setOlderTimelineLoading(false);
  }, [fence, diffLoader, interactionLoader, queueLoader, resetChildTaskRead, resetInterrupt]);
  const rememberSession = useCallback((sessionId: string) => {
    sessionIdRef.current = sessionId; setSelectedSessionId(sessionId);
    const profile = client.getState().profile;
    if (profile) { runtimes.rememberSession(profile.hostId, sessionId); fence.select({hostId:profile.hostId,sessionId,transportGeneration:client.getState().transportGeneration}); }
    const childFocus = childTaskFocusRef.current;
    if (childFocus && (childFocus.sessionId !== sessionId || childFocus.hostId !== profile?.hostId)) closeChildTasks();
  }, [client, runtimes, fence, closeChildTasks]);
  const run = useCallback(async <T,>(operation: () => Promise<T>): Promise<T | undefined> => {
    const runtime = client; setError("");
    try { const result = await operation(); return runtimes.getCurrent() === runtime ? result : undefined; }
    catch (cause) { if (runtimes.getCurrent() === runtime) setError(errorMessage(cause)); return undefined; }
  }, [client, runtimes]);
  const isCurrentHost = useCallback((hostId: string, transportGeneration: number): boolean => {
    const current = client.getState();
    return runtimes.getCurrent() === client && current.connection === "online" && !current.pairingRequired
      && current.profile?.hostId === hostId && current.transportGeneration === transportGeneration;
  }, [client, runtimes]);
  const refreshInteractions = useCallback(async () => {
    const sessionId = sessionIdRef.current, current = client.getState(), hostId = current.profile?.hostId;
    if (!sessionId || !hostId || !isCurrentHost(hostId, current.transportGeneration) || client.getProjectionMode() !== "canonical" || !client.getNegotiatedHello()?.capabilities.includes(INTERACTION_CAPABILITY)) return;
    const focus = attentionFocusRef.current;
    const interactionId = focus?.item.hostId === hostId && focus.item.sessionId === sessionId && focus.transportGeneration === current.transportGeneration ? focus.item.interactionId : undefined;
    return interactionLoader.load(async () => {
      const load = async () => {
        if (interactionId) {
          try { return { interactions: [await readWebInteraction(client, sessionId, interactionId)], hasMore: false }; }
          catch (cause) {
            if (cause instanceof ClientError && cause.code === "INTERACTION_NOT_FOUND") return { interactions: [], hasMore: false };
            throw cause;
          }
        }
        const page = InteractionListResponseSchema.parse(await client.request("interaction.list", { sessionId }));
        // Each card receives a current authenticated DTO, including runtime response availability.
        return { interactions: await Promise.all(page.interactions.map((item) => readWebInteraction(client, sessionId, item.interactionId))), hasMore: page.hasMore };
      };
      const [result, scopes] = await Promise.all([load(), loadWebDeviceScopes((method, payload) => client.request(method, payload), hostId).catch((): string[] => [])]);
      return { ...result, sourceRevision: ++interactionRevisionRef.current, approvalWrite: scopes.includes("approval:write") };
    });
  }, [client, interactionLoader, isCurrentHost]);
  const closeAttention = useCallback(() => {
    rememberAttention();
    interactionLoader.reset();
    void refreshInteractions();
  }, [interactionLoader, refreshInteractions, rememberAttention]);
  const loadQueue = useCallback(() => {
    const sessionId = sessionIdRef.current, state = client.getState(), hostId = state.profile?.hostId;
    if (!sessionId || !hostId || !isCurrentHost(hostId, state.transportGeneration) || !client.supportsCapability(HOST_TURN_QUEUE_CAPABILITY)) return;
    return queueLoader.load(() => controls.sessions.listQueuedTurns({ sessionId }));
  }, [client, controls, isCurrentHost, queueLoader]);
  const loadChildTasks = useCallback((replacePendingRead = false) => {
    const focus = childTaskFocusRef.current, state = client.getState();
    if (!focus || focus.sessionId !== sessionIdRef.current || !isCurrentHost(focus.hostId, state.transportGeneration)
      || state.sync !== "synced" || !client.supportsCapability(HOST_CHILD_TASK_CAPABILITY)
      || !replacePendingRead && childTaskLoader.getState().status === "loading") return;
    return childTaskLoader.load(() => controls.sessions.listChildTasks({ sessionId: focus.sessionId, parentTurnId: focus.parentTurnId }));
  }, [childTaskLoader, client, controls, isCurrentHost]);
  const showChildTasks = useCallback((sessionId: string, parentTurnId: string) => {
    const { profile, transportGeneration, sync } = client.getState(), replica = client.replica.getState();
    if (!profile || !isCurrentHost(profile.hostId, transportGeneration) || sync !== "synced"
      || !client.supportsCapability(HOST_CHILD_TASK_CAPABILITY) || sessionIdRef.current !== sessionId
      || replica.sessionId !== sessionId || replica.transportGeneration !== transportGeneration || replica.stale || !replica.interactionsAuthoritative) return;
    const active = isRecord(replica.snapshot) && isRecord(replica.snapshot.activeTurn) ? replica.snapshot.activeTurn : undefined;
    if ((active?.sessionId !== sessionId || active.id !== parentTurnId)
      && !itemsRef.current.some((item) => item.sessionId === sessionId && timelineUserTurnId(item) === parentTurnId)) return;
    const previous = childTaskFocusRef.current;
    if (previous?.sessionId !== sessionId || previous.parentTurnId !== parentTurnId || previous.hostId !== profile.hostId) {
      const next = { hostId: profile.hostId, sessionId, parentTurnId };
      childTaskFocusRef.current = next; setChildTaskFocus(next); resetChildTaskRead();
    }
    void loadChildTasks();
  }, [client, isCurrentHost, loadChildTasks, resetChildTaskRead]);

  useEffect(() => drafts.observe(setDraft), [drafts]);
  useEffect(() => diffLoader.observe(setDiffState), [diffLoader]);
  useEffect(() => interactionLoader.observe(setInteractionState), [interactionLoader]);
  useEffect(() => queueLoader.observe(setQueueState), [queueLoader]);
  useEffect(() => childTaskLoader.observe(setChildTaskState), [childTaskLoader]);
  useEffect(() => {
    const syncVisibility = () => sessionOverview.setVisible(document.visibilityState === "visible");
    syncVisibility();
    const stop = sessionOverview.observe((state) => setObservedOverview({ overview: sessionOverview, state }));
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      stop();
    };
  }, [sessionOverview]);
  useEffect(() => runtimes.observeError(setError), [runtimes]);
  useEffect(() => runtimes.observe((runtime) => {
    setClient(runtime); setConnection(runtime.getState()); setReplicaState(null); setDeviceScopes([]); setPendingCommands([]); setCacheError(""); setRemoteRevokeState({status:"idle"});
    metadataGenerationRef.current = undefined; replicaGenerationRef.current = undefined; observedTransportRef.current = undefined; resetProjection(); rememberAttention(); closeChildTasks(); setTimelineTurnFocus(undefined);
    const hostId = runtime.getState().profile?.hostId;
    const sessionId = runtime.replica.getState().sessionId ?? (hostId ? runtimes.sessionFor(hostId) : undefined);
    sessionIdRef.current = sessionId; setSelectedSessionId(sessionId);
  }), [runtimes, resetProjection, rememberAttention, closeChildTasks]);
  useEffect(() => {
    const profile = connection.profile;
    if (!profile || !selectedSessionId) { fence.select(undefined); void drafts.select(undefined); return; }
    fence.select({hostId:profile.hostId,sessionId:selectedSessionId,transportGeneration:connection.transportGeneration});
    void drafts.select({hostId:profile.hostId,sessionId:selectedSessionId},client);
  }, [drafts, fence, client, connection.profile?.hostId, selectedSessionId]);

  useEffect(() => {
    const lifecycle = ++lifecycleRef.current;
    const active = () => lifecycleRef.current === lifecycle && runtimes.getCurrent() === client;
    const offState = client.onState((state) => {
      if (!active()) return;
      setConnection(state);
      if (observedTransportRef.current !== state.transportGeneration || state.pairingRequired) {
        observedTransportRef.current = state.transportGeneration;
        setDeviceScopes([]); rememberAttention(); interactionLoader.reset(); interactionSignatureRef.current = "";
        queueLoader.reset(); queueWriteRef.current = undefined; setQueueWriting(false); setQueueError(""); resetChildTaskRead(); resetInterrupt();
        olderTimelineReadRef.current = undefined; setOlderTimelineLoading(false);
      }
      if (state.profile && sessionIdRef.current) fence.select({hostId:state.profile.hostId,sessionId:sessionIdRef.current,transportGeneration:state.transportGeneration});
      if (state.pairingRequired) { resetProjection(); closeChildTasks(); }
      if (state.error) setError(state.error.message);
      if (state.connection !== "online" || state.sync !== "synced") return;
      setError("");
      if (metadataGenerationRef.current === state.transportGeneration) return;
      metadataGenerationRef.current = state.transportGeneration;
      const generation = state.transportGeneration;
      void Promise.allSettled([client.request<Bootstrap>("host.bootstrap", {}),client.request<HostStatus>("host.getStatus", {}),client.listProfiles(),loadWebDeviceScopes((method, payload) => client.request(method, payload), state.profile?.hostId ?? "")]).then(([boot,status,saved,scopes]) => {
        if (!active() || client.getState().transportGeneration !== generation) return;
        if (boot.status === "fulfilled") setBootstrap(boot.value);
        if (status.status === "fulfilled") setHostStatus(status.value);
        if (saved.status === "fulfilled") setProfiles(saved.value);
        if (scopes.status === "fulfilled") setDeviceScopes(scopes.value);
      });
    });
    const offSnapshot = client.onSnapshot((value) => {
      if (!active() || client.getProjectionMode() !== "legacy") return;
      let next:Snapshot; try {next=normalizeWebSnapshot(value);} catch (cause) {setError(errorMessage(cause));return;}
      if (sessionIdRef.current && sessionIdRef.current !== next.session.id) resetProjection();
      rememberSession(next.session.id); setSnapshot(next);
    });
    const offReplica = client.onReplica((state) => {
      if (!active()) return;
      if (state.mode === "legacy") { if (replicaGenerationRef.current !== undefined) { resetProjection(); replicaGenerationRef.current = undefined; } return; }
      if (client.getProjectionMode() !== "canonical" && !(state.stale && state.epoch)) return;
      if (replicaGenerationRef.current !== state.replicaGeneration) { fence.invalidate(); resolvedContentRef.current.clear(); itemLoadersRef.current.clear(); setItemLoads({}); replicaGenerationRef.current = state.replicaGeneration; interactionSignatureRef.current = ""; resetChildTaskRead(); }
      setReplicaState(state);
      if (state.sessionId) { if (sessionIdRef.current && sessionIdRef.current !== state.sessionId) resetProjection(); rememberSession(state.sessionId); }
      const nextItems = state.items.map((item) => canonicalTimelineItem(item,resolvedContentRef.current.get(`${state.replicaGeneration}:${item.itemId}:${item.revision}`)));
      itemsRef.current = nextItems; setItems(nextItems);
      if (isRecord(state.snapshot) && isRecord(state.snapshot.session)) {
        try { const normalized = normalizeWebSnapshot(state.snapshot); setSnapshot({...normalized,pendingApprovals:state.interactionsAuthoritative ? (state.interactions?.items ?? []) as Snapshot["pendingApprovals"] : []}); } catch (cause) { setSnapshot(null);setError(errorMessage(cause)); }
      }
      if (!state.stale && state.interactionsAuthoritative) {
        const entries = (state.interactions?.items ?? []).filter(isRecord).map((item) => [item.interactionId ?? item.approvalId,item.version,item.status,item.deliveryState,item.responseAvailable]);
        const facts = isRecord(state.snapshot) ? state.snapshot : {};
        const turn = isRecord(facts.activeTurn) ? facts.activeTurn : {};
        const interactionItems = state.items.filter((item) => item.kind === "question" || item.kind === "approval" || typeof item.metadata?.interactionId === "string").map((item) => [item.itemId,item.revision,item.status]);
        const signature = JSON.stringify([state.sessionId,state.transportGeneration,state.replicaGeneration,entries,interactionItems,turn.id,turn.status,turn.generation]);
        if (signature !== interactionSignatureRef.current) { interactionSignatureRef.current = signature; void refreshInteractions(); void loadQueue(); }
      }
    });
    const offEvent = client.onEvent((event: SessionEvent) => {
      if (!active() || client.getProjectionMode() !== "legacy" || sessionIdRef.current && event.sessionId !== sessionIdRef.current) return;
      const explicitId = isRecord(event.payload) && typeof event.payload.itemId === "string" ? event.payload.itemId : `event-${event.id}`;
      const existing = itemsRef.current.find((item) => item.itemId === explicitId), projected = timelineItemFromEvent(event,existing);
      if (projected) { const next = existing ? itemsRef.current.map((item) => item.itemId === projected.itemId ? projected : item) : [...itemsRef.current,projected]; itemsRef.current = next; setItems(next); }
      setSnapshot((current) => projectSnapshot(current,event,itemsRef.current));
    });
    const offReset = client.onReset(() => { if (active()) resetProjection(); });
    const offOutbox = client.onOutbox((commands) => { if (active()) setPendingCommands(commands); });
    const offCache = client.onCacheError((cause) => { if (active()) setCacheError(cause?.message ?? ""); });
    void client.listProfiles().then((saved) => { if (active()) setProfiles(saved); }).catch((cause:unknown) => { if (active()) setCacheError(errorMessage(cause)); });
    void client.listPendingCommands().then((commands) => { if (active()) setPendingCommands(commands); }).catch((cause:unknown) => { if (active()) setCacheError(errorMessage(cause)); });
    return () => { lifecycleRef.current++; offState(); offSnapshot(); offReplica(); offEvent(); offReset(); offOutbox(); offCache(); };
  }, [client,runtimes,fence,resetProjection,rememberSession,refreshInteractions,rememberAttention,interactionLoader,loadQueue,queueLoader,resetChildTaskRead,closeChildTasks,resetInterrupt]);

  const pair = useCallback(async (input:string,deviceName:string) => { try { await runtimes.pair(input.trim(),deviceName.trim() || "Flyx 浏览器"); return true; } catch { return false; } }, [runtimes]);
  const selectHost = useCallback(async (hostId:string) => { rememberAttention(); setTimelineTurnFocus(undefined); resetProjection(); try { await runtimes.setDesired(hostId); } catch (cause) { setError(errorMessage(cause)); } }, [rememberAttention,resetProjection,runtimes]);
  const selectSessionView = useCallback(async (sessionId: string) => {
    if (!client.getNegotiatedHello()?.capabilities.includes(WEB_SESSION_CATALOG_CAPABILITY)) throw new Error("SESSION_CATALOG_UNAVAILABLE");
    resetProjection(); rememberSession(sessionId); await client.selectSession(sessionId);
  }, [client, resetProjection, rememberSession]);
  const selectSession = useCallback((sessionId: string, originalTurnId?: string) => run(async () => {
    if (runtimes.getCurrent() !== client) return;
    rememberAttention();
    const hostId = client.getState().profile?.hostId;
    setTimelineTurnFocus(hostId && originalTurnId ? { hostId, sessionId, turnId: originalTurnId } : undefined);
    const opening = selectSessionView(sessionId);
    const selection = client.replica.currentFence();
    try {
      await opening;
    } catch (cause) {
      if (!selection || client.replica.isCurrent(selection)) throw cause;
    }
  }), [client, rememberAttention, run, runtimes, selectSessionView]);
  const focusTimelineTurn = useCallback((sessionId: string, turnId: string) => {
    const hostId = client.getState().profile?.hostId;
    if (hostId && runtimes.getCurrent() === client && sessionIdRef.current === sessionId) setTimelineTurnFocus({ hostId, sessionId, turnId });
  }, [client, runtimes]);
  const openAttention = useCallback(async (item: AttentionSummary, after: number) => {
    const transportGeneration = client.getState().transportGeneration;
    if (!isCurrentHost(item.hostId, transportGeneration) || !actionableAttention(item)
      || item.interactionId && !client.supportsCapability(INTERACTION_CAPABILITY)) return;
    setTimelineTurnFocus(undefined);
    const focus: AttentionFocus = { item, transportGeneration, status: "opening" };
    rememberAttention(focus);
    const current = () => attentionFocusRef.current === focus && isCurrentHost(item.hostId, transportGeneration) && sessionIdRef.current === item.sessionId;
    try {
      await selectSessionView(item.sessionId);
      if (!current()) return;
      let actionable = true;
      if (item.interactionId) {
        await refreshInteractions();
      } else {
        const latest = await webAttentionClient(client, item.hostId).list({ after, limit: 50, includeAcknowledged: true });
        actionable = latest.items.some((candidate) => matchesAttentionItem(item, candidate) && actionableAttention(candidate));
      }
      if (current()) rememberAttention({ ...focus, status: actionable ? "opened" : "stale" });
    } catch (cause) {
      if (current()) rememberAttention({ ...focus, status: "failed", error: errorMessage(cause) });
    }
  }, [client, isCurrentHost, rememberAttention, selectSessionView, refreshInteractions]);
  const sendPrompt = useCallback(() => run(() => drafts.submit(client.getNegotiatedHello()?.capabilities.includes(WEB_SESSION_CATALOG_CAPABILITY) ?? false)), [run,drafts,client]);
  const steerPrompt = useCallback(async (turnId: string) => {
    const selection = fence.capture(), replica = client.replica.currentFence(), target = selection.selection;
    if (!target || !replica) return;
    const { hostId, sessionId, transportGeneration } = target;
    const selected = () => runtimes.getCurrent() === client && fence.current(selection) && client.replica.isCurrent(replica)
      && sessionIdRef.current === sessionId;
    const assertCurrent = () => {
      if (!selected() || !isCurrentHost(hostId, transportGeneration) || client.getState().sync !== "synced"
        || !client.supportsCapability(TURN_STEER_CAPABILITY) || currentWebSteerTurn(client.replica.getState(), sessionId, transportGeneration) !== turnId) {
        throw new ClientError("STEER_SELECTION_CHANGED", "原轮次已变化，追加未发送。");
      }
    };
    if (!selected()) return;
    setError("");
    try {
      assertCurrent();
      const draftKey = drafts.getState().key;
      if (draftKey?.hostId !== hostId || draftKey.sessionId !== sessionId) throw new Error("当前会话草稿尚未就绪。");
      return await drafts.submitSteer(turnId, {
        assertCurrent,
        authorize: async () => {
          assertCurrent();
          const [scopes, commands] = await Promise.all([
            loadWebDeviceScopes((method, payload) => client.request(method, payload), hostId),
            client.listPendingCommands(),
          ]);
          assertCurrent();
          setDeviceScopes(scopes);
          if (!scopes.includes("session:write")) throw new Error("当前设备没有发送执行指令的权限。");
          if (pendingSteerCommand(commands, hostId, sessionId, turnId)) throw new Error("请先查询该轮的原追加回执。");
        },
      });
    } catch (cause) {
      if (selected()) {
        const code = cause instanceof ClientError ? cause.code : undefined;
        setError(code === "STEER_TARGET_NOT_ACTIVE" ? "原轮次已结束，追加未发送。"
          : code === "TURN_STEER_UNAVAILABLE" ? "原轮次当前无法接收追加指令。"
          : code === "OUTCOME_UNKNOWN" ? "追加结果未知，请查询原回执。" : errorMessage(cause));
      }
    }
  }, [client, drafts, fence, isCurrentHost, runtimes]);
  const withQueueWrite = useCallback(async <T,>(operation: (target: WebSelection, current: () => boolean, authorize: () => Promise<void>) => Promise<T>, shown?: WebSelection) => {
    const selection = fence.capture(), replica = client.replica.currentFence(), target = selection.selection;
    if (!target || !replica || !client.supportsCapability(HOST_TURN_QUEUE_CAPABILITY)) return;
    const { hostId, sessionId, transportGeneration } = target;
    if (shown && (shown.hostId !== hostId || shown.sessionId !== sessionId || shown.transportGeneration !== transportGeneration)) return;
    const current = () => fence.current(selection) && client.replica.isCurrent(replica) && sessionIdRef.current === sessionId
      && isCurrentHost(hostId, transportGeneration) && client.getState().sync === "synced" && client.replica.getState().interactionsAuthoritative;
    if (!current() || replica.sessionId !== sessionId || queueWriteRef.current) return;
    const write = {};
    queueWriteRef.current = write; setQueueWriting(true); setQueueError("");
    const authorize = async () => {
      if (!current()) throw new Error("QUEUE_SELECTION_CHANGED");
      const scopes = await loadWebDeviceScopes((method, payload) => client.request(method, payload), hostId);
      if (!current()) throw new Error("QUEUE_SELECTION_CHANGED");
      if (!scopes.includes("session:write")) throw new Error("SESSION_WRITE_REQUIRED");
    };
    try {
      const result = await operation(target, current, authorize);
      if (current()) return result;
    } catch (cause) {
      if (current()) setQueueError(queueWriteError(cause));
    } finally {
      if (queueWriteRef.current === write) { queueWriteRef.current = undefined; setQueueWriting(false); }
      if (current()) void loadQueue();
    }
  }, [client, fence, isCurrentHost, loadQueue]);
  const enqueuePrompt = useCallback(() => withQueueWrite((_target, isCurrent, authorize) => drafts.submit(true, { isCurrent, authorize })), [drafts, withQueueWrite]);
  const cancelQueueItem = useCallback((shown: WebSelection, queueId: string) => withQueueWrite(async (target, current, authorize) => {
    const [, commands] = await Promise.all([authorize(), client.listPendingCommands()]);
    if (!current()) throw new Error("QUEUE_SELECTION_CHANGED");
    if (pendingSessionCommand(commands, "session.cancelQueuedTurn", { ...target, queueId })) throw new Error("COMMAND_REVIEW_REQUIRED");
    return controls.sessions.cancelQueuedTurn({ sessionId: target.sessionId, queueId });
  }, shown), [client, controls, withQueueWrite]);
  const resumeQueue = useCallback((shown: WebSelection, expectedPauseVersion?: string) => withQueueWrite(async (target, current, authorize) => {
    const [, commands] = await Promise.all([authorize(), client.listPendingCommands()]);
    if (!current()) throw new Error("QUEUE_SELECTION_CHANGED");
    if (pendingSessionCommand(commands, "session.resumeQueuedTurns", target)) throw new Error("COMMAND_REVIEW_REQUIRED");
    if (client.supportsCapability(HOST_TURN_QUEUE_CONTROL_CAPABILITY) && expectedPauseVersion === undefined) throw new Error("QUEUE_PAUSE_VERSION_REQUIRED");
    return controls.sessions.resumeQueuedTurns({ sessionId: target.sessionId, ...(expectedPauseVersion !== undefined ? { expectedPauseVersion } : {}) });
  }, shown), [client, controls, withQueueWrite]);
  const editQueueItem = useCallback((shown: WebSelection, queueId: string, expectedItemRevision: number, prompt: string) => withQueueWrite(async (target, current, authorize) => {
    const [, commands] = await Promise.all([authorize(), client.listPendingCommands()]);
    if (!current()) throw new Error("QUEUE_SELECTION_CHANGED");
    if (pendingSessionCommand(commands, "session.editQueuedTurn", { ...target, queueId })) throw new Error("COMMAND_REVIEW_REQUIRED");
    return controls.sessions.editQueuedTurn({ sessionId: target.sessionId, queueId, expectedItemRevision, prompt });
  }, shown), [client, controls, withQueueWrite]);
  const moveQueueItem = useCallback((shown: WebSelection, queueId: string, beforeQueueId: string | null, expectedQueueVersion: string) => withQueueWrite(async (target, current, authorize) => {
    const [, commands] = await Promise.all([authorize(), client.listPendingCommands()]);
    if (!current()) throw new Error("QUEUE_SELECTION_CHANGED");
    if (pendingSessionCommand(commands, "session.moveQueuedTurn", target)) throw new Error("COMMAND_REVIEW_REQUIRED");
    return controls.sessions.moveQueuedTurn({ sessionId: target.sessionId, queueId, beforeQueueId, expectedQueueVersion });
  }, shown), [client, controls, withQueueWrite]);
  const createChildTask = useCallback(async (focus: ChildTaskFocus, prompt: string, workspaceId?: string) => {
    const selection = fence.capture(), replica = client.replica.currentFence(), transportGeneration = client.getState().transportGeneration;
    const current = () => childTaskFocusRef.current === focus && sessionIdRef.current === focus.sessionId
      && fence.current(selection) && Boolean(replica && replica.sessionId === focus.sessionId && client.replica.isCurrent(replica))
      && isCurrentHost(focus.hostId, transportGeneration) && client.getState().sync === "synced" && client.replica.getState().interactionsAuthoritative;
    if (!current() || childTaskWriteRef.current || !client.supportsCapability(HOST_CHILD_TASK_CAPABILITY)) return;
    const write = {};
    childTaskWriteRef.current = write; setChildTaskWriting(true); setChildTaskError("");
    try {
      const [scopes, commands] = await Promise.all([
        loadWebDeviceScopes((method, payload) => client.request(method, payload), focus.hostId), client.listPendingCommands(),
      ]);
      if (!current()) return;
      if (!scopes.includes("session:write")) throw new Error("当前设备没有创建子任务的权限。");
      if (pendingSessionCommand(commands, "session.createChildTask", focus)) throw new Error("请先在命令回执核对中查询原子任务命令。");
      const result = await controls.sessions.createChildTask({ sessionId: focus.sessionId, parentTurnId: focus.parentTurnId, prompt,
        ...(workspaceId ? { workspaceId } : {}) });
      if (current()) return result;
    } catch (cause) {
      if (current()) setChildTaskError(cause instanceof ClientError && cause.code === "OUTCOME_UNKNOWN"
        ? "子任务创建结果未知，请在命令回执核对中查询原回执。" : errorMessage(cause));
    } finally {
      if (childTaskWriteRef.current === write) { childTaskWriteRef.current = undefined; setChildTaskWriting(false); }
      if (current()) void loadChildTasks(true);
    }
  }, [client, controls, fence, isCurrentHost, loadChildTasks]);
  const verifyReplyForSelection = useCallback(async (request: WebInteractionReply, originalCommandId?: string) => {
    const selection = fence.capture(), replica = client.replica.currentFence(), view = interactionLoader.getState(), focus = attentionFocusRef.current;
    const shown = view.status === "ready" ? view.value?.interactions.find((item) => item.interactionId === request.interactionId) : undefined;
    if (!selection.selection || !replica || !shown || !view.value?.approvalWrite) throw new Error("INTERACTION_SELECTION_CHANGED");
    const { hostId, transportGeneration } = selection.selection;
    const current = () => {
      if (!fence.current(selection) || !client.replica.isCurrent(replica) || sessionIdRef.current !== request.sessionId
        || !isCurrentHost(hostId, transportGeneration) || client.getState().sync !== "synced" || focus !== attentionFocusRef.current) return false;
      if (focus?.item.interactionId && (focus.status !== "opened" || !actionableAttention(focus.item) || !matchesAttentionInteraction(focus.item, shown))) return false;
      const state = client.replica.getState();
      const activeTurn = isRecord(state.snapshot) && isRecord(state.snapshot.activeTurn) ? state.snapshot.activeTurn.id : undefined;
      return state.sessionId === shown.sessionId && !state.stale && state.interactionsAuthoritative && activeTurn === shown.turnId;
    };
    const response = await verifyWebInteractionReply(client, hostId, shown, request, current, originalCommandId);
    return { ...response, current };
  }, [client, fence, isCurrentHost, interactionLoader]);
  const queryCommandReceipt = useCallback((commandId:string) => run(async () => {
    const sessionId = sessionIdRef.current, generation = client.getState().transportGeneration;
    const command = await client.queryCommandReceipt(commandId);
    const current = runtimes.getCurrent() === client && sessionIdRef.current === sessionId && client.getState().transportGeneration === generation;
    if (current && /^(?:session\.(?:recovery\.|createNew|rename|archive|unarchive|closeRuntime)|checkpoint\.|worktree\.)/.test(command.method)) await client.retrySynchronization();
    if (current && (command.method === "interaction.respondApproval" || command.method === "question.respond")) void refreshInteractions();
    if (current && isRecord(command.payload) && command.payload.sessionId === sessionId) {
      if (isQueueMutation(command.method)) void loadQueue();
      if (command.method === "session.createChildTask" && childTaskFocusRef.current?.parentTurnId === command.payload.parentTurnId) void loadChildTasks(true);
      if (command.method === "session.interrupt") await client.retrySynchronization();
    }
    return command;
  }), [client,run,runtimes,refreshInteractions,loadQueue,loadChildTasks]);
  const sendSavedCommand = useCallback((commandId:string) => run(async () => {
    const selection = fence.capture();
    const command = await client.store.getCommand(commandId);
    if (!command || command.hostId !== client.getState().profile?.hostId || !canSendSavedCommand(command)) throw new Error("SAVED_COMMAND_NOT_DISPATCHABLE");
    if (command.method === "interaction.respondApproval" || command.method === "question.respond") {
      const request = command.method === "interaction.respondApproval" ? InteractionRespondApprovalRequestSchema.parse(command.payload) : QuestionRespondRequestSchema.parse(command.payload);
      const verified = await verifyReplyForSelection(request, commandId);
      if (!verified.current() || verified.method !== command.method) throw new Error("INTERACTION_SELECTION_CHANGED");
    }
    if (command.method === "session.interrupt") {
      const payload = isRecord(command.payload) ? command.payload : {}, target = selection.selection;
      if (!target || !fence.current(selection) || !isCurrentHost(command.hostId, target.transportGeneration)
        || payload.sessionId !== undefined && payload.sessionId !== target.sessionId) throw new Error("请在原会话中查询中止命令。");
      const targeted = client.supportsCapability(TURN_INTERRUPT_TARGET_CAPABILITY);
      if (targeted !== (typeof payload.turnId === "string") || targeted && (payload.sessionId !== target.sessionId
        || currentWebInterruptTurn(client.replica.getState(), target.sessionId, target.transportGeneration) !== payload.turnId)) {
        throw new Error("原中止目标当前不可用，请查询原回执。");
      }
      return client.retryCommand(commandId);
    }
    if (isQueueMutation(command.method) || command.method === "session.createChildTask") {
      const payload = command.payload, target = selection.selection;
      if (!isRecord(payload) || !target || payload.sessionId !== target.sessionId || target.hostId !== command.hostId
        || !fence.current(selection) || !isCurrentHost(command.hostId, target.transportGeneration)) throw new Error("请在原会话中发送这条已保存命令。");
      if (isQueueMutation(command.method)) {
        if (!client.supportsCapability(HOST_TURN_QUEUE_CAPABILITY)) throw new Error("TURN_QUEUE_UNAVAILABLE");
        if ((command.method === "session.editQueuedTurn" || command.method === "session.moveQueuedTurn" || Object.hasOwn(payload, "expectedPauseVersion"))
          && !client.supportsCapability(HOST_TURN_QUEUE_CONTROL_CAPABILITY)) throw new Error("TURN_QUEUE_CONTROLS_UNAVAILABLE");
        return withQueueWrite(async (_target, current, authorize) => {
          await authorize();
          if (!current()) return;
          return client.retryCommand(commandId);
        }, target);
      }
      if (!client.supportsCapability(HOST_CHILD_TASK_CAPABILITY)) throw new Error("CHILD_TASK_UNAVAILABLE");
      try { return await client.retryCommand(commandId); }
      finally {
        if (fence.current(selection) && childTaskFocusRef.current?.parentTurnId === payload.parentTurnId) void loadChildTasks(true);
      }
    }
    return client.retryCommand(commandId);
  }), [client,fence,isCurrentHost,loadChildTasks,run,verifyReplyForSelection,withQueueWrite]);
  const forgetLocalHost = useCallback(async () => {
    const profile = client.getState().profile;
    if (!profile) return;
    setForgetState({status:"removing",label:profile.label});
    try {
      await drafts.forgetHost(profile.hostId,() => runtimes.forgetLocalHost(profile.hostId));
      setForgetState({status:"removed",label:profile.label});
      const current = runtimes.getCurrent();
      void current.listProfiles().then((saved) => { if (runtimes.getCurrent() === current) setProfiles(saved); }).catch((cause:unknown) => { if (runtimes.getCurrent() === current) setCacheError(errorMessage(cause)); });
    }
    catch (cause) { setForgetState({status:"failed",label:profile.label,error:errorMessage(cause)}); }
  }, [client,runtimes,drafts]);
  const revokeRemoteSelf = useCallback(async () => {
    const runtime = client; setRemoteRevokeState({status:"sending"});
    try { const response = await client.revokeRemoteDevice(); if (!isRecord(response) || response.ok !== true) throw new Error("REVOKE_ACK_UNCONFIRMED"); if (runtimes.getCurrent() === runtime) setRemoteRevokeState({status:"acknowledged"}); }
    catch (cause) { if (runtimes.getCurrent() === runtime) setRemoteRevokeState({status:"unknown",error:errorMessage(cause)}); }
  }, [client,runtimes]);
  const loadItemContent = useCallback(async (itemId:string) => {
    const state = client.replica.getState(), item = state.items.find((entry) => entry.itemId === itemId);
    if (!item) return;
    const key = `${state.replicaGeneration}:${itemId}:${item.revision}`;
    let loader = itemLoadersRef.current.get(key);
    if (!loader) { loader = new SelectedWebLoader(fence); itemLoadersRef.current.set(key,loader); loader.observe((value) => setItemLoads((current) => ({...current,[key]:value}))); }
    const content = await loader.load(() => client.resolveItemContent(itemId));
    if (content === undefined || client.replica.getState().replicaGeneration !== state.replicaGeneration || client.replica.getState().items.find((entry) => entry.itemId === itemId)?.revision !== item.revision) return;
    resolvedContentRef.current.set(key,content);
    const next = itemsRef.current.map((entry) => entry.itemId === itemId && entry.revision === item.revision ? canonicalTimelineItem(item,content) : entry);
    itemsRef.current = next; setItems(next);
  }, [client,fence]);
  const loadOlderTimeline = useCallback(async () => {
    const selection = fence.capture(), target = selection.selection;
    if (!target || olderTimelineReadRef.current || !isCurrentHost(target.hostId, target.transportGeneration)
      || !client.replica.getState().loadedWindow.hasOlder) return;
    const read = {};
    olderTimelineReadRef.current = read; setOlderTimelineLoading(true); setError("");
    try { await client.loadOlderTimeline(); }
    catch (cause) { if (fence.current(selection)) setError(errorMessage(cause)); }
    finally {
      if (olderTimelineReadRef.current === read) { olderTimelineReadRef.current = undefined; setOlderTimelineLoading(false); }
    }
  }, [client, fence, isCurrentHost]);
  const loadDiff = useCallback(() => diffLoader.load(async () => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) throw new Error("SESSION_SELECTION_REQUIRED");
    return parseWorkspaceDiff(await client.request("session.getDiff",{sessionId}));
  }), [client,diffLoader]);
  const loadDiffReference = useCallback(() => diffLoader.load(async () => {
    const value = diffLoader.getState().value, sessionId = sessionIdRef.current;
    if (!value || !sessionId) throw new Error("DIFF_REFERENCE_UNAVAILABLE");
    return expandWorkspaceDiff(value,async (reference) => new TextDecoder("utf-8",{fatal:true}).decode(await client.readContent(reference,sessionId)));
  }), [client,diffLoader]);
  const interrupt = useCallback(async (shown: WebInterruptTarget) => {
    const selection = fence.capture(), target = selection.selection;
    const selected = () => runtimes.getCurrent() === client && fence.current(selection) && sessionIdRef.current === shown.sessionId
      && client.getState().transportGeneration === shown.transportGeneration;
    if (!target || target.hostId !== shown.hostId || target.sessionId !== shown.sessionId || target.transportGeneration !== shown.transportGeneration
      || !selected() || interruptWriteRef.current) return;
    const assertCurrent = () => {
      if (!selected() || !isCurrentHost(shown.hostId, shown.transportGeneration) || client.getState().sync !== "synced") {
        throw new ClientError("INTERRUPT_SELECTION_CHANGED", "原会话正在同步，请核对后再中止。");
      }
    };
    const write = {};
    interruptWriteRef.current = write; setInterruptWriting(true); setInterruptError("");
    try {
      await webInterrupt(client, controls, shown, assertCurrent);
    } catch (cause) {
      if (!selected()) return;
      const code = cause instanceof ClientError ? cause.code : undefined;
      if (code === "INTERRUPT_TARGET_NOT_ACTIVE" || code === "SESSION_REVISION_CONFLICT") {
        setInterruptError(code === "INTERRUPT_TARGET_NOT_ACTIVE" ? "原轮次已结束，中止未发送。" : "会话已变化，请核对当前轮次后再中止。");
        void client.retrySynchronization().catch(() => { /* Connection state reports failed synchronization. */ });
      } else if (code === "OUTCOME_UNKNOWN" || code === "COMMAND_REVIEW_REQUIRED") {
        setInterruptError("请在命令回执核对中查询原中止命令。");
      } else {
        setInterruptError(errorMessage(cause));
      }
    } finally {
      if (interruptWriteRef.current === write) { interruptWriteRef.current = undefined; setInterruptWriting(false); }
    }
  }, [client, controls, fence, isCurrentHost, runtimes]);
  const respondInteraction = useCallback(async (request: WebInteractionReply): Promise<InteractionResponse> => {
    if (request.sessionId !== sessionIdRef.current) throw new Error("INTERACTION_SELECTION_CHANGED");
    const selection = fence.capture();
    try {
      const verified = await verifyReplyForSelection(request);
      if (!verified.current()) throw new Error("INTERACTION_SELECTION_CHANGED");
      const response = InteractionResponseSchema.parse(await client.command(verified.method, verified.payload));
      if (response.interactionId !== request.interactionId) throw new Error("INTERACTION_RESPONSE_MISMATCH");
      return response;
    } finally {
      if (runtimes.getCurrent() === client && fence.current(selection) && request.sessionId === sessionIdRef.current) void refreshInteractions();
    }
  }, [client,fence,refreshInteractions,runtimes,verifyReplyForSelection]);

  const typedInteractionsAvailable = client.getProjectionMode() === "canonical" && client.supportsCapability(INTERACTION_CAPABILITY);
  const canonical = client.getProjectionMode() === "canonical";
  const attentionAvailable = canonical && client.supportsCapability(AttentionCapability) && client.supportsCapability(WEB_SESSION_CATALOG_CAPABILITY);
  const queueAvailable = canonical && client.supportsCapability(HOST_TURN_QUEUE_CAPABILITY);
  const queueControlsAvailable = queueAvailable && client.supportsCapability(HOST_TURN_QUEUE_CONTROL_CAPABILITY);
  const childTasksAvailable = canonical && client.supportsCapability(HOST_CHILD_TASK_CAPABILITY);
  const targetedInterruptAvailable = client.supportsCapability(TURN_INTERRUPT_TARGET_CAPABILITY);
  const selectedChildTaskFocus = childTasksAvailable && childTaskFocus?.hostId === connection.profile?.hostId && childTaskFocus?.sessionId === selectedSessionId ? childTaskFocus : undefined;
  const selectedTimelineTurnFocus = timelineTurnFocus?.hostId === connection.profile?.hostId && timelineTurnFocus?.sessionId === selectedSessionId ? timelineTurnFocus : undefined;
  const online = connection.connection === "online";
  const ready = online && connection.sync === "synced" && Boolean(selectedSessionId) && (client.getProjectionMode() === "legacy" || replicaState?.interactionsAuthoritative === true && !replicaState.stale);
  const steerTurnId = selectedSessionId && client.supportsCapability(TURN_STEER_CAPABILITY)
    ? currentWebSteerTurn(replicaState, selectedSessionId, connection.transportGeneration) : undefined;
  return { client,controls,connection,bootstrap,snapshot,items,hostStatus,profiles,pendingCommands,error,cacheError,replicaState,selectedSessionId,sessionOverview,sessionOverviewState,deviceScopes,draft,drafts,
    status:connectionLabel(connection),online,ready,readOnly:!ready,typedInteractionsAvailable,
    pair,selectHost,selectSession,sendPrompt,steerTurnId,steerPrompt,queryCommandReceipt,sendSavedCommand,forgetLocalHost,forgetState,revokeRemoteSelf,remoteRevokeState,
    interrupt,targetedInterruptAvailable,interruptWriting,interruptError,
    loadItemContent,itemLoads,diffState,loadDiff,loadDiffReference,interactionState,refreshInteractions,
    timelineTurnFocus: selectedTimelineTurnFocus, focusTimelineTurn, olderTimelineLoading, loadOlderTimeline,
    attentionAvailable, attentionFocus, openAttention, closeAttention, isCurrentHost,
    queueAvailable, queueControlsAvailable, queueState, queueWriting, queueError, loadQueue, enqueuePrompt, cancelQueueItem, resumeQueue, editQueueItem, moveQueueItem,
    childTasksAvailable, childTaskFocus: selectedChildTaskFocus, childTaskState, childTaskWriting, childTaskError, showChildTasks, closeChildTasks, loadChildTasks, createChildTask,
    onApprove:respondInteraction, onAnswer:respondInteraction, run,setError };
}
