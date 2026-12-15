import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Turn-capable variant of e2e/core-host-execution-main.ts: the same real
// production createHostApplication with the trusted local execution port and
// real activation, but a DeterministicAdapter that completes Turns through the
// durable pipeline so the browser can drive the Recovery/Diff/Revert panels
// against real checkpoints. No paid Provider is ever contacted.
//
// Restart support (recovery scenarios): FLYX_CORE_PANELS_ROOT selects the
// scratch root and FLYX_CORE_PANELS_KEEP=1 reuses its database across a
// SIGKILL. Settled Autoloop scenarios opt in to the real owner-reclaim
// command. Unresolved fixture scenarios keep their test-specific restart.
const hostSource = (path: string) => new URL(`../../mvp-host/src/${path}.ts`, import.meta.url).href;
type SessionOrchestrator = { ingestAdapterEvent: (event: unknown) => void };
type SteerCall = { sessionId: string; turnId: string; prompt: string };
const [{ createHostApplication }, { parseConnectivityConfig }, { getHostIdentityMirror, loadOrCreateHostIdentity }, { HostOwnerLock }, { openOwned },
  { temporaryRepository, removeFixture }, { fixtureTreeStopBackend, rawWorkspaceGitQuery, trustedFixtureGit },
  { HostActivationLoad, observeLocalWorkspace, providerLocalFacts }, { HostActivationService }, { createActivationOperationStore }, { inspectCatalogStartupReadiness },
  { CatalogStore }, { WorkspaceRegistry }, { DeterministicAdapter }, { macosManagedGitOptions }, { readRouterConfig },
  { fenceAdapterEvent }, { sameDispatchContext }] = await Promise.all([
  import(hostSource("host-application")), import(hostSource("connectivity/config")), import(hostSource("identity/host-identity")), import(hostSource("lifecycle/host-owner")), import(hostSource("storage/open-store")),
  import(hostSource("checkpoint/test-support")), import(hostSource("test-support/managed-git-fixtures")),
  import(hostSource("lifecycle/host-activation-load")), import(hostSource("lifecycle/host-activation-service")), import(hostSource("storage/activation-store")), import(hostSource("session/catalog-startup-readiness")),
  import(hostSource("storage/catalog-store")), import(hostSource("workspace/workspace-registry")), import(hostSource("test-support/deterministic-adapter")), import(hostSource("lifecycle/macos-managed-execution")),
  import(hostSource("automation/config")), import(hostSource("provider/types")), import(hostSource("provider/runtime-registry")),
]);

process.env.FLYX_ALLOW_INSECURE_HTTP = "1";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const keep = process.env.FLYX_CORE_PANELS_KEEP === "1";
const preserveAfterStop = process.env.FLYX_CORE_PANELS_PRESERVE_AFTER_STOP === "1";
const recordDispatches = process.env.FLYX_CORE_PANELS_RECORD_DISPATCHES === "1";
const router = readRouterConfig(process.env.FLYX_CORE_PANELS_ROUTER_CONFIG);
const activateWorkspace = process.env.FLYX_CORE_PANELS_ACTIVATE_WORKSPACE;
const enableFixtureSteer = process.env.FLYX_CORE_PANELS_FIXTURE_STEER === "1";
const steerPolicy = enableFixtureSteer ? ["steerTurn"] : [];
const steerCalls: SteerCall[] = [];
const git = process.env.FLYX_CORE_PANELS_REAL_GIT === "1" ? { ...macosManagedGitOptions(), gitExecutable: "/usr/bin/git", pythonExecutable: "/usr/bin/python3" }
  : { stopBackend: fixtureTreeStopBackend(), allowFixtureStopBackend: true, gitExecutable: trustedFixtureGit(), pythonExecutable: "/usr/bin/python3" };
const root = realpathSync(process.env.FLYX_CORE_PANELS_ROOT ?? mkdtempSync(join(tmpdir(), "flyx-core-panels-")));
const workspace = keep && process.env.FLYX_CORE_PANELS_WORKSPACE ? process.env.FLYX_CORE_PANELS_WORKSPACE : realpathSync(await temporaryRepository());
const worktreesRoot = join(root, "worktrees"); mkdirSync(worktreesRoot, { recursive: true });
const data = join(root, "data"); mkdirSync(data, { recursive: true });
const executable = join(root, "provider"); if (!keep) { writeFileSync(executable, "#!/bin/sh\nexit 0\n"); chmodSync(executable, 0o700); }
const databasePath = join(data, "host.sqlite"), identityDirectory = join(data, "identity");
const ownerOptions = { databasePath, identityDirectory };
if (keep && process.env.FLYX_CORE_PANELS_RECLAIM_SETTLED_OWNER === "1") {
  const { runOfflineOwnerReclaim } = await import(hostSource("connectivity/recovery-cli"));
  runOfflineOwnerReclaim(ownerOptions);
} else if (keep) {
  // SIGKILL recovery may proceed only after the original process birth is proved exited.
  const maintenance = HostOwnerLock.acquire({ ...ownerOptions, mode: "maintenance", reclaimStale: true });
  maintenance.release();
}
const owner = HostOwnerLock.acquire(ownerOptions);
const store = openOwned({ databasePath: owner.databasePath, owner });
const identity = await loadOrCreateHostIdentity({ directory: identityDirectory }); store.setHostIdentityMirror(getHostIdentityMirror(identity));
// The SQL bootstrap registers only metadata (empty checkout roots), which the
// activation verify step cannot bind. Register the real checkout identity
// through the production registry first, keeping the unverified state so the
// bootstrap still creates the initial legacy Session.
const catalogStore = new CatalogStore(store);
if (!keep) {
  const registered = await new WorkspaceRegistry(catalogStore, { owner, readOnlyGit: rawWorkspaceGitQuery() }).registerLocal({ workspaceId: "registered-workspace", root: workspace });
  catalogStore.putWorkspace({ ...registered, state: "needs_verification" });
}
const observation = {
  workspace: (record: any) => observeLocalWorkspace(record, [dirname(databasePath)]),
  provider: (record: any) => {
    const local = providerLocalFacts(record);
    if (!local) return { ready: false, reasonCodes: ["PROVIDER_EXECUTABLE_UNAVAILABLE"] };
    return { ready: true, value: { ...local, providerInstanceId: record.providerInstanceId, provider: record.provider, runtimeVersion: "fixture-browser-runtime", runtimeArtifactDigest: "a".repeat(64), capabilities: record.policyCapabilities } };
  },
};
// The deterministic adapter feeds the same durable ingestion pipeline as the
// production adapters; wiring happens per runtime through executionSetup.
const dispatches = join(root, "router-provider-dispatches.txt");
const application = await createHostApplication({ store, owner, identity,
  ...(router ? { router } : {}),
  configuration: { workspaces: [{ workspaceId: "registered-workspace", root: workspace }], providerInstances: [{ providerInstanceId: "configured-provider", provider: "codex", executable, policyCapabilities: ["workspaceWrite", "interrupt", "interactiveApprovals", ...steerPolicy] }] },
  initialLegacySession: { workspaceId: "registered-workspace", providerInstanceId: "configured-provider", title: "Initial session" },
  execution: { observation,
    git,
    facts: { supervision: () => ({ contractId: git.stopBackend.contractId }) },
    worktreesRoot,
    runtimeOptions: (context: { workspace: { canonicalRoot: string } }) => {
      let orchestrator: SessionOrchestrator | undefined;
      let steerContext: unknown;
      const adapter = new DeterministicAdapter({
        workspace: context.workspace.canonicalRoot, provider: "codex",
        onEvent: (event: { kind: string; request?: { approvalId: string }; dispatchContext?: { flyxTurnId: string }; providerSessionId?: string }) => {
          if (event.kind === "approval_requested" && event.request) {
            orchestrator?.ingestAdapterEvent({ ...event, request: { ...event.request, dispatchContext: {
              nativeRequestId: `fixture:${event.request.approvalId}`, nativeMethod: "item/commandExecution/requestApproval",
            } } });
          } else orchestrator?.ingestAdapterEvent(event);
          if (enableFixtureSteer && event.kind === "session_init" && event.dispatchContext) {
            steerContext = event.dispatchContext;
            orchestrator?.ingestAdapterEvent(fenceAdapterEvent(steerContext, {
              kind: "native_binding", nativeSessionId: event.providerSessionId,
              nativeTurnId: `fixture-native-${event.dispatchContext.flyxTurnId}`,
            }));
          } else if (enableFixtureSteer && ["turn_completed", "turn_failed", "turn_cancelled"].includes(event.kind)) {
            steerContext = undefined;
          }
        },
        scenarios: [
          { id: "browser-slow", steps: [{ kind: "delay", ms: 6_000 }, { kind: "text", text: "browser slow scenario finished" }], result: "deterministic result: browser slow scenario completed", numTurns: 1 },
          { id: "browser-text", steps: [{ kind: "text", text: "browser text scenario finished" }], result: "deterministic result: browser text scenario completed", numTurns: 1 },
          ...(enableFixtureSteer ? [{ id: "browser-steer", steps: [
            { kind: "delay", ms: 16_000 },
            { kind: "text", text: "browser steer original finished" },
          ], result: "browser steer original completed" }] : []),
          ...(router ? [{ id: "text", steps: [
            { kind: "tool", toolName: "Bash", input: { command: "git status --short" }, approval: true },
            { kind: "text", text: "Router fixture development completed" },
          ], result: "Router fixture development completed" }] : []),
        ],
      });
      if (enableFixtureSteer) {
        adapter.steerTurn = async (target: { sessionId: string; flyxTurnId: string }, prompt: string) => {
          if (!sameDispatchContext(steerContext, target)) {
            return { status: "not_dispatched", evidence: { kind: "not-dispatched" }, error: "TURN_STEER_TARGET_CHANGED" };
          }
          steerCalls.push({ sessionId: target.sessionId, turnId: target.flyxTurnId, prompt });
          if (prompt === "fixture:uncertain-steer") {
            return { status: "outcome_unknown", evidence: { kind: "unknown", reason: "FIXTURE_STEER_ACK_LOST" } };
          }
          const nativeAckId = `fixture-steer-${target.flyxTurnId}-${steerCalls.length}`;
          orchestrator?.ingestAdapterEvent(fenceAdapterEvent(target, {
            kind: "assistant_message", itemId: nativeAckId, text: `fixture steer consumed: ${prompt}`,
          }));
          return { status: "delivered", evidence: { kind: "native-ack", sourceId: nativeAckId } };
        };
      }
      if (router || recordDispatches) {
        const runTurn = adapter.runTurn.bind(adapter);
        adapter.runTurn = (...args: [string, ...unknown[]]) => {
          appendFileSync(dispatches, args[0] + "\n");
          return runTurn(...args);
        };
      }
      return { adapter, canReleaseWorkspace: () => true, executionSetup: (host: SessionOrchestrator) => { orchestrator = host; } };
    } },
  server: { pairingConfirmation: () => true, port: Number(process.env.FLYX_CORE_PANELS_PORT ?? 0), webRoot: resolve(repo, "apps/mvp-web/dist"), connectivity: parseConnectivityConfig({ FLYX_CONNECTIVITY_MODE: "local", FLYX_RELAY_ENABLED: "0", FLYX_ALLOW_INSECURE_HTTP: "1", PORT: "4173" }) },
});
if (process.env.FLYX_CORE_PANELS_HOLD_WORKTREE === "1") {
  // Crash window: lose the scheduler wake after the real acceptance commit
  // but before the original intent is ever claimed. The restarted process
  // uses the unmodified scheduler and the original database.
  if (!application.worktrees) throw new Error("PANELS_WORKTREES_UNAVAILABLE");
  application.worktrees.dispatchAccepted = async () => ({ status: "settled", resultCode: "TEST_SCHEDULER_WAKE_DROPPED" });
}
// Local verification + activation through the real activation service, exactly
// like the production activation CLI would, before the server starts. A kept
// database already carries the activated workspace/provider rows.
if (!keep || activateWorkspace) {
  const workspaceId = activateWorkspace ?? "registered-workspace";
  const operations = createActivationOperationStore({ db: store.db, workspace: (id: string) => application.catalog.catalog.workspace(id), provider: (id: string) => application.catalog.catalog.provider(id) }, { guard: () => owner.assertActive() });
  const load = new HostActivationLoad(operations, observation);
  const management = new HostActivationService({ facts: { db: store.db, owner, catalog: application.catalog.catalog, readiness: () => inspectCatalogStartupReadiness(application.catalog) }, operations, load, observation, actorId: "fixture-maintenance",
    executorFactory: async () => ({ readOnlyGit: rawWorkspaceGitQuery(), prepare: async () => ({ ready: true }), closeAndWait: async () => ({ producerStopped: true, clean: true }) }) });
  const evidence = await management.verify({ workspaceId, providerInstanceId: "configured-provider", commandId: `fixture-verify-${workspaceId}` });
  management.activate({ evidenceId: evidence.evidenceId, commandId: `fixture-activate-${workspaceId}` });
  await management.close();
}
const directoryRows = Number(process.env.FLYX_CORE_PANELS_DIRECTORY_ROWS ?? 0);
for (let index = 0; index < directoryRows; index++) {
  application.catalog.registry.createNew({ authSubjectId: "fixture-directory", commandId: `directory-${index}` },
    { workspaceId: "registered-workspace", providerInstanceId: "configured-provider", title: `Directory sample ${index + 1}` });
}
let stopping = false;
async function stop(code = 0) {
  if (stopping) return; stopping = true;
  try { await application.stop(); if (!keep && !preserveAfterStop) { rmSync(root, { recursive: true, force: true }); await removeFixture(workspace); } process.exit(code); }
  catch { console.error("CORE_PANELS_SHUTDOWN_UNVERIFIED"); process.exit(1); }
}
process.once("SIGTERM", () => void stop()); process.once("SIGINT", () => void stop());
try {
  const address = await application.start();
  console.log(`FLYX_CORE_PANELS_READY ${JSON.stringify({ address, token: application.server.auth.pairingUrlToken, root, workspace })}`);
} catch (cause) { console.error(cause); await stop(1); }
process.on("message", (value: unknown) => {
  if (!value || typeof value !== "object" || !("id" in value) || !("action" in value)) return;
  if (value.action === "pairing") {
    process.send?.({ id: value.id, token: application.server.auth.activeQrPairingToken() });
    return;
  }
  if (value.action === "mutate") {
    // A workspace edit between a Turn's before/after checkpoints, standing in
    // for the Provider's file writes without contacting any real Provider.
    appendFileSync(join(workspace, "tracked.txt"), `driver mutation ${Date.now()}\n`);
    process.send?.({ id: (value as { id: number }).id, mutated: true }); return;
  }
  if (value.action !== "stats") return;
  const sessions = store.db.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
  const native = store.db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE provider_session_id IS NOT NULL").get() as { count: number };
  const processes = store.db.prepare("SELECT COUNT(*) AS count FROM managed_processes").get() as { count: number };
  const writeReceipts = store.db.prepare("SELECT method, COUNT(*) AS count FROM command_receipts WHERE method LIKE 'checkpoint.%' OR method LIKE 'worktree.%' OR method LIKE 'session.recovery.%' GROUP BY method ORDER BY method").all() as Array<{ method: string; count: number }>;
  const previewPlans = (store.db.prepare("SELECT COUNT(*) AS count FROM checkpoint_preview_plans").get() as { count: number }).count;
  const diffs = (store.db.prepare("SELECT COUNT(*) AS count FROM checkpoint_diffs").get() as { count: number }).count;
  const captures = (store.db.prepare("SELECT COUNT(*) AS count FROM checkpoint_captures").get() as { count: number }).count;
  const turns = (store.db.prepare("SELECT COUNT(*) AS count FROM turns").get() as { count: number }).count;
  const worktrees = (store.db.prepare(`SELECT o.operation_id AS operationId, o.actor_id AS actorId, o.command_id AS commandId, o.state, o.stage,
    o.error_code AS errorCode, i.state AS intentState, w.worktree_id AS worktreeId, w.workspace_id AS workspaceId,
    w.record_json AS record, EXISTS(SELECT 1 FROM workspaces x WHERE x.id=w.workspace_id) AS published,
    (SELECT COUNT(*) FROM worktree_steps s WHERE s.operation_id=o.operation_id) AS steps
    FROM worktree_operations o JOIN managed_worktrees w ON w.worktree_id=o.worktree_id
    JOIN execution_intents i ON i.auth_subject_id=o.actor_id AND i.command_id=o.command_id ORDER BY o.created_at`)
    .all() as Array<{ record: string; operationId: string; state: string; stage: string; errorCode: string | null; intentState: string; published: number; steps: number }>)
    .map(({ record, ...row }) => {
      const checkout = (JSON.parse(record) as { path: string }).path;
      return { ...row, checkout, checkoutExists: existsSync(checkout) };
    });
  const handoff = application.automation?.handoffs.get(1, 1);
  const turn = handoff?.turns[0];
  const originalTurn = turn?.turnId ? store.getTurn(turn.turnId) : undefined;
  const automationSessionResidency = handoff?.sessionId ? catalogStore.session(handoff.sessionId)?.residency : undefined;
  const automationRecovery = process.env.FLYX_CORE_PANELS_REAL_GIT === "1" && originalTurn?.attemptId ? {
    afterCheckpoint: application.checkpoints.checkpoints.store.findAttempt(originalTurn.sessionId, originalTurn.id, originalTurn.attemptId, "after")?.status,
    ownerReclaim: inspectCatalogStartupReadiness(application.catalog, { includeCurrentOwner: true }),
  } : undefined;
  const providerDispatches = existsSync(dispatches) ? readFileSync(dispatches, "utf8").trim().split("\n") : [];
  const turnBoundaries = recordDispatches ? (store.db.prepare(`SELECT id, session_id, attempt_id, status FROM turns ORDER BY rowid`).all() as
    Array<{ id: string; session_id: string; attempt_id: string | null; status: string }>).map((row) => {
    const before = row.attempt_id ? application.checkpoints.checkpoints.store.findAttempt(row.session_id, row.id, row.attempt_id, "before") : undefined;
    const after = row.attempt_id ? application.checkpoints.checkpoints.store.findAttempt(row.session_id, row.id, row.attempt_id, "after") : undefined;
    return { turnId: row.id, sessionId: row.session_id, status: row.status, beforeCheckpoint: before?.status ?? "missing", beforeCheckpointError: before?.errorCode,
      afterCheckpoint: after?.status ?? "missing",
      afterCheckpointError: after?.errorCode, checkoutHeld: application.catalog.registry.loaded(row.session_id)?.workspaceLease?.operationId === row.id,
      recoveryState: store.getSession(row.session_id)?.recoveryState };
  }) : undefined;
  const automation = handoff && {
    sessionId: handoff.sessionId, workspaceId: handoff.binding?.workspaceId, commandId: turn?.commandId, turnId: turn?.turnId,
    turnStatus: originalTurn?.status,
    receipt: turn ? store.getCommandReceipt(application.automation.worker.actorId, turn.commandId)?.state : undefined,
    result: handoff.result, deliveredAt: handoff.deliveredAt,
    dispatches: providerDispatches,
  };
  const steer = enableFixtureSteer ? {
    calls: steerCalls,
    receipts: store.db.prepare("SELECT command_id AS commandId, target_session_id AS sessionId, state FROM command_receipts WHERE method = 'session.steerTurn' ORDER BY created_at").all(),
  } : undefined;
  process.send?.({ id: (value as { id: number }).id, sessions: sessions.length, nativeSessions: native.count, processes: processes.count, loadedRuntimes: sessions.filter((session) => application.catalog.registry.loaded(session.id)).length, writeReceipts, previewPlans, diffs, captures, turns, worktrees, automation, automationSessionResidency, automationRecovery, steer,
    ...(recordDispatches ? { providerDispatches, turnBoundaries } : {}) });
});
