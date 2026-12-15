import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_CATALOG_CAPABILITY, SESSION_DIRECTORY_DELTA_CAPABILITY, SESSION_DIRECTORY_DELTA_LIMIT, SESSION_DIRECTORY_WATCH_CAPABILITY, SessionDirectoryWatchRequestSchema, type SessionSummaryV2 } from "@flyx/mvp-protocol";
import { DeviceRegistry } from "../auth/device-registry.js";
import { SessionOrchestrator } from "../session/orchestrator.js";
import { ConnectionGateway, type DuplexTransport } from "./connection-gateway.js";
import type { CatalogRpcPort } from "./rpc-dispatcher.js";

const HOST_ID = "host-test";
const FINGERPRINT = `sha256:${"a".repeat(64)}`;
const open: Array<() => void> = [];

afterEach(() => { while (open.length) open.pop()!(); });

class MemoryTransport implements DuplexTransport {
  readonly id = randomUUID();
  readonly sent: Array<Record<string, unknown>> = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  beforeSend?: (frame: Record<string, unknown>) => Promise<void>;
  private readonly messages = new Set<(frame: string | Uint8Array) => void>();
  private readonly closeHandlers = new Set<(info: { code?: number; reason?: string }) => void>();

  constructor(readonly kind: "direct" | "relay", readonly generation: number) {}

  async send(frame: string | Uint8Array): Promise<void> {
    const decoded = JSON.parse(typeof frame === "string" ? frame : new TextDecoder().decode(frame)) as Record<string, unknown>;
    await this.beforeSend?.(decoded);
    this.sent.push(decoded);
  }

  close(code?: number, reason?: string): void {
    if (this.closes.length) return;
    const info = { ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) };
    this.closes.push(info);
    for (const handler of this.closeHandlers) handler(info);
  }

  onMessage(handler: (frame: string | Uint8Array) => void): () => void {
    this.messages.add(handler);
    return () => this.messages.delete(handler);
  }

  onClose(handler: (info: { code?: number; reason?: string }) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  emit(frame: Record<string, unknown>): void {
    const encoded = JSON.stringify(frame);
    for (const handler of this.messages) handler(encoded);
  }
}

function fixture(catalogPort?: CatalogRpcPort) {
  const orchestrator = new SessionOrchestrator({ workspace: resolve(process.cwd(), "../../packages/claude-fixtures") });
  const devices = new DeviceRegistry(orchestrator.store, HOST_ID);
  const gateway = new ConnectionGateway({
    hostId: HOST_ID,
    fingerprint: FINGERPRINT,
    orchestrator,
    devices,
    bootstrap: () => ({ stable: true }),
    descriptor: () => ({ hostId: HOST_ID }),
    confirmPairing: () => true,
    ...(catalogPort ? { catalogPort } : {}),
  });
  open.push(() => { gateway.close(); devices.close(); orchestrator.close(); });
  return { devices, gateway };
}

const directoryCapabilities = [SESSION_CATALOG_CAPABILITY, SESSION_DIRECTORY_WATCH_CAPABILITY];
const deltaCapabilities = [...directoryCapabilities, SESSION_DIRECTORY_DELTA_CAPABILITY];
function directoryFixture(delta = false) {
  const watchers = new Set<(sessionId: string, membershipChanged: boolean) => void>();
  const readable = new Set(["visible-session"]);
  const readSummary = (sessionId: string): SessionSummaryV2 => ({
    sessionId, workspaceId: "workspace", provider: "codex", providerInstanceId: "provider",
    title: sessionId, status: "active", activityState: "waiting_approval", headSequence: 1, revision: 1,
    residency: "loaded", nativeSessionAvailable: false, createdAt: "", updatedAt: "",
  });
  const catalogPort: CatalogRpcPort = {
    capabilities: () => directoryCapabilities,
    dispatchCatalog: async (frame, context) => {
      if (frame.method !== "session.watchDirectory") return { handled: false };
      const { enabled } = SessionDirectoryWatchRequestSchema.parse(frame.payload);
      context.watchSessionDirectory!(enabled);
      return { handled: true, payload: { watching: enabled } };
    },
    assertActorSession: (_deviceId, sessionId) => {
      if (!readable.has(sessionId)) throw new Error("Session grant denied");
    },
    subscribeDirectory: (listener) => {
      watchers.add(listener);
      return () => { watchers.delete(listener); };
    },
    ...(delta ? { readDirectorySummary: readSummary } : {}),
  };
  const publish = (id: string, membershipChanged = false) => { for (const watcher of watchers) watcher(id, membershipChanged); };
  return { ...fixture(catalogPort), watchers, readable, publish, readSummary };
}

function watchRequest(id: string, enabled: boolean, transportGeneration: number) {
  return { type: "request", id, method: "session.watchDirectory", payload: { enabled }, transportGeneration };
}

async function settle(): Promise<void> {
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
}

function hello(generation: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "client.hello",
    clientId: "client-test",
    hostId: HOST_ID,
    protocol: { min: 2, max: 2 },
    capabilities: [],
    transportGeneration: generation,
    ...extra,
  };
}

describe("ConnectionGateway integration contract", () => {
  it("sends coalesced metadata-only directory hints only for opted-in readers and removes their watch", async () => {
    const f = directoryFixture();
    const device = f.devices.createBrowserDevice({ scopes: ["session:read"] });
    const observer = new MemoryTransport("direct", 1);
    const older = new MemoryTransport("direct", 2);
    const hostReader = f.devices.createBrowserDevice({ scopes: ["host:read"] });
    const denied = new MemoryTransport("direct", 3);
    f.gateway.attach(observer, { deviceId: device.id });
    f.gateway.attach(older, { deviceId: device.id });
    f.gateway.attach(denied, { deviceId: hostReader.id });
    observer.emit(hello(1, { capabilities: directoryCapabilities }));
    older.emit(hello(2, { capabilities: [SESSION_CATALOG_CAPABILITY] }));
    denied.emit(hello(3, { capabilities: directoryCapabilities }));
    await settle();
    f.publish("visible-session");
    expect(f.watchers.size).toBe(0);

    observer.emit(watchRequest("enabled", true, 1));
    observer.emit(watchRequest("enabled-again", true, 1));
    older.emit(watchRequest("old", true, 2));
    denied.emit(watchRequest("no-read", true, 3));
    await settle();
    expect(observer.sent).toContainEqual({ type: "response", id: "enabled-again", ok: true, payload: { watching: true }, transportGeneration: 1 });
    expect(older.sent.find((frame) => frame.id === "old")).toMatchObject({ ok: false, error: { code: "CAPABILITY_REQUIRED" } });
    expect(denied.sent.find((frame) => frame.id === "no-read")).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(f.watchers.size).toBe(1);

    const isHint = (frame: Record<string, unknown>) => frame.type === "session.directory.changed";
    f.publish("hidden-session");
    await settle();
    expect(observer.sent.filter(isHint)).toEqual([]);
    for (let index = 0; index < 40; index++) f.publish("visible-session");
    await settle();
    expect(observer.sent.filter(isHint)).toEqual([{ type: "session.directory.changed", transportGeneration: 1 }]);
    expect(older.sent.filter(isHint)).toEqual([]);
    expect(denied.sent.filter(isHint)).toEqual([]);
    expect(observer.closes).toEqual([]);

    observer.emit(watchRequest("disabled", false, 1));
    await settle();
    expect(observer.sent.find((frame) => frame.id === "disabled")).toMatchObject({ ok: true, payload: { watching: false } });
    f.publish("visible-session");
    await settle();
    expect(observer.sent.filter(isHint)).toHaveLength(1);
    expect(f.watchers.size).toBe(0);

    observer.emit(watchRequest("reopened", true, 1));
    await settle();
    expect(f.watchers.size).toBe(1);
    observer.close(1000, "test close");
    expect(f.watchers.size).toBe(0);
  });

  it("sends authorized summaries to negotiated watchers and invalidates membership and overflow", async () => {
    const f = directoryFixture(true);
    const device = f.devices.createBrowserDevice({ scopes: ["session:read"] });
    const modern = new MemoryTransport("direct", 1);
    const legacy = new MemoryTransport("direct", 2);
    f.gateway.attach(modern, { deviceId: device.id });
    f.gateway.attach(legacy, { deviceId: device.id });
    modern.emit(hello(1, { capabilities: deltaCapabilities }));
    legacy.emit(hello(2, { capabilities: directoryCapabilities }));
    modern.emit(watchRequest("modern", true, 1));
    legacy.emit(watchRequest("legacy", true, 2));
    await settle();
    const changes = (transport: MemoryTransport) => transport.sent.filter((frame) => frame.type === "session.directory.changed");

    f.publish("hidden-session");
    f.publish("visible-session");
    f.publish("visible-session");
    await settle();
    const hint = { type: "session.directory.changed", transportGeneration: 1 };
    expect(changes(modern)).toEqual([{ ...hint, sessions: [f.readSummary("visible-session")] }]);
    expect(changes(legacy)).toEqual([{ ...hint, transportGeneration: 2 }]);

    f.publish("visible-session", true);
    f.publish("visible-session");
    await settle();
    expect(changes(modern).at(-1)).toEqual(hint);
    for (let index = 0; index <= SESSION_DIRECTORY_DELTA_LIMIT; index++) {
      const id = `burst-${index}`;
      f.readable.add(id);
      f.publish(id);
    }
    await settle();
    expect(changes(modern)).toHaveLength(3);
    expect(changes(modern).at(-1)).toEqual(hint);
    expect(modern.closes).toEqual([]);
  });

  it.each([false, true])("drops a queued directory hint if access changes before send (deltas %s)", async (delta) => {
    const f = directoryFixture(delta);
    const device = f.devices.createBrowserDevice();
    const transport = new MemoryTransport("direct", 1);
    f.gateway.attach(transport, { deviceId: device.id });
    transport.emit(hello(1, { capabilities: delta ? deltaCapabilities : directoryCapabilities }));
    transport.emit(watchRequest("watch", true, 1));
    await settle();
    expect(f.watchers.size).toBe(1);

    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolvePromise) => { enter = resolvePromise; });
    const block = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    transport.beforeSend = async (frame) => {
      if (frame.id === "blocked-response") { enter(); await block; }
    };
    transport.emit({ type: "request", id: "blocked-response", method: "host.bootstrap", payload: {}, transportGeneration: 1 });
    await entered;
    f.publish("visible-session");
    await settle();
    f.readable.delete("visible-session");
    release();
    await settle();
    expect(transport.sent.some((frame) => frame.type === "session.directory.changed")).toBe(false);
    expect(transport.closes).toEqual([]);
    f.readable.add("visible-session");
    f.publish("visible-session");
    await settle();
    expect(transport.sent).toContainEqual({ type: "session.directory.changed", transportGeneration: 1,
      ...(delta ? { sessions: [f.readSummary("visible-session")] } : {}) });
  });

  it("keeps v1 Direct requests compatible without adding generation fields", async () => {
    const { devices, gateway } = fixture();
    const device = devices.createBrowserDevice();
    const transport = new MemoryTransport("direct", 0);
    gateway.attach(transport, { deviceId: device.id });

    transport.emit({ type: "request", id: "v1-bootstrap", method: "host.bootstrap", payload: {} });
    await settle();

    expect(transport.sent).toContainEqual({ type: "response", id: "v1-bootstrap", ok: true, payload: { stable: true } });
    expect(transport.sent[0]).not.toHaveProperty("transportGeneration");
    expect(transport.closes).toEqual([]);
  });

  it("never treats a supplied Turn as an untargeted legacy interrupt", async () => {
    const { devices, gateway } = fixture();
    const device = devices.createBrowserDevice();
    const transport = new MemoryTransport("direct", 0);
    gateway.attach(transport, { deviceId: device.id });
    transport.emit({ type: "request", id: "targeted", method: "session.interrupt", commandId: "stop", payload: { turnId: "old-turn" } });
    await settle();
    expect(transport.sent.find((frame) => frame.id === "targeted")).toMatchObject({ ok: false, error: { code: "SESSION_ROUTING_REQUIRED" } });
    expect(transport.closes).toEqual([]);
  });

  it("negotiates v2 generation and fences stale frames", async () => {
    const { devices, gateway } = fixture();
    const device = devices.createBrowserDevice();
    const transport = new MemoryTransport("direct", 3);
    gateway.attach(transport, { deviceId: device.id });

    transport.emit(hello(9, { deviceId: device.id }));
    await settle();
    expect(transport.sent[0]).toMatchObject({ type: "server.hello", protocolVersion: 2, transportGeneration: 9 });

    transport.emit({ type: "request", id: "stale", method: "host.bootstrap", payload: {}, transportGeneration: 8 });
    await settle();
    expect(transport.closes).toContainEqual({ code: 1008, reason: "STALE_GENERATION" });
    expect(transport.sent).toHaveLength(1);
  });

  it("returns an explicit negotiation error before closing incompatible clients", async () => {
    const { gateway } = fixture();
    const transport = new MemoryTransport("relay", 1);
    gateway.attach(transport);

    transport.emit(hello(4, { protocol: { min: 3, max: 3 } }));
    await settle();

    expect(transport.sent).toEqual([{
      type: "protocol.error",
      error: { code: "PROTOCOL_INCOMPATIBLE", message: "No mutually supported protocol version", retryable: false },
    }]);
    expect(transport.closes).toEqual([{ code: 1002, reason: "PROTOCOL_INCOMPATIBLE" }]);
  });

  it("supports Relay NK pairing and hash-fenced refresh rotation", async () => {
    const { devices, gateway } = fixture();
    const grant = devices.createPairingGrant();
    const firstKey = Buffer.alloc(32, 1).toString("base64url");
    const secondKey = Buffer.alloc(32, 2).toString("base64url");
    const pairedTransport = new MemoryTransport("relay", 1);
    gateway.attach(pairedTransport);
    pairedTransport.emit(hello(1));
    pairedTransport.emit({
      type: "request", id: "pair", method: "access.pair", commandId: "pair-command",
      payload: { grant: grant.grant, proposedDevicePublicKey: firstKey }, transportGeneration: 1,
    });
    await settle();
    const paired = pairedTransport.sent.find((frame) => frame.type === "response") as { payload: { deviceId: string; refreshCredential: string } };
    expect(paired.payload.deviceId).toEqual(expect.any(String));
    expect(paired.payload.refreshCredential).toEqual(expect.any(String));

    const refreshTransport = new MemoryTransport("relay", 2);
    gateway.attach(refreshTransport);
    refreshTransport.emit(hello(2));
    refreshTransport.emit({
      type: "request", id: "refresh", method: "access.refresh", commandId: "refresh-command",
      payload: { refreshCredential: paired.payload.refreshCredential, proposedDevicePublicKey: secondKey }, transportGeneration: 2,
    });
    await settle();
    const refreshed = refreshTransport.sent.find((frame) => frame.type === "response") as { payload: { deviceId: string; refreshCredential: string } };
    expect(refreshed.payload.deviceId).toBe(paired.payload.deviceId);
    expect(refreshed.payload.refreshCredential).not.toBe(paired.payload.refreshCredential);
    expect(() => devices.authenticateRefreshCredential(paired.payload.refreshCredential)).toThrowError(/invalid or expired/i);
  });
});
