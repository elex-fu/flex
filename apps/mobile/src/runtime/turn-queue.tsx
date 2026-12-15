import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, StyleSheet, Text, TextInput, View } from "react-native";
import { ClientError } from "@flyx/client-core";
import type { ClientState, FlyxClient, PendingCommand, ReplicaFence, SessionReplicaState } from "@flyx/client-core";
import { HOST_TURN_QUEUE_CAPABILITY, HOST_TURN_QUEUE_CONTROL_CAPABILITY } from "@flyx/mvp-protocol";
import type { ListQueuedTurnsResponse, TurnQueueItem, TurnQueueItemResponse } from "@flyx/mvp-protocol";
import { expoPlatformSignals } from "../platform/expo";
import { queueMoveTarget, queueResumeTarget } from "./queue-actions";
import { canSubmitSavedCommand, confirmedQueuedPrompt, findPendingQueueControl, queueRequestPending, type QueueControlAction } from "./receipt-review";
import { nativeSessionClient } from "./session";

type QueueActions = {
  prompt: string;
  clientMessageId?: string | undefined;
  disabled?: boolean;
  queueReceiptPending?: boolean;
  commands: readonly PendingCommand[];
  isSelected: () => boolean;
  onCheckReceipt: (commandId: string, sessionId: string) => Promise<void>;
  canViewOriginalTurn: (turnId: string) => boolean;
  onViewOriginalTurn: (turnId: string) => void;
  onQueued?: (submittedPrompt: string, clientMessageId?: string) => void;
  run?: (work: () => Promise<void>) => Promise<void>;
};

type NativeTurnQueueProps = QueueActions & {
  client: FlyxClient;
  connection: ClientState;
  replica?: SessionReplicaState | undefined;
  scopes: readonly string[];
};

const stateLabel: Record<TurnQueueItem["state"], string> = {
  queued: "Queued",
  started: "Accepted by Host",
  cancelled: "Cancelled",
  blocked: "Blocked",
};

const reasonLabel: Partial<Record<string, string>> = {
  TURN_BUSY: "Waiting for the current Turn",
  WORKSPACE_BUSY: "Waiting for the workspace",
  RECOVERY_BLOCKED: "Session recovery needs attention",
  HOST_DRAINING: "Waiting for the Host",
};

const controlFailure: Partial<Record<string, string>> = {
  QUEUE_PAUSE_CONFLICT: "The pause changed. Review the refreshed queue before resuming.",
  QUEUE_PAUSE_VERSION_REQUIRED: "Refresh the queue before resuming the current pause.",
  QUEUE_ITEM_REVISION_CONFLICT: "Another device changed this task. Review its current input before saving.",
  QUEUE_ORDER_CONFLICT: "The queue order changed. Review the refreshed order before moving tasks.",
  QUEUE_ITEM_PROMOTING: "The Host already accepted this task. Refresh to see its original Turn.",
};

type QueueEdit = { queueId: string; itemRevision: number; prompt: string };

export function NativeTurnQueue({ client, connection, replica, scopes, ...actions }: NativeTurnQueueProps) {
  const hostId = connection.profile?.hostId;
  const sessionId = replica?.sessionId;
  if (!hostId || !sessionId || !scopes.includes("session:read") || !client.supportsCapability(HOST_TURN_QUEUE_CAPABILITY)) return null;

  const { replicaGeneration, transportGeneration } = replica;
  const online = connection.connection === "online" && connection.transportGeneration === transportGeneration;
  const writable = online && replica.sync === "synced" && !replica.stale && replica.interactionsAuthoritative && scopes.includes("session:write");
  return <SelectedTurnQueue
    key={JSON.stringify([hostId, sessionId, transportGeneration, replicaGeneration])}
    client={client}
    hostId={hostId}
    sessionId={sessionId}
    transportGeneration={transportGeneration}
    replicaGeneration={replicaGeneration}
    online={online}
    writable={writable}
    {...actions}
  />;
}

type SelectedTurnQueueProps = QueueActions & ReplicaFence & {
  client: FlyxClient;
  hostId: string;
  online: boolean;
  writable: boolean;
};

function SelectedTurnQueue({
  client, hostId, sessionId, transportGeneration, replicaGeneration, online, writable,
  prompt, clientMessageId, disabled, queueReceiptPending, commands, isSelected, onCheckReceipt, canViewOriginalTurn, onViewOriginalTurn, onQueued, run,
}: SelectedTurnQueueProps) {
  const api = useMemo(() => nativeSessionClient(client), [client]);
  const versioned = client.supportsCapability(HOST_TURN_QUEUE_CONTROL_CAPABILITY);
  const [queue, setQueue] = useState<ListQueuedTurnsResponse>();
  const [queueFresh, setQueueFresh] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<QueueEdit>();
  const mounted = useRef(false);
  const acting = useRef(false);
  const readInFlight = useRef<symbol | undefined>(undefined);

  const isCurrent = useCallback(() => {
    const state = client.getState();
    return mounted.current && isSelected() && state.connection === "online" && !state.pairingRequired && state.profile?.hostId === hostId
      && state.transportGeneration === transportGeneration && client.replica.isCurrent({ sessionId, transportGeneration, replicaGeneration });
  }, [client, hostId, sessionId, transportGeneration, replicaGeneration, isSelected]);

  const refresh = useCallback(async () => {
    if (readInFlight.current || acting.current || !isCurrent()) return;
    const request = Symbol();
    readInFlight.current = request;
    const currentRead = () => readInFlight.current === request && isCurrent();
    try {
      const next = await api.listQueuedTurns({ sessionId });
      if (currentRead()) { setQueue(next); setQueueFresh(true); setReadError(""); }
    } catch (error) {
      if (currentRead()) {
        setQueueFresh(false);
        setReadError(error instanceof Error ? error.message : "Could not load the Host queue");
      }
    } finally {
      if (readInFlight.current === request) readInFlight.current = undefined;
    }
  }, [api, isCurrent, sessionId]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      readInFlight.current = undefined;
    };
  }, []);

  useEffect(() => {
    if (!online) return;
    const wake = () => {
      if (expoPlatformSignals.getState().visibility === "visible") void refresh();
    };
    const unsubscribe = expoPlatformSignals.subscribe((signal) => {
      if (signal.type === "online" || signal.type === "visibility" && signal.visibility === "visible") wake();
    });
    wake();
    const clock = expoPlatformSignals.clock;
    const timer = clock.setInterval(wake, 5000);
    return () => { unsubscribe(); clock.clearInterval(timer); };
  }, [online, refresh]);

  const actionDisabled = Boolean(disabled) || busy || !writable;
  const control = (operation: () => Promise<Pick<TurnQueueItemResponse, "receipt"> | undefined>, confirmed?: () => void) => {
    const work = async () => {
      if (actionDisabled || acting.current || !isCurrent() || client.getState().sync !== "synced") return;
      acting.current = true;
      setBusy(true);
      setActionError("");
      // A list request started before the mutation may still carry the previous state.
      readInFlight.current = undefined;
      setQueueFresh(false);
      try {
        const result = await operation();
        if (!result || !isCurrent()) return;
        if (result.receipt.state !== "completed") throw new Error("Queue change is unconfirmed. Check its command receipt.");
        confirmed?.();
      } catch (error) {
        if (isCurrent()) setActionError(error instanceof ClientError ? controlFailure[error.code] ?? error.message
          : error instanceof Error ? error.message : "Could not update the Host queue");
      } finally {
        acting.current = false;
        if (mounted.current) setBusy(false);
        void refresh();
      }
    };
    void (run ? run(work) : work());
  };

  const pendingControl = (action: QueueControlAction, source = commands) => findPendingQueueControl(source, { hostId, sessionId, ...action });
  const queueControl = (action: QueueControlAction, send: () => Promise<Pick<TurnQueueItemResponse, "receipt">>, confirmed?: () => void) => control(async () => {
    const latest = await client.listPendingCommands();
    if (!isCurrent() || client.getState().sync !== "synced") return;
    if (pendingControl(action, latest)) throw new Error("Review the original queue command before trying again.");
    return send();
  }, confirmed);
  const savedControlButton = (action: QueueControlAction, command: PendingCommand | undefined, label: string) => {
    if (!command) return null;
    if (canSubmitSavedCommand(command)) return <Button title={`Submit saved ${label}`} disabled={actionDisabled || !queueFresh} onPress={() => control(async () => {
      const latest = await client.listPendingCommands();
      if (!isCurrent() || client.getState().sync !== "synced") return;
      const original = pendingControl(action, latest);
      if (!original || original.commandId !== command.commandId || !canSubmitSavedCommand(original)) throw new Error("Review the original queue command before trying again.");
      return client.retryCommand<Pick<TurnQueueItemResponse, "receipt">>(original.commandId);
    })} />;
    return <Button title={`Check original ${label} receipt`} disabled={!online || busy || Boolean(disabled)} onPress={() => {
      const work = async () => { if (isCurrent()) await onCheckReceipt(command.commandId, sessionId); };
      void (run ? run(work) : work());
    }} />;
  };
  const resume: QueueControlAction = { method: "session.resumeQueuedTurns" };
  const pendingResume = pendingControl(resume);
  const resumeTarget = queueResumeTarget(queue, versioned);
  const controlsDisabled = actionDisabled || !queueFresh;

  return <View style={styles.card}>
    <Text style={styles.title}>Session queue</Text>
    <Button title="Queue task" disabled={Boolean(actionDisabled || queueReceiptPending || !prompt.trim())} onPress={() => {
      const submittedPrompt = prompt;
      if (queueReceiptPending || !submittedPrompt.trim()) return;
      control(
        async () => {
          const latest = await client.listPendingCommands();
          if (!isCurrent() || client.getState().sync !== "synced") return;
          if (queueRequestPending(latest, hostId, sessionId)) throw new Error("Check the Host receipt for the previous queue request");
          const original = clientMessageId && confirmedQueuedPrompt(latest, hostId, sessionId, clientMessageId);
          if (original) {
            onQueued?.(original, clientMessageId);
            return;
          }
          return api.queueTurn({ sessionId, prompt: submittedPrompt, ...(clientMessageId ? { clientMessageId } : {}) });
        },
        () => onQueued?.(submittedPrompt, clientMessageId),
      );
    }} />
    {queueReceiptPending && <Text>Check the Host receipt for the previous queue request.</Text>}
    <Button title="Refresh queue" disabled={!online || busy} onPress={() => void refresh()} />
    {queue && (!online || !queueFresh) && <Text>Showing last known queue.</Text>}
    {readError !== "" && <Text accessibilityRole="alert">{readError}</Text>}
    {actionError !== "" && <Text accessibilityRole="alert">{actionError}</Text>}
    {queue?.paused && <>
      <Text>Queue paused</Text>
      <Button title="Resume queue" disabled={controlsDisabled || !resumeTarget || Boolean(pendingResume)} onPress={() => {
        if (resumeTarget) queueControl(resume, () => api.resumeQueuedTurns(resumeTarget));
      }} />
    </>}
    {savedControlButton(resume, pendingResume, "resume")}
    {queue?.items.length === 0 && <Text>No queue entries</Text>}
    {queue?.items.map((item) => {
      const cancel: QueueControlAction = { method: "session.cancelQueuedTurn", queueId: item.queueId };
      const editAction: QueueControlAction = { method: "session.editQueuedTurn", queueId: item.queueId };
      const moveAction: QueueControlAction = { method: "session.moveQueuedTurn", queueId: item.queueId };
      const pendingCancel = pendingControl(cancel), pendingEdit = pendingControl(editAction), pendingMove = pendingControl(moveAction);
      const up = queueMoveTarget(queue, item.queueId, "up"), down = queueMoveTarget(queue, item.queueId, "down");
      const editing = edit?.queueId === item.queueId ? edit : undefined;
      const editableRevision = versioned && item.state === "queued" ? item.itemRevision : undefined;
      const editChanged = editing && editableRevision !== editing.itemRevision;
      const originalTurnId = item.state === "started" ? item.turnId : undefined;
      return <View key={item.queueId} style={styles.row}>
        <Text>{stateLabel[item.state]} · {new Date(item.queuedAt).toLocaleString()}</Text>
        {item.promptExcerpt && <Text numberOfLines={3}>{item.promptExcerpt}</Text>}
        {item.reasonCode && <Text>{reasonLabel[item.reasonCode] ?? item.reasonCode}</Text>}
        {originalTurnId && <>
          <Text selectable>Turn {originalTurnId}</Text>
          {canViewOriginalTurn(originalTurnId) && <Button title="View original Turn" disabled={!online || busy || Boolean(disabled)}
            onPress={() => { if (isCurrent()) onViewOriginalTurn(originalTurnId); }} />}
        </>}
        {editableRevision !== undefined && !editing && <Button title="Edit queued task" disabled={controlsDisabled || Boolean(pendingEdit)} onPress={() => setEdit({ queueId: item.queueId, itemRevision: editableRevision, prompt: "" })} />}
        {editing && <>
          <TextInput style={styles.input} accessibilityLabel="Replacement queue input" placeholder="Replace the queued input" multiline maxLength={16 * 1024}
            value={editing.prompt} editable={editableRevision !== undefined && !actionDisabled && !pendingEdit} onChangeText={(text) => setEdit({ ...editing, prompt: text })} />
          {editChanged && <Text>{editableRevision === undefined ? "This task has left the queue." : "This task changed on the Host. Review its current input before saving."}</Text>}
          {editChanged && editableRevision !== undefined && <Button title="Use current task version" disabled={controlsDisabled || Boolean(pendingEdit)}
            onPress={() => setEdit({ ...editing, itemRevision: editableRevision })} />}
          <Button title="Save queued task" disabled={controlsDisabled || Boolean(editChanged || pendingEdit) || !editing.prompt.trim()} onPress={() => queueControl(editAction,
            () => api.editQueuedTurn({ sessionId, queueId: editing.queueId, prompt: editing.prompt, expectedItemRevision: editing.itemRevision }),
            () => setEdit(undefined))} />
          <Button title="Close edit" disabled={busy} onPress={() => setEdit(undefined)} />
        </>}
        {versioned && (up || down) && <View style={styles.moveControls}>
          <Button title="Move up" accessibilityLabel="Move queued task up" disabled={controlsDisabled || !!pendingMove || !up} onPress={() => {
            if (up) queueControl(moveAction, () => api.moveQueuedTurn(up));
          }} />
          <Button title="Move down" accessibilityLabel="Move queued task down" disabled={controlsDisabled || !!pendingMove || !down} onPress={() => {
            if (down) queueControl(moveAction, () => api.moveQueuedTurn(down));
          }} />
        </View>}
        {(item.state === "queued" || item.state === "blocked") && <Button title="Cancel queued task" disabled={controlsDisabled || Boolean(pendingCancel)}
          onPress={() => queueControl(cancel, () => api.cancelQueuedTurn({ sessionId, queueId: item.queueId }))} />}
        {savedControlButton(cancel, pendingCancel, "cancellation")}
        {versioned && savedControlButton(editAction, pendingEdit, "edit")}
        {versioned && savedControlButton(moveAction, pendingMove, "move")}
      </View>;
    })}
  </View>;
}

const styles = StyleSheet.create({
  card: { backgroundColor: "white", borderRadius: 8, padding: 12, gap: 8 },
  title: { fontSize: 16, fontWeight: "600" },
  row: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: "#ccc", paddingTop: 8, gap: 4 },
  moveControls: { flexDirection: "row", flexWrap: "wrap", columnGap: 8 },
  input: { minHeight: 64, borderWidth: 1, borderColor: "#a6afbd", borderRadius: 6, padding: 8 },
});
