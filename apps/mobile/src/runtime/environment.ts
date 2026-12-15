import { AttentionClient, FlyxClient, HostRuntimeRegistry, ClientError, DraftStore, revalidateAttentionRoute } from "@flyx/client-core";
import type { AttentionRouteResolution, ReplicaFence } from "@flyx/client-core";
import { AttentionCapability, AttentionRouteSchema, InteractionSchema, SESSION_CATALOG_CAPABILITY } from "@flyx/mvp-protocol";
import type { AttentionPreferences } from "@flyx/mvp-protocol";
import { z } from "zod";
import { Platform } from "react-native";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { expoFetchImplementation, expoPlatformSignals, nativeFetch, nativeSocketFactory, openExpoStore } from "../platform/expo";
import { pairNativeDirect } from "../platform/transport";
import { parseNativePairing } from "../platform/pairing";
import { nativeSessionClient, readSessionSnapshot } from "./session";
import type { NativeClientStore } from "../platform/store";

function routeReplaced(): ClientError {
  return new ClientError("ATTENTION_ROUTE_REPLACED", "The selected Host or session changed");
}

function waitForAttentionConnection(client: FlyxClient, signal: AbortSignal): Promise<void> {
  let off: (() => void) | undefined;
  let cancel: (() => void) | undefined;
  return new Promise<void>((resolve, reject) => {
    cancel = () => reject(routeReplaced());
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    off = client.onState((state) => {
      if (state.connection === "online") resolve();
      if (state.connection === "failed" || state.connection === "closed")
        reject(new ClientError(state.error?.code ?? "NOT_CONNECTED", state.error?.message ?? "Reconnect to the Host to open this notification"));
    });
  }).finally(() => {
    off?.();
    if (cancel) signal.removeEventListener("abort", cancel);
  });
}

export class MobileEnvironment {
  readonly registry: HostRuntimeRegistry;
  readonly drafts: DraftStore;
  current: FlyxClient | undefined;
  private observers = new Set<(client: FlyxClient | undefined) => void>();
  private selection = 0;
  private pairingWork: { input: string; promise: Promise<void> } | undefined;
  private seenLinks = new Set<string>();
  private routesInstalled = false;
  private attentionRoute: { hostId: string; controller: AbortController } | undefined;
  onError: (error: unknown) => void = () => {};
  onAttention: (result: AttentionRouteResolution) => void = () => {};
  constructor(readonly store: NativeClientStore) {
    this.drafts = new DraftStore(store);
    this.registry = new HostRuntimeRegistry((hostId) => new FlyxClient({ hostId, store, platformSignals: expoPlatformSignals, clock: expoPlatformSignals.clock, fetch: nativeFetch, socketFactory: nativeSocketFactory, appOrigin: "flyx://app" }));
  }
  observe(handler: (client: FlyxClient | undefined) => void): () => void { this.observers.add(handler); handler(this.current); return () => { this.observers.delete(handler); }; }
  private emit(): void { for (const handler of this.observers) handler(this.current); }
  async selectHost(hostId: string): Promise<void> {
    this.attentionRoute?.controller.abort();
    const selection = ++this.selection;
    if (!await this.store.getProfile(hostId)) throw new ClientError("HOST_NOT_FOUND", "Saved Host does not exist");
    if (selection !== this.selection) return;
    await this.store.setSelectedHost(hostId);
    if (selection !== this.selection) return;
    this.current = this.registry.get(hostId); this.emit();
    await this.registry.setDesiredHost(hostId);
  }
  async selectSession(sessionId: string, client: FlyxClient): Promise<boolean> {
    const { profile, connection, transportGeneration, pairingRequired } = client.getState();
    if (client !== this.current || !profile || pairingRequired || connection !== "online") return false;

    const attention = this.attentionRoute;
    // A pending route to another Host may already be writing the saved Host preference.
    const restoreHost = attention && !attention.controller.signal.aborted && attention.hostId !== profile.hostId
      ? this.selectHost(profile.hostId)
      : undefined;
    attention?.controller.abort();
    const selection = this.selection;
    const opening = client.selectSession(sessionId);
    const fence = client.replica.currentFence();
    const current = () => {
      const state = client.getState();
      return selection === this.selection && client === this.current && state.profile?.hostId === profile.hostId
        && state.transportGeneration === transportGeneration && state.connection === "online" && !state.pairingRequired
        && (!fence || client.replica.isCurrent(fence));
    };
    try {
      await Promise.all([opening, restoreHost]);
      return current() && fence?.sessionId === sessionId;
    } catch (error) {
      if (current()) throw error;
      return false;
    }
  }
  pair(input: string): Promise<void> {
    if (this.pairingWork) {
      if (this.pairingWork.input === input) return this.pairingWork.promise;
      return Promise.reject(new ClientError("PAIRING_BUSY", "Wait for the current pairing attempt"));
    }
    this.attentionRoute?.controller.abort();
    const selection = ++this.selection;
    const assertCurrent = () => { if (selection !== this.selection) throw new ClientError("CONNECTION_REPLACED", "Pairing was cancelled by a newer selection"); };
    const promise = this.pairOnce(input, assertCurrent).finally(() => { if (this.pairingWork?.promise === promise) this.pairingWork = undefined; });
    this.pairingWork = { input, promise }; return promise;
  }
  private async pairOnce(input: string, assertCurrent: () => void): Promise<void> {
    const { decoded, profile, fragment } = await parseNativePairing(input, this.store);
    assertCurrent(); this.registry.closeHost(profile.hostId);
    if (decoded.kind === "direct") await pairNativeDirect(profile, decoded.offer.endpoint, decoded.offer.grant, this.store, expoFetchImplementation, nativeSocketFactory, assertCurrent);
    else await this.registry.get(profile.hostId).pair(fragment, "Flyx native device");
    assertCurrent(); await this.selectHost(profile.hostId);
  }
  async forget(hostId: string): Promise<void> {
    this.attentionRoute?.controller.abort();
    this.selection++;
    if (this.current && this.registry.peek(hostId) === this.current) { this.current = undefined; this.emit(); }
    await this.registry.forgetLocalHost(hostId);
  }
  async openAttention(value: unknown, fromInbox?: FlyxClient): Promise<AttentionRouteResolution> {
    const route = AttentionRouteSchema.parse(value);
    if (fromInbox && (fromInbox !== this.current || fromInbox.getState().profile?.hostId !== route.hostId)) throw routeReplaced();
    this.attentionRoute?.controller.abort();
    const selected = this.current?.getState().profile?.hostId === route.hostId ? undefined : this.selectHost(route.hostId);
    const selection = this.selection, controller = new AbortController();
    const opening = { hostId: route.hostId, controller };
    this.attentionRoute = opening;
    try {
      if (selected) await selected;
      const client = this.current;
      const assertSelected = () => {
        if (controller.signal.aborted || selection !== this.selection || client !== this.current || client !== this.registry.peek(route.hostId)) throw routeReplaced();
      };
      assertSelected();
      if (!client) throw routeReplaced();
      if (fromInbox && client.getState().connection !== "online") throw new ClientError("NOT_CONNECTED", "Reconnect to the Host to open attention");
      await waitForAttentionConnection(client, controller.signal);
      const generation = client.getState().transportGeneration;
      let fence: ReplicaFence | undefined;
      const assertCurrent = () => {
        assertSelected();
        const state = client.getState();
        if (state.connection !== "online" || state.transportGeneration !== generation || state.profile?.hostId !== route.hostId
          || (fence && !client.replica.isCurrent(fence))) throw routeReplaced();
      };
      assertCurrent();
      const result = await revalidateAttentionRoute(route, {
        getSession: async (_hostId, sessionId) => {
          const selectingSession = client.selectSession(sessionId);
          fence = client.replica.currentFence();
          await selectingSession;
          assertCurrent();
          if (fence?.sessionId !== sessionId) throw routeReplaced();
          const snapshot = client.supportsCapability(SESSION_CATALOG_CAPABILITY)
            ? await nativeSessionClient(client).getSnapshot({ sessionId })
            : await client.request<unknown>("session.getSnapshot", { sessionId });
          assertCurrent();
          const parsed = readSessionSnapshot(snapshot, sessionId);
          return { id: parsed.sessionId, ...(parsed.activeTurnId ? { activeTurnId: parsed.activeTurnId } : {}) };
        },
        getInteraction: async (_hostId, sessionId, interactionId) => {
          try {
            const interaction = await client.request("interaction.get", { sessionId, interactionId });
            assertCurrent();
            return InteractionSchema.parse(interaction);
          } catch (error) {
            assertCurrent();
            if (error instanceof ClientError && error.code === "INTERACTION_NOT_FOUND") return undefined;
            throw error;
          }
        },
      });
      assertCurrent();
      this.onAttention(result);
      return result;
    } finally {
      if (this.attentionRoute === opening) this.attentionRoute = undefined;
    }
  }
  attentionClient(client = this.current): AttentionClient {
    const hostId = client?.getState().profile?.hostId;
    if (!client || !hostId) throw new ClientError("NOT_CONNECTED", "Connect a Host first");
    return new AttentionClient({ hostId, request: (method, payload, commandId) => commandId ? client.command(method, payload, commandId) : client.request(method, payload) });
  }
  async setPushEnabled(client: FlyxClient, enabled: boolean, projectId?: string): Promise<AttentionPreferences> {
    const { hostId } = client.getState().profile ?? {}, generation = client.getState().transportGeneration, selection = this.selection;
    const assertCurrent = () => {
      const state = client.getState();
      if (selection !== this.selection || client !== this.current || state.profile?.hostId !== hostId || state.transportGeneration !== generation)
        throw new ClientError("CONNECTION_REPLACED", "Host selection changed while updating notifications");
      if (!hostId || state.connection !== "online" || !client.supportsCapability(AttentionCapability)) throw new ClientError("NOT_CONNECTED", "Connect to a Host with attention support");
    };
    assertCurrent();
    const attention = this.attentionClient(client);
    if (enabled) {
      const project = z.uuid().safeParse(projectId);
      if (!project.success) throw new ClientError("PUSH_PROJECT_UNAVAILABLE", "This app needs an Expo project to enable notifications");
      if (Platform.OS === "android") await Notifications.setNotificationChannelAsync("flyx-attention", { name: "Flyx Host attention", importance: Notifications.AndroidImportance.DEFAULT });
      assertCurrent();
      const permission = await Notifications.requestPermissionsAsync();
      if (!permission.granted) throw new ClientError("NOTIFICATION_PERMISSION_REQUIRED", "Notification permission was not granted");
      assertCurrent();
      const token = await Notifications.getExpoPushTokenAsync({ projectId: project.data });
      assertCurrent();
      // Attention RPC has no command receipt, and the device token stays out of the local Outbox.
      const subscription = await attention.registerPush({ platform: "expo", tokenType: "expo", token: token.data, projectId: project.data });
      if (subscription.status !== "active" || subscription.projectId !== project.data)
        throw new ClientError("PUSH_SUBSCRIPTION_UNAVAILABLE", "The Host has no active subscription for this project");
      assertCurrent();
    }
    const preferences = await attention.getPreferences();
    assertCurrent();
    if (preferences.pushEnabled === enabled) return preferences;
    const updated = await attention.setPreferences({ mode: preferences.mode, pushEnabled: enabled, expectedRevision: preferences.revision });
    assertCurrent();
    return updated;
  }
  installPlatformRoutes(): void {
    if (this.routesInstalled) return; this.routesInstalled = true;
    const process = (url: string) => {
      if (this.seenLinks.has(url)) return; this.seenLinks.add(url);
      if (this.seenLinks.size > 8) this.seenLinks.delete(this.seenLinks.values().next().value!);
      void this.pair(url).catch((error: unknown) => this.onError(error));
    };
    Linking.addEventListener("url", (event) => process(event.url));
    void Linking.getInitialURL().then((url) => { if (url) process(url); }).catch((error: unknown) => this.onError(error));
    const handled = new Set<string>();
    let latest: string | undefined;
    const respond = (response: Notifications.NotificationResponse) => {
      const id = response.notification.request.identifier;
      if (handled.has(id)) return; handled.add(id);
      latest = id;
      if (handled.size > 128) handled.delete(handled.values().next().value!);
      void this.openAttention(response.notification.request.content.data).catch((error: unknown) => {
        if (!(error instanceof ClientError && error.code === "ATTENTION_ROUTE_REPLACED")) this.onError(error);
      }).finally(() => {
        if (latest === id) void Notifications.clearLastNotificationResponseAsync().catch((error: unknown) => this.onError(error));
      });
    };
    Notifications.addNotificationResponseReceivedListener(respond);
    void Notifications.getLastNotificationResponseAsync().then((response) => { if (response && latest === undefined) respond(response); }).catch((error: unknown) => this.onError(error));
  }
}
let environment: Promise<MobileEnvironment> | undefined;
/** App entry owns the desired runtime. React mounts only attach observers. */
export function getMobileEnvironment(): Promise<MobileEnvironment> {
  return environment ??= openExpoStore().then(async (store) => {
    const app = new MobileEnvironment(store);
    const selected = await store.getSelectedHost();
    if (selected) void app.selectHost(selected).catch((error: unknown) => app.onError(error));
    app.installPlatformRoutes(); return app;
  });
}
