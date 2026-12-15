import type { RpcDomainPort } from "../api/rpc-dispatcher.js";
import type { HostCatalog } from "../catalog/host-catalog.js";
import type { ManagedGitRunner } from "../lifecycle/managed-git-runner.js";
import { SessionOrchestrator } from "../session/orchestrator.js";
import type { HostViews } from "../timeline/host-views.js";
import { CHECKPOINT_RPC_SCOPES, createHostCheckpoints, type HostRevertPorts } from "./host-checkpoints.js";
import type { CheckpointServiceOptions } from "./checkpoint-service.js";
import type { NativeRevertHandle } from "./native-revert-drivers.js";
import type { CheckpointPhase } from "./types.js";

/** One checkpoint service, bound to the actual lazy Session runtimes. The
 * async factory runs the real helper probe (prepare) so revert admission
 * reflects the actual restore-helper availability, not a constructor default. */
export async function createCatalogCheckpoints(catalog: HostCatalog, views: HostViews, runner: ManagedGitRunner | undefined, revert?: HostRevertPorts, captureNativeAnchor?: (context: Parameters<NonNullable<CheckpointServiceOptions["captureNativeAnchor"]>>[0], phase: CheckpointPhase) => Promise<NativeRevertHandle | undefined>) {
  const runtime = (sessionId: string) => {
    const host = catalog.registry.loaded(sessionId);
    if (!(host instanceof SessionOrchestrator)) throw new Error("CHECKPOINT_RUNTIME_UNAVAILABLE");
    return host;
  };
  const checkpoints = await createHostCheckpoints({
    store: catalog.store, owner: catalog.owner, registry: catalog.registry, workspaces: catalog.workspaces, views,
    authorizeSession: (sessionId, actorId, scope) => catalog.assertActorSession(actorId, sessionId, scope),
    runGit: runner?.checkpointGitRunner() ?? (async () => { throw new Error("MANAGED_GIT_BACKEND_UNAVAILABLE"); }),
    runtimeState: async (sessionId, actorId, purpose) => {
      // Only the `preview` purpose may open an in-flight reservation: `revalidate` re-reads an
      // already-reserved checkout mid-RPC and a second begin would leak the in-flight counter.
      const host = runtime(sessionId), lease = await host.ensureCheckpointLease({ actorId, purpose: purpose === "preview" ? "preview" : "revert" });
      if (purpose === "preview") host.beginCheckpointPreview(lease.operationId, actorId);
      const generation = (catalog.store.db.prepare("SELECT COALESCE(MAX(generation),0) AS generation FROM turns WHERE session_id=?").get(sessionId) as { generation: number }).generation;
      return { lease, runtimeGeneration: generation, nativeHandle: catalog.registry.resolve(sessionId).session.nativeHandle };
    },
    leaseForContext: (context) => {
      const lease = runtime(context.sessionId).workspaceLease;
      if (!lease || lease.operationId !== context.lease.leaseId) throw new Error("WORKSPACE_LEASE_STALE");
      lease.assertActive(); return lease;
    },
    captureStateFor: (intent, dispatch, lease) => {
      const host = runtime(intent.sessionId!);
      if (host.runtimeId !== dispatch.runtimeId || host.workspaceLease !== lease) throw new Error("CHECKPOINT_RUNTIME_BINDING_INVALID");
      lease.assertActive();
      return { runtimeGeneration: dispatch.runtimeGeneration, nativeHandle: catalog.registry.resolve(intent.sessionId!).session.nativeHandle };
    },
    previewAborted: (sessionId, actorId) => { const host = runtime(sessionId); const lease = host.workspaceLease; if (lease && host.finishCheckpointPreview(lease.operationId, actorId)) host.releaseCheckpointLease(lease.operationId, actorId); },
    previewCreated: (sessionId, actorId, expiresAt) => { const host = runtime(sessionId); const lease = host.workspaceLease; if (lease && host.finishCheckpointPreview(lease.operationId, actorId)) host.bindCheckpointPreviewExpiry(lease.operationId, expiresAt, actorId); },
    wakeRevertWorker: (sessionId) => { const host = catalog.registry.loaded(sessionId); if (host instanceof SessionOrchestrator) host.worker.wake(); },
    ...(revert ? { revert } : {}),
    ...(captureNativeAnchor ? { captureNativeAnchor } : {}),
    ...(runner ? { restoreOptions: { spawnHelper: runner.helperLauncher(), runGit: runner.restoreGitRunner() } } : {}),
  });
  const port: RpcDomainPort = {
    methodScopes: CHECKPOINT_RPC_SCOPES, ready: () => catalog.store.db.open,
    capabilities: () => runner ? checkpoints.transportCapabilities() : [],
    dispatch: (frame, context) => checkpoints.dispatchCheckpoint(frame, {
      ...context,
      assertAuthorized: (method) => context.assertAuthorized(method),
      assertSessionScope: (sessionId, scope) => { context.assertSessionScope?.(sessionId, scope); catalog.assertActorSession(context.subjectId, sessionId, scope); },
    }),
  };
  return { checkpoints, port };
}
