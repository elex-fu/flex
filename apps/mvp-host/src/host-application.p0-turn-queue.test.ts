import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  HOST_TURN_QUEUE_CAPABILITY,
  HOST_TURN_QUEUE_CONTROL_CAPABILITY,
  ListQueuedTurnsResponseSchema,
  ResumeQueuedTurnsResponseSchema,
  SESSION_CATALOG_CAPABILITY,
  SessionExecutionResponseV2Schema,
  TurnQueueItemResponseSchema,
} from "@flyx/mvp-protocol";
import { afterEach, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { removeFixture, temporaryRepository } from "./checkpoint/test-support.js";
import { parseConnectivityConfig } from "./connectivity/config.js";
import { createHostApplication } from "./host-application.js";
import { getHostIdentityMirror, loadOrCreateHostIdentity } from "./identity/host-identity.js";
import { HostActivationLoad, observeLocalWorkspace, providerLocalFacts, type ActivationLoadFacts } from "./lifecycle/host-activation-load.js";
import { HostActivationService } from "./lifecycle/host-activation-service.js";
import { HostOwnerLock } from "./lifecycle/host-owner.js";
import { macosManagedGitOptions } from "./lifecycle/macos-managed-execution.js";
import type { ProviderAdapter, ProviderOutcome } from "./provider/types.js";
import { inspectCatalogStartupReadiness } from "./session/catalog-startup-readiness.js";
import { SessionOrchestrator } from "./session/orchestrator.js";
import { createActivationOperationStore } from "./storage/activation-store.js";
import { openOwned } from "./storage/open-store.js";
import { rawWorkspaceGitQuery, trustedFixtureGit } from "./test-support/managed-git-fixtures.js";
import { WorkspaceRegistry } from "./workspace/workspace-registry.js";

const closes: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

type Frame = { id?: string; type: string; ok?: boolean; payload?: unknown; error?: { code: string }; capabilities?: string[] };
type Host = Awaited<ReturnType<typeof createHostApplication>>;
type Browser = { cookie: string; deviceId: string; socket: WebSocket; request(method: string, payload?: unknown, commandId?: string): Promise<Frame> };
const localAddress = "http://127.0.0.1:4173";

function succeeded(frame: Frame): unknown {
  expect(frame.error).toBeUndefined();
  expect(frame.ok).toBe(true);
  return frame.payload;
}

async function connect(host: Host, hostId: string, generation: number, options: { cookie?: string; scopes?: string[]; queueControl?: boolean } = {}): Promise<Browser> {
  const address = await host.start(), auth = host.server.auth;
  let cookie = options.cookie;
  if (!cookie) {
    let token: string;
    if (options.scopes) {
      token = randomUUID();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      host.catalog.store.createPairingGrant(createHash("sha256").update(token).digest("hex"), expiresAt, randomUUID(), { hostId, scopes: options.scopes });
    } else token = auth.activeQrPairingToken();
    cookie = auth.createBrowserSession(await auth.exchangePairingToken(token, `p0-device-${generation}`));
  }
  const subject = auth.sessionSubject(cookie)!;
  const deviceId = host.devices.getDeviceForAuthSession(subject)!.id;
  const url = new URL("/api/ws", address);
  url.searchParams.set("ticket", auth.issueTicket(subject));
  const requestSocket = new Socket();
  closes.push(() => { requestSocket.destroy(); });
  const socket = await host.server.app.injectWS(`${url.pathname}${url.search}`, {
    headers: { origin: address, host: url.host }, socket: requestSocket,
  });
  closes.push(() => { socket.terminate(); });

  const exchange = (payload: Record<string, unknown>, matches: (frame: Frame) => boolean) => new Promise<Frame>((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (matches(frame)) { cleanup(); resolve(frame); }
    };
    const onClose = () => { cleanup(); reject(new Error("Socket closed while waiting for Host response")); };
    const cleanup = () => { socket.off("message", onMessage); socket.off("close", onClose); };
    socket.on("message", onMessage);
    socket.once("close", onClose);
    socket.send(JSON.stringify({ ...payload, transportGeneration: generation }));
  });
  const queueControls = options.queueControl === false ? [] : [HOST_TURN_QUEUE_CONTROL_CAPABILITY];
  const hello = await exchange({ type: "client.hello", clientId: randomUUID(), hostId, deviceId, protocol: { min: 2, max: 2 },
    capabilities: [SESSION_CATALOG_CAPABILITY, HOST_TURN_QUEUE_CAPABILITY, ...queueControls] }, (frame) => frame.type === "server.hello");
  expect(hello.capabilities).toEqual(expect.arrayContaining([HOST_TURN_QUEUE_CAPABILITY, HOST_TURN_QUEUE_CONTROL_CAPABILITY]));
  return { cookie, deviceId, socket,
    request: (method, payload = {}, commandId) => {
      const id = randomUUID();
      return exchange({ type: "request", id, method, payload, ...(commandId ? { commandId } : {}) }, (frame) => frame.type === "response" && frame.id === id);
    },
  };
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "flyx-p0-turn-queue-")));
  closes.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = realpathSync(await temporaryRepository());
  closes.push(() => removeFixture(workspace));
  mkdirSync(join(root, "data"));
  const databasePath = join(root, "data", "host.sqlite"), identityDirectory = join(root, "data", "identity");
  const executable = join(root, "provider");
  writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const capabilities = ["streamingText", "workspaceWrite", "interrupt"];
  const { stopBackend } = macosManagedGitOptions();
  const observation: ActivationLoadFacts = {
    workspace: (record) => observeLocalWorkspace(record, [dirname(databasePath)]),
    provider: (record) => {
      const local = providerLocalFacts(record);
      if (!local) return { ready: false, reasonCodes: ["PROVIDER_EXECUTABLE_UNAVAILABLE"] };
      return { ready: true, value: { ...local, providerInstanceId: record.providerInstanceId, provider: record.provider,
        runtimeVersion: "explicit-fixture-runtime", runtimeArtifactDigest: "a".repeat(64), capabilities: record.policyCapabilities } };
    },
  };
  const completed: ProviderOutcome = { status: "completed", providerSessionId: "queue-fixture-native",
    evidence: { kind: "native-terminal", sourceId: "queue-fixture-result" } };
  const cancelled: ProviderOutcome = { status: "cancelled", providerSessionId: "queue-fixture-native",
    evidence: { kind: "native-terminal", sourceId: "queue-fixture-cancelled" } };
  let finishHeld!: (outcome: ProviderOutcome) => void;
  const held = new Promise<ProviderOutcome>((resolve) => { finishHeld = resolve; });
  const launches: Array<{ prompt: string; turnId: string }> = [];
  const stops: string[] = [];
  const adapter: ProviderAdapter = {
    provider: "codex", workspace,
    status: async () => { throw new Error("Live Provider forbidden"); },
    preflight: async () => { throw new Error("Live Provider forbidden"); },
    runTurn: async () => { throw new Error("Expected immutable Turn dispatch context"); },
    beginTurn: (context, prompt) => {
      launches.push({ prompt, turnId: context.flyxTurnId });
      return { outcome: prompt === "hold the active turn" ? held : Promise.resolve(completed) };
    },
    deliverControl: async (context, command) => {
      if (command.kind !== "interrupt_turn") throw new Error("Unexpected fixture control");
      stops.push(context.flyxTurnId);
      finishHeld(cancelled);
      return { status: "delivered", evidence: { kind: "native-ack", sourceId: "queue-fixture-interrupt" } };
    },
    interrupt: async () => { finishHeld(cancelled); return "accepted"; },
    respondApproval: () => false,
  };

  const open = async () => {
    const owner = HostOwnerLock.acquire({ databasePath, identityDirectory }), store = openOwned({ databasePath, owner });
    const identity = await loadOrCreateHostIdentity({ directory: identityDirectory });
    store.setHostIdentityMirror(getHostIdentityMirror(identity));
    const host = await createHostApplication({ store, owner, identity,
      configuration: { workspaces: [{ workspaceId: "workspace", root: workspace }],
        providerInstances: [{ providerInstanceId: "provider", provider: "codex", executable, policyCapabilities: capabilities }] },
      initialLegacySession: { workspaceId: "workspace", providerInstanceId: "provider" },
      execution: { observation, facts: { supervision: () => ({ contractId: stopBackend.contractId }) },
        git: { stopBackend, gitExecutable: trustedFixtureGit(), pythonExecutable: "/usr/bin/python3" },
        runtimeOptions: () => ({ adapter, canReleaseWorkspace: () => true }) },
      server: { host: "127.0.0.1", port: 0, pairingConfirmation: () => true, webRoot: join(root, "no-web"),
        connectivity: parseConnectivityConfig({ FLYX_CONNECTIVITY_MODE: "local", FLYX_RELAY_ENABLED: "0", FLYX_ALLOW_INSECURE_HTTP: "1" }) },
    });
    // Exercise the registered upgrade handler over an in-process duplex.
    // Startup stays normal apart from Fastify's OS socket bind.
    const listen = vi.spyOn(host.server.app, "listen").mockImplementation(async () => {
      await host.server.app.ready();
      return localAddress;
    });
    closes.push(async () => { finishHeld(cancelled); await host.stop().catch(() => {}); listen.mockRestore(); });
    return { host, owner, store, hostId: identity.hostId, sessionId: host.catalog.legacySessionId };
  };

  const initial = await open();
  const { host, store, owner } = initial, catalog = host.catalog.catalog;
  await new WorkspaceRegistry(catalog, { owner, readOnlyGit: rawWorkspaceGitQuery() }).registerLocal({ workspaceId: "workspace", root: workspace, capabilities });
  const operations = createActivationOperationStore({ db: store.db, workspace: (id) => catalog.workspace(id), provider: (id) => catalog.provider(id) }, { guard: () => owner.assertActive() });
  const management = new HostActivationService({ facts: { db: store.db, owner, catalog, readiness: () => inspectCatalogStartupReadiness(host.catalog) },
    operations, load: new HostActivationLoad(operations, observation), observation, actorId: "fixture-maintenance",
    executorFactory: async () => ({ readOnlyGit: rawWorkspaceGitQuery(), prepare: async () => ({ ready: true }), closeAndWait: async () => ({ producerStopped: true, clean: true }) }) });
  try {
    const proof = await management.verify({ workspaceId: "workspace", providerInstanceId: "provider", commandId: "p0-verify" });
    management.activate({ evidenceId: proof.evidenceId, commandId: "p0-activate" });
  } finally { await management.close(); }
  return { ...initial, open, launches, stops };
}

// Historical Git stop evidence after an owner change requires the macOS managed backend.
it.skipIf(process.platform !== "darwin")("keeps paired clients on the same durable queue and resumes the edited order after reopening the Host", { timeout: 65_000 }, async () => {
  const f = await fixture(), { sessionId, hostId } = f;
  const desktop = await connect(f.host, hostId, 1), mobile = await connect(f.host, hostId, 2);
  const reader = await connect(f.host, hostId, 3, { scopes: ["session:read"], queueControl: false });
  const legacyWriter = await connect(f.host, hostId, 4, { queueControl: false });
  expect(new Set([desktop.deviceId, mobile.deviceId, reader.deviceId]).size).toBe(3);
  expect(succeeded(await reader.request("access.getSelf"))).toEqual({ deviceId: reader.deviceId, hostId, scopes: ["session:read"] });
  expect(await reader.request("access.listDevices")).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
  const list = async (client: Browser) => ListQueuedTurnsResponseSchema.parse(succeeded(await client.request("session.listQueuedTurns", { sessionId })));
  const firstTurn = SessionExecutionResponseV2Schema.parse(succeeded(await desktop.request("session.startTurn", { sessionId, prompt: "hold the active turn" }, "p0-hold")));
  await vi.waitFor(() => expect(f.launches.map((entry) => entry.turnId)).toEqual([firstTurn.turnId]), { timeout: 12_000 });

  const first = { sessionId, prompt: "first follow-up" }, second = { sessionId, prompt: "second follow-up" };
  const queued = async (client: Browser, input: typeof first, id: string) => TurnQueueItemResponseSchema.parse(succeeded(await client.request("session.queueTurn", input, id)));
  const a = await queued(desktop, first, "p0-first"), b = await queued(mobile, second, "p0-second");
  const workspacePath = f.store.getSession(sessionId)!.workspacePath;
  const dropped = await queued(mobile, { sessionId, prompt: `read ${workspacePath}/${"x".repeat(300)}` }, "p0-dropped");
  expect(await queued(desktop, first, "p0-first")).toEqual(a);
  expect(await desktop.request("session.queueTurn", second, "p0-first")).toMatchObject({ ok: false, error: { code: "COMMAND_ID_REUSED" } });
  expect(await reader.request("session.queueTurn", first, "p0-denied")).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
  expect(f.store.getCommandReceipt(reader.deviceId, "p0-denied")).toBeUndefined();
  expect(await mobile.request("session.queueTurn", { sessionId, prompt: "任".repeat(6000) }, "p0-oversize"))
    .toMatchObject({ ok: false, error: { code: "PROMPT_TOO_LARGE" } });
  expect(f.store.getCommandReceipt(mobile.deviceId, "p0-oversize")).toBeUndefined();
  const listed = await list(reader);
  expect(listed.items.map((item) => item.queueId)).toEqual([a.item.queueId, b.item.queueId, dropped.item.queueId]);
  expect(JSON.stringify(listed)).not.toContain(first.prompt);
  expect(listed).not.toHaveProperty("queueVersion");
  expect(succeeded(await reader.request("command.getReceipt", { commandId: "p0-second" }))).toMatchObject({ found: false });
  expect(f.launches).toHaveLength(1);

  const mobileView = await list(mobile);
  expect(mobileView.items[0]).toMatchObject({ ...a.item, itemRevision: 0, promptExcerpt: first.prompt });
  expect(mobileView.items[2]?.promptExcerpt).toBe(`read ./${"x".repeat(249)}`);
  const editedPrompt = "first follow-up edited on the phone";
  const edit = { sessionId, queueId: a.item.queueId, prompt: editedPrompt, expectedItemRevision: mobileView.items[0]!.itemRevision! };
  expect(await legacyWriter.request("session.editQueuedTurn", edit, "legacy-edit")).toMatchObject({ ok: false, error: { code: "CAPABILITY_REQUIRED" } });
  const edited = TurnQueueItemResponseSchema.parse(succeeded(await mobile.request("session.editQueuedTurn", edit, "p0-edit")));
  expect(edited).toMatchObject({ item: a.item, receipt: { commandId: "p0-edit", targetSessionId: sessionId } });
  expect(await desktop.request("session.editQueuedTurn", edit, "p0-stale-edit")).toMatchObject({ ok: false, error: { code: "QUEUE_ITEM_REVISION_CONFLICT" } });
  const move = { sessionId, queueId: b.item.queueId, beforeQueueId: a.item.queueId };
  expect(await desktop.request("session.moveQueuedTurn", { ...move, expectedQueueVersion: mobileView.queueVersion }, "p0-stale-move"))
    .toMatchObject({ ok: false, error: { code: "QUEUE_ORDER_CONFLICT" } });
  const moved = TurnQueueItemResponseSchema.parse(succeeded(await desktop.request("session.moveQueuedTurn",
    { ...move, expectedQueueVersion: (await list(desktop)).queueVersion }, "p0-move")));
  expect(moved).toMatchObject({ item: b.item, receipt: { commandId: "p0-move", targetSessionId: sessionId } });
  expect((await list(mobile)).items.map((item) => item.queueId)).toEqual([b.item.queueId, a.item.queueId, dropped.item.queueId]);

  const removed = TurnQueueItemResponseSchema.parse(succeeded(await desktop.request("session.cancelQueuedTurn", { sessionId, queueId: dropped.item.queueId }, "p0-cancel")));
  expect(removed).toMatchObject({ item: { queueId: dropped.item.queueId, state: "cancelled" }, receipt: { commandId: "p0-cancel", targetSessionId: sessionId } });
  const stop = SessionExecutionResponseV2Schema.parse(succeeded(await mobile.request("session.interrupt", { sessionId }, "p0-interrupt")));
  expect(stop.turnId).toBe(firstTurn.turnId);
  await vi.waitFor(() => {
    expect(f.stops).toEqual([firstTurn.turnId]);
    expect(f.store.getTurn(firstTurn.turnId!)?.status).toBe("cancelled");
  }, { timeout: 12_000 });
  const pausedBeforeReopen = await list(mobile);
  expect(pausedBeforeReopen).toMatchObject({ sessionId, paused: true, pauseVersion: expect.any(String) });
  expect(await legacyWriter.request("session.resumeQueuedTurns", { sessionId }, "legacy-resume"))
    .toMatchObject({ ok: false, error: { code: "QUEUE_PAUSE_VERSION_REQUIRED" } });
  expect(await list(legacyWriter)).toMatchObject({ sessionId, paused: true });
  expect(await list(legacyWriter)).not.toHaveProperty("pauseVersion");
  expect(f.launches).toHaveLength(1);
  const originalRuntime = f.host.catalog.registry.loaded(sessionId);
  expect(originalRuntime).toBeInstanceOf(SessionOrchestrator);
  expect(await (originalRuntime as SessionOrchestrator).worker.drainOperations(12_000)).toBe(true);
  expect(await desktop.request("session.startTurn", { sessionId, prompt: "jump ahead of the FIFO" }, "p0-jump"))
    .toMatchObject({ ok: false, error: { code: "TURN_QUEUE_PENDING" } });
  expect(inspectCatalogStartupReadiness(f.host.catalog, { includeCurrentOwner: true }).blockers).toEqual([]);
  desktop.socket.terminate(); mobile.socket.terminate(); reader.socket.terminate(); legacyWriter.socket.terminate();
  await f.host.stop();
  expect(f.store.db.open).toBe(false);

  const reopened = await f.open();
  expect({ hostId: reopened.hostId, sessionId: reopened.sessionId }).toEqual({ hostId, sessionId });
  expect(inspectCatalogStartupReadiness(reopened.host.catalog).blockers).toEqual([]);
  const resumedMobile = await connect(reopened.host, hostId, 5, { cookie: mobile.cookie });
  expect(resumedMobile.deviceId).toBe(mobile.deviceId);
  const paused = await list(resumedMobile);
  expect(paused).toMatchObject({ sessionId, paused: true, pauseVersion: pausedBeforeReopen.pauseVersion, items: [
    { queueId: b.item.queueId, state: "queued", promptExcerpt: second.prompt },
    { queueId: a.item.queueId, state: "queued", promptExcerpt: editedPrompt },
    { queueId: dropped.item.queueId, state: "cancelled" },
  ] });
  expect(succeeded(await resumedMobile.request("command.getReceipt", { commandId: "p0-second" }))).toMatchObject({
    found: true, commandId: "p0-second", method: "session.queueTurn", response: b,
  });
  expect(f.launches).toHaveLength(1);

  const resumed = ResumeQueuedTurnsResponseSchema.parse(succeeded(await resumedMobile.request("session.resumeQueuedTurns",
    { sessionId, expectedPauseVersion: paused.pauseVersion }, "p0-resume")));
  expect(resumed).toMatchObject({ sessionId, paused: false, receipt: { commandId: "p0-resume", targetSessionId: sessionId } });
  await vi.waitFor(async () => {
    expect(f.launches.map((entry) => entry.prompt)).toEqual(["hold the active turn", second.prompt, editedPrompt]);
    expect(reopened.store.getTurn(f.launches[2]!.turnId)?.status).toBe("completed");
    const current = await list(resumedMobile);
    expect(current.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ queueId: b.item.queueId, state: "started", turnId: f.launches[1]!.turnId }),
      expect.objectContaining({ queueId: a.item.queueId, state: "started", turnId: f.launches[2]!.turnId }),
      expect.objectContaining({ queueId: dropped.item.queueId, state: "cancelled" }),
    ]));
  }, { timeout: 30_000 });
  for (const [launch, actor] of [[f.launches[1]!, mobile], [f.launches[2]!, desktop]] as const) {
    const turn = reopened.store.getTurn(launch.turnId)!;
    expect(turn).toMatchObject({ sessionId, authSubjectId: actor.deviceId, status: "completed" });
    expect(reopened.store.getCommandReceipt(actor.deviceId, turn.commandId)).toMatchObject({ method: "session.startTurn", targetSessionId: sessionId,
      state: "completed", response: { turnId: launch.turnId } });
  }
});
