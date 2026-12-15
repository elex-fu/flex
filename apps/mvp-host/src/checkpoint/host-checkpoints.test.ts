import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHECKPOINT_DIFF_CAPABILITY, CHECKPOINT_REVERT_CAPABILITY, CHECKPOINT_REVERT_PROGRESS_CAPABILITY, CheckpointDiffPageSchema, CheckpointDiffFileSchema, CheckpointPreviewPageSchema, CheckpointRevertOperationSchema, CheckpointRevertEvidenceSchema, CheckpointRevertProgressResponseSchema, SessionNativeHandleSchema } from "@flyx/mvp-protocol";
import { FrameBudget } from "../content/frame-budget.js";
import { ManagedProcessRegistry, SqliteProcessJournal } from "../lifecycle/managed-process-registry.js";
import { createTestHostOwner } from "../lifecycle/host-owner.js";
import { ExecutionWorker } from "../orchestration/execution-worker.js";
import type { ExecutionIntentRow } from "../orchestration/command-contract.js";
import type { DispatchContext } from "../provider/types.js";
import { RuntimeRegistry } from "../provider/runtime-registry.js";
import { ProviderInstanceRegistry } from "../provider/provider-instance-registry.js";
import { SessionRegistry } from "../session/session-registry.js";
import { CatalogStore } from "../storage/catalog-store.js";
import { ExecutionStore } from "../storage/execution-store.js";
import { openOwned } from "../storage/open-store.js";
import { SqliteStore } from "../storage/db.js";
import { FROZEN_V6_SCHEMA } from "../test-support/frozen-v6-schema.js";
import { inspectSchema, SUPPORTED_SCHEMA_VERSION } from "../storage/migrations/schema-version.js";
import { applyCatalogMigration } from "../storage/migrations/007-catalog.js";
import { applyInteractionMigration } from "../storage/migrations/008-interactions.js";
import { applyWorkspaceHistoryMigration } from "../storage/migrations/009-workspace-history.js";
import { HostViews } from "../timeline/host-views.js";
import { TimelineBackfill } from "../timeline/backfill.js";
import { WorkspaceRegistry } from "../workspace/workspace-registry.js";
import { WorkspaceLease } from "../workspace/workspace-lease.js";
import { assertRestoreWriteReady } from "../operations/restore-service.js";
import { bindingDigest, CheckpointGitDriver, type CheckpointGitRunResult } from "./git-driver.js";
import { ControlledRestore } from "./controlled-restore.js";
import { createHostCheckpoints, type CheckpointRpcContext, type HostCheckpointsOptions, type HostRevertPorts, type HostCheckpointGitRunRequest, type HostCheckpointGitRunner } from "./host-checkpoints.js";
import type { CheckpointPreviewContext } from "./preview-service.js";
import type { NativeRevertDriver, NativeRevertProof, NativeRevertRequest, RevertOperation } from "./revert-types.js";
import { fixtureGit, removeFixture, temporaryRepository, userGitState } from "./test-support.js";
import { rawCheckpointGitRunner, rawHostCheckpointGitRunner, rawWorkspaceGitQuery } from "../test-support/managed-git-fixtures.js";
import { stageRaw } from "./revert-test-support.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(input: { revert?: boolean; verified?: boolean; helper?: string; factory?: boolean; journalOnly?: boolean } = {}) {
  const root = input.journalOnly ? await mkdtemp(join(tmpdir(), "flyx-checkpoint-journal-")) : await temporaryRepository();
  cleanups.push(() => removeFixture(root));
  const owner = createTestHostOwner(), store = openOwned({ databasePath: ":memory:", owner });
  cleanups.push(() => { store.close(); owner.release(); });
  const catalog = new CatalogStore(store); cleanups.push(() => catalog.dispose());
  const workspaces = new WorkspaceRegistry(catalog, { owner, readOnlyGit: input.journalOnly ? async () => ({ stdout: root }) : rawWorkspaceGitQuery() }); await workspaces.registerLocal({ workspaceId: "workspace-1", root });
  const providers = new ProviderInstanceRegistry(catalog); providers.registerLocal({ providerInstanceId: "provider-1", provider: "codex", executable: process.execPath });
  if (input.verified) providers.recordVerification("provider-1", { state: "verified", runtimeVersion: "fixture-native-v1", capabilities: ["workspaceWrite"] });
  const runtimeFactory = vi.fn(() => { throw new Error("History must not load a Provider"); });
  const registry = new SessionRegistry(catalog, workspaces, providers, { owner, runtimeFactory });
  const views = new HostViews(store, owner, { resolveResource: (id) => {
    const session = store.getSession(id); if (!session) return undefined;
    return { sessionId: id, workspace: session.workspacePath, source: { get headSequence() { return store.getSession(id)!.headSequence; }, getEvent: (sequence: number) => store.listEvents(id, sequence - 1, 1).events[0], subscribe: (listener) => registry.subscribe(id, listener) }, readSnapshot: () => registry.readSnapshot(id) };
  } }); cleanups.push(() => views.close());
  // Historical fixture seeding is separate from the verified public write route.
  const seed = (commandId: string, title: string) => catalog.create({ authSubjectId: "device-1", commandId }, { workspaceId: "workspace-1", providerInstanceId: "provider-1", title }, { workspace: workspaces.require("workspace-1"), provider: providers.require("provider-1") }).summary;
  const session = seed("create-one", "First");
  const second = seed("create-two", "Second");
  const nativeHandle = SessionNativeHandleSchema.parse({ v: 1, provider: "codex", providerInstanceId: "provider-1", workspaceId: "workspace-1", nativeSessionId: "private-native-id", provenance: "native" }); catalog.setNativeHandle(session.sessionId, nativeHandle);
  store.createDevice({ id: "device-1", hostId: "host-1", platform: "test", credentialKind: "browser-session", credentialRevision: 1, scopes: ["session:read", "session:write"], createdAt: new Date().toISOString() });
  store.createDevice({ id: "device-2", hostId: "host-1", platform: "test", credentialKind: "browser-session", credentialRevision: 1, scopes: ["session:read", "session:write"], createdAt: new Date().toISOString() });
  let lease = WorkspaceLease.acquire({ workspace: root, owner, operationId: "real-checkout-lease" }); cleanups.push(() => lease.release());
  let actorAllowed = true, secondSessionAllowed = false, currentNativeHandle: unknown = nativeHandle, runtimeGeneration = 1;
  const purposes: string[] = [];
  const authorize = vi.fn((id: string, actor: string, scope: string) => {
    const sessionAllowed = id === session.sessionId || secondSessionAllowed && scope === "session:read" && id === second.sessionId;
    if (!actorAllowed || !["device-1", "device-2"].includes(actor) || !sessionAllowed) throw Object.assign(new Error("private authorization detail"), { code: "SCOPE_REQUIRED" });
  });
  const currentContext = (): CheckpointPreviewContext => ({ sessionId: session.sessionId, actorId: "device-1", workspaceId: session.workspaceId, lease: { workspaceId: session.workspaceId, leaseId: lease.operationId, generation: owner.generation }, sessionRevision: store.getSession(session.sessionId)!.revision, epoch: views.projector.activeEpoch(session.sessionId)!.epoch, runtimeGeneration, nativeHandle: currentNativeHandle });
  const nativeCalls: NativeRevertRequest[] = [], proofs = new Map<string, NativeRevertProof>();
  const proof = (request: NativeRevertRequest): NativeRevertProof => ({ state: "applied", requestId: request.requestId, originalBinding: request.preparation.originalBinding, targetBinding: request.preparation.targetBinding, proofId: randomUUID(), observedAt: new Date().toISOString(), quiescent: true, pendingRequest: false, nativeHandle });
  let timeout = false;
  const native: NativeRevertDriver = {
    prepare: async (value) => input.verified ? { supported: true, capability: { kind: value.mode === "revert" ? "conversation-rewind" : "new-conversation", evidenceId: "actual-test-version-evidence", driverVersion: "fixture-native-v1", verifiedVersion: "fixture-native-v1" }, originalBinding: bindingDigest(value.originalHandle), targetBinding: bindingDigest({ checkpointId: value.checkpointId, nativeHandle: value.targetHandle, phase: value.checkpointPhase }), boundary: { checkpointId: value.checkpointId } } : { supported: false, reason: "verified-native-capability-unavailable" },
    apply: async (request) => { nativeCalls.push(request); if (timeout) throw new Error("private-native-id timeout " + root); const result = proof(request); proofs.set(request.requestId, result); return result; },
    query: async (request) => proofs.get(request.requestId) ?? { ...proof(request), state: "not_applied" },
  };
  const projectSuccess = vi.fn((db, value) => {
    expect(db).toBe(store.db); expect(db.inTransaction).toBe(true);
    catalog.setNativeHandle(value.operation.sessionId, SessionNativeHandleSchema.parse(value.nativeProof.nativeHandle));
    views.projector.createEpoch(value.operation.sessionId, "building", value.epoch);
    new TimelineBackfill(views.projector, () => owner.assertActive()).run(value.operation.sessionId, { epoch: value.epoch });
    return { epoch: value.epoch, nativeHandleBinding: bindingDigest(value.nativeProof.nativeHandle) };
  });
  const spawn = vi.fn(), exit = vi.fn();
  const helperRegistries: ManagedProcessRegistry[] = [];
  cleanups.push(() => helperRegistries.forEach((entry) => entry.sealJournal()));
  const managedSpawn: NonNullable<NonNullable<HostCheckpointsOptions["restoreOptions"]>["spawnHelper"]> = (request) => {
    let context: DispatchContext = { hostOwnerId: owner.ownerId, hostOwnerGeneration: owner.generation, runtimeId: "checkpoint-helper-read", runtimeGeneration: 0, attemptId: randomUUID(), sessionId: session.sessionId, flyxTurnId: "checkpoint-helper-read" };
    if (request.purpose === "mutate") {
      const row = store.db.prepare("SELECT operation_json FROM checkpoint_revert_operations WHERE operation_id=?").get(request.operationId) as { operation_json: string };
      const original = JSON.parse(row.operation_json) as RevertOperation;
      const step = original.steps.find((value) => value.stepId === request.stepId)!;
      expect(step.state).toBe("dispatching"); const attempt = step.attempts.at(-1)!; expect(attempt.state).toBe("dispatching");
      context = original.commands.find((command) => command.intentId === attempt.commandIntentId)!.dispatchContext;
    }
    const registry = new ManagedProcessRegistry({ journal: new SqliteProcessJournal(store.db), context: () => context }); helperRegistries.push(registry);
    return registry.spawn(request.command, request.args, { env: request.env, stdio: ["pipe", "pipe", "pipe"] });
  };
  const ports: HostRevertPorts = { acquire: async () => ({ lease }), dispatchContextFor: (context, operationId, attemptId) => ({ hostOwnerId: owner.ownerId, hostOwnerGeneration: owner.generation, sessionId: context.sessionId, flyxTurnId: operationId, runtimeId: "trusted-runtime-1", runtimeGeneration: context.runtimeGeneration, attemptId }),
    // Production revert wiring (R6) supplies a journal-bound factory instead of
    // a static port; the Engine-owned mutation journal is handed to the driver.
    ...(input.factory ? { nativeFactory: () => native } : { native }),
    proveQuiescence: async () => ({ proven: true, proofId: "fixture-stopped-original-process-tree" }), projectSuccess, assertRestoreWriteReady,
    verifiedNativeCapabilities: async () => input.verified ? [{ kind: "conversation-rewind", evidenceId: "actual-test-version-evidence", driverVersion: "fixture-native-v1", verifiedVersion: "fixture-native-v1" }] : [],
  };
  const options: HostCheckpointsOptions = { store, owner, registry, workspaces, views, authorizeSession: authorize, runGit: rawHostCheckpointGitRunner(),
    runtimeState: (_id, _actor, purpose) => { purposes.push(purpose); return { lease, runtimeGeneration, nativeHandle: currentNativeHandle }; }, leaseForContext: () => lease,
    captureStateFor: () => ({ runtimeGeneration, nativeHandle: currentNativeHandle }),
    ...(input.revert ? { revert: ports, restoreOptions: { spawnHelper: managedSpawn, runGit: rawCheckpointGitRunner(), onSpawn: spawn, onExit: exit, ...(input.helper ? { pythonExecutable: input.helper } : {}) } } : {}),
  };
  const host = await createHostCheckpoints(options); cleanups.push(() => { host.seal(); });
  const rpcContext = (actor = "device-1"): CheckpointRpcContext => ({ subjectId: actor, protocolVersion: 2, capabilities: new Set([CHECKPOINT_DIFF_CAPABILITY, CHECKPOINT_REVERT_CAPABILITY, CHECKPOINT_REVERT_PROGRESS_CAPABILITY]), assertAuthorized: () => {}, assertSessionScope: (id, scope) => authorize(id, actor, scope) });
  const rpc = async (method: string, payload: unknown, commandId?: string, context = rpcContext()) => {
    const result = await host.dispatchCheckpoint({ id: randomUUID(), method, payload, ...(commandId ? { commandId } : {}) }, context); if (!result.handled) throw new Error("NOT_HANDLED"); return result.payload;
  };
  const capture = () => host.checkpoints.captureCurrent(currentContext(), "preview");
  const targetAndPreview = async () => {
    await stageRaw(root, "tracked.txt", "target-index\n"); await writeFile(join(root, "tracked.txt"), "target-workspace\n"); const target = await capture();
    await stageRaw(root, "tracked.txt", "current-index\n"); await writeFile(join(root, "tracked.txt"), "current-workspace\n");
    const page = CheckpointPreviewPageSchema.parse(await rpc("checkpoint.previewRevert", { sessionId: session.sessionId, checkpointId: target.checkpointId, expectedSessionRevision: store.getSession(session.sessionId)!.revision })); return { target, page };
  };
  const worker = new ExecutionWorker(new ExecutionStore(store), new RuntimeRegistry(), { owner: { id: owner.ownerId, generation: owner.generation }, revalidateDevice: (intent) => authorize(intent.sessionId, intent.authSubjectId, "session:write"), assertWriteReady: () => assertRestoreWriteReady(store.db), onStartOutcome: () => {}, onControlResult: () => {}, drainIngestion: async () => {}, failed: (error) => { throw error; } });
  cleanups.push(() => worker.seal()); host.bindWorker(worker);
  return { root, owner, store, catalog, registry, views, workspaces, session, second, host, options, ports, projectSuccess, runtimeFactory, nativeCalls, spawn, exit, authorize, rpc, rpcContext, capture, currentContext, targetAndPreview, worker, purposes,
    setLease: (value: WorkspaceLease) => { lease = value; }, setActorAllowed: (value: boolean) => { actorAllowed = value; }, setSecondSessionAllowed: () => { secondSessionAllowed = true; }, setNative: (value: unknown) => { currentNativeHandle = value; }, setRuntimeGeneration: (value: number) => { runtimeGeneration = value; }, setTimeout: (value: boolean) => { timeout = value; } };
}

function managedGitFixture(store: ReturnType<typeof openOwned>, request: HostCheckpointGitRunRequest, registries: ManagedProcessRegistry[]): Promise<CheckpointGitRunResult> {
  const capture = request.binding.capture;
  const context: DispatchContext = { hostOwnerId: request.binding.hostOwnerId, hostOwnerGeneration: request.binding.hostOwnerGeneration,
    runtimeId: "checkpoint-managed-query", runtimeGeneration: capture?.runtimeGeneration ?? 0, attemptId: capture?.attemptId ?? randomUUID(),
    sessionId: capture?.sessionId ?? "checkpoint-read", flyxTurnId: capture?.turnId ?? capture?.checkpointId ?? "checkpoint-read" };
  const registry = new ManagedProcessRegistry({ journal: new SqliteProcessJournal(store.db), context: () => context }); registries.push(registry);
  return new Promise((resolve, reject) => {
    if (request.signal.aborted) { reject(new Error("Managed Git launch cancelled")); return; }
    const child = registry.spawn(request.command, request.args, { cwd: request.cwd, env: { ...request.env }, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = []; let bytes = 0;
    const abort = () => { child.kill("SIGKILL"); }; request.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, request.timeoutMs);
    child.stderr?.resume(); child.stdin?.on("error", () => {});
    child.stdout?.on("data", (data: Buffer) => { bytes += data.length; if (bytes > request.maxBuffer) abort(); else stdout.push(data); });
    child.once("error", reject);
    // The managed Git close boundary is the root exit plus a drained stdout pipe.
    void child.exited.then(async (exit) => {
      const stream = child.stdout;
      if (stream && !stream.readableEnded && !stream.destroyed) await new Promise<void>((done) => { stream.once("end", () => done()); stream.once("close", () => done()); });
      clearTimeout(timer); request.signal.removeEventListener("abort", abort);
      if (exit.code === null) reject(new Error("Managed Git outcome unknown")); else resolve({ stdout: Buffer.concat(stdout), exitCode: exit.code });
    });
    child.stdin?.end(request.input ? Buffer.from(request.input.data, "base64") : undefined);
  });
}

describe("owned checkpoint production factory and RPC", { timeout: 20_000 }, () => {
  it("forwards tracked prelaunch Git with actual capture journal/lease binding and serves historical reads without that lease", async () => {
    const f = await fixture(), requests: HostCheckpointGitRunRequest[] = [], registries: ManagedProcessRegistry[] = [];
    cleanups.push(() => registries.forEach((registry) => registry.sealJournal()));
    const runGit: HostCheckpointGitRunner = async (request) => {
      expect(Object.isFrozen(request)).toBe(true); expect(Object.isFrozen(request.binding)).toBe(true);
      expect(request.binding.hostOwnerId).toBe(f.owner.ownerId); expect(request.binding.hostOwnerGeneration).toBe(f.owner.generation); expect(request.binding.workspaceId).toBe(f.session.workspaceId);
      expect(request.workspace).toBe(f.workspaces.require(f.session.workspaceId).worktreeRoot);
      if (request.operation.kind === "capture") {
        const manifest = f.host.checkpoints.store.get(request.operation.checkpointId)!;
        expect(manifest.status).toBe("capturing"); expect(request.binding.capture).toMatchObject({ checkpointId: manifest.checkpointId, sessionId: f.session.sessionId, epoch: manifest.epoch, lease: f.currentContext().lease });
        expect(Object.isFrozen(request.binding.capture!.lease)).toBe(true); expect(JSON.stringify(request.binding)).not.toContain("private-native-id"); expect(Object.hasOwn(request.binding.capture!, "nativeHandle")).toBe(false);
      } else expect(request.binding.capture).toBeUndefined();
      requests.push(request); return managedGitFixture(f.store, request, registries);
    };
    const factory = vi.fn((workspace, options) => new CheckpointGitDriver(workspace.worktreeRoot, options));
    const host = await createHostCheckpoints({ ...f.options, runGit, driverFactory: factory }); cleanups.push(() => host.seal());
    const state = await userGitState(f.root), before = await host.checkpoints.captureCurrent(f.currentContext(), "preview"); await writeFile(join(f.root, "tracked.txt"), "managed historical after\n"); const after = await host.checkpoints.captureCurrent(f.currentContext(), "preview");
    expect(before.status).toBe("complete"); expect(after.status).toBe("complete"); expect(await userGitState(f.root)).toEqual(state);
    const readOptions = { ...f.options, runGit, runtimeState: () => { throw new Error("No runtime for historical reads"); }, leaseForContext: () => { throw new Error("No lease for historical reads"); } };
    const reader = await createHostCheckpoints(readOptions); cleanups.push(() => reader.seal());
    const page = await reader.dispatchCheckpoint({ id: "managed-diff", method: "checkpoint.getDiff", payload: { sessionId: f.session.sessionId, beforeCheckpointId: before.checkpointId, afterCheckpointId: after.checkpointId } }, f.rpcContext()); if (!page.handled) throw new Error("NOT_HANDLED"); const diff = CheckpointDiffPageSchema.parse(page.payload);
    const content = await reader.dispatchCheckpoint({ id: "managed-file", method: "checkpoint.getFile", payload: { sessionId: f.session.sessionId, diffId: diff.diffId, fileId: diff.files[0]!.fileId } }, f.rpcContext()); if (!content.handled) throw new Error("NOT_HANDLED"); expect(CheckpointDiffFileSchema.parse(content.payload).after).toMatchObject({ text: "managed historical after\n" });
    expect(factory).toHaveBeenCalledTimes(1); expect(requests.some((request) => request.operation.kind === "blob")).toBe(true); expect(requests.some((request) => request.operation.kind === "patch")).toBe(true); expect(requests.some((request) => request.operation.kind === "diff")).toBe(true);
    expect(f.store.db.prepare("SELECT COUNT(*) AS n FROM managed_processes WHERE owner_id=? AND state='root_exited'").get(f.owner.ownerId)).toEqual({ n: requests.length }); expect(f.runtimeFactory).not.toHaveBeenCalled();
  });
  it("fails rejected managed Git before completing a capture and refuses a factory that drops the runner", async () => {
    const f = await fixture(); const runGit: HostCheckpointGitRunner = async () => { throw new Error("prelaunch journal failure"); };
    const host = await createHostCheckpoints({ ...f.options, runGit }); cleanups.push(() => host.seal());
    const before = await userGitState(f.root); const result = await host.checkpoints.captureCurrent(f.currentContext(), "preview"); expect(result.status).toBe("failed"); expect(result.errorCode).toBe("GIT_OPERATION_FAILED"); expect(host.checkpoints.store.get(result.checkpointId)?.status).toBe("failed"); expect(await userGitState(f.root)).toEqual(before);
    const bad = await createHostCheckpoints({ ...f.options, runGit, driverFactory: (workspace) => new CheckpointGitDriver(workspace.worktreeRoot) }); cleanups.push(() => bad.seal());
    await expect(bad.capabilitiesForSession(f.session.sessionId, "device-1")).rejects.toMatchObject({ code: "CHECKPOINT_MANAGED_GIT_REQUIRED" });
  });
  it("uses the owned schema migration path and validates readiness without schema writes", async () => {
    const f = await fixture(); const before = f.store.db.prepare("SELECT sql FROM sqlite_master ORDER BY name").all();
    expect(inspectSchema(f.store.db).version).toBe(SUPPORTED_SCHEMA_VERSION);
    expect(f.store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual(Array.from({ length: SUPPORTED_SCHEMA_VERSION }, (_, index) => ({ version: index + 1 })));
    const validationOnly = await createHostCheckpoints(f.options); cleanups.push(() => validationOnly.seal());
    const support = await f.host.capabilitiesForSession(f.session.sessionId, "device-1");
    expect(support).toEqual({ capabilities: [CHECKPOINT_DIFF_CAPABILITY], diff: true, preview: true, workspaceRestore: false, nativeRewind: false, unsupportedReason: "REVERT_UNAVAILABLE" }); expect(f.runtimeFactory).not.toHaveBeenCalled();
    expect(f.store.db.prepare("SELECT sql FROM sqlite_master ORDER BY name").all()).toEqual(before);
  });
  for (const version of [7, 8] as const) it(`rejects genuinely absent checkpoint schema at version ${version}, then accepts the real migration`, async () => {
    const owner = createTestHostOwner();
    const store = new SqliteStore(":memory:", { mode: "test-fixture", fixtureSchema: FROZEN_V6_SCHEMA }); cleanups.push(() => { store.close(); owner.release(); });
    applyCatalogMigration(store.db); if (version === 8) applyInteractionMigration(store.db);
    expect(inspectSchema(store.db).version).toBe(version);
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'checkpoint_%'").all()).toEqual([]);
    const catalog = new CatalogStore(store); cleanups.push(() => catalog.dispose());
    const workspaces = new WorkspaceRegistry(catalog, { owner, readOnlyGit: rawWorkspaceGitQuery() }), providers = new ProviderInstanceRegistry(catalog);
    const runtimeFactory = vi.fn(() => { throw new Error("No legacy Provider launch"); });
    const registry = new SessionRegistry(catalog, workspaces, providers, { owner, runtimeFactory });
    const views = new HostViews(store, owner, { resolveResource: () => undefined }); cleanups.push(() => views.close());
    const contextUnavailable = () => { throw new Error("No legacy runtime/lease facts"); };
    const options: HostCheckpointsOptions = { store, owner, registry, workspaces, views, authorizeSession: contextUnavailable, runtimeState: contextUnavailable, leaseForContext: contextUnavailable, captureStateFor: contextUnavailable };
    const before = store.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all();
    await expect(createHostCheckpoints(options)).rejects.toMatchObject({ code: "CHECKPOINT_SCHEMA_NOT_READY" });
    expect(store.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all()).toEqual(before); expect(inspectSchema(store.db).version).toBe(version);
    if (version === 7) applyInteractionMigration(store.db); applyWorkspaceHistoryMigration(store.db);
    const migrated = store.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all();
    const host = await createHostCheckpoints(options); cleanups.push(() => host.seal());
    expect(inspectSchema(store.db).version).toBe(9); expect(store.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all()).toEqual(migrated);
    expect(runtimeFactory).not.toHaveBeenCalled();
  });
  it("serves stable historical staged/workspace Diff and bounded binary content through the actual shared ContentStore", async () => {
    const f = await fixture(); await stageRaw(f.root, "tracked.txt", "before-index\n"); await writeFile(join(f.root, "tracked.txt"), "before-workspace " + f.root + "\n");
    await writeFile(join(f.root, "binary.dat"), Buffer.alloc(20000, 0)); const before = await f.capture();
    await stageRaw(f.root, "tracked.txt", "after-index\n"); await writeFile(join(f.root, "tracked.txt"), "after-workspace\n"); await writeFile(join(f.root, "binary.dat"), Buffer.alloc(25000, 1)); const after = await f.capture();
    const state = await userGitState(f.root); const page = CheckpointDiffPageSchema.parse(await f.rpc("checkpoint.getDiff", { sessionId: f.session.sessionId, beforeCheckpointId: before.checkpointId, afterCheckpointId: after.checkpointId, limit: 1 }));
    expect(page.totalFiles).toBe(2); expect(page.nextCursor).toBeDefined();
    const rest = CheckpointDiffPageSchema.parse(await f.rpc("checkpoint.getDiff", { sessionId: f.session.sessionId, beforeCheckpointId: before.checkpointId, afterCheckpointId: after.checkpointId, cursor: page.nextCursor }));
    const files = [...page.files, ...rest.files]; const binary = files.find((file) => file.path === "binary.dat")!;
    const content = CheckpointDiffFileSchema.parse(await f.rpc("checkpoint.getFile", { sessionId: f.session.sessionId, diffId: page.diffId, fileId: binary.fileId }));
    expect(content.before.kind).toBe("contentRef"); if (content.before.kind !== "contentRef") throw new Error("CONTENT_REF_REQUIRED");
    const chunk = f.views.content.getChunk({ sessionId: f.session.sessionId, ref: content.before.contentRef.ref, offset: 0, maxBytes: 512, encoding: "base64" }); expect(chunk.nextOffset).toBe(512);
    const tracked = files.find((file) => file.path === "tracked.txt")!; const text = await f.rpc("checkpoint.getFile", { sessionId: f.session.sessionId, diffId: page.diffId, fileId: tracked.fileId }); expect(JSON.stringify(text)).not.toContain(f.root); expect(JSON.stringify(text)).not.toContain("private-native-id");
    await fixtureGit(f.root, ["commit", "-m", "HEAD moved independently"]); const moved = await userGitState(f.root);
    const noRuntime = vi.fn(() => { throw new Error("Historical reads have no runtime or lease"); });
    f.options.runtimeState = noRuntime; f.options.leaseForContext = noRuntime;
    f.store.db.prepare("UPDATE sessions SET recovery_state='blocked' WHERE id=?").run(f.session.sessionId);
    f.store.db.prepare("INSERT INTO host_state VALUES('restore_readiness','unverified',?)").run(new Date().toISOString());
    expect(await f.rpc("checkpoint.getDiff", { sessionId: f.session.sessionId, beforeCheckpointId: before.checkpointId, afterCheckpointId: after.checkpointId, limit: 1 })).toEqual(page);
    expect(await f.rpc("checkpoint.getFile", { sessionId: f.session.sessionId, diffId: page.diffId, fileId: tracked.fileId })).toEqual(text);
    expect((await userGitState(f.root)).index).toEqual(moved.index); expect(state.head).not.toBe(moved.head); expect(f.runtimeFactory).not.toHaveBeenCalled(); expect(noRuntime).not.toHaveBeenCalled();
  });
  it("enforces actor/session scope, strict V2 payloads and full envelope budgets without native dispatch", async () => {
    const f = await fixture(); const { target, page } = await f.targetAndPreview();
    await expect(f.rpc("checkpoint.getPreview", { sessionId: f.session.sessionId, planId: page.planId }, undefined, f.rpcContext("device-2"))).rejects.toMatchObject({ code: "PLAN_SCOPE_MISMATCH" });
    await expect(f.rpc("checkpoint.getPreview", { sessionId: f.second.sessionId, planId: page.planId })).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
    await expect(f.rpc("checkpoint.previewRevert", { sessionId: f.session.sessionId, checkpointId: target.checkpointId, expectedSessionRevision: page.expectedSessionRevision, actorId: "device-2", path: f.root })).rejects.toMatchObject({ code: "INVALID_PARAMS" });
    await expect(f.rpc("checkpoint.getPreview", { sessionId: f.session.sessionId, planId: page.planId }, undefined, { ...f.rpcContext(), protocolVersion: 1 })).rejects.toMatchObject({ code: "PROTOCOL_V2_REQUIRED" });
    await expect(f.rpc("checkpoint.getPreview", { sessionId: f.session.sessionId, planId: page.planId }, undefined, { ...f.rpcContext(), frameBudget: new FrameBudget({ responseBytes: 128 }), responseEnvelope: (payload) => ({ payload, escaping: "x".repeat(100) }) })).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
    expect(await f.rpc("checkpoint.getPreview", { sessionId: f.session.sessionId, planId: page.planId })).toEqual(page); expect(f.nativeCalls).toEqual([]);
    await expect(f.host.dispatchCheckpoint({ id: "unknown", method: "toString", payload: {} }, f.rpcContext())).resolves.toEqual({ handled: false });
  });
  it("allows read-scoped preview while execution requires current write permission", async () => {
    const f = await fixture({ revert: true }); const target = await f.capture();
    f.store.db.prepare("UPDATE devices SET scopes_json=? WHERE id=?").run(JSON.stringify(["session:read"]), "device-2");
    const page = CheckpointPreviewPageSchema.parse(await f.rpc("checkpoint.previewRevert", { sessionId: f.session.sessionId, checkpointId: target.checkpointId, expectedSessionRevision: f.store.getSession(f.session.sessionId)!.revision }, undefined, f.rpcContext("device-2")));
    const command = { sessionId: f.session.sessionId, commandId: "read-only-cannot-restore", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    await expect(f.rpc("checkpoint.workspaceRestore", command, command.commandId, f.rpcContext("device-2"))).rejects.toMatchObject({ code: "SCOPE_REQUIRED" }); expect(f.store.getCommandReceipt("device-2", command.commandId)).toBeUndefined();
  });
  it("takes revision, active relation, epoch and actual lease from Host facts, rejecting a client-stale preview", async () => {
    const f = await fixture(); const target = await f.capture();
    await expect(f.rpc("checkpoint.previewRevert", { sessionId: f.session.sessionId, checkpointId: target.checkpointId, expectedSessionRevision: 0 })).rejects.toMatchObject({ code: "SESSION_REVISION_CONFLICT" });
    const other = await temporaryRepository(); cleanups.push(() => removeFixture(other)); f.setLease(WorkspaceLease.acquire({ workspace: other, owner: f.owner }));
    await expect(f.rpc("checkpoint.previewRevert", { sessionId: f.session.sessionId, checkpointId: target.checkpointId, expectedSessionRevision: f.store.getSession(f.session.sessionId)!.revision })).rejects.toMatchObject({ code: "WORKSPACE_LEASE_STALE" });
    expect(f.store.db.prepare("SELECT count(*) AS n FROM checkpoint_preview_plans").get()).toEqual({ n: 0 });
  });
  it("does not advertise native rewind from a helper probe or mismatched native version", async () => {
    const f = await fixture({ revert: true }); const support = await f.host.capabilitiesForSession(f.session.sessionId, "device-1");
    expect(support.workspaceRestore).toBe(true); expect(support.nativeRewind).toBe(false); expect(support.capabilities).toEqual([CHECKPOINT_DIFF_CAPABILITY]);
    const { page } = await f.targetAndPreview(); const request = { sessionId: f.session.sessionId, commandId: "unsupported", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    await expect(f.rpc("checkpoint.executeRevert", request, request.commandId)).rejects.toMatchObject({ code: "PROVIDER_REWIND_UNSUPPORTED" }); expect(f.store.getCommandReceipt("device-1", request.commandId)).toBeUndefined(); expect(f.nativeCalls).toEqual([]);
    const unavailable = await fixture({ revert: true, helper: "/unavailable/flyx-helper" }); expect((await unavailable.host.capabilitiesForSession(unavailable.session.sessionId, "device-1")).unsupportedReason).toBe("CONTROLLED_RESTORE_UNAVAILABLE");
    expect(unavailable.host.transportCapabilities()).toContain(CHECKPOINT_REVERT_PROGRESS_CAPABILITY);
    expect(await unavailable.rpc("checkpoint.getRevertProgress", { sessionId: unavailable.session.sessionId })).toEqual({ sessionId: unavailable.session.sessionId, operation: null });
    expect((await fixture({ journalOnly: true })).host.transportCapabilities()).not.toContain(CHECKPOINT_REVERT_PROGRESS_CAPABILITY);
  });
  it("returns only original revert progress to other readers without loading execution or granting inspection", async () => {
    const probe = vi.spyOn(ControlledRestore.prototype, "probe").mockResolvedValue(undefined);
    cleanups.push(() => { probe.mockRestore(); });
    const f = await fixture({ revert: true, journalOnly: true });
    const sessionId = f.session.sessionId;
    const otherActor = f.rpcContext("device-2");
    const progressOnly = { ...otherActor, capabilities: new Set([CHECKPOINT_REVERT_PROGRESS_CAPABILITY]) };
    const getProgress = async (target: { sessionId: string; operationId?: string }) => CheckpointRevertProgressResponseSchema.parse(
      await f.rpc("checkpoint.getRevertProgress", target, undefined, progressOnly));
    expect(f.host.transportCapabilities()).toContain(CHECKPOINT_REVERT_PROGRESS_CAPABILITY);
    expect(await getProgress({ sessionId })).toEqual({ sessionId, operation: null });
    await expect(f.rpc("checkpoint.getRevertProgress", { sessionId }, undefined, { ...otherActor, capabilities: new Set([CHECKPOINT_DIFF_CAPABILITY]) }))
      .rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" });
    await expect(f.rpc("checkpoint.getRevertProgress", { sessionId, actorId: "device-1" }, undefined, progressOnly)).rejects.toMatchObject({ code: "INVALID_PARAMS" });

    // Seed valid journal relationships. This test reads proved progress without running Git, a helper, or a Provider.
    const { db } = f.store;
    const checkpointId = "private-checkpoint", planId = "private-plan";
    const old = "2026-01-01T00:00:00.000Z", recent = "2026-01-01T00:01:00.000Z";
    db.prepare(`INSERT INTO checkpoint_captures(checkpoint_id,session_id,workspace_id,phase,status,workspace_ref,index_ref,manifest_json,started_at)
      VALUES (?,?,?,'preview','complete','private-workspace-ref','private-index-ref','{}',?)`).run(checkpointId, sessionId, f.session.workspaceId, old);
    db.prepare(`INSERT INTO checkpoint_preview_plans(plan_id,actor_id,session_id,checkpoint_id,current_checkpoint_id,state,expires_at,plan_json,created_at)
      VALUES (?,'device-1',?,?,?,'consumed',?,'{}',?)`).run(planId, sessionId, checkpointId, checkpointId, recent, old);
    const target = { sessionId, operationId: "blocked-original" };
    const expected = { ...target, status: "blocked", stage: "workspace_restored", mode: "revert", revision: 4,
      totalSteps: 2, appliedSteps: 1, errorCode: "REVERT_PARTIAL_FAILURE", recoveryRequired: true };
    for (const [operationId, stamp, status, stage] of [[target.operationId, old, "blocked", "partial_failure"], ["newer-operation", recent, "completed", "projection_committed"]] as const) {
      const commandId = `command:${operationId}`;
      f.store.putCommandReceipt({ authSubjectId: "device-1", commandId, method: "checkpoint.executeRevert", requestHash: commandId,
        targetSessionId: sessionId, requestFormatVersion: 2, state: status === "blocked" ? "outcome_unknown" : "completed", response: { operationId } });
      const data = { operationId, sessionId, actorId: "device-1", workspaceId: f.session.workspaceId, mode: "revert", status, stage,
        lastCompletedStage: "workspace_restored", revision: 4, sessionRevision: 8, targetCheckpointId: checkpointId,
        safetyCheckpointId: "private-safety-checkpoint", newEpoch: "private-epoch", errorCode: "REVERT_PARTIAL_FAILURE",
        steps: [{ state: "applied", path: "private-path" }, { state: "outcome_unknown" }] };
      db.prepare(`INSERT INTO checkpoint_revert_operations(operation_id,session_id,actor_id,command_id,plan_id,revision,stage,status,operation_json,created_at,updated_at)
        VALUES (?,?,'device-1',?,?,4,?,?,?,?,?)`).run(operationId, sessionId, commandId, planId, stage, status, JSON.stringify(data), stamp, stamp);
    }
    db.prepare("UPDATE sessions SET recovery_state='blocked', recovery_revision=3 WHERE id=?").run(sessionId);
    db.prepare("INSERT INTO checkpoint_revert_gates(session_id,operation_id,recovery_revision,state) VALUES (?,?,3,'blocked')").run(sessionId, target.operationId);
    await expect(f.rpc("checkpoint.getRevertOperation", target, undefined, otherActor)).rejects.toMatchObject({ code: "REVERT_SCOPE_MISMATCH" });
    await expect(f.rpc("checkpoint.inspectRevert", target, undefined, otherActor)).rejects.toMatchObject({ code: "REVERT_SCOPE_MISMATCH" });

    f.store.db.prepare("UPDATE devices SET scopes_json=? WHERE id=?").run(JSON.stringify(["session:read"]), "device-2");
    const readsStart = f.store.db.prepare("SELECT total_changes() AS count").get();
    const runtimeReadsStart = f.purposes.length;
    const helperCallsStart = f.spawn.mock.calls.length;
    const progress = await getProgress(target);
    expect(progress).toEqual({ sessionId, operation: expected });
    expect(await getProgress({ sessionId })).toEqual(progress);
    expect(await getProgress({ sessionId, operationId: "newer-operation" })).toMatchObject({ operation: { operationId: "newer-operation", status: "completed" } });
    expect(await getProgress({ sessionId, operationId: "missing-operation" })).toEqual({ sessionId, operation: null });
    await expect(getProgress({ sessionId: f.second.sessionId, operationId: target.operationId })).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
    f.setSecondSessionAllowed();
    expect(await getProgress({ sessionId: f.second.sessionId, operationId: target.operationId })).toEqual({ sessionId: f.second.sessionId, operation: null });
    expect(f.store.db.prepare("SELECT total_changes() AS count").get()).toEqual(readsStart);
    expect(f.purposes).toHaveLength(runtimeReadsStart);
    expect(f.spawn).toHaveBeenCalledTimes(helperCallsStart);
    expect(f.runtimeFactory).not.toHaveBeenCalled();
    expect(f.nativeCalls).toHaveLength(0);
    db.prepare("UPDATE checkpoint_revert_gates SET state='released' WHERE session_id=?").run(sessionId);
    expect(await getProgress({ sessionId })).toMatchObject({ operation: { operationId: "newer-operation", status: "completed" } });
    f.setActorAllowed(false);
    await expect(getProgress(target)).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
  });
  it("rejects preparation from a different native version even when discovery previously advertised support", async () => {
    const f = await fixture({ revert: true, verified: true }); const { page } = await f.targetAndPreview();
    const driver = f.ports.native!, original = driver.prepare.bind(driver);
    driver.prepare = async (input) => { const result = await original(input); return result.supported ? { ...result, capability: { ...result.capability, verifiedVersion: "different-runtime-version" } } : result; };
    const command = { sessionId: f.session.sessionId, commandId: "bad-native-version", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    await expect(f.rpc("checkpoint.executeRevert", command, command.commandId)).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNVERIFIED" }); expect(f.store.getCommandReceipt("device-1", command.commandId)).toBeUndefined(); expect(f.nativeCalls).toEqual([]);
    const provider = f.catalog.provider("provider-1")!; f.catalog.putProvider({ ...provider, verification: { ...provider.verification, runtimeVersion: "changed-registry-version" } }); expect((await f.host.capabilitiesForSession(f.session.sessionId, "device-1")).nativeRewind).toBe(false);
  });
  it("advertises and completes native rewind through a journal-bound nativeFactory without a static port", async () => {
    const f = await fixture({ revert: true, verified: true, factory: true });
    expect(f.ports.native).toBeUndefined();
    const support = await f.host.capabilitiesForSession(f.session.sessionId, "device-1");
    expect(support.nativeRewind).toBe(true); expect(support.capabilities).toEqual([CHECKPOINT_DIFF_CAPABILITY, CHECKPOINT_REVERT_CAPABILITY]);
    const { page } = await f.targetAndPreview();
    const command = { sessionId: f.session.sessionId, commandId: "factory-rewind", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    const accepted = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.executeRevert", command, command.commandId));
    expect(f.worker.scan()).toBe(1); await f.worker.drainDispatch();
    const completed = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId }));
    expect(completed.status).toBe("completed"); expect(f.nativeCalls).toHaveLength(1); expect(f.projectSuccess).toHaveBeenCalledTimes(1);
  });
  it("opens exactly one in-flight preview reservation per RPC: mid-RPC revalidation uses the revalidate purpose", async () => {
    // Production maps only the `preview` purpose to beginCheckpointPreview; previewCreated/previewAborted
    // finish exactly one. A second reserving resolve would leak the in-flight counter and permanently
    // block checkpoint lease release (startTurn WORKSPACE_BUSY until Host restart).
    const f = await fixture({ revert: true, verified: true });
    f.purposes.length = 0;
    const { page } = await f.targetAndPreview();
    expect(f.purposes.filter((purpose) => purpose === "preview")).toHaveLength(1);
    expect(f.purposes).toContain("revalidate");
    const command = { sessionId: f.session.sessionId, commandId: "single-reservation", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    const accepted = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.executeRevert", command, command.commandId));
    expect(f.worker.scan()).toBe(1); await f.worker.drainDispatch();
    const completed = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId }));
    expect(completed.status).toBe("completed");
    // The full revert flow (accept + worker run) still never opened a second reservation.
    expect(f.purposes.filter((purpose) => purpose === "preview")).toHaveLength(1);
    expect(f.purposes.filter((purpose) => purpose === "revalidate").length).toBeGreaterThanOrEqual(3);
  });
  it("accepts V2 command, receipt, journal and original dispatch together, then runs through actual Worker and atomic Timeline epoch", async () => {
    const f = await fixture({ revert: true, verified: true }); expect((await f.host.capabilitiesForSession(f.session.sessionId, "device-1")).capabilities).toEqual([CHECKPOINT_DIFF_CAPABILITY, CHECKPOINT_REVERT_CAPABILITY]);
    const { page } = await f.targetAndPreview(); const published: string[] = []; f.registry.subscribe(f.session.sessionId, (event) => published.push(event.type)); const state = await userGitState(f.root); const command = { sessionId: f.session.sessionId, commandId: "execute-one", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    await expect(f.rpc("checkpoint.executeRevert", command)).rejects.toMatchObject({ code: "COMMAND_ID_REQUIRED" }); await expect(f.rpc("checkpoint.executeRevert", command, "different")).rejects.toMatchObject({ code: "COMMAND_ID_MISMATCH" });
    const accepted = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.executeRevert", command, command.commandId)); expect(accepted.status).toBe("queued"); expect(published).toEqual(["checkpoint.revert.accepted"]);
    const intent = new ExecutionStore(f.store).list({ sessionId: f.session.sessionId })[0]!; expect(intent.dispatchContext).toMatchObject({ hostOwnerId: f.owner.ownerId, sessionId: f.session.sessionId, flyxTurnId: accepted.operationId }); expect(f.store.getCommandReceipt("device-1", command.commandId)?.response).toEqual(accepted);
    expect((await userGitState(f.root)).index).toEqual(state.index); expect(f.worker.scan()).toBe(1); await f.worker.drainDispatch();
    const completed = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId })); expect(completed.status).toBe("completed");
    expect(await readFile(join(f.root, "tracked.txt"), "utf8")).toBe("target-workspace\n"); expect((await fixtureGit(f.root, ["show", ":tracked.txt"])).toString()).toBe("target-index\n"); expect((await userGitState(f.root)).head).toBe(state.head);
    expect(f.views.projector.activeEpoch(f.session.sessionId)?.epoch).toBe(completed.epoch); expect(f.projectSuccess).toHaveBeenCalledTimes(1); expect(f.spawn).toHaveBeenCalled(); expect(f.exit).toHaveBeenCalled(); expect(f.nativeCalls).toHaveLength(1);
    expect(f.store.db.prepare("SELECT COUNT(*) AS n FROM managed_processes WHERE turn_id=? AND session_id=? AND state='root_exited'").get(accepted.operationId, f.session.sessionId)).toMatchObject({ n: 2 });
    expect(JSON.stringify(completed)).not.toContain("private-native-id"); expect(JSON.stringify(completed)).not.toContain(f.root); expect(f.store.getCommandReceipt("device-1", command.commandId)?.state).toBe("completed"); expect(f.runtimeFactory).not.toHaveBeenCalled();
  });
  it("resumes a native timeout only through fresh inspection evidence and an explicit V2 command", async () => {
    const f = await fixture({ revert: true, verified: true }); const { page } = await f.targetAndPreview(); f.setTimeout(true);
    const command = { sessionId: f.session.sessionId, commandId: "native-timeout", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    const accepted = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.executeRevert", command, command.commandId)); f.worker.scan(); await f.worker.drainDispatch();
    const failed = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId }));
    expect(failed).toMatchObject({ operationId: accepted.operationId, stage: "workspace_restored", status: "blocked", recoveryRequired: true });
    expect(await f.rpc("checkpoint.getRevertProgress", { sessionId: f.session.sessionId }, undefined, f.rpcContext("device-2"))).toMatchObject({
      operation: { operationId: accepted.operationId, revision: failed.revision, stage: failed.stage, status: failed.status },
    });
    expect(f.worker.scan()).toBe(0);
    const evidence = CheckpointRevertEvidenceSchema.parse(await f.rpc("checkpoint.inspectRevert", { sessionId: f.session.sessionId, operationId: accepted.operationId })); expect(evidence.resumable).toBe(true); f.setTimeout(false);
    const recovery = { sessionId: f.session.sessionId, operationId: accepted.operationId, commandId: "resume-after-proof", evidenceId: evidence.evidenceId, expectedSessionRevision: evidence.expectedSessionRevision, confirmation: true };
    expect(CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.resumeVerified", recovery, recovery.commandId)).status).toBe("queued"); expect(f.worker.scan()).toBe(1); await f.worker.drainDispatch();
    expect(CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId })).status).toBe("completed"); expect(f.nativeCalls).toHaveLength(2); expect(f.store.getSession(f.session.sessionId)?.recoveryState).toBe("idle");
  });
  it("keeps an explicit workspaceRestore blocked when no new native conversation is proved, with scoped inspect and rollback RPCs", async () => {
    const f = await fixture({ revert: true }); const { page } = await f.targetAndPreview(); const command = { sessionId: f.session.sessionId, commandId: "workspace-only", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    const accepted = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.workspaceRestore", command, command.commandId)); f.worker.scan(); await f.worker.drainDispatch();
    const result = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId })); expect(result).toMatchObject({ status: "blocked", errorCode: "NEW_CONVERSATION_REQUIRED", recoveryRequired: true }); expect(f.store.getSession(f.session.sessionId)?.recoveryState).toBe("blocked");
    expect(() => f.store.createTurn({ sessionId: f.session.sessionId, turnId: randomUUID(), commandId: "blocked-new-turn", requestHash: "test", prompt: "must block", generation: 2 })).toThrow();
    const evidence = CheckpointRevertEvidenceSchema.parse(await f.rpc("checkpoint.inspectRevert", { sessionId: f.session.sessionId, operationId: accepted.operationId })); expect(evidence.safetyRollbackAvailable).toBe(true);
    await expect(f.rpc("checkpoint.resumeVerified", { sessionId: f.session.sessionId, operationId: accepted.operationId, commandId: "resume", evidenceId: evidence.evidenceId, expectedSessionRevision: evidence.expectedSessionRevision, confirmation: true }, "wrong")).rejects.toMatchObject({ code: "COMMAND_ID_MISMATCH" });
    const rollbackCommand = { sessionId: f.session.sessionId, operationId: accepted.operationId, commandId: "rollback", evidenceId: evidence.evidenceId, expectedSessionRevision: evidence.expectedSessionRevision, confirmation: true };
    const rollback = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.rollbackToSafety", rollbackCommand, rollbackCommand.commandId)); expect(rollback.parentOperationId).toBe(accepted.operationId); f.worker.scan(); await f.worker.drainDispatch();
    expect(await readFile(join(f.root, "tracked.txt"), "utf8")).toBe("current-workspace\n"); expect(f.store.getSession(f.session.sessionId)?.recoveryState).toBe("blocked");
  });
  it("rechecks restore-readiness and actor before queued external execution, preserving pending safety facts", async () => {
    const f = await fixture({ revert: true, verified: true }); const { page } = await f.targetAndPreview(); const command = { sessionId: f.session.sessionId, commandId: "restored-queue", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    const accepted = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.executeRevert", command, command.commandId));
    const execution = new ExecutionStore(f.store), pending = execution.list({ sessionId: f.session.sessionId })[0]!;
    execution.claim(pending.id, { id: f.owner.ownerId, generation: f.owner.generation }, () => {});
    const intent = execution.transition({ id: pending.id, expectedStates: ["claimed"], state: "dispatching", expectedClaimOwnerId: f.owner.ownerId, expectedClaimOwnerGeneration: f.owner.generation }, () => {});
    f.store.db.prepare("INSERT INTO host_state VALUES('restore_readiness','invalid',?)").run(new Date().toISOString());
    await expect(f.host.revert!.handleIntent(intent)).resolves.toMatchObject({ status: "outcome_unknown", result: { status: "blocked" } }); expect(f.nativeCalls).toEqual([]); expect(await readFile(join(f.root, "tracked.txt"), "utf8")).toBe("current-workspace\n");
    expect(f.host.revert!.getOperation({ sessionId: f.session.sessionId, actorId: "device-1", operationId: accepted.operationId }).recoveryRequired).toBe(true);
    f.setActorAllowed(false); await expect(f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId })).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
  });
  it("builds capture hooks from original Turn/dispatch and fences bad identities", async () => {
    const f = await fixture(); const turn = f.store.createTurn({ sessionId: f.session.sessionId, turnId: "turn-capture", commandId: "capture", requestHash: "capture", prompt: "test", generation: 1 });
    f.store.db.prepare("UPDATE turns SET attempt_id=? WHERE id=?").run("attempt-capture", turn.id);
    const dispatch = { hostOwnerId: f.owner.ownerId, hostOwnerGeneration: f.owner.generation, sessionId: f.session.sessionId, flyxTurnId: turn.id, runtimeId: "trusted-runtime-1", runtimeGeneration: 1, attemptId: "attempt-capture" };
    const intent: ExecutionIntentRow = { id: "intent-capture", sessionId: f.session.sessionId, turnId: turn.id, authSubjectId: "device-1", commandId: "capture", ordinal: 0, actorKind: "device", kind: "start_turn", resourceId: turn.id, payload: {}, requestHash: "capture", runtimeGeneration: 1, attemptId: dispatch.attemptId, dispatchContext: dispatch, state: "dispatching", sourceSequence: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const lease = f.options.leaseForContext(f.currentContext()); const context = f.host.executionBinding.contextFor(intent, dispatch, lease); expect(context.lease.leaseId).toBe(lease.operationId); expect(context.sessionRevision).toBe(f.store.getSession(f.session.sessionId)!.revision); expect(context.epoch).toBe(f.views.projector.activeEpoch(f.session.sessionId)!.epoch);
    expect(() => f.host.executionBinding.contextFor(intent, { ...dispatch, attemptId: "new-attempt" }, lease)).toThrow();
    const before = await f.host.executionBinding.service.captureBefore(context); expect(before.status).toBe("complete");
    await writeFile(join(f.root, "tracked.txt"), "after-turn-workspace\n");
    const terminal = f.store.commitEvent(f.session.sessionId, "turn.completed", { turnId: turn.id }, { turnId: turn.id, turnStatus: "completed", activityState: "idle" });
    const afterContext = f.host.executionBinding.contextFor(intent, dispatch, lease);
    const after = await f.host.executionBinding.service.captureAfter({ ...afterContext, evidence: { producerStopped: true, terminalCommitted: true, terminalSequence: terminal.sequence } }); expect(after.status).toBe("complete");
    const turnPage = CheckpointDiffPageSchema.parse(await f.rpc("checkpoint.getTurnDiff", { sessionId: f.session.sessionId, turnId: turn.id, attemptId: dispatch.attemptId })); expect(turnPage.before.checkpointId).toBe(before.checkpointId); expect(turnPage.after.checkpointId).toBe(after.checkpointId); expect(turnPage.totalFiles).toBe(1);
    const sessionPage = CheckpointDiffPageSchema.parse(await f.rpc("checkpoint.getSessionDiff", { sessionId: f.session.sessionId, currentCheckpointId: after.checkpointId })); expect(sessionPage.before.checkpointId).toBe(before.checkpointId); expect(sessionPage.after.checkpointId).toBe(after.checkpointId);
  });
  it("rejects async commit guards and fake epoch projection instead of false completion", async () => {
    const f = await fixture({ revert: true, verified: true }); const { page } = await f.targetAndPreview();
    const asyncHost = await createHostCheckpoints({ ...f.options, authorizeSession: (async () => {}) as unknown as HostCheckpointsOptions["authorizeSession"] }); cleanups.push(() => asyncHost.seal());
    await expect(asyncHost.dispatchCheckpoint({ id: "guard", method: "checkpoint.getPreview", payload: { sessionId: f.session.sessionId, planId: page.planId } }, f.rpcContext())).rejects.toMatchObject({ code: "CHECKPOINT_SYNC_GUARD_REQUIRED" });
    f.ports.projectSuccess = (_db, value) => ({ epoch: value.epoch, nativeHandleBinding: bindingDigest(value.nativeProof.nativeHandle) });
    const command = { sessionId: f.session.sessionId, commandId: "projection-fault", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true }; const accepted = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.executeRevert", command, command.commandId)); f.worker.scan(); await f.worker.drainDispatch();
    const result = CheckpointRevertOperationSchema.parse(await f.rpc("checkpoint.getRevertOperation", { sessionId: f.session.sessionId, operationId: accepted.operationId })); expect(result.status).toBe("blocked"); expect(result.errorCode).toBe("REVERT_PROJECTION_FAILED"); expect(f.store.getCommandReceipt("device-1", command.commandId)?.state).toBe("outcome_unknown");
  });
  it("requires managed prelaunch support and keeps a failed launch marker without mutating files", async () => {
    const f = await fixture({ revert: true, verified: true }); const { page } = await f.targetAndPreview();
    await expect(createHostCheckpoints({ ...f.options, restoreOptions: { onSpawn: f.spawn, onExit: f.exit } })).rejects.toMatchObject({ code: "CHECKPOINT_HELPER_JOURNAL_REQUIRED" });
    const original = f.options.restoreOptions!.spawnHelper!;
    const guarded = await createHostCheckpoints({ ...f.options, restoreOptions: { ...f.options.restoreOptions, spawnHelper: (request) => { if (request.purpose === "mutate") throw new Error("prelaunch SQL journal failed"); return original(request); } } }); cleanups.push(() => guarded.seal());
    const command = { sessionId: f.session.sessionId, commandId: "helper-launch-failed", planId: page.planId, expectedSessionRevision: page.expectedSessionRevision, confirmation: true };
    const result = await guarded.dispatchCheckpoint({ id: "launch", method: "checkpoint.executeRevert", commandId: command.commandId, payload: command }, f.rpcContext()); if (!result.handled) throw new Error("NOT_HANDLED"); const accepted = CheckpointRevertOperationSchema.parse(result.payload);
    guarded.bindWorker(f.worker); f.worker.scan(); await f.worker.drainDispatch();
    const operation = guarded.revert!.getOperation({ sessionId: f.session.sessionId, actorId: "device-1", operationId: accepted.operationId }); expect(operation.status).toBe("blocked"); expect(operation.safetyCheckpointId).toBeDefined(); expect(f.nativeCalls).toEqual([]); expect(await readFile(join(f.root, "tracked.txt"), "utf8")).toBe("current-workspace\n");
    expect(f.store.db.prepare("SELECT count(*) AS n FROM checkpoint_revert_step_attempts WHERE operation_id=? AND state='outcome_unknown'").get(accepted.operationId)).toEqual({ n: 1 });
  });
  it("seals both production services before closing the shared Store", async () => {
    const f = await fixture({ revert: true }); expect(await f.host.drain(1000)).toBe(true); f.host.seal();
    await expect(f.rpc("checkpoint.getPreview", { sessionId: f.session.sessionId, planId: "any" })).rejects.toMatchObject({ code: "CHECKPOINT_SEALED" }); expect(() => f.host.bindWorker(f.worker)).toThrow();
  });
});
