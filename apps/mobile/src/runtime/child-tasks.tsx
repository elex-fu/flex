import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, StyleSheet, Text, TextInput, View } from "react-native";
import type { ClientState, FlyxClient, PendingCommand, ReplicaFence, SessionReplicaState } from "@flyx/client-core";
import { HOST_CHILD_TASK_CAPABILITY } from "@flyx/mvp-protocol";
import type { ChildTaskSummary, CreateChildTaskResponse, WorkspaceSummaryV2 } from "@flyx/mvp-protocol";
import { expoPlatformSignals } from "../platform/expo";
import { canSubmitSavedCommand, confirmedChildCreation, findPendingChildTask } from "./receipt-review";
import { nativeChildTaskSelection, nativeSessionClient, type NativeChildTaskParent } from "./session";

export type NativeChildTaskActions = {
  disabled: boolean;
  commands: readonly PendingCommand[];
  isSelected: () => boolean;
  onCheckReceipt: (commandId: string, sessionId: string) => Promise<void>;
  run: (work: () => Promise<void>) => Promise<void>;
};

type ChildTaskProps = NativeChildTaskActions & {
  client: FlyxClient;
  connection: ClientState;
  replica?: SessionReplicaState | undefined;
  scopes: readonly string[];
  workspaces: readonly WorkspaceSummaryV2[];
  openSession: (sessionId: string) => Promise<void>;
};

const stateLabel: Record<ChildTaskSummary["state"], string> = {
  queued: "Queued",
  blocked: "Blocked",
  running: "Running",
  waiting_approval: "Waiting for approval or input",
  outcome_unknown: "Original result needs checking",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function NativeChildTasks(props: ChildTaskProps) {
  const hostId = props.connection.profile?.hostId;
  const sessionId = props.replica?.sessionId;
  if (!hostId || !sessionId || props.client.getState().profile?.hostId !== hostId || !props.isSelected()
    || !props.scopes.includes("session:read") || !props.client.supportsCapability(HOST_CHILD_TASK_CAPABILITY)) return null;
  return <ChildTaskSection key={JSON.stringify([hostId, sessionId])} {...props} />;
}

function ChildTaskSection({ connection, replica, scopes, ...props }: ChildTaskProps) {
  const view = useMemo(() => nativeChildTaskSelection(connection, replica), [connection, replica]);
  const [parent, setParent] = useState<NativeChildTaskParent>();
  const [expanded, setExpanded] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const activeParent = useRef<string | undefined>(undefined);
  const isParentSelected = useCallback((turnId: string) => activeParent.current === turnId, []);
  const selectParent = (chosen: NativeChildTaskParent) => {
    activeParent.current = chosen.turnId;
    setParent(chosen);
    setChoosing(false);
  };
  return <View style={styles.card}>
    <Text accessibilityRole="header" style={styles.title}>Child tasks</Text>
    <Button title={expanded ? "Hide child tasks" : "Show child tasks"} disabled={props.disabled || !parent && !view?.parents.length} onPress={() => {
      if (expanded) {
        activeParent.current = undefined;
        setExpanded(false);
        setChoosing(false);
      } else {
        const originalParent = parent ?? view?.parents[0];
        if (originalParent) { selectParent(originalParent); setExpanded(true); }
      }
    }} />
    {!parent && view && view.parents.length === 0 && <Text>Run a task or load its history to choose the parent Turn.</Text>}
    {expanded && parent && <>
      <Text selectable>Parent Turn {parent.turnId}</Text>
      {parent.label && <Text numberOfLines={2}>{parent.label}</Text>}
      {view && view.parents.some((choice) => choice.turnId !== parent.turnId) && <Button title={choosing ? "Keep this parent Turn" : "Choose parent Turn"}
        disabled={props.disabled} onPress={() => setChoosing(!choosing)} />}
      {choosing && view?.parents.map((choice) => <Button key={choice.turnId} title={choice.label || choice.turnId}
        accessibilityLabel={`Parent Turn ${choice.turnId}${choice.label ? `, ${choice.label}` : ""}`} disabled={props.disabled}
        onPress={() => selectParent(choice)} />)}
      {view ? <ChildTasksForTurn key={JSON.stringify([view.transportGeneration, view.replicaGeneration, parent.turnId])}
        {...props} hostId={view.hostId} sessionId={view.sessionId} transportGeneration={view.transportGeneration} replicaGeneration={view.replicaGeneration}
        parentTurnId={parent.turnId} parentWorkspaceId={view.workspaceId} writable={view.writable && scopes.includes("session:write")} isParentSelected={isParentSelected} />
        : <Text>Waiting for the Host to refresh the original Turn.</Text>}
    </>}
  </View>;
}

type ChildTasksForTurnProps = Omit<ChildTaskProps, "connection" | "replica" | "scopes"> & ReplicaFence & {
  hostId: string;
  parentTurnId: string;
  parentWorkspaceId: string;
  writable: boolean;
  isParentSelected: (turnId: string) => boolean;
};

function ChildTasksForTurn({ client, hostId, sessionId, transportGeneration, replicaGeneration, parentTurnId, parentWorkspaceId,
  workspaces, writable, disabled, commands, isSelected, isParentSelected, onCheckReceipt, openSession, run }: ChildTasksForTurnProps) {
  const api = useMemo(() => nativeSessionClient(client), [client]);
  const target = useMemo(() => ({ hostId, sessionId, parentTurnId }), [hostId, sessionId, parentTurnId]);
  const [children, setChildren] = useState<ChildTaskSummary[]>();
  const [prompt, setPrompt] = useState("");
  const [workspaceId, setWorkspaceId] = useState<string>();
  const [chooseWorkspace, setChooseWorkspace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const mounted = useRef(false);
  const readInFlight = useRef<symbol | undefined>(undefined);
  const acting = useRef(false);
  const edit = useRef(0);
  const submitted = useRef<{ commandId: string; edit: number } | undefined>(undefined);

  const isCurrent = useCallback(() => {
    const state = client.getState();
    return mounted.current && isSelected() && isParentSelected(parentTurnId) && state.connection === "online" && state.sync === "synced"
      && !state.pairingRequired && state.profile?.hostId === hostId && state.transportGeneration === transportGeneration
      && client.replica.isCurrent({ sessionId, transportGeneration, replicaGeneration });
  }, [client, hostId, isSelected, isParentSelected, parentTurnId, sessionId, transportGeneration, replicaGeneration]);

  const refresh = useCallback(async () => {
    if (!isCurrent() || readInFlight.current || acting.current) return;
    const reading = Symbol();
    readInFlight.current = reading;
    const currentRead = () => readInFlight.current === reading && isCurrent();
    try {
      const list = await api.listChildTasks({ sessionId, parentTurnId });
      if (currentRead()) { setChildren(list.children); setReadError(""); }
    } catch (error) {
      if (currentRead()) setReadError(error instanceof Error ? error.message : "Could not load child tasks");
    } finally {
      if (readInFlight.current === reading) readInFlight.current = undefined;
    }
  }, [api, isCurrent, parentTurnId, sessionId]);

  useEffect(() => {
    mounted.current = true;
    const wake = () => { if (expoPlatformSignals.getState().visibility === "visible") void refresh(); };
    const offPlatform = expoPlatformSignals.subscribe((signal) => {
      if (signal.type === "online" || signal.type === "visibility" && signal.visibility === "visible") wake();
    });
    const offDirectory = client.onSessionDirectoryChanged((generation) => {
      if (generation === transportGeneration) wake();
    });
    wake();
    const clock = expoPlatformSignals.clock;
    const timer = clock.setInterval(wake, 8000);
    return () => {
      mounted.current = false;
      readInFlight.current = undefined;
      offDirectory();
      offPlatform();
      clock.clearInterval(timer);
    };
  }, [client, refresh, transportGeneration]);

  useEffect(() => {
    const previous = submitted.current;
    if (!previous) return;
    const command = commands.find((item) => item.commandId === previous.commandId);
    if (command && confirmedChildCreation(command, target)) {
      submitted.current = undefined;
      if (edit.current === previous.edit) setPrompt("");
    }
  }, [commands, target]);

  const parentWorkspace = workspaces.find((workspace) => workspace.workspaceId === parentWorkspaceId);
  const alternativeWorktrees = workspaces.filter((workspace) => workspace.kind === "worktree" && workspace.workspaceId !== parentWorkspaceId
    && workspace.state === "active" && workspace.repositoryId === parentWorkspace?.repositoryId);
  const chosenWorkspace = alternativeWorktrees.find((workspace) => workspace.workspaceId === workspaceId);
  const writeDisabled = disabled || busy || !writable;
  const pending = findPendingChildTask(commands, target);

  const createChild = (saved?: PendingCommand) => void run(async () => {
    if (writeDisabled || acting.current || !isCurrent()) return;
    if (!saved && (!prompt.trim() || (workspaceId && !chosenWorkspace))) return;
    acting.current = true;
    readInFlight.current = undefined;
    setBusy(true);
    setActionError("");
    try {
      const latest = await client.listPendingCommands();
      if (!isCurrent()) return;
      const original = findPendingChildTask(latest, target);
      if (original && (!saved || original.commandId !== saved.commandId || !canSubmitSavedCommand(original))) {
        throw new Error("Check the original child task receipt before submitting again.");
      }
      if (saved && !original) return;
      let response: CreateChildTaskResponse;
      if (original) response = await client.retryCommand<CreateChildTaskResponse>(original.commandId);
      else {
        const commandId = crypto.randomUUID();
        submitted.current = { commandId, edit: edit.current };
        response = await api.createChildTask({ sessionId, parentTurnId, prompt, workspaceId: chosenWorkspace?.workspaceId ?? parentWorkspaceId }, commandId);
      }
      if (!isCurrent()) return;
      if (response.receipt.state !== "completed") throw new Error("Child task creation awaits confirmation. Check its original receipt.");
      const previous = submitted.current;
      if (previous?.commandId === response.receipt.commandId) {
        submitted.current = undefined;
        if (edit.current === previous.edit) setPrompt("");
      }
    } catch (error) {
      if (isCurrent()) setActionError(error instanceof Error ? error.message : "Could not create the child task");
    } finally {
      acting.current = false;
      if (mounted.current) setBusy(false);
      void refresh();
    }
  });

  return <>
    {writable && <>
      <Text>{workspaceId && !chosenWorkspace ? "The selected workspace is unavailable." : `Workspace · ${chosenWorkspace?.label ?? parentWorkspace?.label ?? parentWorkspaceId}`}</Text>
      {(alternativeWorktrees.length > 0 || workspaceId) && <Button title={chooseWorkspace ? "Hide workspaces" : "Choose child workspace"}
        disabled={writeDisabled} onPress={() => setChooseWorkspace(!chooseWorkspace)} />}
      {chooseWorkspace && <>
        <Button title="Use parent workspace" disabled={writeDisabled} onPress={() => { setWorkspaceId(undefined); setChooseWorkspace(false); }} />
        {alternativeWorktrees.map((workspace) => <Button key={workspace.workspaceId} title={`Use ${workspace.label}`} disabled={writeDisabled}
          onPress={() => { setWorkspaceId(workspace.workspaceId); setChooseWorkspace(false); }} />)}
      </>}
      <TextInput style={styles.input} accessibilityLabel="Child task input" placeholder="Task for this parent Turn" multiline maxLength={16 * 1024}
        value={prompt} editable={!writeDisabled} onChangeText={(value) => { edit.current++; setPrompt(value); }} />
      <Button title="Queue child task" disabled={writeDisabled || !!pending || !prompt.trim() || !!workspaceId && !chosenWorkspace} onPress={() => createChild()} />
    </>}
    {pending && (canSubmitSavedCommand(pending) ? <Button title="Submit saved child task" disabled={writeDisabled} onPress={() => createChild(pending)} />
      : <Button title="Check original child task receipt" disabled={disabled || busy} onPress={() => void run(async () => {
        if (isCurrent()) await onCheckReceipt(pending.commandId, sessionId);
      })} />)}
    <Button title="Refresh child tasks" disabled={disabled || busy} onPress={() => void refresh()} />
    {readError !== "" && <Text accessibilityRole="alert">{readError}{children && " · Showing last known results"}</Text>}
    {actionError !== "" && <Text accessibilityRole="alert">{actionError}</Text>}
    {children?.length === 0 && <Text>No child tasks for this Turn.</Text>}
    {children?.map((child) => <View key={child.sessionId} style={styles.row}>
      <Text>{stateLabel[child.state]} · {workspaces.find((workspace) => workspace.workspaceId === child.workspaceId)?.label ?? child.workspaceId}</Text>
      {child.turnId && <Text selectable>Turn {child.turnId}</Text>}
      {child.reasonCode && <Text>{child.reasonCode}</Text>}
      {child.resultExcerpt && <Text selectable>{child.resultExcerpt}</Text>}
      <Button title="Open child session" disabled={disabled || busy || !!readError} onPress={() => void run(async () => {
        if (isCurrent()) await openSession(child.sessionId);
      })} />
    </View>)}
  </>;
}

const styles = StyleSheet.create({
  card: { backgroundColor: "white", borderRadius: 8, padding: 12, gap: 8 },
  title: { fontSize: 16, fontWeight: "600" },
  row: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: "#ccc", paddingTop: 8, gap: 4 },
  input: { minHeight: 64, borderWidth: 1, borderColor: "#a6afbd", borderRadius: 6, padding: 8 },
});
