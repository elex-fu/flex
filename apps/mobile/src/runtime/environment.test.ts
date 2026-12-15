import { describe, expect, it, vi } from "vitest";
import { ClientError, MemoryClientStore } from "@flyx/client-core";
import type { ClientState } from "@flyx/client-core";
import { AttentionCapability } from "@flyx/mvp-protocol";
import type { NativeClientStore } from "../platform/store";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-linking", () => ({ addEventListener: vi.fn(), getInitialURL: vi.fn(async () => null) }));
vi.mock("expo-notifications", () => ({
  addNotificationResponseReceivedListener: vi.fn(),
  getLastNotificationResponseAsync: vi.fn(async () => null),
  clearLastNotificationResponseAsync: vi.fn(async () => {}),
  setNotificationChannelAsync: vi.fn(async () => null),
  requestPermissionsAsync: vi.fn(async () => ({ granted: true })),
  getExpoPushTokenAsync: vi.fn(async () => ({ data: "ExpoPushToken[fixture-token]" })),
  AndroidImportance: { DEFAULT: 3 },
}));
vi.mock("../platform/expo", () => ({ expoPlatformSignals: { getState: () => ({ online: false, visibility: "visible" }), subscribe: () => () => {} }, nativeFetch: vi.fn(), expoFetchImplementation: vi.fn(), nativeSocketFactory: vi.fn(), openExpoStore: vi.fn() }));
import { MobileEnvironment } from "./environment";
describe("native app-owned Host lifecycle", () => {
  it("releases React observers without stopping and clears a forgotten owner before its profile loads", async () => {
    const store = new MemoryClientStore(); await store.putProfile({ hostId: "host-a", label: "A", hostPublicKey: "pin", signingPublicKey: "sign", fingerprint: "pin", endpoints: [] });
    const app = new MobileEnvironment(store as unknown as NativeClientStore), runtime = app.registry.get("host-a"); vi.spyOn(runtime, "start").mockResolvedValue(); const stop = vi.spyOn(runtime, "stop");
    const observed: unknown[] = [], off = app.observe((client) => observed.push(client)); await app.selectHost("host-a"); expect(runtime.getState().profile).toBeUndefined(); off(); expect(stop).not.toHaveBeenCalled(); expect(app.registry.get("host-a")).toBe(runtime);
    await app.forget("host-a"); expect(app.current).toBeUndefined(); expect(app.registry.peek("host-a")).toBeUndefined(); expect(await store.getProfile("host-a")).toBeUndefined(); expect(await store.getSelectedHost()).toBeUndefined(); expect(observed).toEqual([undefined, runtime]);
  });
  it("installs platform routes only once independently of React mounts", () => {
    const app = new MobileEnvironment(new MemoryClientStore() as unknown as NativeClientStore); app.installPlatformRoutes(); app.installPlatformRoutes(); expect(Linking.addEventListener).toHaveBeenCalledTimes(1); expect(Linking.getInitialURL).toHaveBeenCalledTimes(1);
  });
});

const projectId = "5c75c375-234e-4593-8dad-91fc1ea4649b";
const profile = { hostId: "host-a", label: "A", hostPublicKey: "pin", signingPublicKey: "sign", fingerprint: "pin", endpoints: [] };
const route = { v: 1, hostId: profile.hostId, attentionId: "attention", sessionId: "original-session", turnId: "original-turn", interactionId: "original-approval", version: 1, expiresAt: new Date(Date.now() + 60_000).toISOString() };

async function fixture(connection: ClientState["connection"] = "online") {
  const store = new MemoryClientStore();
  await store.putProfile(profile);
  const app = new MobileEnvironment(store as unknown as NativeClientStore);
  const runtime = app.registry.get(profile.hostId);
  const state: ClientState = { connection, profile, sync: "synced", transportGeneration: 2, pairingRequired: false };
  const listeners = new Set<(state: ClientState) => void>();
  vi.spyOn(runtime, "start").mockResolvedValue();
  vi.spyOn(runtime, "getState").mockImplementation(() => state);
  const observe = vi.spyOn(runtime, "onState").mockImplementation((handler) => {
    listeners.add(handler);
    handler(state);
    return () => listeners.delete(handler);
  });
  vi.spyOn(runtime, "supportsCapability").mockImplementation((capability) => capability === AttentionCapability);
  const selectSession = vi.spyOn(runtime, "selectSession").mockImplementation(async (sessionId) => {
    runtime.replica.begin(sessionId, state.transportGeneration);
  });
  const request = vi.spyOn(runtime, "request");
  const command = vi.spyOn(runtime, "command");
  await app.selectHost(profile.hostId);
  return { app, runtime, store, observe, selectSession, request, command, connect: () => {
    state.connection = "online";
    for (const listener of listeners) listener(state);
  } };
}

describe("native attention take-over", () => {
  it("waits for a cold Host connection and opens the original session even when the approval is stale", async () => {
    const f = await fixture("connecting");
    const shown = vi.fn();
    f.app.onAttention = shown;
    f.request.mockImplementation(async <T>(method: string) => {
      if (method === "session.getSnapshot") return { session: { id: route.sessionId, activityState: "idle" } } as T;
      throw new ClientError("INTERACTION_NOT_FOUND", "The interaction is unavailable");
    });
    const pending = f.app.openAttention(route);
    await vi.waitFor(() => expect(f.observe).toHaveBeenCalledOnce());
    expect(f.selectSession).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    f.connect();
    await expect(pending).resolves.toMatchObject({ status: "stale", route });
    expect(f.selectSession).toHaveBeenCalledExactlyOnceWith(route.sessionId);
    expect(f.request.mock.calls).toEqual([
      ["session.getSnapshot", { sessionId: route.sessionId }],
      ["interaction.get", { sessionId: route.sessionId, interactionId: route.interactionId }],
    ]);
    expect(shown).toHaveBeenCalledOnce();
    expect(f.command).not.toHaveBeenCalled();
  });

  it("resolves the last notification response to the original pending approval on cold start", async () => {
    const f = await fixture("connecting");
    const shown = vi.fn();
    f.app.onAttention = shown;
    f.request.mockImplementation(async <T>(method: string) => {
      if (method === "session.getSnapshot") {
        return { session: { id: route.sessionId, activityState: "waiting_approval" }, activeTurn: { id: route.turnId } } as T;
      }
      expect(method).toBe("interaction.get");
      return {
        kind: "approval", interactionId: route.interactionId, sessionId: route.sessionId, turnId: route.turnId,
        version: route.version, expiresAt: route.expiresAt, createdAt: new Date().toISOString(),
        status: "pending", deliveryState: "none", evidenceKind: "native_request", responseAvailable: true,
        allowedActions: ["allow_once", "deny"], request: { toolName: "fixture" },
      } as T;
    });
    const response: Notifications.NotificationResponse = {
      actionIdentifier: "notification-tap",
      notification: {
        date: Date.now(),
        request: {
          identifier: "cold-start",
          trigger: { type: "push" },
          content: { title: "Flyx", subtitle: null, body: null, categoryIdentifier: null, sound: null, data: route },
        },
      },
    };
    vi.mocked(Notifications.getLastNotificationResponseAsync).mockResolvedValueOnce(response);
    const cleared = vi.mocked(Notifications.clearLastNotificationResponseAsync).mockClear();

    f.app.installPlatformRoutes();
    await vi.waitFor(() => expect(f.observe).toHaveBeenCalledOnce());
    expect(shown).not.toHaveBeenCalled();
    expect(cleared).not.toHaveBeenCalled();
    f.connect();
    await vi.waitFor(() => expect(shown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: "ready", route, interaction: expect.objectContaining({ interactionId: route.interactionId, status: "pending" }),
    })));
    expect(cleared).toHaveBeenCalledOnce();
    expect(f.command).not.toHaveBeenCalled();
  });

  it("rejects an inbox entry from a different Host and ignores an older route after selection changes", async () => {
    const f = await fixture("connecting");
    const shown = vi.fn();
    f.app.onAttention = shown;
    await expect(f.app.openAttention({ ...route, hostId: "host-b" }, f.runtime)).rejects.toMatchObject({ code: "ATTENTION_ROUTE_REPLACED" });
    const pending = f.app.openAttention(route);
    const replaced = expect(pending).rejects.toMatchObject({ code: "ATTENTION_ROUTE_REPLACED" });
    await vi.waitFor(() => expect(f.observe).toHaveBeenCalledOnce());
    await f.store.putProfile({ ...profile, hostId: "host-b" });
    vi.spyOn(f.app.registry.get("host-b"), "start").mockResolvedValue();
    await f.app.selectHost("host-b");
    f.connect();
    await replaced;
    expect(f.selectSession).not.toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();
  });

  it("opens the latest manually selected Session when a notification is still starting to open", async () => {
    const f = await fixture();
    const shown = vi.fn();
    f.app.onAttention = shown;

    const pending = f.app.openAttention(route);
    const replaced = expect(pending).rejects.toMatchObject({ code: "ATTENTION_ROUTE_REPLACED" });
    await expect(f.app.selectSession("manual-session", f.runtime)).resolves.toBe(true);
    await replaced;
    expect(f.selectSession).toHaveBeenCalledExactlyOnceWith("manual-session");
    expect(f.request).not.toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();
  });

  it("keeps the manually selected Host when a delayed notification was opening a different Host", async () => {
    const f = await fixture();
    await f.store.putProfile({ ...profile, hostId: "host-b" });
    const saveHost = f.store.setSelectedHost.bind(f.store);
    let finishPreferenceWrite!: () => void;
    const preferenceWrite = new Promise<void>((resolve) => { finishPreferenceWrite = resolve; });
    vi.spyOn(f.store, "setSelectedHost").mockImplementationOnce(async (hostId) => {
      await saveHost(hostId);
      await preferenceWrite;
    });

    const pending = f.app.openAttention({ ...route, hostId: "host-b" });
    const replaced = expect(pending).rejects.toMatchObject({ code: "ATTENTION_ROUTE_REPLACED" });
    await vi.waitFor(async () => expect(await f.store.getSelectedHost()).toBe("host-b"));
    try {
      await expect(f.app.selectSession("manual-session", f.runtime)).resolves.toBe(true);
    } finally {
      finishPreferenceWrite();
    }
    await replaced;
    expect(await f.store.getSelectedHost()).toBe(profile.hostId);
    expect(f.app.current).toBe(f.runtime);
    expect(f.app.registry.peek("host-b")).toBeUndefined();
  });

  it("ignores a late failure from a manually selected Session after a newer selection", async () => {
    const f = await fixture();
    let finishOpening!: () => void;
    const pendingView = new Promise<void>((resolve) => { finishOpening = resolve; });
    f.selectSession.mockImplementationOnce(async (sessionId) => {
      f.runtime.replica.begin(sessionId, f.runtime.getState().transportGeneration);
      await pendingView;
      throw new ClientError("STALE_REPLICA_RESPONSE", "The previous session view was replaced");
    });

    const earlier = f.app.selectSession("first", f.runtime);
    await expect(f.app.selectSession("second", f.runtime)).resolves.toBe(true);
    finishOpening();
    await expect(earlier).resolves.toBe(false);
    expect(f.runtime.replica.getState().sessionId).toBe("second");
  });
});

describe("native device notifications", () => {
  it("registers on explicit permission and persists revisioned device preferences without a token in the Outbox", async () => {
    const f = await fixture();
    let preferences = { mode: "interactions", pushEnabled: false, revision: 4 };
    f.request.mockImplementation(async <T>(method: string, input?: unknown) => {
      if (method === "attention.registerPush") return { subscriptionId: "subscription", platform: "expo", projectId, status: "active", expiresAt: route.expiresAt } as T;
      if (method === "attention.getPreferences") return preferences as T;
      expect(input).toMatchObject({ mode: preferences.mode, expectedRevision: preferences.revision });
      preferences = { ...preferences, pushEnabled: !preferences.pushEnabled, revision: preferences.revision + 1 };
      return preferences as T;
    });
    vi.mocked(Notifications.requestPermissionsAsync).mockClear();
    vi.mocked(Notifications.getExpoPushTokenAsync).mockClear();

    await expect(f.app.setPushEnabled(f.runtime, true, projectId)).resolves.toEqual({ mode: "interactions", pushEnabled: true, revision: 5 });
    expect(Notifications.requestPermissionsAsync).toHaveBeenCalledOnce();
    expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledExactlyOnceWith({ projectId });
    expect(f.request.mock.calls).toEqual([
      ["attention.registerPush", { platform: "expo", tokenType: "expo", projectId, token: "ExpoPushToken[fixture-token]" }],
      ["attention.getPreferences", {}],
      ["attention.setPreferences", { mode: "interactions", pushEnabled: true, expectedRevision: 4 }],
    ]);

    await expect(f.app.setPushEnabled(f.runtime, false)).resolves.toEqual({ mode: "interactions", pushEnabled: false, revision: 6 });
    expect(f.request.mock.calls.slice(3)).toEqual([
      ["attention.getPreferences", {}],
      ["attention.setPreferences", { mode: "interactions", pushEnabled: false, expectedRevision: 5 }],
    ]);
    expect(Notifications.requestPermissionsAsync).toHaveBeenCalledOnce();
    expect(f.command).not.toHaveBeenCalled();
  });

  it("leaves the Host untouched when OS notification permission is denied", async () => {
    const f = await fixture();
    vi.mocked(Notifications.requestPermissionsAsync).mockResolvedValueOnce({ granted: false } as Notifications.NotificationPermissionsStatus);
    vi.mocked(Notifications.getExpoPushTokenAsync).mockClear();
    await expect(f.app.setPushEnabled(f.runtime, true, projectId)).rejects.toMatchObject({ code: "NOTIFICATION_PERMISSION_REQUIRED" });
    expect(Notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("discards an OS permission result after switching Hosts", async () => {
    const f = await fixture();
    let resolvePermission!: (value: Notifications.NotificationPermissionsStatus) => void;
    const permission = vi.mocked(Notifications.requestPermissionsAsync);
    permission.mockClear().mockImplementationOnce(() => new Promise((resolve) => { resolvePermission = resolve; }));
    vi.mocked(Notifications.getExpoPushTokenAsync).mockClear();
    const pending = f.app.setPushEnabled(f.runtime, true, projectId);
    const replaced = expect(pending).rejects.toMatchObject({ code: "CONNECTION_REPLACED" });
    await vi.waitFor(() => expect(permission).toHaveBeenCalledOnce());
    await f.store.putProfile({ ...profile, hostId: "host-b" });
    vi.spyOn(f.app.registry.get("host-b"), "start").mockResolvedValue();
    await f.app.selectHost("host-b");
    resolvePermission({ granted: true } as Notifications.NotificationPermissionsStatus);
    await replaced;
    expect(Notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });
});
