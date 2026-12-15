import { randomUUID } from "node:crypto";
import { StdioAppServerClient, type JsonObject } from "../codex/app-server-client.js";
import { APP_SERVER_SECURITY_ARGS, restrictedEnvironment } from "../codex/adapter.js";
import { hasValidProcessStop, type ProcessTreeStopEvidence } from "../lifecycle/managed-process-evidence.js";
import type { CatalogGlobalService } from "../lifecycle/catalog-host-lifecycle.js";
import type { HostOwnerHandle } from "../lifecycle/host-owner.js";
import type { SqliteStore } from "../storage/db.js";
import { digest } from "../storage/recovery-store.js";
import { ManagedRuntimeController, PRODUCER_STOP_DEADLINE_MS, type PreparedNativeRuntime } from "./managed-runtime.js";
import { HostManagedRuntime } from "./native-runtime-factory.js";
import type { NativeHandle, NativeInspectionExecutionEvidence } from "./native-history.js";
import type { NativeHistoryInspectionHelper, NativeHistoryInspectionRequest } from "./native-history-reader.js";
import type { DispatchContext } from "./types.js";

const runtimeIdFor = (handle: NativeHandle) => `native-history-inspection:${digest(handle.context)}`;
export const checkoutStatusRuntimeId = (handle: NativeHandle) => `checkout-status-inspection:${digest(handle.context)}`;
type InspectionLaunch = NativeInspectionExecutionEvidence["helpers"][number];
type LaunchRow = { id: string; state: string; pid: number | null; process_group: number | null; launch_digest: string;
  identity_json: string | null; boundary_json: string; proof_json: string | null };

/** A disposable, journaled app-server that can read exactly one bound thread. */
export class ManagedCodexHistoryInspection {
  private accepting = true;
  private readonly active = new Map<ManagedRuntimeController, (deadlineAt: number) => Promise<ProcessTreeStopEvidence | undefined>>();
  constructor(private readonly options: {
    store: SqliteStore; owner: HostOwnerHandle; privateRoots: readonly string[];
    resolve(handle: NativeHandle, checkoutRoot: string): { executable: string; environment?: Readonly<Record<string, string>> };
  }) {}

  readonly shutdownService: CatalogGlobalService = {
    stopProducers: async (deadlineAt) => {
      this.accepting = false;
      const results = await Promise.allSettled([...this.active.values()].map((stop) => stop(deadlineAt)));
      return results.every((result) => result.status === "fulfilled" && result.value !== undefined);
    },
    drain: async () => this.active.size === 0,
    seal: () => { this.accepting = false; for (const controller of this.active.keys()) controller.sealJournals(); },
  };

  readonly open = async (request: NativeHistoryInspectionRequest): Promise<NativeHistoryInspectionHelper> => {
    const { handle, checkoutRoot } = request;
    const { owner, store } = this.options;
    if (handle.provider !== "codex" || request.purpose !== "native-history-inspection" || request.allowedMethods.join(",") !== "thread/read") throw new Error("NATIVE_HISTORY_METHOD_DENIED");
    const initial = this.options.resolve(handle, checkoutRoot);
    const configuration = digest(initial);
    const assert = () => {
      if (!this.accepting || request.signal.aborted || Date.now() >= request.deadlineAt) throw new Error("NATIVE_HISTORY_INSPECTION_CLOSED");
      owner.assertActive(); store.assertWriterOwner();
      if (digest(this.options.resolve(handle, checkoutRoot)) !== configuration) throw new Error("NATIVE_HISTORY_BINDING_CHANGED");
    };
    assert();
    const runtimeId = runtimeIdFor(handle);
    const context: DispatchContext = { hostOwnerId: owner.ownerId, hostOwnerGeneration: owner.generation,
      sessionId: handle.sessionId, flyxTurnId: handle.turnId, runtimeId, runtimeGeneration: 1, attemptId: randomUUID() };
    const managed = new HostManagedRuntime({ store, owner, sessionId: handle.sessionId, runtimeId,
      workspace: checkoutRoot, provider: "codex", privateRoots: this.options.privateRoots, assertDispatch: assert });
    const controller = new ManagedRuntimeController(managed.options);
    let runtime: PreparedNativeRuntime | undefined;
    let client: StdioAppServerClient | undefined;
    let closing: Promise<ProcessTreeStopEvidence | undefined> | undefined;
    const stop = (deadlineAt: number) => closing ??= (async () => {
      const ms = Math.min(PRODUCER_STOP_DEADLINE_MS, Math.max(0, deadlineAt - Date.now()));
      // Both ports share the same registry. Close the RPC lane first so an
      // in-flight read cannot outlive process shutdown.
      const closeClient = client?.closeAndWait(ms);
      const result = await controller.closeAndWait(ms);
      await closeClient;
      if (result.stopped && !result.records.length) { this.active.delete(controller); return undefined; }
      const record = result.records[0];
      if (!result.stopped || result.records.length !== 1 || !record || !hasValidProcessStop(record) || !record.stopProof) {
        owner.retain("native_history_helper_stop_unverified");
        return undefined;
      }
      this.active.delete(controller);
      return record.stopProof;
    })();
    this.active.set(controller, stop);
    try {
      runtime = await controller.prepare(context);
      assert();
      const env = restrictedEnvironment(initial.environment);
      const beforeRequest = (method: string, params: JsonObject) => {
        assert();
        if (method === "initialize") return;
        if (method !== "thread/read" || params.threadId !== handle.nativeSessionId || params.includeTurns !== true
          || Object.keys(params).length !== 2) throw new Error("NATIVE_HISTORY_METHOD_DENIED");
      };
      client = new StdioAppServerClient({ executable: initial.executable, cwd: checkoutRoot, env, args: APP_SERVER_SECURITY_ARGS,
        handlers: { onNotification() {}, onRequest: (message) => { client?.respondError(message.id, -32601, "Read-only recovery inspection"); }, onExit() {} },
        processes: runtime.registry, beforeRequest, spawn: (command, args, options) => runtime!.spawn({ command, args, ...options, cwd: checkoutRoot, env }) });
      await client.start(); assert();
      const runtimeVersion = client.reportedRuntimeVersion();
      if (!runtimeVersion || runtimeVersion !== handle.verifiedVersion) throw new Error("NATIVE_HISTORY_READER_VERSION_UNVERIFIED");
      const records = runtime.registry.records();
      const launch = records[0];
      if (records.length !== 1 || !launch?.boundaryEvidence) throw new Error("NATIVE_HISTORY_HELPER_LAUNCH_UNVERIFIED");
      const launchId = launch.id, launchDigest = launch.boundaryEvidence.launchDigest;
      return { connection: { source: "inspection-helper", managed: true, sessionId: handle.sessionId,
        providerInstanceId: handle.providerInstanceId, configurationFingerprint: handle.configurationFingerprint, runtimeVersion,
        assertReadOnlyReady: assert, client }, launchId, launchDigest, originalContextDigest: digest(handle.context), successorProcessRecordIds: [launchId],
        stop: async (deadlineAt) => {
          const proof = await stop(deadlineAt);
          return proof ? { kind: proof.kind === "managed-group-stop" ? "managed-processes-stopped" : "process-tree-stopped",
            launchId, launchDigest, sourceId: proof.sourceId, contractId: proof.contractId } : undefined;
        } };
    } catch (error) {
      await stop(Date.now() + PRODUCER_STOP_DEADLINE_MS);
      throw error;
    }
  };

  readonly verifyHelper = (handle: NativeHandle, helper: NativeHistoryInspectionHelper): boolean =>
    helper.originalContextDigest === digest(handle.context) && this.launch(handle, helper.launchId, helper.launchDigest, helper.successorProcessRecordIds) !== undefined;

  readonly verifyEvidence = (handle: NativeHandle, evidence: NativeInspectionExecutionEvidence): boolean =>
    evidence.state === "stopped" && evidence.originalContextDigest === digest(handle.context) && evidence.helpers.length > 0
    && new Set(evidence.helpers.map((helper) => helper.launchId)).size === evidence.helpers.length
    && evidence.helpers.every((helper) => {
      const proof = this.stopProof(this.launch(handle, helper.launchId, helper.launchDigest, helper.processRecordIds, helper.purpose));
      return !!proof && proof.sourceId === helper.sourceId && proof.contractId === helper.contractId;
    });

  checkoutProof(handle: NativeHandle, launchId: string, launchDigest: string): InspectionLaunch | undefined {
    const proof = this.stopProof(this.launch(handle, launchId, launchDigest, [launchId], "checkout-status"));
    return proof ? { launchId, launchDigest, processRecordIds: [launchId], sourceId: proof.sourceId, contractId: proof.contractId, purpose: "checkout-status" } : undefined;
  }

  private stopProof(row: LaunchRow | undefined): ProcessTreeStopEvidence | undefined {
    if (!row?.identity_json || !row.proof_json) return undefined;
    try {
      const proof = JSON.parse(row.proof_json) as ProcessTreeStopEvidence;
      return hasValidProcessStop({ state: row.state, ...(row.pid === null ? {} : { pid: row.pid }),
        ...(row.process_group === null ? {} : { processGroup: row.process_group }), processIdentity: JSON.parse(row.identity_json),
        boundaryEvidence: { launchDigest: row.launch_digest, proof: JSON.parse(row.boundary_json) }, stopProof: proof }) ? proof : undefined;
    } catch { return undefined; }
  }

  private launch(handle: NativeHandle, launchId: string, launchDigest: string, recordIds: readonly string[], purpose?: InspectionLaunch["purpose"]): LaunchRow | undefined {
    if (purpose !== undefined && purpose !== "checkout-status" || !purpose && handle.provider !== "codex"
      || recordIds.length !== 1 || recordIds[0] !== launchId || !/^[a-f0-9]{64}$/.test(launchDigest)) return undefined;
    const row = this.options.store.db.prepare(`SELECT p.id,p.state,p.pid,p.process_group,b.launch_digest,b.proof_json AS boundary_json,i.identity_json,s.proof_json
      FROM managed_processes p JOIN managed_process_boundaries b ON b.process_id=p.id
      LEFT JOIN managed_process_identities i ON i.process_id=p.id LEFT JOIN managed_process_stop_proofs s ON s.process_id=p.id
      WHERE p.id=? AND p.runtime_id=? AND p.runtime_generation=1 AND p.session_id=? AND p.turn_id=? AND b.launch_digest=?
        AND (p.owner_id<>? OR p.owner_generation=?) AND p.attempt_id<>?`)
      .get(launchId, purpose ? checkoutStatusRuntimeId(handle) : runtimeIdFor(handle), handle.sessionId, handle.turnId, launchDigest,
        handle.context.hostOwnerId, handle.context.hostOwnerGeneration, handle.attemptId) as LaunchRow | undefined;
    if (!row || !purpose) return row;
    try {
      const boundary = JSON.parse(row.boundary_json) as { kind?: unknown; purpose?: unknown; bindingDigest?: unknown };
      return boundary.kind === "managed-git-launch-plan" && boundary.purpose === "session_diff" && boundary.bindingDigest === digest(handle.context) ? row : undefined;
    } catch { return undefined; }
  }
}
