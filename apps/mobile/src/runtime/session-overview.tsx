import { useEffect, useMemo, useState } from "react";
import { AppState, Button, Pressable, StyleSheet, Text, View } from "react-native";
import { SessionOverview } from "@flyx/client-core";
import type { FlyxClient, SessionOverviewRow } from "@flyx/client-core";

const activityLabels: Record<SessionOverviewRow["activityState"], string> = {
  idle: "Idle",
  running: "Running",
  waiting_approval: "Waiting for input",
  interrupting: "Stopping",
  outcome_unknown: "Result needs checking",
  runtime_unavailable: "Runtime unavailable",
};
const attentionLabels: Record<SessionOverviewRow["attention"][number], string> = {
  approval: "Approval requested",
  question: "Question to answer",
  recovery_blocked: "Recovery blocked",
};

interface Props {
  client: FlyxClient;
  hostId: string;
  selectedSessionId?: string | undefined;
  online: boolean;
  disabled: boolean;
  onOpen(sessionId: string): void;
}

export function NativeSessionOverview({ client, hostId, selectedSessionId, online, disabled, onOpen }: Props) {
  const overview = useMemo(() => new SessionOverview(client, { pageSize: 8 }), [client]);
  const [observed, setObserved] = useState(() => ({ overview, state: overview.getState() }));
  useEffect(() => {
    overview.setVisible(AppState.currentState === "active");
    const off = overview.observe((state) => setObserved({ overview, state }));
    const appState = AppState.addEventListener("change", (value) => overview.setVisible(value === "active"));
    return () => { appState.remove(); off(); };
  }, [overview]);

  const state = observed.overview === overview && observed.state.hostId === hostId ? observed.state : undefined;
  const rows = state?.rows ?? [];
  const stale = !online || state?.status === "stale";
  const canOpen = online && !disabled && state?.status === "ready";
  const unavailable = state?.status === "unsupported";

  return <View style={styles.card} testID="session-overview">
    <View style={styles.header}>
      <Text style={styles.title} accessibilityRole="header">Session overview</Text>
      <Button
        title="Refresh sessions"
        disabled={!online || disabled || unavailable || state?.status === "loading"}
        onPress={() => void overview.refresh()}
      />
    </View>
    {!online && rows.length === 0 && <Text style={styles.secondary}>Connect to read sessions from this Host.</Text>}
    {stale && rows.length > 0 && <Text accessibilityLiveRegion="polite" style={styles.secondary}>Showing last known session status.</Text>}
    {online && state?.status === "loading" && <Text style={styles.secondary}>Loading sessions…</Text>}
    {unavailable && <Text style={styles.secondary}>Session overview is unavailable on this Host.</Text>}
    {online && state?.status === "ready" && rows.length === 0 && <Text style={styles.secondary}>No active sessions.</Text>}
    {online && state?.attentionIncomplete && <Text style={styles.secondary}>Some reminders may be missing.</Text>}
    {!!state?.error && <Text accessibilityRole="alert" style={styles.error}>{state.error}</Text>}
    {rows.map((row) => {
      const selected = row.sessionId === selectedSessionId;
      const title = row.title || "Untitled session";
      const activity = row.residency === "blocked" ? attentionLabels.recovery_blocked : activityLabels[row.activityState];
      const status = [row.workspaceLabel, ...new Set([activity, ...row.attention.map((kind) => attentionLabels[kind])])].join(" · ");
      return <Pressable
        key={row.sessionId}
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${status}`}
        accessibilityState={{ disabled: !canOpen, selected }}
        disabled={!canOpen}
        style={({ pressed }) => [styles.row, selected && styles.selected, pressed && styles.pressed]}
        onPress={() => onOpen(row.sessionId)}
      >
        <Text numberOfLines={1} style={styles.sessionTitle}>{title}</Text>
        <Text numberOfLines={3} style={styles.secondary}>{status}</Text>
      </Pressable>;
    })}
    {!!state?.nextSessionId && <Button title="More sessions" disabled={!canOpen} onPress={() => void overview.loadMore()} />}
  </View>;
}

const styles = StyleSheet.create({
  card: { backgroundColor: "white", borderRadius: 8, padding: 12, gap: 6 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  title: { fontSize: 16, fontWeight: "600", flexShrink: 1 },
  row: { borderWidth: 1, borderColor: "#d5dce6", borderRadius: 6, minHeight: 48, padding: 8, justifyContent: "center" },
  selected: { backgroundColor: "#edf4ff", borderColor: "#6294ce" },
  pressed: { backgroundColor: "#dceafd" },
  sessionTitle: { fontWeight: "600", color: "#182537" },
  secondary: { color: "#43536a" },
  error: { color: "#a72424" },
});
