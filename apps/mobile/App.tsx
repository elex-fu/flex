import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { HOST_TURN_QUEUE_CAPABILITY, InteractionRespondApprovalRequestSchema, InteractionSchema, TURN_STEER_CAPABILITY } from "@flyx/mvp-protocol";
import type { Interaction, QuestionAnswers, ProjectedItem, SessionExecutionResponseV2 } from "@flyx/mvp-protocol";
import { ClientError, deliveredApprovalAction, steerTurnFromDraft } from "@flyx/client-core";
import type { AttentionRouteResolution, ClientState, DraftKey, FlyxClient, HostProfile, PendingCommand, SessionReplicaState } from "@flyx/client-core";
import { z } from "zod";
import { getMobileEnvironment } from "./src/runtime/environment";
import type { MobileEnvironment } from "./src/runtime/environment";
import { nativeOriginalTurnAnchors, nativeSteerTarget, sendTaskFromDraft, sessionCanCompose } from "./src/runtime/session";
import { contentText } from "./src/runtime/presentation";
import { interactionAvailable, interactionDecision, respondInteraction } from "./src/runtime/interaction";
import { NativeAttentionPanel } from "./src/runtime/attention-panel";
import { NativeCorePanel } from "./src/runtime/core-panel";
import { NativeAutomationPanel } from "./src/runtime/automation-panel";
import { NativeTurnQueue } from "./src/runtime/turn-queue";
import { NativeSessionOverview } from "./src/runtime/session-overview";
import { childTaskCommandTarget, commandSession, confirmedQueuedPrompt, interactionReceiptStatus, interruptCommandTarget, interruptReceiptStatus, nativeReceiptCommands, queueRequestPending, reviewNativeReceipt, steerCanRestoreDraft, steerCommandTarget, steerReceiptStatus, steerRequestPending } from "./src/runtime/receipt-review";
const initialState: ClientState = { connection: "idle", sync: "unknown", transportGeneration: 0, pairingRequired: false };
function message(error: unknown): string { return error instanceof Error ? error.message : "The request failed"; }

function reminderStatus(result: AttentionRouteResolution): string {
  switch (result.interaction?.status) {
    case "confirmed": return "The Host confirmed the original response.";
    case "delivered": return "The Host sent a response. Provider confirmation is pending.";
    case "responding": return "The Host is processing a response to this request.";
    case "outcome_unknown": return "The original response needs verification.";
  }
  if (result.status === "expired") return "This reminder expired. The current session is shown.";
  return "This reminder is outdated. The current session is shown.";
}

function InteractionCard({ interaction, enabled, send }: { interaction: Interaction; enabled: boolean; send: (response: "allow_once" | "deny" | QuestionAnswers) => void }) {
  const [answers, setAnswers] = useState<Record<string, { optionIds: string[]; text?: string }>>({});
  if (interaction.kind === "approval") return <View style={styles.card}><Text style={styles.title}>{interaction.request.title ?? interaction.request.toolName}</Text><Text>{interaction.request.reason}</Text><Text style={styles.mono}>{interaction.request.commandPreview}</Text><Text>{interaction.status}</Text>{interaction.allowedActions.map((action) => <Button key={action} title={action === "allow_once" ? "Allow once" : "Deny"} disabled={!enabled} onPress={() => send(action)} />)}</View>;
  return <View style={styles.card}>{interaction.request.questions.map((question) => <View key={question.questionId}><Text style={styles.title}>{question.header}</Text><Text>{question.question}</Text>{question.options.map((option) => <Button key={option.optionId} title={(answers[question.questionId]?.optionIds.includes(option.optionId) ? "✓ " : "") + option.label} disabled={!enabled} onPress={() => setAnswers((previous) => { const selected = previous[question.questionId]?.optionIds ?? []; return { ...previous, [question.questionId]: { optionIds: question.multiSelect ? selected.includes(option.optionId) ? selected.filter((id) => id !== option.optionId) : [...selected, option.optionId] : [option.optionId] } }; })} />)}{question.allowFreeText && <TextInput style={styles.input} placeholder="Your answer" secureTextEntry={question.secret} autoCorrect={false} editable={enabled} value={answers[question.questionId]?.text ?? ""} onChangeText={(text) => setAnswers((previous) => ({ ...previous, [question.questionId]: { optionIds: [], text } }))} />}</View>)}<Text>{interaction.status}{!interaction.responseAvailable ? " · Respond on Host" : ""}</Text><Button title="Send answers" disabled={!enabled} onPress={() => send(interaction.request.questions.map((question) => ({ questionId: question.questionId, ...(answers[question.questionId] ?? { optionIds: [] }) })))} /></View>;
}

export default function App() {
  const [app, setApp] = useState<MobileEnvironment>(); const [client, setClient] = useState<FlyxClient>();
  const [state, setState] = useState(initialState); const [replica, setReplica] = useState<SessionReplicaState>();
  const [profiles, setProfiles] = useState<HostProfile[]>([]); const [commands, setCommands] = useState<PendingCommand[]>([]); const [scopes, setScopes] = useState<string[]>([]);
  const [pairing, setPairing] = useState(""); const [prompt, setPrompt] = useState(""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const [scan, setScan] = useState(false); const [permission, requestPermission] = useCameraPermissions();
  const [attentionRevision, setAttentionRevision] = useState(0);
  const [sessionFocus, setSessionFocus] = useState<{ hostId: string; sessionId: string; attention?: AttentionRouteResolution }>();
  const [draftMessageId, setDraftMessageId] = useState("");
  const [loaded, setLoaded] = useState<Record<string, string>>({}); const edit = useRef(0); const body = useRef(""); const messageId = useRef(""); const selection = useRef(0); const running = useRef(false);
  const preparedDraft = useRef<DraftKey | undefined>(undefined);
  const scroll = useRef<ScrollView>(null);
  const sessionOffset = useRef(0);
  const turnOffsets = useRef(new Map<string, { scope: string; y: number }>());
  const activeClient = useRef<FlyxClient | undefined>(undefined);
  const isClientSelected = useCallback(() => activeClient.current === client, [client]);
  const setDraftIdentity = useCallback((id: string = crypto.randomUUID()) => {
    messageId.current = id;
    setDraftMessageId(id);
  }, []);
  const showSession = (hostId: string, sessionId: string, attention?: AttentionRouteResolution) => {
    const current = activeClient.current;
    if (current?.getState().profile?.hostId === hostId && current.replica.getState().sessionId === sessionId) {
      setSessionFocus({ hostId, sessionId, ...(attention ? { attention } : {}) });
    }
  };
  const run = async (work: () => Promise<unknown>) => { if (running.current) return; running.current = true; setBusy(true); setError(""); try { await work(); } catch (failure) { setError(message(failure)); } finally { running.current = false; setBusy(false); } };
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    void getMobileEnvironment().then((environment) => {
      if (!active) return;
      setApp(environment);
      environment.onError = (failure) => { if (active) setError(message(failure)); };
      environment.onAttention = (result) => {
        if (!active) return;
        showSession(result.route.hostId, result.route.sessionId, result);
        setAttentionRevision((revision) => revision + 1);
      };
      off = environment.observe((current) => { activeClient.current = current; setClient(current); });
      return environment.store.listProfiles().then((list) => { if (active) setProfiles(list); });
    }).catch((failure) => { if (active) setError(message(failure)); });
    return () => { active = false; off?.(); };
  }, []);
  useEffect(() => {
    let active = true; setScopes([]); setCommands([]); setSessionFocus((focus) => focus?.hostId === client?.getState().profile?.hostId ? focus : undefined);
    if (!client) { setState(initialState); setReplica(undefined); return; }
    const off = [client.onState(setState), client.onReplica(setReplica), client.onOutbox(setCommands), client.onCacheError((failure) => { if (failure) setError("Saved timeline is unavailable: " + failure.message); })];
    void client.listPendingCommands().then((list) => { if (active) setCommands(list); }).catch((failure) => { if (active) setError(message(failure)); });
    return () => { active = false; for (const release of off) release(); };
  }, [client]);
  useEffect(() => { if (!app || !client || state.connection !== "online" || !state.profile) return; let active = true; void app.store.getCredential(state.profile.hostId).then((credential) => { if (active) setScopes(credential?.scopes ?? []); }).catch((failure) => { if (active) setError(message(failure)); }); return () => { active = false; }; }, [app, client, state.connection, state.transportGeneration]);
  useEffect(() => {
    const generation = ++selection.current;
    const version = ++edit.current;
    body.current = "";
    setPrompt("");
    setLoaded({});
    setDraftIdentity();
    const key = app && state.profile && replica?.sessionId ? { hostId: state.profile.hostId, sessionId: replica.sessionId } : undefined;
    preparedDraft.current = key;
    if (!app || !key) return;
    void app.drafts.get(key).then((draft) => {
      if (generation !== selection.current || version !== edit.current || !draft) return;
      body.current = draft.text;
      setPrompt(draft.text);
      setDraftIdentity(draft.clientMessageId);
    }).catch((failure) => setError(message(failure)));
  }, [app, state.profile?.hostId, replica?.sessionId, setDraftIdentity]);
  useEffect(() => {
    if (!sessionFocus || sessionFocus.hostId !== state.profile?.hostId || sessionFocus.sessionId !== replica?.sessionId) return;
    const frame = requestAnimationFrame(() => scroll.current?.scrollTo({ y: sessionOffset.current, animated: true }));
    return () => cancelAnimationFrame(frame);
  }, [sessionFocus, state.profile?.hostId, replica?.sessionId]);
  const hostId = state.profile?.hostId;
  const currentHost = !!hostId && hostId === client?.getState().profile?.hostId;
  const turnTimeline = useMemo(() => currentHost && client?.supportsCapability(HOST_TURN_QUEUE_CAPABILITY)
    ? nativeOriginalTurnAnchors(state, replica) : undefined, [client, currentHost, replica, state]);
  const turnAnchorItems = useMemo(() => new Set(turnTimeline?.anchors.values()), [turnTimeline]);
  const turnScope = turnTimeline && JSON.stringify([turnTimeline.hostId, turnTimeline.sessionId, turnTimeline.transportGeneration, turnTimeline.replicaGeneration]);
  useEffect(() => {
    for (const [itemId, offset] of turnOffsets.current) if (offset.scope !== turnScope) turnOffsets.current.delete(itemId);
  }, [turnScope]);
  const originalTimelineIsCurrent = () => {
    if (!turnTimeline || !client || activeClient.current !== client || !client.replica.isCurrent(turnTimeline)) return false;
    const live = client.getState();
    return live.connection === "online" && live.sync === "synced" && !live.pairingRequired
      && live.profile?.hostId === turnTimeline.hostId && live.transportGeneration === turnTimeline.transportGeneration;
  };
  const viewOriginalTurn = (turnId: string) => {
    const itemId = turnTimeline?.anchors.get(turnId);
    if (!itemId || !turnScope || !originalTimelineIsCurrent()) return;
    requestAnimationFrame(() => {
      const offset = turnOffsets.current.get(itemId);
      if (offset?.scope === turnScope && originalTimelineIsCurrent()) scroll.current?.scrollTo({ y: offset.y, animated: true });
    });
  };
  const draftReady = !!hostId && preparedDraft.current?.hostId === hostId && preparedDraft.current.sessionId === replica?.sessionId;
  const ready = currentHost && state.connection === "online" && replica?.sync === "synced" && !replica.stale && replica.interactionsAuthoritative;
  const canCompose = ready && sessionCanCompose(replica?.snapshot, replica?.sessionId);
  const canSendTask = canCompose && scopes.includes("session:write");
  const unfinishedTask = commands.some((command) => command.method === "session.startTurn" && commandSession(command) === replica?.sessionId && command.state !== "terminal");
  const queueReceiptPending = queueRequestPending(commands, state.profile?.hostId, replica?.sessionId);
  const steerTarget = currentHost && scopes.includes("session:write") && client?.supportsCapability(TURN_STEER_CAPABILITY) ? nativeSteerTarget(state, replica) : undefined;
  const steerReceiptPending = steerTarget && steerRequestPending(commands, steerTarget);
  const receiptCommands = nativeReceiptCommands(commands, state.profile?.hostId, replica?.sessionId);
  const focusedAttention = sessionFocus?.hostId === state.profile?.hostId && sessionFocus?.sessionId === replica?.sessionId ? sessionFocus?.attention : undefined;
  const interactions = currentHost && replica?.interactionsAuthoritative ? replica.interactions?.items.flatMap((value) => { const parsed = InteractionSchema.safeParse(value); return parsed.success ? [parsed.data] : []; }) ?? [] : [];
  const focusedIndex = interactions.findIndex((interaction) => interaction.interactionId === focusedAttention?.route.interactionId);
  if (focusedIndex > 0) interactions.unshift(interactions.splice(focusedIndex, 1)[0]!);
  const changePrompt = (text: string) => {
    const key = preparedDraft.current;
    if (!app || !key || key.hostId !== hostId || key.sessionId !== replica?.sessionId || client !== activeClient.current
      || client?.getState().profile?.hostId !== key.hostId || client.replica.getState().sessionId !== key.sessionId) return;
    edit.current++; body.current = text; setPrompt(text);
    void app.drafts.save(key, text, messageId.current).catch((failure) => setError(message(failure)));
  };
  const completeSubmittedDraft = (submittedPrompt: string, submittedMessageId?: string, submittedEdit?: number) => {
    if (!app || !client || !submittedMessageId || messageId.current !== submittedMessageId
      || activeClient.current !== client || client.replica.getState().sessionId !== replica?.sessionId) return;
    const unchanged = submittedEdit === undefined ? body.current === submittedPrompt : edit.current === submittedEdit;
    setDraftIdentity();
    changePrompt(unchanged ? "" : body.current);
  };
  useEffect(() => {
    if (!prompt) return;
    const submitted = confirmedQueuedPrompt(commands, state.profile?.hostId, replica?.sessionId, messageId.current);
    if (submitted !== undefined) completeSubmittedDraft(submitted, messageId.current);
  }, [app, commands, draftMessageId, prompt, client, state.profile?.hostId, replica?.sessionId]);
  const sendPrompt = async () => {
    if (!app || !client || !state.profile || !replica?.sessionId || !canSendTask || unfinishedTask || queueReceiptPending) return;
    const key = { hostId: state.profile.hostId, sessionId: replica.sessionId };
    const text = body.current, clientMessageId = messageId.current, version = edit.current, generation = selection.current;
    const stillSelected = () => activeClient.current === client && generation === selection.current && client.replica.getState().sessionId === key.sessionId;
    if (!text.trim() || !stillSelected()) return;
    if (client.supportsCapability(HOST_TURN_QUEUE_CAPABILITY)) {
      const latest = await client.listPendingCommands();
      if (!stillSelected()) return;
      if (queueRequestPending(latest, key.hostId, key.sessionId)) throw new Error("Check the Host receipt for the previous queue request");
      const submitted = confirmedQueuedPrompt(latest, key.hostId, key.sessionId, clientMessageId);
      if (submitted !== undefined) {
        completeSubmittedDraft(submitted, clientMessageId);
        return;
      }
    }
    const draft = await app.drafts.save(key, text, clientMessageId);
    if (!stillSelected()) return;
    await sendTaskFromDraft(client, { sessionId: key.sessionId, prompt: text.trim(), clientMessageId }, key, {
      draftUpdatedAt: draft.updatedAt,
      onPersisted: () => {
        if (!stillSelected()) return;
        setDraftIdentity();
        if (version === edit.current) { body.current = ""; setPrompt(""); }
        else void app.drafts.save(key, body.current, messageId.current).catch((failure) => setError(message(failure)));
      },
    });
  };
  const appendToCurrentTurn = async () => {
    if (!app || !client || !steerTarget) return;
    const { hostId, sessionId, turnId } = steerTarget;
    const key = { hostId, sessionId };
    const text = body.current, clientMessageId = messageId.current, version = edit.current, generation = selection.current;
    if (!text.trim() || !clientMessageId) return;
    const stillSelected = () => activeClient.current === client && selection.current === generation
      && preparedDraft.current?.hostId === hostId && preparedDraft.current.sessionId === sessionId
      && client.getState().profile?.hostId === hostId && client.replica.getState().sessionId === sessionId;
    const sameDraft = () => stillSelected() && messageId.current === clientMessageId && edit.current === version;
    const assertBeforeDispatch = () => {
      const current = nativeSteerTarget(client.getState(), client.replica.getState());
      if (!sameDraft() || !client.supportsCapability(TURN_STEER_CAPABILITY) || !client.replica.isCurrent(steerTarget) || current?.turnId !== turnId) {
        throw new ClientError("STEER_TARGET_CHANGED", "The original turn or draft changed before the instruction was sent.");
      }
    };
    assertBeforeDispatch();
    const latest = await client.listPendingCommands();
    assertBeforeDispatch();
    if (steerRequestPending(latest, steerTarget)) throw new Error("Check the original instruction result for this turn.");
    const draft = await app.drafts.save(key, text, clientMessageId);
    const restoreDraft = async () => { if (sameDraft()) await app.drafts.save(key, text, clientMessageId); };
    const completeDraft = () => { if (stillSelected()) completeSubmittedDraft(text, clientMessageId, version); };
    let persisted = false;
    let result: SessionExecutionResponseV2;
    try {
      result = await steerTurnFromDraft(client, { sessionId, turnId, prompt: text.trim(), clientMessageId }, key, {
        draftUpdatedAt: draft.updatedAt,
        assertBeforeDispatch,
        onPersisted: () => { persisted = true; },
      });
    } catch (failure) {
      if (persisted) {
        if (failure instanceof ClientError && ["STEER_TARGET_CHANGED", "STEER_TARGET_NOT_ACTIVE", "TURN_STEER_UNAVAILABLE"].includes(failure.code)) await restoreDraft();
        else completeDraft();
      }
      throw failure;
    }
    if (result.status === "not_dispatched") await restoreDraft();
    else completeDraft();
  };
  const respond = async (interaction: Interaction, response: "allow_once" | "deny" | QuestionAnswers) => {
    if (!client || activeClient.current !== client) return;
    try { await respondInteraction(client, interaction, scopes, response); }
    finally { if (activeClient.current === client) setAttentionRevision((revision) => revision + 1); }
  };
  const read = async (item: ProjectedItem) => { if (!client) return; const generation = selection.current; const content = await client.resolveItemContent(item.itemId); if (generation === selection.current) setLoaded((previous) => ({ ...previous, [item.itemId]: contentText(content) })); };
  const checkCommand = async (commandId: string, expectedSessionId?: string) => {
    if (!client || activeClient.current !== client || expectedSessionId !== undefined && client.replica.getState().sessionId !== expectedSessionId) return;
    const generation = selection.current, transportGeneration = client.getState().transportGeneration, hostId = client.getState().profile?.hostId;
    const current = () => activeClient.current === client && generation === selection.current
      && client.getState().transportGeneration === transportGeneration && client.getState().profile?.hostId === hostId
      && (expectedSessionId === undefined || client.replica.getState().sessionId === expectedSessionId);
    const command = await reviewNativeReceipt(client, commandId, current);
    if (!command || !current()) return;
    const commands = await client.listPendingCommands();
    if (!current()) return;
    setCommands(commands);
    if (command.method === "interaction.respondApproval" || command.method === "question.respond") setAttentionRevision((revision) => revision + 1);
  };
  const openSession = async (sessionId: string) => {
    const hostId = client?.getState().profile?.hostId;
    if (!app || !hostId || !client || activeClient.current !== client) return;
    if (await app.selectSession(sessionId, client)) showSession(hostId, sessionId);
  };
  return <SafeAreaView style={styles.root}><ScrollView ref={scroll} contentContainerStyle={styles.content}><Text style={styles.heading}>Flyx</Text><Text>{state.profile?.label ?? "Connect your Host"} · {state.connection} · {replica?.stale ? "Saved timeline" : replica?.sync ?? ""}</Text>{state.profile && <Text selectable style={styles.mono}>{state.profile.fingerprint}</Text>}{error !== "" && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}{state.error && <Text>{state.error.message}</Text>}
    {app && client && currentHost && <NativeAttentionPanel key={`${hostId}:${state.transportGeneration}`} app={app} client={client} online={state.connection === "online"} scopes={scopes} disabled={busy} refreshRevision={attentionRevision} onOpen={(route) => void run(() => app.openAttention(route, client))} />}
    {client && hostId && currentHost && !state.pairingRequired && <NativeSessionOverview
      key={hostId}
      client={client}
      hostId={hostId}
      selectedSessionId={replica?.sessionId}
      online={state.connection === "online"}
      disabled={busy}
      onOpen={(sessionId) => {
        setError("");
        void openSession(sessionId).catch((failure) => setError(message(failure)));
      }}
    />}
    <View style={styles.card}><TextInput style={styles.input} autoCapitalize="none" autoCorrect={false} placeholder="Paste the full Host pairing offer" value={pairing} onChangeText={setPairing} /><Button title="Pair Host" disabled={busy || !app || !pairing.trim()} onPress={() => void run(async () => { await app!.pair(pairing); setPairing(""); setProfiles(await app!.store.listProfiles()); })} /><Button title="Scan pairing QR" disabled={busy || !app} onPress={() => void run(async () => { if (!permission?.granted && !(await requestPermission()).granted) return; setScan(true); })} />{scan && <CameraView style={{ height: 260 }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={(result) => { setScan(false); void run(async () => { await app!.pair(result.data); setProfiles(await app!.store.listProfiles()); }); }} />}</View>
    {profiles.map((profile) => <View key={profile.hostId} style={styles.row}><Button title={profile.label + " · " + profile.hostId} disabled={busy} onPress={() => void run(() => app!.selectHost(profile.hostId))} /><Button title="Forget locally" disabled={busy} onPress={() => void run(async () => { try { await app!.forget(profile.hostId); } finally { setProfiles(await app!.store.listProfiles()); } })} /></View>)}
    {app && app.store.pendingSecureCleanup.length > 0 && <Button title="Finish secure cleanup" onPress={() => void run(() => app.store.finishPendingSecureCleanup())} />}
    {client && <View style={styles.row}><Button title="Retry connection" disabled={busy} onPress={() => client.reconnect()} /><Button title="Refresh timeline" disabled={busy || state.connection !== "online"} onPress={() => void run(() => client.retrySynchronization())} /></View>}
    {client && currentHost && <View style={{ gap: 12 }} onLayout={(event) => { sessionOffset.current = event.nativeEvent.layout.y; }}>
      {focusedAttention && focusedAttention.status !== "ready" && <Text accessibilityRole="alert">{reminderStatus(focusedAttention)}</Text>}
      {interactions.map((interaction) => {
        const decision = interactionDecision(commands, state.profile?.hostId, interaction);
        return <View style={{ gap: 6 }} key={`${state.profile?.hostId}:${interaction.interactionId}:${interaction.version}`}>
          <InteractionCard interaction={interaction} enabled={!busy && !decision && interactionAvailable(client, interaction, scopes)} send={(response) => void run(() => respond(interaction, response))} />
          {decision && <Button title="Check saved decision" disabled={busy || state.connection !== "online"} onPress={() => void run(() => checkCommand(decision.commandId))} />}
        </View>;
      })}
      <View style={styles.card}><TextInput style={[styles.input, { minHeight: 100 }]} multiline placeholder="Send a task to this session" value={prompt} onChangeText={changePrompt} editable={!busy && draftReady} /><Button title="Send task" disabled={busy || !draftReady || !canSendTask || unfinishedTask || queueReceiptPending || !prompt.trim()} onPress={() => void run(sendPrompt)} />
        {steerTarget && <Button title="Append to current turn" testID="steer-current-turn" disabled={busy || !draftReady || steerReceiptPending || !prompt.trim()} onPress={() => void run(appendToCurrentTurn)} />}
      </View>
      <NativeTurnQueue client={client} connection={state} replica={replica} scopes={scopes} prompt={prompt} clientMessageId={draftMessageId} disabled={busy || !draftReady} queueReceiptPending={queueReceiptPending} commands={commands} isSelected={isClientSelected} onCheckReceipt={checkCommand} onQueued={completeSubmittedDraft} run={run}
        canViewOriginalTurn={(turnId) => !!turnTimeline?.anchors.has(turnId)} onViewOriginalTurn={viewOriginalTurn} />
    </View>}
    {client && <NativeCorePanel key={client.getState().profile?.hostId} client={client} connection={state} replica={replica} scopes={scopes} openSession={openSession}
      childActions={{ disabled: busy, commands, isSelected: isClientSelected, onCheckReceipt: checkCommand, run }} />}
    {client && <NativeAutomationPanel key={`router:${state.profile?.hostId}:${state.transportGeneration}`} client={client} online={state.connection === "online"} writable={state.sync === "synced" && scopes.includes("session:write")} openSession={openSession} />}
    {replica?.items.map((item) => {
      const action = deliveredApprovalAction(item, "inline" in item.content ? item.content.inline : item.metadata);
      const anchorScope = turnAnchorItems.has(item.itemId) ? turnScope : undefined;
      return <View key={JSON.stringify([anchorScope ?? null, item.itemId])} style={styles.card}
        onLayout={anchorScope ? (event) => {
          if (originalTimelineIsCurrent()) turnOffsets.current.set(item.itemId, { scope: anchorScope, y: event.nativeEvent.layout.y });
        } : undefined}>
        <Text style={styles.title}>{item.kind.replaceAll("_", " ")} · {item.status}{action ? ` · ${action === "allow_once" ? "Allow once" : "Deny"}` : ""}</Text>
        <Text selectable style={item.kind === "tool_call" ? styles.mono : undefined}>{loaded[item.itemId] ?? ("inline" in item.content ? contentText(item.content.inline) : "Content available from Host")}</Text>
        {(!("inline" in item.content) || item.metadataRef) && <Button title="Read verified content" disabled={busy || state.connection !== "online"} onPress={() => void run(() => read(item))} />}
      </View>;
    })}
    {replica?.loadedWindow.hasOlder && <Button title="Load older timeline" disabled={busy || !ready} onPress={() => void run(() => client!.loadOlderTimeline())} />}
    {client && receiptCommands.map((command) => {
      const approval = command.method === "interaction.respondApproval"
        ? InteractionRespondApprovalRequestSchema.safeParse(command.payload).data : undefined;
      const steer = steerCommandTarget(command);
      const child = childTaskCommandTarget(command);
      const stop = interruptCommandTarget(command);
      const label = steer ? "Append to turn" : child ? "Create child task" : stop ? "Interrupt turn" : approval ? (approval.action === "allow_once" ? "Allow once" : "Deny") : command.method;
      const status = steerReceiptStatus(command) ?? interruptReceiptStatus(command) ?? (command.outcomeUnknown ? "outcome unknown" : interactionReceiptStatus(command) ?? command.state);
      return <View key={command.commandId} style={styles.card}>
        <Text>{label} · {status}</Text>
        {steer && <Text selectable style={styles.mono}>Turn {steer.turnId}</Text>}
        {stop?.turnId && <Text selectable style={styles.mono}>Turn {stop.turnId}</Text>}
        {child && <Text selectable style={styles.mono}>Parent Turn {child.parentTurnId}</Text>}
        {command.error && <Text>{command.error.message}</Text>}
        {steer && steerCanRestoreDraft(command) && <Button title="Restore instruction draft" disabled={busy || !!prompt}
          onPress={() => { if (!body.current && client === activeClient.current && client.replica.getState().sessionId === steer.sessionId && preparedDraft.current?.sessionId === steer.sessionId && preparedDraft.current.hostId === command.hostId) changePrompt(steer.prompt); }} />}
        {command.state === "terminal" && !command.outcomeUnknown && command.method === "session.startTurn" && commandSession(command) === replica?.sessionId && <Button title="Restore task draft" disabled={busy || !canCompose} onPress={() => { const payload = z.object({ prompt: z.string() }).safeParse(command.payload); if (payload.success) changePrompt(payload.data.prompt); }} />}
        {command.method === "session.startTurn" && commandSession(command) === replica?.sessionId && command.state === "queued" && command.dispatchState === "not_dispatched" && <Button title="Send saved task" disabled={busy || !canSendTask} onPress={() => void run(() => client.retryCommand(command.commandId))} />}
        {command.method === "session.queueTurn" && commandSession(command) === replica?.sessionId && command.state === "queued" && command.dispatchState === "not_dispatched" && <Button title="Submit saved queue request" disabled={busy || !ready || !scopes.includes("session:write") || !client.supportsCapability(HOST_TURN_QUEUE_CAPABILITY)} onPress={() => void run(() => client.retryCommand(command.commandId))} />}
        <Button title={steer || child || stop ? "Check original result" : "Check result"} disabled={busy || state.connection !== "online"} onPress={() => void run(() => checkCommand(command.commandId, steer?.sessionId ?? child?.sessionId ?? stop?.sessionId))} />
      </View>;
    })}
  </ScrollView></SafeAreaView>;
}
const styles = StyleSheet.create({ root: { flex: 1, backgroundColor: "#f4f5f7" }, content: { padding: 16, gap: 12 }, heading: { fontSize: 28, fontWeight: "700" }, title: { fontSize: 16, fontWeight: "600", marginBottom: 6 }, card: { backgroundColor: "white", borderRadius: 8, padding: 12, gap: 8 }, row: { flexDirection: "row", justifyContent: "space-between" }, input: { borderWidth: 1, borderColor: "#a6afbd", borderRadius: 6, padding: 10, backgroundColor: "white" }, error: { color: "#a72424" }, mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" } });
