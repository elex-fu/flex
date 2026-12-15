import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Button, StyleSheet, Text, View } from "react-native";
import { addNotificationReceivedListener } from "expo-notifications";
import type { FlyxClient } from "@flyx/client-core";
import { AttentionCapability, AttentionRouteSchema } from "@flyx/mvp-protocol";
import type { AttentionListResponse, AttentionPreferences, AttentionRoute, AttentionSummary } from "@flyx/mvp-protocol";
import type { MobileEnvironment } from "./environment";

const projectId = process.env.EXPO_PUBLIC_EXPO_PROJECT_ID;
const kindLabels = { approval: "Approval", question: "Question", completion: "Completed turn", recovery_blocked: "Recovery blocked" };
const pendingInteraction = (item: AttentionSummary) => !item.stale && !!item.interactionId
  && (item.kind === "approval" || item.kind === "question") && Date.parse(item.expiresAt) > Date.now();

function routeFor({ v, hostId, attentionId, sessionId, turnId, interactionId, version, expiresAt }: AttentionSummary): AttentionRoute {
  return { v, hostId, attentionId, sessionId, version, expiresAt, ...(turnId ? { turnId } : {}), ...(interactionId ? { interactionId } : {}) };
}

interface Props {
  app: MobileEnvironment;
  client: FlyxClient;
  online: boolean;
  scopes: readonly string[];
  disabled: boolean;
  refreshRevision: number;
  onOpen: (route: AttentionRoute) => void;
}

/** App keys this panel by Host and transport, so pages and preferences follow that connection. */
export function NativeAttentionPanel({ app, client, online, scopes, disabled, refreshRevision, onOpen }: Props) {
  const [page, setPage] = useState<AttentionListResponse>();
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [preferences, setPreferences] = useState<AttentionPreferences>();
  const [pushError, setPushError] = useState("");
  const [updating, setUpdating] = useState(false);
  const pageRequest = useRef(0);
  const preferenceRequest = useRef(0);
  const pushWork = useRef(false);
  const supported = online && client.supportsCapability(AttentionCapability);
  const canRead = supported && scopes.includes("session:read");
  const canConfigure = supported && scopes.includes("access:self");

  const loadPage = useCallback(async (after = 0) => {
    const request = ++pageRequest.current;
    setLoading(true);
    setListError("");
    try {
      const result = await app.attentionClient(client).list({ after, limit: 50, includeAcknowledged: true });
      if (result.hasMore && result.nextAfter <= after) throw new Error("Host attention page did not advance");
      if (request !== pageRequest.current || client !== app.current) return;
      setPage((previous) => after > 0 && previous?.nextAfter === after
        ? { ...result, items: [...previous.items, ...result.items] }
        : result);
    } catch (error) {
      if (request === pageRequest.current && client === app.current)
        setListError(error instanceof Error ? error.message : "Could not load Host attention");
    } finally {
      if (request === pageRequest.current && client === app.current) setLoading(false);
    }
  }, [app, client]);

  const loadPreferences = useCallback(async () => {
    if (pushWork.current) return;
    const request = ++preferenceRequest.current;
    setPushError("");
    try {
      const current = await app.attentionClient(client).getPreferences();
      if (request === preferenceRequest.current && client === app.current) setPreferences(current);
    } catch (error) {
      if (request !== preferenceRequest.current || client !== app.current) return;
      setPreferences(undefined);
      setPushError(error instanceof Error ? error.message : "Could not read device notification preferences");
    }
  }, [app, client]);

  useEffect(() => {
    if (!canRead) { setPage(undefined); setLoading(false); return; }
    void loadPage();
    const foreground = AppState.addEventListener("change", (state) => { if (state === "active") void loadPage(); });
    const received = addNotificationReceivedListener((notification) => {
      const route = AttentionRouteSchema.safeParse(notification.request.content.data);
      if (route.success && route.data.hostId === client.getState().profile?.hostId && AppState.currentState === "active") void loadPage();
    });
    return () => { ++pageRequest.current; foreground.remove(); received.remove(); };
  }, [canRead, client, loadPage, refreshRevision]);

  useEffect(() => {
    if (!canConfigure) { setPreferences(undefined); setUpdating(false); return; }
    void loadPreferences();
    return () => { ++preferenceRequest.current; };
  }, [canConfigure, loadPreferences]);

  async function updatePush(enabled: boolean) {
    if (pushWork.current) return;
    pushWork.current = true;
    const request = ++preferenceRequest.current;
    const current = () => request === preferenceRequest.current && client === app.current;
    setUpdating(true);
    setPushError("");
    try {
      const updated = await app.setPushEnabled(client, enabled, projectId);
      if (current()) setPreferences(updated);
    } catch (error) {
      // A lost response can follow a committed change. Read device state again.
      const preferences = current() ? await app.attentionClient(client).getPreferences().catch(() => undefined) : undefined;
      if (current()) {
        setPreferences(preferences);
        setPushError(preferences?.pushEnabled === enabled ? "" : error instanceof Error ? error.message : "Could not update device notification preferences");
      }
    } finally {
      pushWork.current = false;
      if (current()) setUpdating(false);
    }
  }

  const items = (page?.items ?? []).filter((item) => !item.acknowledged || pendingInteraction(item)).sort((left, right) =>
    Number(pendingInteraction(right)) - Number(pendingInteraction(left)) || right.createdAt.localeCompare(left.createdAt));
  const hasPending = items.some(pendingInteraction);
  return (
    <View style={styles.card}>
      <Text style={styles.title} accessibilityRole="header">Host attention</Text>
      {!online && <Text>Reconnect to check pending approvals and questions.</Text>}
      {online && !supported && <Text>Host attention is unavailable.</Text>}
      {canRead && <>
        <Button title="Refresh attention" disabled={disabled || loading} onPress={() => void loadPage()} />
        {loading && <Text>Loading Host attention…</Text>}
        {!!listError && <Text accessibilityRole="alert">{listError}</Text>}
        {page && !hasPending && !page.hasMore && !loading && !listError && <Text>No pending approvals or questions.</Text>}
        {page?.hasMore && <Button title="Load more attention" disabled={disabled || loading} onPress={() => void loadPage(page.nextAfter)} />}
        {items.map((item) => (
          <View key={item.attentionId} style={styles.entry}>
            <Text>{kindLabels[item.kind]}{pendingInteraction(item) ? " needed" : item.stale ? " · Outdated" : ""}</Text>
            <Text>Session {item.sessionId}</Text>
            <Button title={pendingInteraction(item) ? `Open ${item.kind}` : "Open session"} disabled={disabled} onPress={() => onOpen(routeFor(item))} />
          </View>
        ))}
      </>}
      {canConfigure && <>
        {!!pushError && <Text accessibilityRole="alert">{pushError}</Text>}
        {preferences && <Text>{preferences.pushEnabled ? "Device push is enabled" : "Device push is disabled"}{preferences.pushEnabled && preferences.mode === "none" ? " · Host attention is muted" : ""}</Text>}
        {page?.unavailable === true && <Text>Host push delivery is unavailable.</Text>}
        {!projectId && page?.unavailable !== true && <Text>Push setup is unavailable in this app build.</Text>}
        {preferences?.pushEnabled
          ? <Button title="Disable Host notifications" disabled={disabled || updating} onPress={() => void updatePush(false)} />
          : preferences && projectId && page?.unavailable !== true
            ? <Button title="Enable Host notifications" disabled={disabled || updating} onPress={() => void updatePush(true)} />
            : !preferences && !!pushError && <Button title="Check notification preferences" disabled={disabled || updating} onPress={() => void loadPreferences()} />}
      </>}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: "white", borderRadius: 8, padding: 12, gap: 8 },
  title: { fontSize: 16, fontWeight: "600" },
  entry: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: "#a6afbd", paddingTop: 8, gap: 4 },
});
