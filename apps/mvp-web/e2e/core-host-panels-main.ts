import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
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
// SIGKILL, reclaiming the stale owner lock first like e2e-main does.
const hostSource = (path: string) => new URL(`../../mvp-host/src/${path}.ts`, import.meta.url).href;
type SessionOrchestrator = { ingestAdapterEvent: (event: unknown) => void };
const [{ createHostApplication }, { parseConnectivityConfig }, { getHostIdentityMirror, loadOrCreateHostIdentity }, { HostOwnerLock }, { openOwned },
  { temporaryRepository, removeFixture }, { fixtureTreeStopBackend, rawWorkspaceGitQuery, trustedFixtureGit },
  { HostActivationLoad, observeLocalWorkspace, providerLocalFacts }, { HostActivationService }, { createActivationOperationStore }, { inspectCatalogStartupReadiness },
  { CatalogStore }, { WorkspaceRegistry }, { DeterministicAdapter }] = await Promise.all([
  import(hostSource("host-application")), import(hostSource("connectivity/config")), import(hostSource("identity/host-identity")), import(hostSource("lifecycle/host-owner")), import(hostSource("storage/open-store")),
  import(hostSource("checkpoint/test-support")), import(hostSource("test-support/managed-git-fixtures")),
  import(hostSource("lifecycle/host-activation-load")), import(hostSource("lifecycle/host-activation-service")), import(hostSource("storage/activation-store")), import(hostSource("session/catalog-startup-readiness")),
  import(hostSource("storage/catalog-store")), import(hostSource("workspace/workspace-registry")), import(hostSource("test-support/deterministic-adapter")),
]);

process.env.FLYX_ALLOW_INSECURE_HTTP = "1";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const keep = process.env.FLYX_CORE_PANELS_KEEP === "1";
const root = realpathSync(process.env.FLYX_CORE_PANELS_ROOT ?? mkdtempSync(join(tmpdir(), "flyx-core-panels-")));
const workspace = keep && process.env.FLYX_CORE_PANELS_WORKSPACE ? process.env.FLYX_CORE_PANELS_WORKSPACE : realpathSync(await temporaryRepository());
const worktreesRoot = join(root, "worktrees"); mkdirSync(worktreesRoot, { recursive: true });
const data = join(root, "data"); mkdirSync(data, { recursive: true });
const executable = join(root, "provider"); if (!keep) { writeFileSync(executable, "#!/bin/sh\nexit 0\n"); chmodSync(executable, 0o700); }
const databasePath = join(data, "host.sqlite"), identityDirectory = join(data, "identity");
const ownerOptions = { databasePath, identityDirectory };
if (keep) {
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
let orchestratorRef: SessionOrchestrator | undefined;
const adapter = new DeterministicAdapter({
  workspace, provider: "codex",
  onEvent: (event: any) => orchestratorRef?.ingestAdapterEvent(event),
  scenarios: [
    { id: "browser-slow", steps: [{ kind: "delay", ms: 6_000 }, { kind: "text", text: "browser slow scenario finished" }], result: "deterministic result: browser slow scenario completed", numTurns: 1 },
    { id: "browser-text", steps: [{ kind: "text", text: "browser text scenario finished" }], result: "deterministic result: browser text scenario completed", numTurns: 1 },
  ],
});
const application = await createHostApplication({ store, owner, identity,
  configuration: { workspaces: [{ workspaceId: "registered-workspace", root: workspace }], providerInstances: [{ providerInstanceId: "configured-provider", provider: "codex", executable, policyCapabilities: ["workspaceWrite", "interrupt"] }] },
  initialLegacySession: { workspaceId: "registered-workspace", providerInstanceId: "configured-provider", title: "Initial session" },
  execution: { observation,
    git: { stopBackend: fixtureTreeStopBackend(), allowFixtureStopBackend: true, gitExecutable: trustedFixtureGit(), pythonExecutable: "/usr/bin/python3" },
    facts: { supervision: () => ({ contractId: "fixture-verified-tree-stop/v1" }) },
    worktreesRoot,
    runtimeOptions: () => ({ adapter, canReleaseWorkspace: () => true, executionSetup: (host: SessionOrchestrator) => { orchestratorRef = host; } }) },
  server: { pairingConfirmation: () => true, port: 0, webRoot: resolve(repo, "apps/mvp-web/dist"), connectivity: parseConnectivityConfig({ FLYX_CONNECTIVITY_MODE: "local", FLYX_RELAY_ENABLED: "0", FLYX_ALLOW_INSECURE_HTTP: "1", PORT: "4173" }) },
});
// Local verification + activation through the real activation service, exactly
// like the production activation CLI would, before the server starts. A kept
// database already carries the activated workspace/provider rows.
if (!keep) {
  const operations = createActivationOperationStore({ db: store.db, workspace: (id: string) => application.catalog.catalog.workspace(id), provider: (id: string) => application.catalog.catalog.provider(id) }, { guard: () => owner.assertActive() });
  const load = new HostActivationLoad(operations, observation);
  const management = new HostActivationService({ facts: { db: store.db, owner, catalog: application.catalog.catalog, readiness: () => inspectCatalogStartupReadiness(application.catalog) }, operations, load, observation, actorId: "fixture-maintenance",
    executorFactory: async () => ({ readOnlyGit: rawWorkspaceGitQuery(), prepare: async () => ({ ready: true }), closeAndWait: async () => ({ producerStopped: true, clean: true }) }) });
  const evidence = await management.verify({ workspaceId: "registered-workspace", providerInstanceId: "configured-provider", commandId: "fixture-verify" });
  management.activate({ evidenceId: evidence.evidenceId, commandId: "fixture-activate" });
  await management.close();
}
let stopping = false;
async function stop(code = 0) {
  if (stopping) return; stopping = true;
  try { await application.stop(); if (!keep) { rmSync(root, { recursive: true, force: true }); await removeFixture(workspace); } process.exit(code); }
  catch { console.error("CORE_PANELS_SHUTDOWN_UNVERIFIED"); process.exit(1); }
}
process.once("SIGTERM", () => void stop()); process.once("SIGINT", () => void stop());
try {
  const address = await application.start();
  console.log(`FLYX_CORE_PANELS_READY ${JSON.stringify({ address, token: application.server.auth.pairingUrlToken, root, workspace })}`);
} catch (cause) { console.error(cause); await stop(1); }
process.on("message", (value: unknown) => {
  if (!value || typeof value !== "object" || !("id" in value) || !("action" in value)) return;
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
  process.send?.({ id: (value as { id: number }).id, sessions: sessions.length, nativeSessions: native.count, processes: processes.count, loadedRuntimes: sessions.filter((session) => application.catalog.registry.loaded(session.id)).length, writeReceipts, previewPlans, diffs, captures, turns });
});
