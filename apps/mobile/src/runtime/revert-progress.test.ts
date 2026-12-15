import { expect, it, vi } from "vitest";
import type { ClientState, FlyxClient, SessionReplicaState } from "@flyx/client-core";
import { CHECKPOINT_REVERT_PROGRESS_CAPABILITY } from "@flyx/mvp-protocol";
import { NativeRevertProgress } from "./revert-progress";

vi.mock("react-native", () => ({ Button: "Button", Text: "Text", View: "View", StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock("../platform/expo", () => ({ expoPlatformSignals: {} }));

it("keeps the Host and Session panel identity while reconnecting and waits for negotiated read access", () => {
  const profile: NonNullable<ClientState["profile"]> = { hostId: "host-a", label: "A", fingerprint: "fingerprint", hostPublicKey: "key", signingPublicKey: "key", endpoints: [] };
  const online: ClientState = { connection: "online", sync: "synced", transportGeneration: 3, pairingRequired: false, profile };
  const replica: SessionReplicaState = { sessionId: "session-a", replicaGeneration: 6, transportGeneration: 3, mode: "canonical", sync: "synced", stale: false,
    interactionsAuthoritative: true, items: [], loadedWindow: { hasOlder: false } };
  let capabilities: string[] | undefined = [CHECKPOINT_REVERT_PROGRESS_CAPABILITY];
  const client = {
    getState: () => online,
    getNegotiatedHello: () => capabilities === undefined ? undefined : { capabilities },
    supportsCapability: (name: string) => capabilities?.includes(name) ?? false,
  } as unknown as FlyxClient;
  const getRevertProgress = vi.fn(async () => ({ sessionId: "session-a", operation: null }));
  const view = (connection: ClientState, selected: SessionReplicaState, scopes = ["session:read"]) =>
    NativeRevertProgress({ api: { getRevertProgress }, client, connection, replica: selected, scopes, isSelected: () => true });

  const first = view(online, replica);
  expect(first?.props).toMatchObject({ supported: true, online: true });
  capabilities = undefined;
  const reconnecting = view({ ...online, connection: "reconnecting", transportGeneration: 4 },
    { ...replica, transportGeneration: -1, replicaGeneration: 7, stale: true });
  expect(reconnecting?.key).toBe(first?.key);
  expect(reconnecting?.type).toBe(first?.type);
  expect(reconnecting?.props).toMatchObject({ supported: false, online: false });

  capabilities = [CHECKPOINT_REVERT_PROGRESS_CAPABILITY];
  const reconnected = view({ ...online, transportGeneration: 4 }, { ...replica, transportGeneration: 4, replicaGeneration: 8 });
  expect(reconnected?.key).toBe(first?.key);
  expect(reconnected?.props).toMatchObject({ supported: true, online: true });
  expect(view(online, { ...replica, sessionId: "session-b" })?.key).not.toBe(first?.key);
  expect(view(online, replica, [])).toBeNull();
  capabilities = [];
  expect(view(online, replica)).toBeNull();
  expect(getRevertProgress).not.toHaveBeenCalled();
});
