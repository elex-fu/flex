import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { Button, StyleSheet, Text, View } from "react-native";
import type { CheckpointClient, ClientState, FlyxClient, ReplicaFence, SessionReplicaState } from "@flyx/client-core";
import { CHECKPOINT_REVERT_PROGRESS_CAPABILITY, type CheckpointRevertProgress } from "@flyx/mvp-protocol";
import { expoPlatformSignals } from "../platform/expo";

const stages: Record<CheckpointRevertProgress["stage"], string> = {
  validated: "Scope verified",
  safety_captured: "Safety checkpoint captured",
  workspace_restored: "Workspace and index restored",
  provider_rewound: "Provider conversation rewound",
  projection_committed: "Reverted session view committed",
  partial_failure: "Partial failure",
};

const statuses: Record<CheckpointRevertProgress["status"], string> = {
  queued: "Queued",
  running: "Running",
  blocked: "Blocked",
  completed: "Completed",
  rolled_back: "Rolled back to safety checkpoint",
};

type ReadPort = Pick<CheckpointClient, "getRevertProgress">;
type ProgressScope = ReplicaFence & { hostId: string };
type Props = {
  api: ReadPort;
  client: FlyxClient;
  connection: ClientState;
  replica?: SessionReplicaState | undefined;
  scopes: readonly string[];
  isSelected: () => boolean;
};

export function NativeRevertProgress({ api, client, connection, replica, scopes, isSelected }: Props) {
  const hostId = connection.profile?.hostId;
  if (!hostId || !replica?.sessionId || connection.pairingRequired || client.getState().profile?.hostId !== hostId
    || !isSelected() || !scopes.includes("session:read")) return null;
  const supported = client.supportsCapability(CHECKPOINT_REVERT_PROGRESS_CAPABILITY);
  // The connection clears the old hello during reconnect. Keep the selected
  // operation until a new hello confirms the capability has been removed.
  if (!supported && client.getNegotiatedHello()) return null;
  const { sessionId, transportGeneration, replicaGeneration } = replica;
  const online = supported && connection.connection === "online" && connection.transportGeneration === transportGeneration;
  return <RevertProgressPanel key={JSON.stringify([hostId, sessionId])} api={api} client={client}
    scope={{ hostId, sessionId, transportGeneration, replicaGeneration }} supported={supported} online={online} isSelected={isSelected} />;
}

function RevertProgressPanel({ api, client, scope, supported, online, isSelected }: {
  api: ReadPort; client: FlyxClient; scope: ProgressScope; supported: boolean; online: boolean; isSelected: () => boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const operationId = useRef<string | undefined>(undefined);
  if (!supported) return null;
  return <View style={styles.card}>
    <Button title={expanded ? "Hide revert progress" : "Show revert progress"} onPress={() => {
      if (!expanded) operationId.current = undefined;
      setExpanded(!expanded);
    }} />
    {expanded && <SelectedRevertProgress key={JSON.stringify([scope.transportGeneration, scope.replicaGeneration])}
      api={api} client={client} scope={scope} online={online} isSelected={isSelected} operationId={operationId} />}
  </View>;
}

function SelectedRevertProgress({ api, client, scope: { hostId, sessionId, transportGeneration, replicaGeneration }, online, isSelected, operationId }: {
  api: ReadPort; client: FlyxClient; scope: ProgressScope; online: boolean; isSelected: () => boolean; operationId: RefObject<string | undefined>;
}) {
  const [operation, setOperation] = useState<CheckpointRevertProgress | null>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef<symbol | undefined>(undefined);
  const mounted = useRef(false);
  const poll = operation?.status !== "completed" && operation?.status !== "rolled_back";

  const isCurrent = useCallback(() => {
    const live = client.getState();
    return mounted.current && isSelected() && live.connection === "online" && !live.pairingRequired && live.profile?.hostId === hostId
      && live.transportGeneration === transportGeneration && client.replica.isCurrent({ sessionId, transportGeneration, replicaGeneration })
      && client.supportsCapability(CHECKPOINT_REVERT_PROGRESS_CAPABILITY);
  }, [client, hostId, isSelected, sessionId, transportGeneration, replicaGeneration]);

  const refresh = useCallback(async () => {
    if (!isCurrent() || inFlight.current) return;
    const token = Symbol();
    inFlight.current = token;
    setLoading(true);
    const currentRead = () => inFlight.current === token && isCurrent();
    try {
      const target = operationId.current;
      const next = await api.getRevertProgress({ sessionId, ...(target ? { operationId: target } : {}) });
      if (!currentRead()) return;
      operationId.current = next.operation?.operationId ?? target;
      setOperation(next.operation);
      setError("");
    } catch (failure) {
      if (currentRead()) setError(failure instanceof Error ? failure.message : "Could not load revert progress");
    } finally {
      if (inFlight.current === token) {
        inFlight.current = undefined;
        if (mounted.current) setLoading(false);
      }
    }
  }, [api, isCurrent, operationId, sessionId]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; inFlight.current = undefined; };
  }, []);

  useEffect(() => {
    if (!online || !poll) return;
    const wake = () => { if (expoPlatformSignals.getState().visibility === "visible") void refresh(); };
    const off = expoPlatformSignals.subscribe((signal) => {
      if (signal.type === "online" || (signal.type === "visibility" && signal.visibility === "visible")) wake();
    });
    const clock = expoPlatformSignals.clock;
    const timer = clock.setInterval(wake, 8000);
    wake();
    return () => {
      off();
      clock.clearInterval(timer);
    };
  }, [online, poll, refresh]);

  return <>
    <Button title="Refresh revert progress" disabled={!online || loading} onPress={() => void refresh()} />
    {!online && <Text>Connect to refresh revert progress.</Text>}
    {online && loading && operation === undefined && <Text accessibilityLiveRegion="polite">Reading revert progress…</Text>}
    {error !== "" && <Text accessibilityRole="alert">{error}</Text>}
    {online && operation === null && !error && <Text>No recorded revert operation.</Text>}
    {operation && <>
      {(!online || !!error) && <Text>Last known revert progress</Text>}
      <Text accessibilityLiveRegion="polite">{statuses[operation.status]} · {stages[operation.stage]} · {operation.appliedSteps}/{operation.totalSteps} steps applied</Text>
      <Text>{operation.mode === "revert" ? "Workspace, index and Provider conversation" : "Workspace and index"}</Text>
      {operation.errorCode && <Text accessibilityRole="alert">{operation.errorCode}</Text>}
      {operation.recoveryRequired && <Text>Recovery required</Text>}
      <Text selectable>Operation {operation.operationId}</Text>
    </>}
  </>;
}

const styles = StyleSheet.create({ card: { backgroundColor: "white", borderRadius: 8, padding: 12, gap: 8 } });
