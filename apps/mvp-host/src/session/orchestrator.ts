import { supportsNativeStop } from "../lifecycle/managed-stop-contract.js";
import type { CompatibilityScenePolicy, CompatibilityScenePermit } from "../diagnostics/compatibility-scene-policy.js";
import type { HostExecutionPermits, HostExecutionPermit } from "../workspace/host-execution-permits.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as waitForTimeout } from "node:timers/promises";
import type { Bootstrap, SessionEvent, TimelineItem } from "@flyx/mvp-protocol";
import { HostViews, type HostViewsOptions, type ViewInteractionReader, type ViewResourceResolver } from "../timeline/host-views.js";
import { ProtocolVersion } from "@flyx/mvp-protocol";
import { checkpointSummary } from "../checkpoint/checkpoint-service.js";
import type { CheckpointContext, CheckpointManifest } from "../checkpoint/types.js";
import type { ExecutionCheckpointBinding } from "./execution-integrations.js";
import { ClaudeAdapter, type ClaudeNativeTerminalReceipt } from "../claude/adapter.js";
import { HostOwnerLock, assertHostOwner, assertWorkspacePrivacy, createTestHostOwner, type HostOwnerHandle } from "../lifecycle/host-owner.js";
import { openOwned } from "../storage/open-store.js";
import { HostLifecycle } from "../lifecycle/host-lifecycle.js";
import { OperationRegistry, type OperationKind } from "../lifecycle/operation-registry.js";
import { HostManagedRuntime } from "../provider/native-runtime-factory.js";
import { PRODUCER_STOP_DEADLINE_MS } from "../provider/managed-runtime.js";
import type { NativeBoundaryAssessment, prepareNativeExecutionBoundary } from "../lifecycle/native-execution-boundary.js";
import type { ProcessStopResult } from "../lifecycle/managed-process-registry.js";
import { WorkspaceLease } from "../workspace/workspace-lease.js";
import { CodexAdapter } from "../codex/adapter.js";
import type { AdapterEvent, DispatchContext, ProviderAdapter, ProviderId } from "../provider/types.js";
import { dispatchContextForTurn } from "../provider/types.js";
import { GitService, type GitDiff, type GitServiceRunner, type GitStatus } from "../git/git-service.js";
import { CommandEngine, hashCommandRequest } from "../orchestration/command-engine.js";
import { decideAcceptTurn, decideApprovalReservation, decideInterrupt, decideSteer } from "../orchestration/decider.js";
import { settleAbandonedSteers, settleSteer, steerPayload } from "../orchestration/steer-command.js";
import { ExecutionWorker, type ExecutionWorkerOptions, type OperationIntentHandler } from "../orchestration/execution-worker.js";
import { ProviderIngestion } from "../orchestration/provider-ingestion.js";
import { createHostRecovery, type HostRecovery, type HostRecoveryOptions } from "./host-recovery.js";
import type { NativeHandle, NativeTurnObservation } from "../provider/native-history.js";
import { RuntimeRegistry } from "../provider/runtime-registry.js";
import type { CommandFacts, CommandRequest, DecisionClock, ExecutionIntentRow } from "../orchestration/command-contract.js";
import type { HostInteractionHooks, InteractionRpcPort } from "../interaction/host-interactions.js";
import { InteractionStore } from "../interaction/interaction-store.js";
import type { ProviderControlOutcome, ProviderOutcome } from "../provider/types.js";
import { ExecutionStore } from "../storage/execution-store.js";
import { NativeTerminalReceiptStore } from "../storage/native-receipt-store.js";
import {
  SqliteStore,
  type ApprovalRow,
  type SessionRow,
  type Snapshot,
  type TurnRow,
} from "../storage/db.js";

export class OrchestratorError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
    this.name = "OrchestratorError";
  }
}

export function assertInterruptTarget(turn: Pick<TurnRow, "id" | "status"> | undefined, turnId: string): void {
  if (!turn || turn.id !== turnId || (turn.status !== "queued" && turn.status !== "running" && turn.status !== "waiting_approval")) {
    throw new OrchestratorError("INTERRUPT_TARGET_NOT_ACTIVE", "The selected Turn is no longer interruptible");
  }
}

export type SessionEventListener = (event: SessionEvent) => void;

export type StartTurnResponse = {
  turnId: string;
  status: "accepted";
};

export type ControlResponse = {
  status: string;
  approvalId?: string;
  turnId?: string;
};

export type SteerTarget = { turnId: string; prompt: string };

export type OrchestratorOptions = {
  workspace: string;
  checkoutRoot?: string;
  sessionId?: string;
  ownsStore?: boolean;
  recoverOnStart?: boolean;
  databasePath?: string;
  provider?: ProviderId;
  adapter?: ProviderAdapter;
  executionHooks?: Pick<ExecutionWorkerOptions, "beforeDispatch" | "afterTerminal" | "stage" | "track"> & {
    /** Trusted preparation of the original start intent under its checkout lease. */
    beforeClaim?(intent: ExecutionIntentRow, lease: WorkspaceLease): Promise<void> | void;
  };
  revalidateDevice?: (intent: ExecutionIntentRow) => void;
  /** Verified preparer/producer tree exit, independent of business terminal evidence. */
  canReleaseWorkspace?: (context: DispatchContext) => boolean;
  /** Original-linked checkpoint/helper attempts must independently prove stop too. */
  canReleaseAdditionalProducers?: (context: DispatchContext) => boolean;
  checkpoints?: ExecutionCheckpointBinding;
  genericOperations?: Readonly<Record<string, OperationIntentHandler>>;
  /** Synchronous setup runs before startup recovery and dispatch scanning. */
  executionSetup?: (host: SessionOrchestrator) => void;
  /** Commits an R07 runtime gate without rewriting a known Provider terminal. */
  onExecutionBlocked?: (intent: ExecutionIntentRow, reason: string) => void;
  assertWriteReady?: () => void;
  /** Native activation gate only for new Turn acceptance and dispatch. */
  assertNativeReady?: (input?: { authorization?: CompatibilityScenePermit; intent?: ExecutionIntentRow }) => void;
  assertSteerReady?: (input: SteerTarget & Pick<CommandRequest, "authSubjectId" | "commandId" | "requestHash">) => void;
  nativeScenePolicy?: CompatibilityScenePolicy;
  /**
   * Compatibility fact recorder (design §6.3). The Orchestrator feeds it only
   * the two facts it has independently proven for a Turn — a verified native
   * process stop and a committed terminal state. Recording is observation
   * only: it never dispatches, spawns or extends execution. Supplied by the
   * isolated compatibility scenario; the online Host never injects one.
   */
  compatibilityRecorder?: CommittedNativeStopRecorder;
  executionPermits?: HostExecutionPermits;
  recovery?: Pick<HostRecoveryOptions, "resolveResource" | "checkoutRoot" | "assertCommandAuthorized" | "processInspector" | "inspectBoundary" | "inspectWorkspace" | "codexReader" | "nativeHistoryReader" | "supersedeInteractions" | "companionEvents">;
  runtimeId?: string;
  owner?: HostOwnerHandle;
  store?: SqliteStore;
  identityDirectory?: string;
  coordinationDirectory?: string;
  privateDirectories?: readonly string[];
  enableViews?: boolean;
  hostViews?: HostViews;
  resolveViewResource?: ViewResourceResolver;
  readViewInteractions?: ViewInteractionReader;
  interactionEvents?: HostInteractionHooks;
  assertViewSessionAccess?: HostViewsOptions["assertSessionAccess"];
  providerOptions?: { executable?: string; model?: string; effort?: import("../storage/catalog-store.js").ProviderEffort; turnTimeoutMs?: number; maxTurns?: number; maxBudgetUsd?: number; environment?: Readonly<Record<string, string>> };
  nativeStateRoots?: readonly string[];
  nativeBoundaryFactory?: typeof prepareNativeExecutionBoundary;
  /** Managed Git runner for status/Diff reads; without it those reads stay unavailable. */
  gitRunner?: GitServiceRunner;
  shutdownDeadlineMs?: number;
  /** Bounded wait for an in-flight post-turn finalization before startTurn rejects WORKSPACE_BUSY. */
  startTurnBusyWaitMs?: number;
};

export type RuntimeCloseReport = { closed: boolean; producerStopped: boolean; clean: boolean; state: "stopped" | "recovery_required"; stopped: boolean; recoveryRequired: boolean };
export type ShutdownService = { drain(deadlineMs: number): Promise<void | boolean>; seal?(): void; close?(): Promise<void> | void };

/**
 * Consumer of proven compatibility facts (design §6.3). Structurally compatible
 * with the diagnostics committed recorder, but defined here so the event-source
 * wiring depends on no diagnostics implementation.
 */
export type CommittedNativeStopRecorder = {
  /** Records one verified native stop behind a committed Turn terminal state. */
  afterCommittedNativeStop(context: DispatchContext): Promise<void>;
  /** Records one verified read-only native-history inspection (design §8.2 R4). */
  afterVerifiedRecoveryInspection(context: DispatchContext, observation: NativeTurnObservation & { state: "terminal" }): Promise<void>;
};

/**
 * Binds recovery-inspection evidence recording to the trusted recovery read
 * port (design §8.2 R4): every terminal observation the reader returns is fed
 * to the recorder before recovery sees it. A recorder refusal propagates so
 * recovery degrades to unknown — the read contract stays fail-closed.
 */
export function bindRecoveryInspectionRecorder(
  reader: (handle: NativeHandle) => Promise<NativeTurnObservation>,
  recorder: CommittedNativeStopRecorder,
): (handle: NativeHandle) => Promise<NativeTurnObservation> {
  return async (handle) => {
    const observed = await reader(handle);
    if (observed.state === "terminal") await recorder.afterVerifiedRecoveryInspection(handle.context, observed);
    return observed;
  };
}

export const MAX_PROMPT_BYTES = 16 * 1024;
// A just-terminal Turn's post-turn checkpoint (captureAfter) still holds the
// checkout lease for a bounded window. An immediate follow-up startTurn must
// wait for that finalization instead of rejecting WORKSPACE_BUSY with no
// receipt, turn, or event — the client treats that error as terminal and the
// prompt would be lost (observed in scene-claude-interactive-r12).
const WORKSPACE_BUSY_WAIT_MS = 15_000;
const WORKSPACE_BUSY_POLL_MS = 100;

export class SessionOrchestrator {
  readonly requestFormatVersions = [1, 2] as const;
  readonly store: SqliteStore;
  readonly views: HostViews | undefined = undefined;
  readonly ownsViews: boolean = false;
  readonly owner: HostOwnerHandle;
  readonly ownsStore: boolean;
  readonly recoverOnStart: boolean;
  readonly operations = new OperationRegistry();
  readonly lifecycle: HostLifecycle;
  private nativeRuntime: HostManagedRuntime | undefined;
  private closePromise: Promise<RuntimeCloseReport> | undefined;
  private producerStop: ProcessStopResult | undefined;
  private readonly shutdownServices = new Set<ShutdownService>();
  private readonly transportClosers = new Set<() => Promise<void>>();
  private activeWorkspaceLease: WorkspaceLease | undefined;
  private checkpointReservation: { lease: WorkspaceLease; actorId: string; expiresAt: number; context: DispatchContext; inFlight: number; timer: ReturnType<typeof setTimeout> } | undefined;
  private checkpointReservationService = false;
  private checkpointProducerCheck: OrchestratorOptions["canReleaseAdditionalProducers"];
  private closed = false;
  private callbacksSealed = false;
  readonly workspace: string;
  readonly checkoutRoot: string;
  readonly git: GitService;
  readonly adapter: ProviderAdapter;
  readonly commandEngine: CommandEngine;
  readonly execution: ExecutionStore;
  readonly worker: ExecutionWorker;
  readonly runtimes: RuntimeRegistry;
  readonly ingestion: ProviderIngestion;
  readonly recovery: HostRecovery;
  private readonly listeners = new Set<SessionEventListener>();
  private readonly interactionEvents: HostInteractionHooks | undefined;
  private commandTail: Promise<unknown> = Promise.resolve();
  private eventTail: Promise<void> = Promise.resolve();
  private readonly hostOwnerId: string;
  private readonly hostOwnerGeneration: number;
  readonly runtimeId: string;
  private readonly dispatchContexts = new Map<string, DispatchContext>();
  private readonly canReleaseWorkspace: (context: DispatchContext) => boolean;
  private readonly checkpointBinding: ExecutionCheckpointBinding | undefined;
  private readonly onExecutionBlocked: OrchestratorOptions["onExecutionBlocked"];
  private readonly capturedBefore = new Set<string>();
  private readonly finalizations = new Map<string, Promise<void>>();
  /** In-flight finalizeTurnInternal calls (post-turn checkpoint + lease release). */
  private finalizingTurns = 0;
  private readonly startTurnBusyWaitMs: number;
  private readonly executionPermits: HostExecutionPermits | undefined;
  private readonly taskPermits = new Map<string, HostExecutionPermit>();
  private readonly permitWaits = new Map<string, AbortController>();
  private readonly preparingAttempts = new Set<string>();
  private readonly nativeScenePolicy: CompatibilityScenePolicy | undefined;
  private readonly nativeReceipts: NativeTerminalReceiptStore | undefined;
  private readonly compatibilityRecorder: CommittedNativeStopRecorder | undefined;
  private readonly checkNativeReady: OrchestratorOptions["assertNativeReady"];
  private readonly checkSteerReady: OrchestratorOptions["assertSteerReady"];
  private readonly checkWriteReady: OrchestratorOptions["assertWriteReady"];
  private degraded = false;
  private baselinePromise: Promise<void> | undefined;
  private readonly session: SessionRow;

  constructor(options: OrchestratorOptions) {
    this.executionPermits = options.executionPermits;
    this.startTurnBusyWaitMs = options.startTurnBusyWaitMs ?? WORKSPACE_BUSY_WAIT_MS;
    this.checkNativeReady = options.assertNativeReady;
    this.checkSteerReady = options.assertSteerReady;
    this.nativeScenePolicy = options.nativeScenePolicy;
    this.compatibilityRecorder = options.compatibilityRecorder;
    this.checkpointProducerCheck = options.canReleaseAdditionalProducers;
    this.interactionEvents = options.interactionEvents;
    this.canReleaseWorkspace = (context) => (options.canReleaseWorkspace?.(context) ?? this.nativeRuntime?.canReleaseWorkspace(context) ?? false)
      && (options.canReleaseAdditionalProducers?.(context) ?? true);
    this.ownsStore = options.ownsStore ?? true;
    this.recoverOnStart = options.recoverOnStart ?? true;
    if (!this.ownsStore && (!options.owner || !options.store || !options.sessionId)) throw new Error("A shared Session runtime requires explicit owner, Store and Session ID");
    if (!this.ownsStore && this.recoverOnStart) throw new Error("Shared Session runtimes cannot recover the Host on construction");
    this.checkpointBinding = options.checkpoints;
    this.onExecutionBlocked = options.onExecutionBlocked;
    this.checkWriteReady = options.assertWriteReady;
    const canonicalWorkspace = realpathSync(options.workspace);
    this.checkoutRoot = realpathSync(options.checkoutRoot ?? canonicalWorkspace);
    const provider = options.adapter?.provider ?? options.provider ?? "claude";
    const databasePath = options.databasePath ?? options.owner?.databasePath ?? ":memory:";
    if (options.store && !options.owner) throw new Error("An injected Store requires its verified owner handle");
    if (options.owner?.recoveryOnly) throw new Error("HOST_RECOVERY_ONLY");
    if (options.owner?.mode === "maintenance") throw new Error("HOST_MAINTENANCE_ONLY");
    this.owner = options.owner ?? (databasePath === ":memory:" ? createTestHostOwner() : HostOwnerLock.acquire({
      databasePath,
      ...(options.identityDirectory ? { identityDirectory: options.identityDirectory } : {}),
      ...(options.coordinationDirectory ? { coordinationDirectory: options.coordinationDirectory } : {}),
    }));
    let openedStore: SqliteStore | undefined;
    try {
      assertHostOwner(this.owner);
      this.owner.assertStorePath(databasePath);
      if (databasePath !== ":memory:") {
        assertWorkspacePrivacy(canonicalWorkspace, [dirname(this.owner.databasePath),
          ...(this.owner.identityDirectory ? [this.owner.identityDirectory] : []),
          ...(this.owner.coordinationDirectory ? [this.owner.coordinationDirectory] : []),
          ...(options.privateDirectories ?? [])]);
        assertWorkspacePrivacy(this.checkoutRoot, [dirname(this.owner.databasePath),
          ...(this.owner.identityDirectory ? [this.owner.identityDirectory] : []),
          ...(this.owner.coordinationDirectory ? [this.owner.coordinationDirectory] : []),
          ...(options.privateDirectories ?? [])]);
        mkdirSync(dirname(this.owner.databasePath), { recursive: true, mode: 0o700 });
      }
      this.store = openedStore = options.store ?? openOwned({ databasePath, owner: this.owner });
      this.owner.assertStorePath(this.store.db.name);
      const existingSession = options.sessionId ? this.store.getSession(options.sessionId) : this.store.getCurrentSession();
      if (options.sessionId && !existingSession) throw new OrchestratorError("SESSION_NOT_FOUND", "Selected Session does not exist");
      if (existingSession?.status === "archived") throw new OrchestratorError("SESSION_ARCHIVED", "Selected Session is archived");
      if (!this.ownsStore && existingSession?.recoveryState === "blocked") throw new OrchestratorError("RECOVERY_BLOCKED", "Selected Session requires recovery before loading");
      if (existingSession && existingSession.workspacePath !== canonicalWorkspace) {
        throw new OrchestratorError("WORKSPACE_MISMATCH", "Persisted session belongs to a different configured workspace");
      }
      if (existingSession && existingSession.provider !== provider) {
        throw new OrchestratorError(
          "PROVIDER_MISMATCH",
          `Persisted session uses ${existingSession.provider}; configure a separate FLYX_DB before switching to ${provider}`,
        );
      }
      this.workspace = canonicalWorkspace;
      this.session = existingSession ?? this.store.createSession(canonicalWorkspace, provider);
      this.hostOwnerId = this.owner.ownerId;
      this.hostOwnerGeneration = this.owner.generation;
      this.runtimeId = options.runtimeId ?? `${provider}:${this.session.id}`;
      if (options.hostViews) {
        if (options.hostViews.store !== this.store || options.hostViews.owner !== this.owner) throw new OrchestratorError("HOST_VIEWS_MISMATCH", "Shared Host views require the same Store and owner");
        this.views = options.hostViews;
      } else if (HostViews.isAvailable(this.store)) {
        this.ownsViews = true;
        this.views = new HostViews(this.store, this.owner, {
          enabled: options.enableViews ?? true,
          ...(options.assertViewSessionAccess ? { assertSessionAccess: options.assertViewSessionAccess } : {}),
          resolveResource: options.resolveViewResource ?? ((id) => id === this.session.id ? {
            sessionId: id, workspace: canonicalWorkspace, source: this, readSnapshot: () => this.publicSnapshot(),
            ...(options.readViewInteractions ? { readInteractions: (after?: string) => options.readViewInteractions!(id, after) } : {}),
          } : undefined),
        });
        this.views.prepareStoredSessions();
      }
      this.execution = new ExecutionStore(this.store);
      this.nativeReceipts = new NativeTerminalReceiptStore(this.store.db);
      this.commandEngine = new CommandEngine(this.store, {
        publish: (event) => this.notify(event),
        wake: () => this.worker?.wake(),
        admission: (request) => {
          this.owner.assertActive(); this.assertWriteReady();
          const device = this.store.getDevice(request.authSubjectId);
          if (!device && this.owner.mode !== "test") throw new OrchestratorError("DEVICE_REVOKED", "Device is no longer authorized");
          if (device?.revokedAt || (device?.expiresAt && device.expiresAt <= new Date().toISOString())) {
            throw new OrchestratorError("DEVICE_REVOKED", "Device is no longer authorized");
          }
          const scope = ["approval.respond", "interaction.respondApproval", "question.respond"].includes(request.method) ? "approval:write" : "session:write";
          if (device && !device.scopes.includes(scope)) throw new OrchestratorError("SCOPE_REQUIRED", "Device cannot perform this command");
        },
      });
      this.git = new GitService(this.checkoutRoot, options.gitRunner ? { runner: options.gitRunner } : {});
      if (!options.adapter) this.nativeRuntime = new HostManagedRuntime({ store: this.store, owner: this.owner, sessionId: this.session.id, runtimeId: this.runtimeId, workspace: canonicalWorkspace, provider, assertDispatch:(context)=>this.assertNativeDispatch(context),
        ...(options.privateDirectories ? { privateRoots: options.privateDirectories } : {}), ...(options.nativeStateRoots ? { nativeStateRoots: options.nativeStateRoots } : {}), ...(options.nativeBoundaryFactory ? { boundaryFactory: options.nativeBoundaryFactory } : {}) });
      const nativeOptions = { ...options.providerOptions, ...this.nativeRuntime?.options, workspace: canonicalWorkspace, onEvent: (event: AdapterEvent) => this.enqueueAdapterEvent(event),
        ...(provider === "claude" ? { onNativeTerminalReceipt: (receipt: ClaudeNativeTerminalReceipt) => this.recordNativeTerminalReceipt(receipt) } : {}) };
      this.adapter = options.adapter ?? (provider === "codex" ? new CodexAdapter(nativeOptions) : new ClaudeAdapter(nativeOptions));
    } catch (error) {
      // The Store is only assigned after ownership has been proven. A second
      // Host therefore cannot reach migration, recovery, or provider creation.
      if (this.ownsViews) this.views?.close();
      if (this.ownsStore) { openedStore?.close(); this.owner.release(); }
      throw error;
    }
    this.runtimes = new RuntimeRegistry({ drainIngestion: () => this.ingestion.drain() });
    this.runtimes.register(this.runtimeId, this.adapter);
    // Design §8.2 R4: in the isolated compatibility scene the recovery read
    // port also feeds the committed recorder, so a verified read-only
    // inspection becomes signed recovery evidence. Online runtimes have no
    // recorder and keep the read port exactly as wired.
    const recoveryOptions = { ...options.recovery };
    if (recoveryOptions.nativeHistoryReader && this.compatibilityRecorder) {
      recoveryOptions.nativeHistoryReader = bindRecoveryInspectionRecorder(recoveryOptions.nativeHistoryReader, this.compatibilityRecorder);
    }
    this.recovery = createHostRecovery({ store: this.store, owner: this.owner, sessionId: this.session.id, workspace: this.workspace,
      provider: this.session.provider, ...recoveryOptions, checkoutRoot: this.checkoutRoot, canReleaseWorkspace: this.canReleaseWorkspace,
      onCommit: (events) => events.forEach((event) => this.notify(event)),
      onBlocked: (context) => { this.runtimes.retainBinding(context); this.activeWorkspaceLease?.retain("producer_stop_unverified"); this.owner.retain("producer_stop_unverified"); },
      reconcileRuntime: (context, native) => {
        if (!this.runtimes.matches(context)) return;
        if (native.state === "not_dispatched") {
          const evidence = { kind: "not-dispatched" as const };
          this.runtimes.reconcileVerified(context, native.status === "cancelled" ? { status: "cancelled", evidence } : { status: "failed", error: "Original user operation was not dispatched", evidence });
          return;
        }
        const evidence = { kind: "native-terminal" as const, sourceId: native.evidence.sourceId };
        this.runtimes.reconcileVerified(context, native.status === "completed" ? { status: "completed", providerSessionId: native.nativeSessionId, evidence }
          : native.status === "cancelled" ? { status: "cancelled", providerSessionId: native.nativeSessionId, evidence }
          : { status: "failed", providerSessionId: native.nativeSessionId, error: native.error ?? "Original native Turn failed", evidence });
      },
      reconcileStoppedRuntime: (context, evidence) => {
        if (this.runtimes.matches(context)) this.runtimes.reconcileStopped(context, evidence);
      },
      afterRecovery: (operation, evidenceId) => this.releaseRecoveredOwnership(operation, evidenceId),
    });
    this.ingestion = new ProviderIngestion({
      admit: (event) => this.admitAdapterEvent(event),
      handle: (event) => this.handleAdapterEvent(event),
      observed: (event) => this.runtimes.observe(event),
      failed: (error) => this.recordIngestionFailure(error),
      track: (run) => this.worker.track("ingestion", run),
    });
    this.worker = new ExecutionWorker(this.execution, this.runtimes, {
      owner: { id: this.hostOwnerId, generation: this.hostOwnerGeneration }, sessionId: this.session.id,
      ...options.executionHooks,
      beforeClaim: async (intent, revalidate) => {
        if (intent.kind !== "start_turn") return;
        if (this.executionPermits) await this.prepareTurnCheckout(intent, this.executionPermits, revalidate, options.executionHooks?.beforeClaim);
        else if (this.activeWorkspaceLease) await options.executionHooks?.beforeClaim?.(intent, this.activeWorkspaceLease);
      },
      beforeDispatch: async (intent, context) => {
        if (intent.kind === "start_turn") this.assertNativeReady({intent});
        if (intent.kind === "start_turn" && this.checkpointBinding) await this.captureBefore(intent, context);
        if (this.worker.isSealed) return;
        await options.executionHooks?.beforeDispatch?.(intent, context);
      },
      afterTerminal: (intent, outcome) => this.finalizeTurn(intent, outcome, options.executionHooks?.afterTerminal),
      assertWriteReady: () => this.assertWriteReady(),
      track: (kind, run) => this.operations.track(kind, () => options.executionHooks?.track ? options.executionHooks.track(kind, run) : run()),
      revalidateDevice: (intent) => { if (intent.kind === "start_turn") this.assertNativeReady({intent}); this.revalidateIntentDevice(intent); return options.revalidateDevice?.(intent); },
      onDispatch: (intent, context) => {
        if (intent.turnId && intent.kind !== "steer_turn") this.dispatchContexts.set(intent.turnId, context);
        if (intent.kind === "start_turn") {
          const state = this.store.getTurn(intent.turnId!)?.status === "interrupting" ? "interrupting" : "running";
          this.commit("turn.started", { turnId: intent.turnId }, { activityState: state, turnId: intent.turnId!, turnStatus: state });
        }
      },
      onStartOutcome: (intent, outcome) => this.settleTurn(intent, outcome),
      onControlResult: (intent, outcome) => this.settleControl(intent, outcome),
      drainIngestion: () => this.ingestion.drain(),
      failed: (error, intent) => {
        if (this.closed || !this.store.db.open || intent?.kind === "steer_turn") return;
        if (intent?.dispatchContext && intent.turnId && ["completed", "failed", "cancelled"].includes(this.store.getTurn(intent.turnId)?.status ?? "")) {
          this.markExecutionBlocked(intent, "after_terminal_operation_unverified");
          options.onExecutionBlocked?.(intent, "after_terminal_operation_unverified");
        }
        const failureCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : error instanceof Error ? error.message : "";
        if (error instanceof Error && !/^(DEVICE_|SCOPE_|PRE_DISPATCH_|DISPATCH_|ACTIVATION_|WORKSPACE_BUSY|HOST_EXECUTION_PERMIT|CHECKPOINT_BEFORE_UNAVAILABLE|HOST_RECOVERY_REQUIRED|OWNER_RECOVERY_REQUIRED|OWNER_MAINTENANCE_BUSY|HOST_OWNER_UNKNOWN)/.test(failureCode)) this.degraded = true;
      },
    });
    this.worker.registerControl("steer_turn", (intent, context) => this.dispatchSteer(intent, context), (intent, outcome) => {
      for (const event of settleSteer(this.store, intent, outcome)) this.notify(event);
    });
    this.lifecycle = new HostLifecycle({
      stopAdmission: () => { this.closed = true; for (const wait of this.permitWaits.values()) wait.abort(); this.worker.stopAdmission(); },
      stopDispatch: () => this.worker.stopDispatch(),
      stopProducers: (deadline) => this.stopProducers(deadline),
      drainIngestion: async () => { await this.ingestion.drain(); return true; },
      drainOperations: async (deadline) => {
        const worker = await this.worker.drainOperations(deadline);
        const registered = await this.operations.drain(["producer", "control", "ingestion", "checkpoint"], deadline);
        return worker && registered;
      },
      drainServices: async (deadline) => { await this.checkpointBinding?.service.drain?.(); for (const service of this.shutdownServices) if (await service.drain(deadline) === false) return false; return true; },
      fenceCallbacks: () => { this.ingestion.seal(); this.worker.seal(); this.operations.seal(); if (this.ownsStore) this.checkpointBinding?.service.seal?.(); },
      recordUnknown: (reason) => this.recordShutdownUnknown(reason),
      retainOwnership: (reason) => { this.activeWorkspaceLease?.retain(reason); this.owner.retain(reason); },
      closeTransports: async () => { for (const close of this.transportClosers) await close(); for (const service of this.shutdownServices) await service.close?.(); if (this.ownsViews) this.views?.close(); await this.nativeRuntime?.disposeBoundary(); },
      sealJournal: () => { this.adapter.sealCallbacks?.(); this.adapter.sealProcessJournal?.(); this.nativeRuntime?.sealJournals(); },
      closeStore: () => { if (this.ownsStore) this.store.close(); },
      releaseOwnership: () => { if (this.ownsStore && !this.owner.retainedReason) this.owner.release(); },
    }, options.shutdownDeadlineMs);
    this.lifecycle.markReady(!this.nativeRuntime);
    for (const [kind, handler] of Object.entries(options.genericOperations ?? {})) this.worker.registerOperation(kind, handler);
    const configured = options.executionSetup?.(this) as unknown;
    if (configured && typeof (configured as { then?: unknown }).then === "function") {
      void Promise.resolve(configured).catch(() => undefined);
      throw new Error("EXECUTION_SETUP_MUST_BE_SYNCHRONOUS");
    }
    if (this.recoverOnStart) {
      // Native dispatch phases decide recovery before any pending intent can run.
      settleAbandonedSteers(this.store, { id: this.hostOwnerId, generation: this.hostOwnerGeneration });
      this.worker.start();
      const legacy = this.store.getActiveTurn(this.session.id);
      if (legacy && this.execution.list({ sessionId: this.session.id }).every((intent) => intent.turnId !== legacy.id)) this.store.recoverActiveTurns({ sessionId: this.session.id, legacyOnly: true });
    }
  }

  get workspaceLease(): WorkspaceLease | undefined { return this.activeWorkspaceLease; }
  /** A preview reserves an idle checkout; its exact lease survives acceptance. */
  ensureCheckpointLease(input: { actorId: string; purpose: "preview" | "revert" | "recovery"; expectedSessionRevision?: number; previousLease?: { leaseId: string; generation: number } }): Promise<WorkspaceLease> {
    return this.enqueueCommand(async () => {
      this.owner.assertActive(); this.assertWritable();
      const current = this.store.getSession(this.session.id)!;
      const actor = this.store.getDevice(input.actorId);
      if ((!actor && this.owner.mode !== "test") || actor && (actor.revokedAt || actor.expiresAt && actor.expiresAt <= new Date().toISOString())) throw new OrchestratorError("DEVICE_REVOKED", "Current actor is unavailable");
      if (actor && !actor.scopes.includes("session:write")) throw new OrchestratorError("SCOPE_REQUIRED", "Preview requires checkout write permission");
      if (input.expectedSessionRevision !== undefined && current.revision !== input.expectedSessionRevision) throw new OrchestratorError("SESSION_REVISION_CONFLICT", "Session changed before checkout reservation");
      // A preview reserves a genuinely idle checkout. The revert worker itself
      // must still acquire the lease after acceptance: `checkpoint.revert.accepted`
      // marks the session outcome_unknown (the workspace is about to change), so
      // revert/recovery purposes accept that state while a preview never does.
      const activityAdmitted = input.purpose === "preview" ? current.activityState === "idle" : current.activityState === "idle" || current.activityState === "outcome_unknown";
      if (current.status !== "active" || this.store.getActiveTurn(this.session.id) || !activityAdmitted || this.preparingAttempts.size) throw new OrchestratorError("WORKSPACE_BUSY", "Preview requires an idle original Session");
      if (this.store.db.prepare("SELECT 1 FROM host_state WHERE key='restore_readiness'").get()) throw new OrchestratorError("RESTORE_EXTERNAL_STATE_UNVERIFIED", "Restore external state is unverified");
      if (input.purpose === "preview") this.recovery.assertAdmission();
      const reservation = this.checkpointReservation;
      if (reservation) {
        if (reservation.actorId !== input.actorId || Date.now() >= reservation.expiresAt) throw new OrchestratorError("PLAN_STALE", "Checkout reservation expired or belongs to another actor");
        if (input.previousLease && (input.previousLease.leaseId !== reservation.lease.operationId || input.previousLease.generation !== this.owner.generation)) throw new OrchestratorError("PLAN_STALE", "Preview lease changed");
        reservation.lease.assertActive(); return reservation.lease;
      }
      if (input.purpose !== "preview" || input.previousLease || this.activeWorkspaceLease) throw new OrchestratorError("REVERT_WORKSPACE_LEASE_REQUIRED", "Create a fresh preview before acquiring revert ownership");
      const lease = WorkspaceLease.acquire({ workspace: this.checkoutRoot, owner: this.owner, operationId: randomUUID() });
      const generation = (this.store.db.prepare("SELECT COALESCE(MAX(generation),0) AS generation FROM turns WHERE session_id=?").get(this.session.id) as { generation: number }).generation;
      // An idle session may have no turns yet; a reservation context still needs a valid generation.
      const context = this.operationContext(lease.operationId, lease.operationId, Math.max(1, generation));
      const timer = setTimeout(() => {
        if (this.callbacksSealed || !this.store.db.open) { lease.retain("Checkpoint reservation expired after callback fence"); return; }
        try { this.releaseCheckpointLease(lease.operationId); } catch { lease.retain("Checkpoint expiry release requires original ownership verification"); }
      }, 5 * 60_000);
      timer.unref();
      this.checkpointReservation = { lease, actorId: input.actorId, expiresAt: Date.now() + 5 * 60_000, context, inFlight: 0, timer };
      this.activeWorkspaceLease = lease;
      if (!this.checkpointReservationService) {
        this.checkpointReservationService = true;
        this.registerShutdownService({ drain: async () => this.checkpointReservation ? this.releaseCheckpointLease(this.checkpointReservation.lease.operationId) : true,
          seal: () => { if (this.checkpointReservation) clearTimeout(this.checkpointReservation.timer); } });
      }
      return lease;
    });
  }
  /** Never releases a consumed/unknown reservation or infers helper stop. */
  releaseCheckpointLease(leaseId: string, actorId?: string): boolean {
    const reservation = this.checkpointReservation;
    if (!reservation || reservation.lease.operationId !== leaseId || actorId && reservation.actorId !== actorId) return false;
    clearTimeout(reservation.timer);
    if (this.callbacksSealed || !this.store.db.open) { reservation.lease.retain("Checkpoint reservation requires external verification"); return false; }
    if (reservation.inFlight) return false;
    const open = this.store.db.prepare("SELECT 1 FROM checkpoint_revert_operations WHERE session_id=? AND status NOT IN ('completed','rolled_back') LIMIT 1").get(this.session.id);
    const helpersStopped = this.checkpointProducerCheck ? this.checkpointProducerCheck(reservation.context) : this.owner.mode === "test";
    if (open || this.store.getActiveTurn(this.session.id)) return false;
    if (!helpersStopped) {
      reservation.lease.retain("Checkpoint operation or helper stop remains unverified"); return false;
    }
    reservation.lease.release();
    if (this.activeWorkspaceLease === reservation.lease) this.activeWorkspaceLease = undefined;
    this.checkpointReservation = undefined; return true;
  }
  bindCheckpointPreviewExpiry(leaseId: string, expiresAt: string, actorId?: string): void {
    const reservation = this.checkpointReservation, expiry = Date.parse(expiresAt);
    if (!reservation || reservation.lease.operationId !== leaseId || actorId && reservation.actorId !== actorId || !Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 30 * 60_000) throw new OrchestratorError("PLAN_STALE", "Invalid preview reservation expiry");
    clearTimeout(reservation.timer); reservation.expiresAt = expiry;
    reservation.timer = setTimeout(() => { if (!this.callbacksSealed && this.store.db.open) { try { this.releaseCheckpointLease(leaseId); } catch { reservation.lease.retain("Checkpoint expiry release requires original ownership verification"); } } }, Math.max(1, expiry - Date.now()));
    reservation.timer.unref();
  }
  cancelCheckpointPreviewForNewTask(): void {
    const reservation = this.checkpointReservation;
    if (reservation && !this.releaseCheckpointLease(reservation.lease.operationId)) throw new OrchestratorError("WORKSPACE_BUSY", "Preview helpers or a consumed revert still own this checkout");
  }
  beginCheckpointPreview(leaseId: string, actorId: string): void {
    const reservation = this.checkpointReservation;
    if (!reservation || reservation.lease.operationId !== leaseId || reservation.actorId !== actorId || Date.now() >= reservation.expiresAt) throw new OrchestratorError("PLAN_STALE", "Preview reservation is unavailable");
    reservation.lease.assertActive(); reservation.inFlight += 1;
  }
  finishCheckpointPreview(leaseId: string, actorId: string): boolean {
    const reservation = this.checkpointReservation;
    if (!reservation || reservation.lease.operationId !== leaseId || reservation.actorId !== actorId || !reservation.inFlight) return false;
    reservation.inFlight -= 1; return true;
  }
  get interactionRpcPort(): InteractionRpcPort | undefined { return this.interactionEvents?.rpcPort(); }

  /** Created only at acceptance; old pending intents never receive a new fence. */
  operationContext(resourceId: string, attemptId: string, runtimeGeneration: number): DispatchContext {
    this.owner.assertActive();
    return dispatchContextForTurn(resourceId, { hostOwnerId: this.hostOwnerId, hostOwnerGeneration: this.hostOwnerGeneration,
      sessionId: this.session.id, flyxTurnId: resourceId, runtimeId: this.runtimeId, runtimeGeneration, attemptId });
  }

  close(): void { void this.closeAndWait().catch(() => {}); }
  /** Final shared-Store fence. This does not prove producer stop or release resources. */
  sealBeforeStoreClose(): void {
    if (this.callbacksSealed) return;
    this.callbacksSealed = true;
    this.closed = true;
    for (const wait of this.permitWaits.values()) wait.abort();
    this.listeners.clear();
    this.dispatchContexts.clear();
    let failure: unknown;
    for (const seal of [
      () => this.worker.seal(),
      () => this.ingestion.seal(),
      () => this.operations.seal(),
      () => this.recovery.seal(),
      () => this.adapter.sealCallbacks?.(),
      () => this.adapter.sealProcessJournal?.(),
      () => this.nativeRuntime?.sealJournals(),
      () => this.checkpointBinding?.service.seal?.(),
      ...[...this.shutdownServices].map((service) => () => service.seal?.()),
      () => this.activeWorkspaceLease?.retain("RUNTIME_STOP_UNVERIFIED"),
    ]) {
      try { seal(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }
  closeAndWait(deadlineMs?: number): Promise<RuntimeCloseReport> {
    if (this.callbacksSealed && !this.closePromise) return this.closePromise = Promise.resolve({
      closed: true, producerStopped: false, clean: false, stopped: false, recoveryRequired: true, state: "recovery_required",
    });
    this.closePromise ??= this.lifecycle.shutdown(deadlineMs).then((result) => ({ ...result, closed: true, producerStopped: !!this.producerStop?.stopped, clean: result.stopped && !result.recoveryRequired && (!this.ownsStore || !this.owner.retainedReason),
      state: result.stopped && !result.recoveryRequired && (!this.ownsStore || !this.owner.retainedReason) ? "stopped" as const : "recovery_required" as const }));
    return this.closePromise;
  }
  registerShutdownService(service: ShutdownService): () => void { this.shutdownServices.add(service); return () => this.shutdownServices.delete(service); }
  registerTransportShutdown(close: () => Promise<void>): () => void { this.transportClosers.add(close); return () => this.transportClosers.delete(close); }
  trackOperation<T>(kind: OperationKind, run: () => Promise<T>): Promise<T> {
    if (this.closed && kind === "producer") return Promise.reject(new OrchestratorError("HOST_DRAINING", "Host is draining", true));
    return this.operations.track(kind, run);
  }
  markProviderUnavailable(): void { this.lifecycle.markReady(false); }
  async prepareNativeRuntime(): Promise<NativeBoundaryAssessment | undefined> {
    if (this.callbacksSealed) throw new OrchestratorError("HOST_DRAINING", "Host callbacks are sealed");
    if (!this.nativeRuntime) return undefined;
    const assessment = await this.nativeRuntime.prepare();
    if (this.callbacksSealed) throw new OrchestratorError("HOST_DRAINING", "Host callbacks are sealed");
    this.lifecycle.markReady(assessment.ready && supportsNativeStop(assessment.proof));
    return assessment;
  }
  private async stopProducers(deadlineMs: number): Promise<{ stopped: boolean }> {
    const producerDeadline = Math.min(deadlineMs, PRODUCER_STOP_DEADLINE_MS);
    const turn = this.store.getActiveTurn(this.session.id);
    const active = (turn !== undefined && turn.status !== "queued") || this.runtimes.isBusy(this.runtimeId);
    if (active) void this.worker.track("control", async () => { await this.adapter.interrupt("host_shutdown"); }).catch(() => {});
    const adapterStopping = this.worker.track("control", async () => {
      if (this.adapter.closeAndWait) return this.adapter.closeAndWait(producerDeadline);
      this.adapter.close?.(); return { stopped: !active, treeStopped: !active, records: [] };
    });
    const managedStopping = this.nativeRuntime?.closeAndWait(producerDeadline);
    const [adapter, managed] = await Promise.all([adapterStopping, managedStopping]);
    this.producerStop = { stopped: adapter.stopped && (managed?.stopped ?? true), treeStopped: adapter.treeStopped && (managed?.treeStopped ?? true), records: managed?.records ?? adapter.records };
    return { stopped: this.producerStop.stopped };
  }
  private recordShutdownUnknown(reason: string): void {
    if (!this.store.db.open) return;
    const active = this.store.getActiveTurn(this.session.id);
    const contextTurn = this.producerStop?.records.find((record) => record.flyxTurnId && this.store.getTurn(record.flyxTurnId))?.flyxTurnId;
    const turnId = active?.id ?? contextTurn;
    const event = this.store.db.transaction(() => {
      const receipt = active ? this.receiptUpdateForTurn(active.id, "outcome_unknown", { turnId: active.id, status: "outcome_unknown", reason }) : undefined;
      const pending = this.execution.list({ sessionId: this.session.id }).filter((intent) => ["claimed", "dispatching", "acknowledged"].includes(intent.state));
      const event = this.store.commitEvent(this.session.id, "host.shutdown.unknown", { reason, ...(turnId ? { turnId } : {}) }, {
        activityState: "outcome_unknown", ...(active ? { turnId: active.id, turnStatus: "outcome_unknown" } : {}), ...(receipt ? { commandReceipt: receipt } : {}),
        executionIntentUpdates: pending.filter((intent) => !(active && intent.turnId === active.id && intent.kind === "start_turn")).map((intent) => ({ id: intent.id, expectedStates: [intent.state], state: "outcome_unknown" as const, resultCode: reason, result: { reason } })),
      });
      this.store.db.prepare("UPDATE sessions SET recovery_state = 'blocked', recovery_revision = recovery_revision + 1, active_turn_id = COALESCE(active_turn_id, ?) WHERE id = ?").run(turnId ?? null, this.session.id);
      return event;
    })();
    this.notify(event);
  }

  get sessionId(): string {
    return this.session.id;
  }

  subscribe(listener: SessionEventListener): () => void {
    if (this.callbacksSealed) return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Internal publication of facts already committed by shared feature services. */
  publishCommittedEvent(event: SessionEvent): void {
    if (this.callbacksSealed) return;
    this.owner.assertActive();
    if (event.sessionId !== this.session.id) throw new OrchestratorError("RESOURCE_SCOPE_MISMATCH", "Committed event belongs to another Session");
    this.notify(event);
  }

  bootstrap(): Bootstrap {
    return {
      protocolVersion: ProtocolVersion,
      provider: this.session.provider,
      capabilities: {
        streamingText: true,
        structuredToolCalls: true,
        interactiveApprovals: true,
        resumeConversation: true,
        interrupt: true,
        gitDiff: true,
        sandboxRequired: true,
        timelineProjection: this.views?.ready(this.session.id) ?? false,
        boundedContent: Boolean(this.views),
      },
    };
  }

  snapshot(): Snapshot {
    const snapshot = this.store.getSnapshot(this.session.id);
    if (!snapshot) throw new OrchestratorError("SESSION_NOT_FOUND", "Current session does not exist");
    return snapshot;
  }

  publicSnapshot(): Omit<Snapshot, "session" | "activeTurn"> & {
    session: Omit<SessionRow, "workspacePath" | "createdAt" | "updatedAt" | "providerSessionId" | "baselineHead" | "baselineDirty" | "baselineStatus" | "baselineCapturedAt">;
    activeTurn?: Omit<TurnRow, "authSubjectId" | "providerSessionId" | "attemptId" | "nativeTurnId">;
  } {
    const snapshot = this.snapshot();
    const {
      workspacePath: _workspacePath,
      createdAt: _createdAt,
      updatedAt: _updatedAt,
      providerSessionId: _providerSessionId,
      baselineHead: _baselineHead,
      baselineDirty: _baselineDirty,
      baselineStatus: _baselineStatus,
      baselineCapturedAt: _baselineCapturedAt,
      ...session
    } = snapshot.session;
    if (!snapshot.activeTurn) return { session, pendingApprovals: snapshot.pendingApprovals };
    const { authSubjectId: _authSubjectId, providerSessionId: _turnProviderSessionId, attemptId: _attemptId, nativeTurnId: _nativeTurnId, ...activeTurn } = snapshot.activeTurn;
    return { session, activeTurn, pendingApprovals: snapshot.pendingApprovals };
  }

  timeline(after = 0, limit = 200, upTo?: number): ReturnType<SqliteStore["listEvents"]> {
    return this.store.listEvents(this.session.id, after, Math.min(Math.max(limit, 1), 200), upTo);
  }

  timelineItems(): TimelineItem[] {
    return this.store.listTimeline(this.session.id);
  }

  async gitStatus(): Promise<GitStatus> {
    await this.ensureBaseline();
    return this.git.status();
  }

  async gitDiff(): Promise<GitDiff> {
    await this.ensureBaseline();
    const baseline = this.store.getSessionBaseline(this.session.id);
    const diff = await this.git.diff(baseline?.head);
    return {
      ...diff,
      ...(baseline?.head ? { baselineHead: baseline.head } : {}),
      ...(baseline ? { baselineDirty: baseline.dirty } : {}),
      ...(baseline?.dirty ? { baselineWarning: "Workspace had uncommitted changes before this Session; Diff includes the pre-existing baseline." } : {}),
    };
  }

  async providerStatus(): Promise<Awaited<ReturnType<ProviderAdapter["status"]>>> {
    return this.adapter.status();
  }

  startTurn(authSubjectId: string, commandId: string, prompt: string, targetRequest?: CommandRequest, beforeCommit?: () => void): Promise<StartTurnResponse> {
    return this.enqueueCommand(async () => {
      if (!commandId) throw new OrchestratorError("COMMAND_ID_REQUIRED", "Every write command needs commandId");
      if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
        throw new OrchestratorError("PROMPT_TOO_LARGE", "Prompt exceeds 16 KiB");
      }
      const method = "session.startTurn";
      const request = this.commandRequest(authSubjectId, commandId, method, { prompt }, targetRequest);
      if (this.store.getCommandReceipt(authSubjectId, commandId)) {
        return this.commandEngine.commitRequest<StartTurnResponse>(request, () => { throw new Error("RECEIPT_DISAPPEARED"); }).result;
      }
      const authorization = this.nativeScenePolicy?.authorizeStart({actorId:authSubjectId,commandId,method:"session.startTurn",prompt,requestHash:request.requestHash,sessionId:this.session.id});
      if (this.degraded) throw new OrchestratorError("HOST_DEGRADED", "Host event persistence is degraded; restart the Host before starting a new Turn", true);
      this.recovery.assertAdmission();
      this.assertNativeReady(authorization ? {authorization} : undefined);
      const current = this.snapshot();
      if (current.session.activityState !== "idle" || current.activeTurn) {
        throw new OrchestratorError("TURN_BUSY", "The current session already has an active turn", true);
      }
      this.cancelCheckpointPreviewForNewTask();
      if (this.activeWorkspaceLease || this.preparingAttempts.size) {
        // The just-terminal Turn's finalization (post-turn checkpoint + lease
        // release) is still in flight; wait for it instead of dropping the
        // follow-up. A retained execution with nothing in flight keeps the
        // immediate WORKSPACE_BUSY error semantics.
        const deadline = Date.now() + this.startTurnBusyWaitMs;
        while ((this.activeWorkspaceLease || this.preparingAttempts.size) && Date.now() < deadline) {
          if (this.degraded || this.worker.isSealed || (!this.finalizingTurns && !this.preparingAttempts.size)) break;
          await new Promise((resolve) => setTimeout(resolve, WORKSPACE_BUSY_POLL_MS));
        }
        if (this.activeWorkspaceLease || this.preparingAttempts.size) throw new OrchestratorError("WORKSPACE_BUSY", "Checkout ownership remains retained", true);
      }
      const leaseOperationId = randomUUID();
      const decide = (facts: CommandFacts, clock: DecisionClock) => {
        this.assertWritable();
        this.assertNativeReady(authorization ? { authorization } : undefined);
        this.worker.assertAdmission("start_turn");
        this.recovery.assertAdmission();
        const result = beforeCommit?.() as unknown;
        if (result && typeof (result as { then?: unknown }).then === "function") {
          void Promise.resolve(result).catch(() => undefined);
          throw new Error("TURN_ADMISSION_MUST_BE_SYNCHRONOUS");
        }
        const plan = decideAcceptTurn(facts, request, { prompt, turnId: leaseOperationId }, clock);
        if (authorization) this.nativeScenePolicy!.assertAcceptInCommit(authorization, { request, plan });
        return plan;
      };
      if (this.executionPermits) {
        return this.commandEngine.commitRequest(request, decide).result;
      }
      let lease: WorkspaceLease;
      try { lease = WorkspaceLease.acquire({ workspace: this.checkoutRoot, owner: this.owner, operationId: leaseOperationId }); }
      catch (error) { throw new OrchestratorError("WORKSPACE_BUSY", error instanceof Error ? error.message : "Workspace is owned by another write task", true); }
      this.activeWorkspaceLease = lease;
      try {
        await this.ensureBaseline();
        const accepted = this.commandEngine.commitRequest(request, decide);
        if (accepted.reused) { lease.release(); this.activeWorkspaceLease = undefined; return accepted.result; }
        return accepted.result;
      } catch (error) {
        lease.release();
        if (this.activeWorkspaceLease === lease) this.activeWorkspaceLease = undefined;
        throw error;
      }
    });
  }

  private async prepareTurnCheckout(intent: ExecutionIntentRow, permits: HostExecutionPermits, revalidate: () => void,
    prepare: NonNullable<OrchestratorOptions["executionHooks"]>["beforeClaim"]): Promise<void> {
    if (!intent.turnId) throw new Error("DISPATCH_CONTEXT_MISSING");
    const wait = new AbortController();
    this.permitWaits.set(intent.attemptId, wait);
    this.preparingAttempts.add(intent.attemptId);
    for (;;) {
      const permit = await permits.acquire(intent.attemptId, { signal: wait.signal });
      let lease: WorkspaceLease | undefined;
      try {
        if (this.closed || this.worker.isSealed) throw new Error("HOST_DRAINING");
        if (wait.signal.aborted || this.execution.get(intent.id)?.state !== "pending") return;
        revalidate();
        if (!this.activeWorkspaceLease) {
          lease = WorkspaceLease.tryAcquireForTurn({ workspace: this.checkoutRoot, owner: this.owner, operationId: intent.turnId });
        }
        if (lease) {
          this.activeWorkspaceLease = lease;
          this.taskPermits.set(intent.attemptId, permit);
          await prepare?.(intent, lease);
          if (this.closed || this.worker.isSealed) throw new Error("HOST_DRAINING");
          if (!wait.signal.aborted && this.execution.get(intent.id)?.state === "pending") await this.ensureBaseline();
          return;
        }
      } finally {
        // Waiting on a live checkout leaves capacity available for a different checkout.
        if (!lease) permit.release({ producerStopped: true });
      }
      try { await waitForTimeout(WORKSPACE_BUSY_POLL_MS, undefined, { signal: wait.signal, ref: false }); }
      catch (error) {
        if (!wait.signal.aborted) throw error;
        if (this.closed || this.worker.isSealed) throw new Error("HOST_DRAINING");
        return;
      }
    }
  }

  interrupt(authSubjectId: string, commandId: string, targetRequest?: CommandRequest, targetTurnId?: string): Promise<ControlResponse> {
    return this.enqueueCommand(async () => {
      const request = this.commandRequest(authSubjectId, commandId, "session.interrupt", targetTurnId === undefined ? {} : { turnId: targetTurnId }, targetRequest);
      const result = this.commandEngine.commitRequest(request, (facts, clock) => {
        if (targetTurnId !== undefined) assertInterruptTarget(facts.activeTurn, targetTurnId);
        this.assertWritable(); this.recovery.assertAdmission(); this.worker.assertAdmission("control");
        return decideInterrupt(facts, request, clock);
      }).result;
      if (result.status === "cancelled" && result.turnId) {
        const turn = this.store.getTurn(result.turnId); if (turn?.attemptId) this.permitWaits.get(turn.attemptId)?.abort();
      }
      return result;
    });
  }

  canSteerTurn(turnId: string): boolean {
    try { this.steeringContext(turnId); return true; }
    catch { return false; }
  }

  steerTurn(authSubjectId: string, commandId: string, input: SteerTarget, targetRequest: CommandRequest): Promise<ControlResponse> {
    return this.enqueueCommand(async () => {
      const request = this.commandRequest(authSubjectId, commandId, "session.steerTurn", input, targetRequest);
      return this.commandEngine.commitRequest(request, (facts, clock) => {
        this.assertWritable();
        this.recovery.assertAdmission();
        this.worker.assertAdmission("control");
        if (Buffer.byteLength(input.prompt) > MAX_PROMPT_BYTES || !input.prompt.trim()) throw new Error("PROMPT_INVALID");
        this.assertSteerReady({ ...input, authSubjectId, commandId, requestHash: request.requestHash });
        const { turn } = this.steeringContext(input.turnId);
        return decideSteer(facts, request, { ...input, nativeTurnId: turn.nativeTurnId, nativeSessionId: turn.providerSessionId }, clock);
      }).result;
    });
  }

  private assertSteerReady(input: Parameters<NonNullable<OrchestratorOptions["assertSteerReady"]>>[0]): void {
    if (!this.checkSteerReady) throw new Error("TURN_STEER_UNAVAILABLE");
    const result = this.checkSteerReady(input) as unknown;
    if (result && typeof (result as { then?: unknown }).then === "function") {
      void Promise.resolve(result).catch(() => undefined);
      throw new Error("STEER_READINESS_MUST_BE_SYNCHRONOUS");
    }
  }

  private steeringContext(turnId: string) {
    const snapshot = this.store.getSnapshot(this.session.id);
    const turn = snapshot?.activeTurn;
    if (!turn || turn.id !== turnId || turn.status !== "running" || snapshot.session.activityState !== "running")
      throw new Error("STEER_TARGET_NOT_ACTIVE");
    const context = this.dispatchContexts.get(turnId);
    if (!this.checkSteerReady || this.closed || this.degraded || this.lifecycle.readiness !== "ready"
      || this.adapter.provider !== "codex" || typeof this.adapter.steerTurn !== "function"
      || !context || !this.runtimes.matches(context) || !turn.attemptId || turn.attemptId !== context.attemptId
      || turn.generation !== context.runtimeGeneration || !turn.nativeTurnId || !turn.providerSessionId
      || snapshot.session.recoveryState === "blocked" || snapshot.pendingApprovals.length
      || new InteractionStore(this.store.db).matchingOpen(this.session.id, { turnId }, 1).length)
      throw new Error("TURN_STEER_UNAVAILABLE");
    return { context, turn: { ...turn, nativeTurnId: turn.nativeTurnId, providerSessionId: turn.providerSessionId } };
  }

  private dispatchSteer(intent: ExecutionIntentRow, context: DispatchContext): Promise<ProviderControlOutcome> {
    const input = steerPayload(intent);
    try {
      this.recovery.assertAdmission();
      this.assertSteerReady({ ...input, authSubjectId: intent.authSubjectId, commandId: intent.commandId, requestHash: intent.requestHash });
      const current = this.steeringContext(input.turnId);
      if (!sameDispatchContext(current.context, context)
        || current.turn.nativeTurnId !== input.nativeTurnId || current.turn.providerSessionId !== input.nativeSessionId)
        throw new Error("STEER_TARGET_NOT_ACTIVE");
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code : error instanceof Error ? error.message : "TURN_STEER_UNAVAILABLE";
      return Promise.resolve({ status: "not_dispatched", evidence: { kind: "not-dispatched" }, error: code });
    }
    return this.runtimes.steerTurn(context, input.prompt);
  }

  respondApproval(authSubjectId: string, commandId: string, approvalId: string, action: "allow_once" | "deny", targetRequest?: CommandRequest): Promise<ControlResponse> {
    return this.enqueueCommand(async () => {
      const request = this.commandRequest(authSubjectId, commandId, "approval.respond", { approvalId, action }, targetRequest);
      if (this.interactionEvents) {
        try { return this.interactionEvents.respondLegacyApproval(authSubjectId, commandId, approvalId, action, request); }
        catch (error) { if (!(error instanceof Error) || error.message !== "INTERACTIONS_UNAVAILABLE") throw error; }
      }
      return this.commandEngine.commitRequest(request, (facts, clock) => {
        this.assertWritable(); this.recovery.assertAdmission(); this.worker.assertAdmission("control");
        return decideApprovalReservation(facts, request, { approvalId, action }, clock);
      }, { approvalId }).result;
    });
  }

  private commandRequest(authSubjectId: string, commandId: string, method: string, payload: unknown, targetRequest?: CommandRequest): CommandRequest {
    if (targetRequest && (targetRequest.authSubjectId !== authSubjectId || targetRequest.commandId !== commandId || targetRequest.method !== method
      || targetRequest.targetSessionId !== this.session.id || !targetRequest.requestHash
      || ![1, 2].includes(targetRequest.requestFormatVersion ?? 1))) throw new OrchestratorError("COMMAND_SCOPE_MISMATCH", "Command does not belong to this actor/resource");
    return { authSubjectId, commandId, method, requestHash: targetRequest?.requestHash ?? hashRequest(method, payload), requestFormatVersion: targetRequest?.requestFormatVersion ?? 1,
      targetSessionId: this.session.id, actorKind: !this.store.getDevice(authSubjectId) && this.owner.mode === "test" ? "host" : "device",
      dispatchBinding: { hostOwnerId: this.hostOwnerId, hostOwnerGeneration: this.hostOwnerGeneration, runtimeId: this.runtimeId } };
  }
  private revalidateIntentDevice(intent: ExecutionIntentRow): void {
    this.owner.assertActive();
    if (intent.actorKind !== "device") return;
    const device = this.store.getDevice(intent.authSubjectId);
    if (!device || device.revokedAt || (device.expiresAt && device.expiresAt <= new Date().toISOString())) throw new Error("DEVICE_REVOKED");
    const scope = intent.kind.startsWith("respond_") ? "approval:write" : "session:write";
    if (!device.scopes.includes(scope)) throw new Error("SCOPE_REQUIRED");
  }
  private settleTurn(intent: ExecutionIntentRow, outcome: ProviderOutcome): void {
    const turn = intent.turnId ? this.store.getTurn(intent.turnId) : undefined;
    if (!turn) throw new Error("TURN_NOT_FOUND");
    const latest = this.store.getTurn(turn.id);
    const finalResponse = { turnId: turn.id, ...outcome };
    const receiptUpdate = this.receiptUpdateForTurn(turn.id, outcomeToReceiptState(outcome.status), finalResponse);
    if (latest && ["queued", "running", "waiting_approval", "interrupting"].includes(latest.status)) {
      const terminal = outcome.status;
      const controls = this.controlReceiptUpdatesForTurn(turn.id, terminal);
      this.commit("turn.reconciled", { turnId: turn.id, outcome }, {
        activityState: terminal === "outcome_unknown" ? "outcome_unknown" : "idle", turnId: turn.id, turnStatus: terminal,
        ...(receiptUpdate ? { commandReceipt: receiptUpdate } : {}), ...(controls.length ? { commandReceipts: controls } : {}),
        ...(terminal === "failed" || terminal === "outcome_unknown" ? { timeline: { itemId: `error-${turn.id}`, kind: "error" as const,
          status: terminal, content: { turnId: turn.id, message: "error" in outcome ? outcome.error : "Provider outcome is unknown" } } } : {}),
      });
    } else if (this.store.getCommandReceipt(intent.authSubjectId, intent.commandId)?.state === "accepted" && receiptUpdate) {
      this.commit("turn.receipt.reconciled", { turnId: turn.id, outcome }, { commandReceipt: receiptUpdate });
    }
    if (outcome.evidence.kind === "unknown") this.activeWorkspaceLease?.retain("turn_outcome_unverified");
  }
  private checkpointContext(intent: ExecutionIntentRow, dispatch: DispatchContext, lease: WorkspaceLease): CheckpointContext & { turnId: string; attemptId: string } {
    if (!this.checkpointBinding) throw new Error("CHECKPOINT_SERVICE_UNAVAILABLE");
    lease.assertActive();
    const context = this.checkpointBinding.contextFor(intent, dispatch, lease);
    const session = this.store.getSession(this.session.id)!;
    if (context.sessionId !== dispatch.sessionId || context.turnId !== dispatch.flyxTurnId || context.attemptId !== dispatch.attemptId
      || context.workspaceId !== session.workspaceId || context.runtimeGeneration !== dispatch.runtimeGeneration
      || context.sessionRevision !== session.revision || !context.epoch || context.lease.workspaceId !== context.workspaceId
      || context.lease.leaseId !== lease.operationId || context.lease.generation !== this.owner.generation) throw new Error("CHECKPOINT_BINDING_MISMATCH");
    return context;
  }
  private async captureBefore(intent: ExecutionIntentRow, context: DispatchContext): Promise<void> {
    const lease = this.activeWorkspaceLease;
    if (!lease) throw new Error("WORKSPACE_LEASE_REQUIRED");
    const manifest = await this.worker.track("checkpoint", () => this.checkpointBinding!.service.captureBefore(this.checkpointContext(intent, context, lease)));
    if (this.worker.isSealed) return;
    this.assertCheckpointManifest(intent, manifest, "before");
    if (manifest.status !== "complete") throw new Error("CHECKPOINT_BEFORE_UNAVAILABLE");
    this.capturedBefore.add(intent.id);
    this.commit("checkpoint.captured", checkpointSummary(manifest));
  }
  private assertCheckpointManifest(intent: ExecutionIntentRow, manifest: CheckpointManifest, phase: "before" | "after"): void {
    if (manifest.sessionId !== intent.sessionId || manifest.turnId !== intent.turnId || manifest.attemptId !== intent.attemptId
      || manifest.runtimeGeneration !== intent.runtimeGeneration || manifest.phase !== phase || manifest.status === "capturing") throw new Error("CHECKPOINT_BINDING_MISMATCH");
  }
  private retainExecution(intent: ExecutionIntentRow, reason: string): void {
    this.activeWorkspaceLease?.retain(reason); this.taskPermits.get(intent.attemptId)?.retain(reason); this.owner.retain(reason);
    if (intent.dispatchContext) this.runtimes.retainBinding(intent.dispatchContext);
    this.markExecutionBlocked(intent, reason);
    const blocked = this.onExecutionBlocked?.(intent, reason) as unknown;
    if (blocked && typeof (blocked as { then?: unknown }).then === "function") {
      void Promise.resolve(blocked).catch(() => undefined);
      throw new Error("EXECUTION_BLOCK_COMMIT_MUST_BE_SYNCHRONOUS");
    }
  }
  private finalizeTurn(intent: ExecutionIntentRow, outcome: ProviderOutcome, hook: ExecutionWorkerOptions["afterTerminal"]): Promise<void> {
    let work = this.finalizations.get(intent.attemptId);
    if (!work) {
      this.finalizingTurns++;
      work = this.finalizeTurnInternal(intent, outcome, hook).finally(() => { this.finalizingTurns--; });
      this.finalizations.set(intent.attemptId, work);
    }
    return work;
  }
  private async finalizeTurnInternal(intent: ExecutionIntentRow, outcome: ProviderOutcome, hook: ExecutionWorkerOptions["afterTerminal"]): Promise<void> {
    if (this.worker.isSealed) return;
    const context = intent.dispatchContext; const lease = this.activeWorkspaceLease;
    try {
      if (!context) { this.retainExecution(intent, "producer_stop_unverified"); return; }
      // Close the immutable attempt before after-capture. Never terminal-close the reusable Session adapter.
      let adapterStop: ProcessStopResult | undefined, managedStop: ProcessStopResult | undefined;
      try {
        const stopped = await boundedTurnStop(Promise.all([
          this.adapter.closeTurnAndWait?.(context, PRODUCER_STOP_DEADLINE_MS), this.nativeRuntime?.closeTurnAndWait(context, PRODUCER_STOP_DEADLINE_MS),
        ]), PRODUCER_STOP_DEADLINE_MS);
        if (!stopped) { if (!this.worker.isSealed) this.retainExecution(intent, "producer_stop_unverified"); return; }
        [adapterStop, managedStop] = stopped;
      } catch { if (!this.worker.isSealed) this.retainExecution(intent, "producer_stop_unverified"); return; }
      if (this.worker.isSealed) return;
      if (adapterStop && !adapterStop.stopped || managedStop && !managedStop.stopped) {
        this.retainExecution(intent, "producer_stop_unverified"); return;
      }
      if (!lease) {
        if (outcome.evidence.kind === "not-dispatched") {
          if (!this.canReleaseWorkspace(context) && this.taskPermits.has(intent.attemptId)) { this.retainExecution(intent, "producer_stop_unverified"); return; }
          this.releaseTaskPermit(intent);
        }
        if (intent.turnId) this.dispatchContexts.delete(intent.turnId); return;
      }
      if (!context || !this.canReleaseWorkspace(context)) { this.retainExecution(intent, "producer_stop_unverified"); return; }
      lease.assertActive();
      const terminal = this.store.getTurn(intent.turnId!);
      if (!terminal || !["completed", "failed", "cancelled"].includes(terminal.status)) throw new Error("TERMINAL_COMMIT_UNPROVEN");
      // Design §6.3: a native terminal outcome with the verified stop above and
      // the committed terminal state is the only fact source for compatibility
      // capability records. The recorder observes; it never executes.
      if (this.compatibilityRecorder && outcome.evidence.kind === "native-terminal") {
        const recorded = await this.observeCommittedNativeStop(intent, context);
        if (!recorded) return;
      }
      if (this.checkpointBinding && this.capturedBefore.has(intent.id)) {
        const source = this.store.db.prepare(`SELECT sequence FROM session_events WHERE session_id = ?
          AND type IN ('turn.completed','turn.failed','turn.cancelled','turn.reconciled')
          AND json_extract(payload_json,'$.turnId') = ? ORDER BY sequence DESC LIMIT 1`).get(intent.sessionId, intent.turnId) as { sequence: number } | undefined;
        if (!source) throw new Error("TERMINAL_COMMIT_UNPROVEN");
        const capture = this.checkpointContext(intent, context, lease);
        const manifest = await this.worker.track("checkpoint", () => this.checkpointBinding!.service.captureAfter({ ...capture,
          evidence: { producerStopped: true, terminalCommitted: true, terminalSequence: source.sequence } }));
        if (this.worker.isSealed) return;
        this.assertCheckpointManifest(intent, manifest, "after");
        this.commit("checkpoint.captured", checkpointSummary(manifest));
      }
      await hook?.(intent, outcome);
      if (this.worker.isSealed) return;
      if (!this.canReleaseWorkspace(context)) { this.retainExecution(intent, "producer_stop_unverified"); return; }
      if (this.store.getSession(intent.sessionId)?.recoveryState === "blocked") { this.retainExecution(intent, "runtime_recovery_required"); return; }
      if (this.degraded) { this.retainExecution(intent, "terminal_commit_unverified"); return; }
      lease.assertActive(); lease.release();
      this.releaseTaskPermit(intent);
      if (this.activeWorkspaceLease === lease) this.activeWorkspaceLease = undefined;
      if (intent.turnId) this.dispatchContexts.delete(intent.turnId);
      this.capturedBefore.delete(intent.id);
    } catch (error) {
      if (this.worker.isSealed) return;
      this.degraded = true;
      this.retainExecution(intent, "checkpoint_completion_unverified");
      throw error;
    }
  }

  /**
   * Feeds the proven native-stop fact to the compatibility recorder. The
   * Turn's own stop and terminal facts stay proven regardless; a recorder
   * failure only means the compatibility evidence chain is unverified, so the
   * scene fails closed without fabricating a new Turn outcome.
   */
  private async observeCommittedNativeStop(intent: ExecutionIntentRow, context: DispatchContext): Promise<boolean> {
    try {
      await this.compatibilityRecorder!.afterCommittedNativeStop(context);
      return true;
    } catch (error) {
      if (process.env.FLYX_DEBUG_DISPATCH) console.error("[compat-stop]", error);
      if (this.worker.isSealed || this.closed || !this.store.db.open) return true;
      this.degraded = true;
      this.retainExecution(intent, "compatibility_fact_unverified");
      return false;
    }
  }

  private releaseTaskPermit(intent: ExecutionIntentRow): void { this.releaseTaskPermitAttempt(intent.attemptId); }
  private releaseTaskPermitAttempt(attemptId: string): void {
    this.permitWaits.delete(attemptId); this.preparingAttempts.delete(attemptId);
    const permit = this.taskPermits.get(attemptId);
    if (permit?.release({ producerStopped: true })) this.taskPermits.delete(attemptId);
  }
  private assertNativeDispatch(context: DispatchContext): void {
    // Trusted Host-owned version/history inspections have their own managed attempt.
    if (context.runtimeId === `${this.runtimeId}:probe` && context.flyxTurnId.startsWith("probe-")) return;
    const intent = this.execution.list({sessionId:this.session.id,limit:1000}).find((value)=>value.kind==="start_turn"&&value.attemptId===context.attemptId
      &&value.runtimeGeneration===context.runtimeGeneration&&value.dispatchContext&&sameDispatchContext(value.dispatchContext,context));
    if(!intent||intent.state!=="dispatching")throw new Error("NATIVE_DISPATCH_CONTEXT_UNAVAILABLE");
    this.owner.assertActive();this.assertWriteReady();this.revalidateIntentDevice(intent);this.assertNativeReady({intent});
  }
  private assertNativeReady(input?: {authorization?:CompatibilityScenePermit;intent?:ExecutionIntentRow}): void {
    if(input?.intent&&this.nativeScenePolicy&&input.intent.dispatchContext) {
      const intent=input.intent;
      this.nativeScenePolicy.assertDispatch({intent,context:intent.dispatchContext!,phase:intent.state==="pending"?"before_claim":intent.state==="claimed"?"before_marker":"spawn"});
      const prompt=(intent.payload as {prompt?:unknown}).prompt;
      if(typeof prompt!=="string")throw new Error("COMPATIBILITY_SCENE_REQUEST_REJECTED");
      input={...input,authorization:this.nativeScenePolicy.authorizeStart({actorId:intent.authSubjectId,commandId:intent.commandId,
        method:"session.startTurn",prompt,requestHash:intent.requestHash,sessionId:intent.sessionId})};
    }
    const result = this.checkNativeReady?.(input) as unknown;
    if (result && typeof (result as { then?: unknown }).then === "function") {
      void Promise.resolve(result).catch(() => undefined); throw new Error("NATIVE_READINESS_MUST_BE_SYNCHRONOUS");
    }
  }
  private settleControl(intent: ExecutionIntentRow, outcome: ProviderControlOutcome): void {
    if (this.store.getCommandReceipt(intent.authSubjectId, intent.commandId)?.state !== "accepted") return;
    const payload = isRecord(intent.payload) ? intent.payload : {};
    const turn = intent.turnId ? this.store.getTurn(intent.turnId) : undefined;
    const alreadyTerminal = turn && ["completed", "failed", "cancelled"].includes(turn.status);
    const unknown = outcome.evidence.kind === "unknown" && !alreadyTerminal;
    const deliveryState = outcome.evidence.kind === "native-ack" ? "native_confirmation" : "local_delivery";
    const receipt = { authSubjectId: intent.authSubjectId, commandId: intent.commandId, requestHash: intent.requestHash, required: true };
    if (unknown) {
      const response = { status: "outcome_unknown", ...(intent.turnId ? { turnId: intent.turnId } : {}), evidence: outcome.evidence };
      const start = intent.turnId ? this.receiptUpdateForTurn(intent.turnId, "outcome_unknown", response) : undefined;
      this.commit("execution.control.unknown", { intentId: intent.id, ...response }, {
        ...(intent.turnId ? { activityState: "outcome_unknown", turnId: intent.turnId, turnStatus: "outcome_unknown" } : {}),
        commandReceipt: { ...receipt, state: "outcome_unknown", response }, ...(start ? { commandReceipts: [start] } : {}),
        ...(intent.kind === "respond_approval" && typeof payload.approvalId === "string" ? { approvalDelivery: {
          approvalId: payload.approvalId, authSubjectId: intent.authSubjectId, commandId: intent.commandId, state: "outcome_unknown" } } : {}),
      });
      if (intent.dispatchContext) this.runtimes.retainUnknown(intent.dispatchContext);
      return;
    }
    if (intent.kind === "respond_approval" && outcome.status === "delivered" && typeof payload.approvalId === "string") {
      const approval = this.store.getApproval(payload.approvalId);
      if (!approval) throw new Error("APPROVAL_NOT_FOUND");
      const response = { status: "delivered", approvalId: approval.approvalId, deliveryState, evidence: outcome.evidence };
      const content = { ...approval.request, approvalId: approval.approvalId, action: payload.action, status: "delivered", deliveryState };
      const options = { commandReceipt: { ...receipt, state: "completed" as const, response }, approvalDelivery: {
        approvalId: approval.approvalId, authSubjectId: intent.authSubjectId, commandId: intent.commandId, state: deliveryState as "native_confirmation" | "local_delivery" },
        timeline: { itemId: `approval-${approval.approvalId}`, kind: "approval" as const, status: "delivered", content } };
      if (approval.status === "pending") {
        const result = this.store.resolveApprovalAndCommit({ approvalId: approval.approvalId, expectedVersion: approval.version, action: String(payload.action),
          event: { sessionId: this.session.id, type: "approval.resolved", build: (resolved, pending) => ({ payload: { ...content, itemId: `approval-${approval.approvalId}` }, options: {
            ...options, activityState: pending.some((value) => value.turnId === resolved.turnId) ? "waiting_approval" : "running", turnId: resolved.turnId,
            turnStatus: pending.some((value) => value.turnId === resolved.turnId) ? "waiting_approval" : "running",
          } }) } });
        if (!result) throw new Error("INTERACTION_DELIVERY_UNSETTLED");
        this.notify(result.event);
      } else this.commit("approval.delivery.recorded", { ...response, turnId: intent.turnId }, options);
      return;
    }
    const response = { status: alreadyTerminal || outcome.status === "already_terminal" ? "already_terminal"
      : outcome.status === "not_dispatched" ? "not_dispatched" : "accepted", ...(intent.turnId ? { turnId: intent.turnId } : {}), evidence: outcome.evidence };
    this.commit("execution.control.delivered", { intentId: intent.id, ...response }, { commandReceipt: { ...receipt,
      state: outcome.status === "not_dispatched" ? "failed" : alreadyTerminal || outcome.status === "already_terminal" ? "completed" : "accepted", response } });
  }

  /**
   * Public entry point for an injected adapter (e.g. the deterministic test
   * adapter) to feed provider events through the same durable pipeline the
   * built-in provider adapters use.
   */
  ingestAdapterEvent(event: AdapterEvent): void {
    this.enqueueAdapterEvent(event);
  }

  private admitAdapterEvent(event: AdapterEvent): boolean {
    const context = event.dispatchContext;
    return !!context && !!this.dispatchContexts.get(context.flyxTurnId)
      && sameDispatchContext(this.dispatchContexts.get(context.flyxTurnId)!, context)
      && event.turnId === context.flyxTurnId && event.generation === context.runtimeGeneration;
  }
  private enqueueAdapterEvent(event: AdapterEvent): void { this.eventTail = this.ingestion.enqueue(event); }

  /**
   * Journal the trusted native result receipt (design §8.2) at SDK arrival
   * time. A refused write only leaves the anchor absent; recovery stays
   * fail-closed instead of inferring a terminal from transcript text.
   */
  private recordNativeTerminalReceipt(receipt: ClaudeNativeTerminalReceipt): void {
    if (this.callbacksSealed || !this.store.db.open || receipt.sessionId !== this.session.id) return;
    this.nativeReceipts?.record({ ...receipt, provider: "claude" });
  }
  private recordIngestionFailure(error: unknown): void {
    if (this.callbacksSealed || !this.store.db.open) return;
    this.degraded = true;
    const active = this.store.getActiveTurn(this.session.id);
    if (active) {
      const context = this.dispatchContexts.get(active.id);
      if (context) this.runtimes.retainUnknown(context);
      const receipt = this.receiptUpdateForTurn(active.id, "outcome_unknown", { turnId: active.id, status: "outcome_unknown", reason: "event_persist_failed" });
      try { this.commit("host.event_persist_failed", { turnId: active.id }, { activityState: "outcome_unknown", turnId: active.id, turnStatus: "outcome_unknown",
        ...(receipt ? { commandReceipt: receipt } : {}) }); } catch { /* Ownership gate is retained by the lifecycle when the Store fails. */ }
    }
    const stop = this.worker.track("control", async () => { await this.adapter.interrupt("event_persist_failed"); });
    void stop.catch(() => { this.degraded = true; });
  }

  private async handleAdapterEvent(event: AdapterEvent): Promise<void> {
    if (this.callbacksSealed || !this.store.db.open) return;
    const context = event.dispatchContext;
    if (!context || event.turnId !== context.flyxTurnId || event.generation !== context.runtimeGeneration) return;
    const expected = this.dispatchContexts.get(context.flyxTurnId);
    if (!expected || !sameDispatchContext(expected, context)) return;
    const target = this.store.getTurn(context.flyxTurnId);
    const current = this.store.getActiveTurn(this.session.id);
    if (!target || target.sessionId !== context.sessionId || target.generation !== context.runtimeGeneration
      || current?.id !== target.id || ["completed", "failed", "cancelled", "outcome_unknown"].includes(target.status)) return;
    if ((event.kind === "approval_requested" || event.kind === "question_requested") && event.request.turnId !== target.id) return;
    if (event.kind === "approval_resolved" && this.store.getApproval(event.approvalId)?.turnId !== target.id) return;
    if (this.interactionEvents?.handle(event)) return;
    const resolvedTurnId = target.id;
    // Native Item IDs can be reused by a resumed runtime. Keep separate
    // projections per Flyx Turn while preserving the source ID for recovery.
    if ("itemId" in event) event = { ...event, nativeItemId: event.itemId, itemId: `provider-${target.id}-${event.itemId}` };
    switch (event.kind) {
      case "session_init":
        this.recovery.recordNativeEvent(event);
        this.commit("provider.session.init", event, { turnId: target.id, turnStatus: target.status, providerSessionId: event.providerSessionId, timeline: { itemId: `system-session-${target.id}`, kind: "system", status: "info", content: { message: `${providerDisplayName(event.provider)} session initialized`, provider: event.provider, providerSessionId: event.providerSessionId, model: event.model, runtimeVersion: event.runtimeVersion } } });
        return;
      case "native_binding":
        this.recovery.recordNativeEvent(event);
        this.commit("provider.turn.bound", event, { turnId: target.id, turnStatus: target.status, providerSessionId: event.nativeSessionId });
        return;
      case "assistant_delta": {
        const text = this.mergeText(resolvedTurnId, event.itemId, event.text);
        this.commit("assistant.message.delta", { ...event, turnId: resolvedTurnId }, { turnId: resolvedTurnId, timeline: { itemId: event.itemId, kind: "assistant_message", status: "streaming", content: { turnId: resolvedTurnId, itemId: event.itemId, text } } });
        return;
      }
      case "assistant_message":
        this.commit("assistant.message.completed", { ...event, turnId: resolvedTurnId }, { turnId: resolvedTurnId, timeline: { itemId: event.itemId, kind: "assistant_message", status: event.aborted ? "aborted" : "completed", content: { turnId: resolvedTurnId, itemId: event.itemId, text: event.text, ...(event.aborted ? { aborted: true } : {}) } } });
        return;
      case "tool_started":
        this.commit("tool.call.started", { ...event, turnId: resolvedTurnId }, { turnId: resolvedTurnId, timeline: { itemId: event.itemId, kind: "tool_call", status: "running", content: { turnId: resolvedTurnId, toolUseId: event.toolUseId, toolName: event.toolName, input: event.input } } });
        return;
      case "tool_progress": {
        const item = this.store.getTimelineItem(this.session.id, event.itemId);
        this.commit("tool.call.progress", { ...event, turnId: resolvedTurnId }, { turnId: resolvedTurnId, timeline: { itemId: event.itemId, kind: "tool_call", status: "running", content: { ...(isRecord(item?.content) ? item.content : {}), output: event.output } } });
        return;
      }
      case "tool_completed": {
        const item = this.store.getTimelineItem(this.session.id, event.itemId);
        this.commit("tool.call.completed", { ...event, turnId: resolvedTurnId }, { turnId: resolvedTurnId, timeline: { itemId: event.itemId, kind: "tool_call", status: event.error ? "failed" : "completed", content: { ...(isRecord(item?.content) ? item.content : {}), ...(event.output ? { output: event.output } : {}), ...(event.error ? { error: event.error } : {}) } } });
        return;
      }
      case "approval_requested": {
        const request = event.request;
        // SDK callbacks can be delivered more than once around an abort or
        // reconnect.  Never let a late duplicate move a resolved approval or
        // Turn back to waiting_approval.
        if (this.store.getApproval(request.approvalId)) return;
        const approval: ApprovalRow = { approvalId: request.approvalId, sessionId: this.session.id, turnId: request.turnId, toolUseId: request.toolUseId, version: 0, status: "pending", request, createdAt: request.createdAt };
        this.commit("approval.requested", { ...event, ...request, itemId: `approval-${request.approvalId}`, status: "pending" }, { activityState: "waiting_approval", turnId: request.turnId, turnStatus: "waiting_approval", approval, timeline: { itemId: `approval-${request.approvalId}`, kind: "approval", status: "pending", content: { ...request, status: "pending" } } });
        return;
      }
      case "approval_resolved": {
        const approval = this.store.getApproval(event.approvalId);
        if (!approval || approval.status !== "pending") return;
        const committed = this.store.resolveApprovalAndCommit({
          approvalId: event.approvalId,
          expectedVersion: approval.version,
          action: event.action,
          event: {
            sessionId: this.session.id,
            type: "approval.resolved",
            build: (resolved, pending) => {
              const stillPending = pending.some((item) => item.approvalId !== event.approvalId && item.turnId === resolved.turnId);
              const status = event.action === "allow_once" || event.action === "deny" ? "resolved" : event.action;
              const content = { ...resolved.request, approvalId: event.approvalId, status, action: event.action };
              return {
                payload: { ...content, ...event, turnId: resolvedTurnId, itemId: `approval-${event.approvalId}` },
                options: {
                  activityState: stillPending ? "waiting_approval" : "running",
                  turnId: resolved.turnId,
                  turnStatus: stillPending ? "waiting_approval" : "running",
                  timeline: { itemId: `approval-${event.approvalId}`, kind: "approval", status, content },
                },
              };
            },
          },
        });
        if (committed) this.notify(committed.event);
        return;
      }
      case "diagnostic": {
        const itemId = `diagnostic-${randomUUID()}`;
        this.commit("diagnostic", { ...event, itemId }, { timeline: { itemId, kind: "system", status: "diagnostic", content: event } });
        return;
      }
      case "turn_completed": {
        const controlReceipts = this.controlReceiptUpdatesForTurn(resolvedTurnId, "completed");
        this.commit("turn.completed", { ...event, turnId: resolvedTurnId, itemId: `result-${resolvedTurnId}` }, {
          activityState: "idle",
          turnId: resolvedTurnId,
          turnStatus: "completed",
          ...(this.receiptUpdateForTurn(resolvedTurnId, "completed", {
            turnId: resolvedTurnId,
            status: "completed",
            result: event.result,
            costUsd: event.costUsd,
            numTurns: event.numTurns,
            ...(event.usage ? { usage: event.usage } : {}),
          }) ? { commandReceipt: this.receiptUpdateForTurn(resolvedTurnId, "completed", {
            turnId: resolvedTurnId,
            status: "completed",
            result: event.result,
            costUsd: event.costUsd,
            numTurns: event.numTurns,
            ...(event.usage ? { usage: event.usage } : {}),
          }) } : {}),
          ...(controlReceipts.length ? { commandReceipts: controlReceipts } : {}),
          timeline: { itemId: `result-${resolvedTurnId}`, kind: "system", status: "completed", content: { message: event.result, costUsd: event.costUsd, numTurns: event.numTurns } },
        });
        return;
      }
      case "turn_failed": {
        const controlReceipts = this.controlReceiptUpdatesForTurn(resolvedTurnId, "failed");
        this.commit("turn.failed", { ...event, turnId: resolvedTurnId, itemId: `error-${resolvedTurnId}` }, {
          activityState: "idle",
          turnId: resolvedTurnId,
          turnStatus: "failed",
          ...(this.receiptUpdateForTurn(resolvedTurnId, "failed", {
            turnId: resolvedTurnId,
            status: "failed",
            error: event.errors.join("; ") || event.subtype,
            subtype: event.subtype,
            ...(event.usage ? { usage: event.usage } : {}),
          }) ? { commandReceipt: this.receiptUpdateForTurn(resolvedTurnId, "failed", {
            turnId: resolvedTurnId,
            status: "failed",
            error: event.errors.join("; ") || event.subtype,
            subtype: event.subtype,
            ...(event.usage ? { usage: event.usage } : {}),
          }) } : {}),
          ...(controlReceipts.length ? { commandReceipts: controlReceipts } : {}),
          timeline: { itemId: `error-${resolvedTurnId}`, kind: "error", status: "failed", content: { errors: event.errors, subtype: event.subtype } },
        });
        return;
      }
      case "turn_cancelled": {
        const controlReceipts = this.controlReceiptUpdatesForTurn(resolvedTurnId, "cancelled");
        this.commit("turn.cancelled", { ...event, turnId: resolvedTurnId, itemId: `result-${resolvedTurnId}` }, {
          activityState: "idle",
          turnId: resolvedTurnId,
          turnStatus: "cancelled",
          ...(this.receiptUpdateForTurn(resolvedTurnId, "cancelled", { turnId: resolvedTurnId, status: "cancelled", reason: event.reason, ...(event.usage ? { usage: event.usage } : {}) })
            ? { commandReceipt: this.receiptUpdateForTurn(resolvedTurnId, "cancelled", { turnId: resolvedTurnId, status: "cancelled", reason: event.reason, ...(event.usage ? { usage: event.usage } : {}) }) }
            : {}),
          ...(controlReceipts.length ? { commandReceipts: controlReceipts } : {}),
          timeline: { itemId: `result-${resolvedTurnId}`, kind: "system", status: "cancelled", content: { message: "Turn cancelled", reason: event.reason } },
        });
        return;
      }
    }
  }

  private commit(type: string, payload: unknown, options: Parameters<SqliteStore["commitEvent"]>[3] = {}): SessionEvent {
    this.owner.assertActive();
    const context = options.turnId ? this.dispatchContexts.get(options.turnId)
      ?? this.recovery.recovery.target(this.session.id, options.turnId).context : undefined;
    let blocked = false;
    const published: SessionEvent[] = [];
    const event = this.store.db.transaction(() => {
      if (context && options.turnStatus && ["completed", "failed", "cancelled"].includes(options.turnStatus)) blocked = this.recovery.protectTerminal(context);
      const terminal = options.turnId && options.turnStatus && ["completed", "failed", "cancelled", "outcome_unknown"].includes(options.turnStatus);
      const committed = this.store.commitCommand({ sessionId: this.session.id, build: (facts) => {
        const legacyApprovals = terminal && !this.interactionEvents
          ? facts.pendingApprovals.filter((approval) => approval.turnId === options.turnId) : [];
        if (legacyApprovals.length) this.store.supersedePendingApprovals(this.session.id, options.turnId!);
        return { result: undefined,
          events: [
            ...legacyApprovals.map((approval) => ({ type: "approval.superseded", payload: { approvalId: approval.approvalId,
              turnId: approval.turnId, status: "superseded", version: approval.version + 1, reason: "turn_terminal" },
              options: { timeline: { itemId: `approval-${approval.approvalId}`, kind: "approval" as const, status: "superseded",
                content: { ...approval.request, approvalId: approval.approvalId, turnId: approval.turnId, status: "superseded", reason: "turn_terminal" } } } })),
            ...(terminal ? this.interactionEvents?.companionEvents(this.session.id, options.turnId!, type) ?? [] : []),
            { type, payload, options: blocked ? { ...options, activityState: "outcome_unknown" } : options },
          ],
        };
      } })!;
      published.push(...committed.events);
      if (context && (blocked || options.turnStatus === "outcome_unknown")) {
        const session = this.store.getSession(this.session.id)!;
        published.push(this.store.commitEvent(this.session.id, "session.recovery.blocked", { turnId: context.flyxTurnId,
          attemptId: context.attemptId, recoveryRevision: session.recoveryRevision, reason: blocked ? "producer_stop_unverified" : "turn_outcome_unknown" }));
      }
      return committed.events.at(-1)!;
    })();
    for (const committed of published) this.notify(committed);
    if (context && blocked) this.recovery.retained(context);
    return event;
  }

  /** A capture/cleanup failure blocks execution without changing a known business result. */
  markExecutionBlocked(intent: ExecutionIntentRow, reason: string): void {
    if (this.closed || !this.store.db.open) return;
    const context = intent.dispatchContext;
    if (!context || !intent.turnId || context.flyxTurnId !== intent.turnId || context.sessionId !== this.session.id
      || context.hostOwnerId !== this.owner.ownerId || context.hostOwnerGeneration !== this.owner.generation || !this.runtimes.matches(context)) return;
    this.owner.assertActive();
    const publicReason = /^[a-zA-Z0-9_]{1,128}$/.test(reason) ? reason : "execution_cleanup_unverified";
    let event: SessionEvent | undefined;
    let matched = false;
    this.store.db.transaction(() => {
      const target = this.recovery.recovery.target(context.sessionId, context.flyxTurnId, context.attemptId);
      const currentGeneration = (this.store.db.prepare("SELECT COALESCE(MAX(generation),0) AS generation FROM turns WHERE session_id=?")
        .get(context.sessionId) as { generation: number }).generation;
      if (target.turn.generation !== context.runtimeGeneration || currentGeneration !== context.runtimeGeneration || target.context && !sameDispatchContext(target.context, context)
        || target.session.activeTurnId && target.session.activeTurnId !== target.turn.id) return;
      matched = true;
      const latest = this.store.db.prepare("SELECT payload_json FROM session_events WHERE session_id=? AND type='session.recovery.blocked' ORDER BY sequence DESC LIMIT 1")
        .get(this.session.id) as { payload_json: string } | undefined;
      const previous = latest ? JSON.parse(latest.payload_json) as { turnId?: string; attemptId?: string; reason?: string } : undefined;
      if (target.session.recoveryState === "blocked" && previous?.turnId === context.flyxTurnId && previous.attemptId === context.attemptId && previous.reason === publicReason) return;
      this.store.db.prepare("UPDATE sessions SET active_turn_id=?, recovery_state='blocked', activity_state='outcome_unknown', recovery_revision=recovery_revision+1 WHERE id=?")
        .run(context.flyxTurnId, context.sessionId);
      const current = this.store.getSession(context.sessionId)!;
      event = this.store.commitEvent(context.sessionId, "session.recovery.blocked", { turnId: context.flyxTurnId, attemptId: context.attemptId,
        reason: publicReason, recoveryRevision: current.recoveryRevision });
    })();
    if (!matched) return;
    if (event) this.notify(event);
    this.runtimes.retainBinding(context);
    this.recovery.retained(context);
  }

  private releaseRecoveredOwnership(operation: import("@flyx/mvp-protocol").RecoveryOperation, evidenceId: string): void {
    if (operation.gate !== "released" || operation.sessionId !== this.session.id) return;
    try {
      if (operation.attemptId && this.taskPermits.has(operation.attemptId)) {
        const resourceKey = `workspace:${this.checkoutRoot}`, proof = this.recovery.recovery.releaseProof(evidenceId, [resourceKey]);
        if (!proof || !this.recovery.recovery.verifyReleaseProof(proof, { resourceKey, ownerId: this.owner.ownerId,
          ownerGeneration: this.owner.generation, purpose: `workspace:${operation.turnId}` })) throw new Error("RECOVERY_RELEASE_PROOF_INVALID");
      }
      if (this.activeWorkspaceLease) {
        const proof = this.recovery.recovery.releaseProof(evidenceId, [this.activeWorkspaceLease.resourceKey]);
        if (!proof) throw new Error("RECOVERY_RELEASE_PROOF_INVALID");
        this.activeWorkspaceLease.clearRetention(proof, this.recovery.recovery.verifyReleaseProof);
        this.activeWorkspaceLease.release(); this.activeWorkspaceLease = undefined;
      }
      if (this.owner.retainedReason) {
        const proof = this.recovery.recovery.releaseProof(evidenceId, this.owner.resourceKeys);
        if (!proof) throw new Error("RECOVERY_RELEASE_PROOF_INVALID");
        this.owner.clearRetention(proof, this.recovery.recovery.verifyReleaseProof);
      }
      if (operation.attemptId) this.releaseTaskPermitAttempt(operation.attemptId);
    } catch {
      // An unlock failure must remain a durable admission gate as well as a file lock.
      let marker: SessionEvent | undefined;
      this.store.db.transaction(() => {
        const changed = this.store.db.prepare(`UPDATE sessions SET recovery_state='blocked', activity_state='outcome_unknown',
          active_turn_id=?, recovery_revision=recovery_revision+1 WHERE id=? AND active_turn_id IS NULL AND recovery_revision=?`)
          .run(operation.turnId, operation.sessionId, operation.recoveryRevision);
        if (changed.changes) marker = this.store.commitEvent(operation.sessionId, "session.recovery.blocked", { turnId: operation.turnId, reason: "retained_resource_release_unverified",
          recoveryRevision: operation.recoveryRevision + 1 });
      })();
      if (marker) {
        this.notify(marker);
        const original = this.recovery.recovery.target(operation.sessionId, operation.turnId, operation.attemptId).context;
        if (original) this.recovery.retained(original);
      }
      throw new OrchestratorError("RECOVERY_RELEASE_PROOF_INVALID", "Recovered execution remains blocked until retained ownership is verified");
    }
  }

  /**
   * Resolve the owner of a Turn's start command from the durable row.  The
   * resulting receipt update is passed into the terminal event transaction;
   * callers must not update the receipt in a follow-up transaction.
   */
  private receiptUpdateForTurn(
    turnId: string,
    state: "completed" | "failed" | "cancelled" | "outcome_unknown",
    response: unknown,
  ): NonNullable<Parameters<SqliteStore["commitEvent"]>[3]>["commandReceipt"] {
    const turn = this.store.getTurn(turnId);
    if (!turn?.authSubjectId) return undefined;
    return {
      authSubjectId: turn.authSubjectId,
      commandId: turn.commandId,
      requestHash: turn.requestHash,
      state,
      response,
      required: true,
    };
  }

  private controlReceiptUpdatesForTurn(
    turnId: string,
    turnStatus: "completed" | "failed" | "cancelled" | "outcome_unknown",
  ): NonNullable<NonNullable<Parameters<SqliteStore["commitEvent"]>[3]>["commandReceipts"]> {
    return this.store.listAcceptedReceiptsForTurn(turnId).map((receipt) => ({
      authSubjectId: receipt.authSubjectId,
      commandId: receipt.commandId,
      requestHash: receipt.requestHash,
      state: turnStatus === "outcome_unknown" ? "outcome_unknown" : "completed",
      response: turnStatus === "outcome_unknown"
        ? { status: "outcome_unknown", turnId, reason: "turn_outcome_unknown" }
        : { status: "completed", turnId, turnStatus },
      required: true,
    }));
  }

  private notify(event: SessionEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* A disconnected client cannot break the sequencer. */ }
    }
  }

  private mergeText(_turnId: string, itemId: string, delta: string): string {
    const existing = this.store.getTimelineItem(this.session.id, itemId);
    const current = isRecord(existing?.content) && typeof existing.content.text === "string" ? existing.content.text : "";
    return current + delta;
  }

  private enqueueCommand<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.operations.track("control", () => this.commandTail.then(() => {
      if (this.closed) throw new OrchestratorError("HOST_DRAINING", "Host is closed to new commands", true);
      this.owner.assertActive();
      return fn();
    })).catch((error: unknown) => {
      if (error instanceof OrchestratorError) throw error;
      if (error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)) {
        throw new OrchestratorError(error.message, error.message, error.message === "TURN_BUSY" || error.message === "SESSION_REVISION_CONFLICT");
      }
      this.degraded = true;
      throw error;
    });
    this.commandTail = next.then(() => undefined, () => undefined);
    return next;
  }

  private ensureBaseline(): Promise<void> {
    if (this.store.getSessionBaseline(this.session.id)) return Promise.resolve();
    if (!this.baselinePromise) {
      this.baselinePromise = this.git.status().then((status) => {
        if (this.callbacksSealed || !this.store.db.open) throw new OrchestratorError("HOST_DRAINING", "Host callbacks are sealed");
        this.owner.assertActive();
        this.store.setSessionBaseline(this.session.id, { ...(status.head ? { head: status.head } : {}), dirty: status.dirty, files: status.files });
      }).catch((error) => {
        this.baselinePromise = undefined;
        throw error;
      });
    }
    return this.baselinePromise;
  }

  private assertWriteReady(): void {
    const readiness = this.checkWriteReady?.() as unknown;
    if (readiness && typeof (readiness as { then?: unknown }).then === "function") {
      void Promise.resolve(readiness).catch(() => undefined);
      throw new Error("RESTORE_GATE_INVALID");
    }
  }

  private assertWritable(): void {
    this.assertWriteReady();
    this.lifecycle.assertWritable();
    if (this.degraded) throw new OrchestratorError("HOST_DEGRADED", "Host event persistence is degraded; restart the Host before accepting commands", true);
  }


}

const hashRequest = hashCommandRequest;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function outcomeToReceiptState(status: string): "completed" | "failed" | "cancelled" | "outcome_unknown" {
  if (status === "completed") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "outcome_unknown") return "outcome_unknown";
  return "failed";
}

function providerDisplayName(provider: ProviderId): string {
  return provider === "codex" ? "Codex" : "Claude";
}

function sameDispatchContext(expected: DispatchContext, actual: DispatchContext): boolean {
  return expected.hostOwnerId === actual.hostOwnerId
    && expected.hostOwnerGeneration === actual.hostOwnerGeneration
    && expected.sessionId === actual.sessionId
    && expected.flyxTurnId === actual.flyxTurnId
    && expected.runtimeId === actual.runtimeId
    && expected.runtimeGeneration === actual.runtimeGeneration
    && expected.attemptId === actual.attemptId;
}

async function boundedTurnStop<T>(work: Promise<T>, durationMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), durationMs); })]); }
  finally { if (timer) clearTimeout(timer); }
}
