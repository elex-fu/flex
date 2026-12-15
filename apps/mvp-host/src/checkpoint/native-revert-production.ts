import type { SessionNativeHandle } from "@flyx/mvp-protocol";
import { SessionNativeHandleSchema } from "@flyx/mvp-protocol";
import type { HostCatalog } from "../catalog/host-catalog.js";
import { SessionOrchestrator } from "../session/orchestrator.js";
import { catalogRecoveryConfigurationFingerprint } from "../session/catalog-recovery.js";
import { HostManagedRuntime } from "../provider/native-runtime-factory.js";
import { ManagedRuntimeController } from "../provider/managed-runtime.js";
import type { DispatchContext } from "../provider/types.js";
import type { NativeHistoryManifestSource } from "../provider/native-history-manifest.js";
import type { HostOwnerHandle } from "../lifecycle/host-owner.js";
import { validateTreeStopEvidence } from "../lifecycle/managed-process-evidence.js";
import type { SqliteStore } from "../storage/db.js";
import type { HostViews } from "../timeline/host-views.js";
import { TimelineBackfill } from "../timeline/backfill.js";
import { assertRestoreWriteReady } from "../operations/restore-service.js";
import { bindingDigest } from "./git-driver.js";
import { CheckpointStore } from "./checkpoint-store.js";
import { inspectManagedNativeRevertExecution, HostManagedNativeRevertPort, MANAGED_NATIVE_REVERT_BOUNDARY_VERSION } from "./managed-native-revert-port.js";
import { ClaudeNativeRevertDriver, CodexNativeRevertDriver, NATIVE_REVERT_DRIVER_VERSION, ProviderNativeRevertDriver, type NativeRevertHandle, type TrustedNativeRevertCapability } from "./native-revert-drivers.js";
import { checkpointNativeHandleResolver, createNativeCheckpointAnchorCapture } from "./native-revert-anchors.js";
import type { NativeRevertDispatchAuthority, NativeRevertMutation, NativeRevertMutationJournal, NativeRevertReadScope } from "./native-revert-drivers.js";
import type { CheckpointServiceOptions } from "./checkpoint-service.js";
import type { RevertOperation } from "./revert-types.js";
import type { HostRevertPorts } from "./host-checkpoints.js";
import { RevertStore } from "./revert-store.js";
import { CheckpointError, type CheckpointContext } from "./types.js";

export type ProductionNativeRevertOptions = Readonly<{
  store: SqliteStore;
  owner: HostOwnerHandle;
  catalog: Pick<HostCatalog, "catalog" | "registry">;
  views: Pick<HostViews, "store" | "content" | "projector">;
  /** Trusted R4 manifest source with the live resource port attached. */
  manifestSource: Pick<NativeHistoryManifestSource, "verifiedManifestForInstance">;
  now?: () => Date;
}>;

export type ProductionNativeRevert = {
  ports: HostRevertPorts;
  captureNativeAnchor: NonNullable<CheckpointServiceOptions["captureNativeAnchor"]>;
};

type ManagedRow = { id: string; state: string; pid: number | null; process_group: number | null; identity_json: string | null; boundary_json: string | null; launch_digest: string | null; proof_json: string | null };

const IDLE = "idle";

function sameNativeBinding(a: Pick<NativeRevertHandle, "provider" | "providerInstanceId" | "workspaceId" | "nativeSessionId">, b: SessionNativeHandle | NativeRevertHandle | undefined): boolean {
  return !!b && a.provider === b.provider && a.providerInstanceId === b.providerInstanceId && a.workspaceId === b.workspaceId && a.nativeSessionId === b.nativeSessionId;
}

function rowProven(row: ManagedRow): boolean {
  if (row.state === "not_spawned" && row.pid === null) return true;
  if (row.state !== "stopped" || !row.identity_json || !row.proof_json || !row.launch_digest) return false;
  try {
    validateTreeStopEvidence(JSON.parse(row.proof_json), JSON.parse(row.identity_json),
      row.boundary_json ? { proof: JSON.parse(row.boundary_json), launchDigest: row.launch_digest } : undefined,
      row.process_group ?? undefined);
    return true;
  } catch { return false; }
}

/**
 * Production revert wiring (design R6): every port is derived from live owned
 * state — the loaded Session runtime, the managed-process journal rows, the
 * trusted R4 compatibility manifest and the real catalog rows. Nothing is
 * supplied by an RPC body or environment variable, and every missing fact
 * keeps the capability unavailable (fail-closed) instead of guessed.
 */
export function createProductionNativeRevert(options: ProductionNativeRevertOptions): ProductionNativeRevert | undefined {
  const { store, owner, catalog, views } = options;
  const db = store.db;
  const revertStore = new RevertStore(db);
  const providerRecords = catalog.catalog.providers().filter((record) => (record.provider === "codex" || record.provider === "claude") && record.executable);
  if (!providerRecords.some((record) => record.provider === "codex") && !providerRecords.some((record) => record.provider === "claude")) return undefined;
  const codexExecutable = providerRecords.find((record) => record.provider === "codex")?.executable;

  /** An adopted native handle may appear in more than one Session's history. */
  const currentHandle = (binding: SessionNativeHandle, sessionId: string): NativeRevertHandle | undefined => {
    let target;
    try { target = catalog.registry.resolve(sessionId); } catch { return undefined; }
    if (!sameNativeBinding(binding, target.session.nativeHandle) || !target.workspace.worktreeRoot || target.providerInstance.verification.state !== "verified" || !target.providerInstance.verification.runtimeVersion) return undefined;
    const manifest = options.manifestSource.verifiedManifestForInstance(binding.provider, binding.providerInstanceId, target.session.sessionId);
    if (!manifest || !manifest.verifiedVersions.includes(target.providerInstance.verification.runtimeVersion!)) return undefined;
    return {
      provider: binding.provider, providerInstanceId: binding.providerInstanceId, nativeSessionId: binding.nativeSessionId,
      workspaceId: binding.workspaceId, workspacePath: target.workspace.worktreeRoot,
      configurationFingerprint: catalogRecoveryConfigurationFingerprint(target), verifiedVersion: target.providerInstance.verification.runtimeVersion!,
      sessionId: target.session.sessionId,
    };
  };

  const assertOperationLease = (operation: RevertOperation, handle: NativeRevertHandle) => {
    const host = catalog.registry.loaded(operation.sessionId);
    const lease = host instanceof SessionOrchestrator ? host.workspaceLease : undefined;
    if (!lease || handle.workspaceId !== operation.workspaceId || lease.workspace !== handle.workspacePath || lease.operationId !== operation.lease.leaseId || operation.lease.generation !== owner.generation) {
      throw new CheckpointError("WORKSPACE_LEASE_STALE", "Native history access requires the operation's current checkout lease");
    }
    lease.assertActive();
  };
  const assertReadScope = (handle: NativeRevertHandle, scope: NativeRevertReadScope): void => {
    const sessionId = typeof handle.sessionId === "string" ? handle.sessionId : undefined;
    const operationId = scope.kind === "safety" ? handle.captureContext?.flyxTurnId : scope.operationId;
    if (!sessionId || !operationId) throw new CheckpointError("NATIVE_REVERT_CONTEXT_INVALID", "Scoped read has no original Session operation");
    const operation = revertStore.require(operationId, sessionId);
    revertStore.assertGate(operation);
    assertOperationLease(operation, handle);
    const original = SessionNativeHandleSchema.parse(operation.plan.nativeHandle);
    const step = operation.steps.find((entry) => entry.kind === (scope.kind === "safety" ? "safety_capture" : "provider"));
    const attempt = step?.attempts.at(-1);
    if (scope.kind === "safety") {
      const capture = handle.captureContext!;
      const command = operation.commands.at(-1);
      if (operation.status === "running" && step?.state === "dispatching" && attempt?.state === "dispatching" && command &&
        capture.sessionId === sessionId && capture.attemptId === operation.commands[0]?.attemptId && capture.runtimeId === command.dispatchContext.runtimeId &&
        capture.runtimeGeneration === command.dispatchContext.runtimeGeneration && bindingDigest(scope.lease) === bindingDigest(operation.lease) && sameNativeBinding(handle, original)) return;
    } else if (step?.request?.requestId === scope.requestId && attempt?.request?.requestId === scope.requestId &&
      bindingDigest(step.request) === scope.requestDigest && bindingDigest(attempt.request) === scope.requestDigest &&
      (sameNativeBinding(handle, original) || sameNativeBinding(handle, attempt.nativeMutation?.receipt?.nativeHandle))) return;
    throw new CheckpointError("NATIVE_REVERT_CONTEXT_INVALID", "Scoped read does not match the exact original revert step");
  };

  const sessionRows = (sessionId: string): ManagedRow[] => db.prepare(`SELECT p.id,p.state,p.pid,p.process_group,i.identity_json,b.proof_json AS boundary_json,b.launch_digest,s.proof_json FROM managed_processes p
    LEFT JOIN managed_process_identities i ON i.process_id=p.id
    LEFT JOIN managed_process_boundaries b ON b.process_id=p.id
    LEFT JOIN managed_process_stop_proofs s ON s.process_id=p.id
    WHERE p.session_id=? ORDER BY p.id`).all(sessionId) as ManagedRow[];
  /** Original native producers only; a queued, not-yet-invoked Turn is allowed. */
  const nativeState = (handle: NativeRevertHandle, scope?: NativeRevertReadScope): { quiescent: boolean; pendingRequest: boolean } => {
    const sessionId = typeof handle.sessionId === "string" ? handle.sessionId : undefined;
    if (!sessionId) return { quiescent: false, pendingRequest: true };
    const rows = sessionRows(sessionId);
    const session = db.prepare("SELECT recovery_state FROM sessions WHERE id=?").get(sessionId) as { recovery_state: string } | undefined;
    if (scope) assertReadScope(handle, scope);
    const quiescent = Boolean(session && (scope ? session.recovery_state === "blocked" : session.recovery_state === IDLE) && rows.every(rowProven));
    return { quiescent, pendingRequest: !quiescent };
  };
  const proveQuiescence = async (operation: RevertOperation): Promise<{ proven: boolean; proofId: string }> => {
    const rows = sessionRows(operation.sessionId);
    const session = db.prepare("SELECT recovery_state FROM sessions WHERE id=?").get(operation.sessionId) as { recovery_state: string } | undefined;
    // A blocked Session is fenced from new Turns, and its original writers are
    // exactly the journal rows rowProven proves stopped; recovery inspection and
    // rollback evidence must therefore stay available while blocked. Requiring
    // `idle` here would make recovery inspection permanently unavailable after
    // precisely the blocked restore that needs it. Native reads while blocked
    // additionally require the exact operation scope and checkout lease.
    return { proven: Boolean(session && (session.recovery_state === IDLE || session.recovery_state === "blocked") && rows.every(rowProven)), proofId: bindingDigest({ rows }) };
  };

  /** Per-session managed runtime; the revert helper must never borrow another Session's boundary. */
  const runtimes = new Map<string, HostManagedRuntime>();
  const controllers = new Map<string, ManagedRuntimeController>();
  const prepareRuntime = (context: DispatchContext) => {
    const target = catalog.registry.resolve(context.sessionId);
    const key = `${context.sessionId}:${context.runtimeId}`;
    let runtime = runtimes.get(key);
    if (!runtime) {
      runtime = new HostManagedRuntime({
        store, owner, sessionId: context.sessionId, runtimeId: context.runtimeId,
        workspace: target.workspace.worktreeRoot ?? target.workspace.canonicalRoot, provider: target.providerInstance.provider,
        assertDispatch: (candidate) => {
          owner.assertActive(); store.assertWriterOwner();
          if (candidate.sessionId !== context.sessionId || candidate.runtimeId !== context.runtimeId) throw new Error("NATIVE_REVERT_CONTEXT_REBOUND");
        },
      });
      runtimes.set(key, runtime);
      controllers.set(key, new ManagedRuntimeController(runtime.options));
    }
    return controllers.get(key)!.prepare(context);
  };

  const readContextFor = (handle: NativeRevertHandle): DispatchContext => {
    if (handle.captureContext) return structuredClone(handle.captureContext);
    const sessionId = typeof handle.sessionId === "string" ? handle.sessionId : undefined;
    if (!sessionId) throw new Error("NATIVE_REVERT_CONTEXT_INVALID");
    // Reads are idempotent and journal-free, so the exact (owner, Session, native
    // binding) tuple must reproduce an identical context: the port re-evaluates
    // this callback inside its anti-rebound digest check, and a fresh random
    // attemptId would fail every real read closed as NATIVE_REVERT_CONTEXT_REBOUND.
    return { hostOwnerId: owner.ownerId, hostOwnerGeneration: owner.generation, runtimeId: "native-revert-read", runtimeGeneration: 1, sessionId, flyxTurnId: "native-revert-read",
      attemptId: `native-revert-read:${bindingDigest({ sessionId, provider: handle.provider, providerInstanceId: handle.providerInstanceId, workspaceId: handle.workspaceId, nativeSessionId: handle.nativeSessionId })}` };
  };

  /** The mutation journal is owned by the RevertService; each instance binds a fresh port to it. */
  const buildPort = (journal: NativeRevertMutationJournal, authority?: NativeRevertDispatchAuthority) => new HostManagedNativeRevertPort({
    // The per-session runtime is selected from the exact dispatch context; the
    // static controller is never used because prepareRuntime is always present.
    runtime: {},
    journal,
    contextFor: (handle, mutation) => {
      if (!mutation) return readContextFor(handle);
      if (!authority) throw new CheckpointError("NATIVE_REVERT_CONTEXT_INVALID", "Native mutation requires the owning journal");
      return authority.contextFor(mutation);
    },
    assertCurrent: (handle, mutation, scope) => {
      owner.assertActive(); store.assertWriterOwner();
      if (scope) assertReadScope(handle, scope);
      if (!mutation) return;
      if (!authority) throw new CheckpointError("NATIVE_REVERT_CONTEXT_INVALID", "Native mutation requires the owning journal");
      authority.assertDispatch(mutation);
      const context = authority.contextFor(mutation);
      assertOperationLease(revertStore.require(mutation.operationId, context.sessionId), handle);
    },
    nativeState,
    inspectExecution: (context) => inspectManagedNativeRevertExecution(db, context),
    // The per-session managed runtime is prepared from the exact dispatch
    // context; a Session never borrows another Session's execution boundary.
    prepareRuntime,
    ...(codexExecutable ? { codex: { executable: codexExecutable } } : { codex: { executable: "" } }),
    claude: {},
  });
  // Anchor capture is read-only: it never claims, mutates or queries a journal.
  const readJournal: NativeRevertMutationJournal = { claim: () => { throw new Error("NATIVE_REVERT_JOURNAL_UNAVAILABLE"); }, get: () => Promise.resolve(undefined), record: () => { throw new Error("NATIVE_REVERT_JOURNAL_UNAVAILABLE"); } };

  const capability = (handle: NativeRevertHandle): TrustedNativeRevertCapability | undefined => {
    const sessionId = typeof handle.sessionId === "string" ? handle.sessionId : undefined;
    const manifest = sessionId ? options.manifestSource.verifiedManifestForInstance(handle.provider, handle.providerInstanceId, sessionId) : undefined;
    if (!manifest || !manifest.verifiedVersions.includes(handle.verifiedVersion)) return undefined;
    return {
      provider: handle.provider, providerInstanceId: handle.providerInstanceId,
      configurationFingerprint: handle.configurationFingerprint, verifiedVersion: handle.verifiedVersion,
      evidenceId: manifest.evidenceId, driverVersion: NATIVE_REVERT_DRIVER_VERSION,
      managedBoundaryVersion: MANAGED_NATIVE_REVERT_BOUNDARY_VERSION,
      operations: handle.provider === "codex" ? ["conversation-rewind", "new-conversation"] : ["conversation-rewind"],
    };
  };
  const resolveHandle = checkpointNativeHandleResolver({ checkpoints: new CheckpointStore(db), current: currentHandle });

  const ports: HostRevertPorts = {
    acquire: async (input) => {
      const host = catalog.registry.loaded(input.sessionId);
      if (!(host instanceof SessionOrchestrator)) throw new Error("CHECKPOINT_RUNTIME_UNAVAILABLE");
      return { lease: await host.ensureCheckpointLease({ actorId: input.actorId, purpose: "revert" }) };
    },
    dispatchContextFor: (context, operationId, attemptId) => {
      const host = catalog.registry.loaded(context.sessionId);
      if (!(host instanceof SessionOrchestrator)) throw new Error("CHECKPOINT_RUNTIME_UNAVAILABLE");
      return { hostOwnerId: owner.ownerId, hostOwnerGeneration: owner.generation, sessionId: context.sessionId, flyxTurnId: operationId, runtimeId: host.runtimeId, runtimeGeneration: context.runtimeGeneration, attemptId };
    },
    nativeFactory: (journal, authority) => {
      const port = buildPort(journal, authority);
      return new ProviderNativeRevertDriver({
        ...(codexExecutable ? { codex: new CodexNativeRevertDriver({ resolveHandle, capability, port, journal, ...(options.now ? { now: options.now } : {}) }) } : {}),
        claude: new ClaudeNativeRevertDriver({ resolveHandle, capability, port, journal, ...(options.now ? { now: options.now } : {}) }),
      });
    },
    proveQuiescence,
    projectSuccess: (transaction, input) => {
      const nativeHandle = SessionNativeHandleSchema.parse(input.nativeProof.nativeHandle);
      catalog.catalog.setNativeHandle(input.operation.sessionId, nativeHandle);
      views.projector.createEpoch(input.operation.sessionId, "building", input.epoch);
      new TimelineBackfill(views.projector, () => owner.assertActive()).run(input.operation.sessionId, { epoch: input.epoch });
      return { epoch: input.epoch, nativeHandleBinding: bindingDigest(nativeHandle) };
    },
    assertRestoreWriteReady: (transaction) => { owner.assertActive(); store.assertWriterOwner(); assertRestoreWriteReady(transaction); },
    canOfferNativeRevert: () => catalog.catalog.providers().some((record) => {
      if (record.state !== "configured" || record.verification.state !== "verified" || !record.verification.runtimeVersion
        || record.provider === "codex" && !codexExecutable) return false;
      const manifest = options.manifestSource.verifiedManifestForInstance(record.provider, record.providerInstanceId);
      return manifest?.verifiedVersions.includes(record.verification.runtimeVersion) === true;
    }),
    verifiedNativeCapabilities: async (sessionId) => {
      const target = catalog.registry.resolve(sessionId);
      const handle = target.session.nativeHandle;
      if (!handle || target.providerInstance.verification.state !== "verified" || !target.providerInstance.verification.runtimeVersion) return [];
      const manifest = options.manifestSource.verifiedManifestForInstance(handle.provider, handle.providerInstanceId, sessionId);
      if (!manifest || !manifest.verifiedVersions.includes(target.providerInstance.verification.runtimeVersion)) return [];
      return [{ kind: "conversation-rewind" as const, evidenceId: manifest.evidenceId, driverVersion: NATIVE_REVERT_DRIVER_VERSION, verifiedVersion: target.providerInstance.verification.runtimeVersion }];
    },
  };

  const metadataFor = (binding: SessionNativeHandle, context: CheckpointContext): NativeRevertHandle | undefined => {
    const current = currentHandle(binding, context.sessionId);
    if (!current) return undefined;
    if (context.turnId && context.attemptId) {
      const host = catalog.registry.loaded(context.sessionId);
      if (!(host instanceof SessionOrchestrator)) return undefined;
      current.captureContext = { hostOwnerId: owner.ownerId, hostOwnerGeneration: owner.generation, sessionId: context.sessionId, flyxTurnId: context.turnId, attemptId: context.attemptId, runtimeId: host.runtimeId, runtimeGeneration: context.runtimeGeneration };
    }
    return current;
  };

  return { ports, captureNativeAnchor: createNativeCheckpointAnchorCapture({ port: buildPort(readJournal), metadataFor }) };
}
