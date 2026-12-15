import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTOMATION_CAPABILITY, SESSION_CATALOG_CAPABILITY, AutomationStateSchema, AutomationDiagnosticsSchema, AutomationTraceSchema } from "@flyx/mvp-protocol";
import { createHostApplication } from "../host-application.js";
import { parseConnectivityConfig } from "../connectivity/config.js";
import { getHostIdentityMirror, loadOrCreateHostIdentity } from "../identity/host-identity.js";
import { HostOwnerLock } from "../lifecycle/host-owner.js";
import { HostActivationLoad, observeLocalWorkspace, providerLocalFacts, type ActivationLoadFacts } from "../lifecycle/host-activation-load.js";
import { HostActivationService } from "../lifecycle/host-activation-service.js";
import { createActivationOperationStore } from "../storage/activation-store.js";
import { openOwned } from "../storage/open-store.js";
import { inspectCatalogStartupReadiness } from "../session/catalog-startup-readiness.js";
import { SessionOrchestrator } from "../session/orchestrator.js";
import { temporaryRepository, removeFixture } from "../checkpoint/test-support.js";
import { WorkspaceRegistry } from "../workspace/workspace-registry.js";
import { WorkspaceLease } from "../workspace/workspace-lease.js";
import { fixtureTreeStopBackend, rawWorkspaceGitQuery, trustedFixtureGit } from "../test-support/managed-git-fixtures.js";
import { fenceAdapterEvent, type ProviderAdapter, type ProviderOutcome } from "../provider/types.js";
import type { RpcContext } from "../api/rpc-dispatcher.js";
import { RouterWorker } from "./worker.js";
import { RouterClient } from "./router-client.js";
import type { Job } from "./autoloop/job.js";
import type { Result } from "./autoloop/validate.js";
import { RouterHandoffs, stableId } from "./handoffs.js";
import { FrameBudget } from "../content/frame-budget.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); }, 30_000);
const pause = () => new Promise<void>((done) => setTimeout(done, 10));
class TestRouter {
  server!: Server; url = ""; queue: Job[] = []; claims = new Map<string, Job>(); results: Array<{ run: number; body: Result }> = [];
  heartbeats: Array<{ capacity: boolean; running: string }> = []; cancelled = new Set<number>(); paused = false; offline = false;
  loseResult = false; loseControl = false; controlCalls = 0; startedCalls = 0;
  startedLinks: unknown[] = [];
  provider = "codex";
  upstreamUrl: string | undefined;
  async start() {
    this.server = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://fixture"); let content = ""; for await (const chunk of request) content += chunk;
      const body = content ? JSON.parse(content) as Record<string, unknown> : {};
      const send = (value: unknown, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (this.offline) return send({}, 503);
      if (url.pathname.endsWith("/started")) this.startedLinks.push(body.link);
      if (this.upstreamUrl) {
        const upstream = await fetch(this.upstreamUrl + url.pathname + url.search, { method: request.method!,
          headers: { authorization: request.headers.authorization ?? "", "content-type": "application/json" },
          ...(content ? { body: content } : {}) });
        const value = await upstream.json();
        if (upstream.ok && url.pathname.endsWith("/result") && this.loseResult) { this.loseResult = false; response.destroy(); return; }
        return send(value, upstream.status);
      }
      if (url.pathname === "/v1/work") {
        if (request.headers.authorization !== "Bearer fixture-worker") return send({}, 401);
        const capacity = url.searchParams.get("capacity") === "1", claim = url.searchParams.get("claim")!;
        this.heartbeats.push({ capacity, running: url.searchParams.get("running")! });
        let job = capacity ? this.claims.get(claim) ?? (this.paused ? undefined : this.queue.shift()) : undefined;
        if (job) this.claims.set(claim, job);
        return send({ job: job ?? null, cancel: [...this.cancelled] });
      }
      if (url.pathname.endsWith("/started")) { this.startedCalls++; return send({ ok: true }); }
      if (url.pathname.endsWith("/result")) {
        this.results.push({ run: Number(url.pathname.split("/")[3]), body: body as Result });
        if (this.loseResult) { this.loseResult = false; response.destroy(); return; }
        return send({ rejected: [] });
      }
      if (request.headers.authorization !== "Bearer fixture-owner") return send({}, 401);
      if (url.pathname === "/v1/state") return send({ agents: [{ id: "dev", use: this.provider }], lines: [{ name: "develop", agent: "dev", paused: this.paused ? { reason: "test" } : null, next: null }, { name: "develop-two", agent: "dev", paused: null, next: null }, { name: "other-project", paused: null }],
        runs: [...this.claims.values()].map((job) => ({ id: job.run, rule: job.rule.name, attempts: job.attempt - 1, state: this.results.some((r) => r.run === job.run) ? "done" : "claimed", summary: "", error: "", stopping: this.cancelled.has(job.run), usage: null })),
        cards: [{ id: 1, rule: "develop", title: "Question", text: "Proceed?", options: ["Yes", "No"], state: "open" }, { id: 2, rule: "other-project", title: "Private", text: "Private", options: ["Yes", "No"], state: "open" }], timers: [], nextBefore: null,
        ownerKey: "must-not-be-projected" });
      this.controlCalls++;
      if (url.pathname.endsWith("/pause")) this.paused = true;
      if (url.pathname.endsWith("/resume")) this.paused = false;
      if (url.pathname.endsWith("/cancel")) this.cancelled.add(Number(url.pathname.split("/")[3]));
      if (this.loseControl) { this.loseControl = false; response.destroy(); return; }
      return send({ ok: true });
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    cleanup.push(async () => { this.server.closeAllConnections(); await new Promise<void>((done) => this.server.close(() => done())); });
    return this;
  }
}
async function fixture(options: { hold?: boolean; messages?: string[]; unknown?: boolean; web?: boolean; provider?: "claude" | "codex"; effort?: "high"; publicWebUrl?: string; reportedUsage?: boolean; capacity?: number; secondWorkspace?: boolean } = {}) {
  const provider = options.provider ?? "codex";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "flyx-router-"))), workspace = realpathSync(await temporaryRepository());
  const secondWorkspace = options.secondWorkspace ? realpathSync(await temporaryRepository()) : undefined;
  cleanup.push(async () => { await removeFixture(workspace); rmSync(root, { recursive: true, force: true }); });
  if (secondWorkspace) cleanup.push(() => removeFixture(secondWorkspace));
  const workspaces = [{ workspaceId: "workspace", root: workspace }, ...(secondWorkspace ? [{ workspaceId: "workspace-two", root: secondWorkspace }] : [])];
  const hub = await new TestRouter().start(); hub.provider = provider; mkdirSync(join(root, "data"));
  const executable = join(root, "provider"); writeFileSync(executable, "#!/bin/sh\nexit 0\n"); chmodSync(executable, 0o700);
  const workerKeyFile = join(root, "worker.key"), ownerKeyFile = join(root, "owner.key");
  writeFileSync(workerKeyFile, "fixture-worker", { mode: 0o600 }); writeFileSync(ownerKeyFile, "fixture-owner", { mode: 0o600 });
  const databasePath = join(root, "data", "host.sqlite"), identityDirectory = join(root, "data", "identity");
  let owner = HostOwnerLock.acquire({ databasePath, identityDirectory }), store = openOwned({ databasePath, owner });
  const identity = await loadOrCreateHostIdentity({ directory: identityDirectory }); store.setHostIdentityMirror(getHostIdentityMirror(identity));
  const observation: ActivationLoadFacts = { workspace: (record) => observeLocalWorkspace(record, [dirname(databasePath)]), provider: (record) => {
    const local = providerLocalFacts(record); if (!local) return { ready: false, reasonCodes: ["PROVIDER_EXECUTABLE_UNAVAILABLE"] };
    return { ready: true, value: { ...local, providerInstanceId: record.providerInstanceId, provider: record.provider, runtimeVersion: "router-fixture", runtimeArtifactDigest: "a".repeat(64), capabilities: record.policyCapabilities } };
  } };
  const calls: string[] = []; let cancelled = false, release!: () => void;
  const held = new Promise<void>((yes) => { release = yes; });
  let application!: Awaited<ReturnType<typeof createHostApplication>>;
  const adapter: ProviderAdapter = { provider, workspace,
    status: async () => { throw new Error("Paid Provider forbidden"); }, preflight: async () => { throw new Error("Paid Provider forbidden"); }, runTurn: async () => { throw new Error("Use original dispatch context"); },
    beginTurn: (context, prompt) => {
      calls.push(prompt); const index = calls.length - 1;
      return { outcome: (async (): Promise<ProviderOutcome> => {
        if (options.hold) await held;
        if (options.unknown) return { status: "outcome_unknown", error: "fixture unknown", evidence: { kind: "unknown", reason: "fixture" } };
        if (cancelled) return { status: "cancelled", providerSessionId: "native-fixture", evidence: { kind: "native-terminal", sourceId: "cancel-fixture" } };
        const selected = application.catalog.registry.resolve(context.sessionId).workspace.worktreeRoot;
        writeFileSync(join(selected, "automation-result.txt"), String(calls.length));
        const runtime = application.catalog.registry.loaded(context.sessionId) as SessionOrchestrator;
        const text = options.messages?.[index] ?? "已完成本轮开发与检查。";
        runtime.ingestAdapterEvent(fenceAdapterEvent(context, { kind: "assistant_message", itemId: `message-${context.flyxTurnId}`, text }));
        runtime.ingestAdapterEvent(fenceAdapterEvent(context, { kind: "turn_completed", result: text, costUsd: 0.01, numTurns: 1, ...(options.reportedUsage ? { usage: { input: 10 * (index + 1), output: 5, cached: 2 } } : {}), terminalEvidence: { kind: "native-terminal", sourceId: "result-fixture" } }));
        return { status: "completed", providerSessionId: "native-fixture", evidence: { kind: "native-terminal", sourceId: "result-fixture" } };
      })() };
    },
    interrupt: async () => { cancelled = true; release(); return "accepted"; }, respondApproval: () => true,
  };
  const config = { id: "fixture", url: hub.url, workerKeyFile, ownerKeyFile, ...(options.publicWebUrl ? { publicWebUrl: options.publicWebUrl } : {}), ...(options.capacity ? { capacity: options.capacity } : {}), ownerDeviceIds: ["actor"], bindings: [{ rule: "develop", agent: "dev", workspaceId: "workspace", providerInstanceId: "provider" }, ...(secondWorkspace ? [{ rule: "develop-two", agent: "dev", workspaceId: "workspace-two", providerInstanceId: "provider" }] : [])] };
  const boot = () => createHostApplication({ store, owner, identity, router: config,
    configuration: { workspaces, providerInstances: [{ providerInstanceId: "provider", provider, executable, ...(options.effort ? { config: { effort: options.effort } } : {}), policyCapabilities: ["workspaceWrite", "interrupt"] }] },
    initialLegacySession: { workspaceId: "workspace", providerInstanceId: "provider" },
    execution: { observation, git: { stopBackend: fixtureTreeStopBackend(), allowFixtureStopBackend: true, gitExecutable: trustedFixtureGit(), pythonExecutable: "/usr/bin/python3" }, runtimeOptions: (context) => ({ adapter: { ...adapter, workspace: context.workspace.canonicalRoot }, canReleaseWorkspace: () => true }) },
    server: { pairingConfirmation: () => true, port: 0, webRoot: options.web ? fileURLToPath(new URL("../../../mvp-web/dist", import.meta.url)) : join(root, "no-web"), connectivity: parseConnectivityConfig({ FLYX_CONNECTIVITY_MODE: "local", FLYX_RELAY_ENABLED: "0", FLYX_ALLOW_INSECURE_HTTP: "1" }) },
  });
  application = await boot();
  cleanup.push(async () => { release(); if (options.unknown) await application.lifecycle.closeAndWait(1500); await application.stop().catch(() => {}); });
  const operations = createActivationOperationStore({ db: store.db, workspace: (id) => application.catalog.catalog.workspace(id), provider: (id) => application.catalog.catalog.provider(id) }, { guard: () => owner.assertActive() });
  for (const item of workspaces) await new WorkspaceRegistry(application.catalog.catalog, { owner, readOnlyGit: rawWorkspaceGitQuery() }).registerLocal({ ...item, capabilities: ["streamingText", "workspaceWrite", "interrupt"] });
  const load = new HostActivationLoad(operations, observation);
  const management = new HostActivationService({ facts: { db: store.db, owner, catalog: application.catalog.catalog, readiness: () => inspectCatalogStartupReadiness(application.catalog) }, operations, load, observation, actorId: "fixture-maintenance",
    executorFactory: async () => ({ readOnlyGit: rawWorkspaceGitQuery(), prepare: async () => ({ ready: true }), closeAndWait: async () => ({ producerStopped: true, clean: true }) }) });
  for (const item of workspaces) {
    const evidence = await management.verify({ workspaceId: item.workspaceId, providerInstanceId: "provider", commandId: `fixture-verify-${item.workspaceId}` }); management.activate({ evidenceId: evidence.evidenceId, commandId: `fixture-activate-${item.workspaceId}` });
  }
  await management.close();
  for (const id of ["actor", "other"]) store.createDevice({ id, hostId: identity.hostId, platform: "test", credentialKind: "browser-session", credentialRevision: 0, scopes: ["session:read", "session:write", "approval:write", ...(options.web ? ["host:read", "access:self", "access:admin"] : [])], createdAt: new Date().toISOString() });
  const address = await application.start();
  const auto = application.automation!;
  const context = (id = "actor"): RpcContext => {
    const lease = application.devices.openLease(id, { protocolVersion: 2, generation: 1, kind: "fixture", capabilities: [AUTOMATION_CAPABILITY, SESSION_CATALOG_CAPABILITY], close: () => {} });
    return { subjectId: id, protocolVersion: 2, leaseId: lease.leaseId, transportGeneration: 1, capabilities: new Set([AUTOMATION_CAPABILITY, SESSION_CATALOG_CAPABILITY]), assertAuthorized: () => {}, assertSessionScope: (sessionId, scope) => application.catalog.assertActorSession(id, sessionId, scope), subscribe: async () => ({}), access: async () => ({}) };
  };
  const ctx = context();
  const job = (run = 1, session: string | null = null): Job => ({ run, attempt: 1, token: `fixture-run-${run}`, rule: { name: "develop", cwd: workspace, prompt: "Perform fixture development" }, agent: { id: "dev", name: "Developer", use: provider, access: "edit" }, session, askFirst: [], context: { events: [], answers: [], timers: [], waiting: [], open: [], decided: [] } });
  const rpc = async (method: string, payload: unknown, commandId?: string, actor = ctx) => {
    const result = await auto.port.dispatch({ id: "request", method, payload, ...(commandId ? { commandId } : {}) }, actor);
    if (!result.handled) throw new Error("Not handled"); return result.payload;
  };
  const until = async (predicate: () => boolean, worker = auto.worker, timeoutMs = 10_000) => {
    const end = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < end) { await worker.tick(); await pause(); }
    expect(predicate(), JSON.stringify({ status: worker.status(), results: hub.results, pending: worker.handoffs.pending().map((r) => ({ run: r.job.run, error: r.error, turns: r.turns.map((t) => ({ id: t.turnId, status: t.turnId ? store.getTurn(t.turnId)?.status : undefined })) })) })).toBe(true);
  };
  const restart = async () => {
    // A terminal message is committed before asynchronous checkpoint capture.
    for (const session of application.catalog.catalog.allSessions()) {
      const runtime = application.catalog.registry.loaded(session.sessionId);
      if (runtime instanceof SessionOrchestrator) await runtime.worker.drainOperations();
    }
    expect(inspectCatalogStartupReadiness(application.catalog, { includeCurrentOwner: true }).ready).toBe(true);
    await application.stop();
    expect(store.db.open).toBe(false);
    owner = HostOwnerLock.acquire({ databasePath, identityDirectory }); store = openOwned({ databasePath, owner });
    application = await boot(); await application.start();
    return { application, auto: application.automation!, store };
  };
  return { root, workspace, secondWorkspace, store, application, hub, auto, calls, config, context, ctx, job, rpc, until, release, address, restart };
}

describe("Router to production Worker integration", { timeout: 30000 }, () => {
  it("runs a real Session/Turn and workspace change, preserves ask/later, and resumes the same Session", async () => {
    const f = await fixture({ messages: ['检查完成。\n```agent-autoloop\n{"ask":[{"title":"下一步","text":"选择后继续","options":["继续","结束"],"about":"只做剩余事项"}],"later":[{"key":"check","at":"2099-01-01T00:00:00+08:00","about":"核对外部结果"}]}\n```'] });
    f.hub.queue.push(f.job()); await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt);
    expect(f.calls).toHaveLength(1); expect(readFileSync(join(f.workspace, "automation-result.txt"), "utf8")).toBe("1");
    expect(f.hub.results[0]!.body).toMatchObject({ outcome: "done", ask: [{ title: "下一步" }], later: [{ key: "check" }] });
    const session = f.auto.handoffs.forRun(1)!.sessionId!;
    expect(f.store.getTurn(f.auto.handoffs.forRun(1)!.turns[0]!.turnId!)?.status).toBe("completed");
    await expect(f.application.catalog.dispatchCatalog({ id: "manual", method: "session.startTurn", commandId: "manual", payload: { sessionId: session, prompt: "manual" } }, f.ctx)).rejects.toMatchObject({ code: "ROUTER_RULE_PAUSE_REQUIRED" });
    f.hub.queue.push(f.job(2, session)); await f.until(() => !!f.auto.handoffs.forRun(2)?.deliveredAt);
    expect(f.auto.handoffs.forRun(2)?.sessionId).toBe(session); expect(f.calls).toHaveLength(2);
    const state = AutomationStateSchema.parse(await f.rpc("automation.state", {}));
    expect(state.rules.map((r) => r.name)).toEqual(["develop"]); expect(state.cards.map((r) => r.id)).toEqual([1]);
    expect(JSON.stringify(state)).not.toContain("must-not-be-projected");
  });
  it.each(["session.createNew", "session.startTurn"])("recovers a lost %s reply after connector restart without a second execution", async (method) => {
    const f = await fixture(); const dispatch = f.application.catalog.dispatchCatalog.bind(f.application.catalog); let lost = false;
    vi.spyOn(f.application.catalog, "dispatchCatalog").mockImplementation(async (frame, ctx) => { const result = await dispatch(frame, ctx); if (frame.method === method && !lost) { lost = true; throw new Error("SIMULATED_REPLY_LOSS"); } return result; });
    f.hub.queue.push(f.job()); await f.until(() => lost);
    f.auto.worker.stop(); await f.auto.worker.drain();
    const router = new RouterClient(f.hub.url, "fixture-worker", "fixture-owner"), handoffs = new RouterHandoffs(f.store, "fixture", f.hub.url);
    const resumed = new RouterWorker(f.config, f.application.catalog, handoffs, router, () => {});
    cleanup.push(async () => { resumed.stop(); router.close(); await resumed.drain(); }); resumed.start();
    await f.until(() => !!handoffs.forRun(1)?.deliveredAt, resumed);
    expect(f.calls).toHaveLength(1);
    expect((f.store.db.prepare("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n).toBe(1);
  });
  it("replays only an identical stored result after a lost Router acknowledgement", async () => {
    const f = await fixture(); f.hub.loseResult = true; f.hub.queue.push(f.job());
    await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt);
    expect(f.hub.results).toHaveLength(2); expect(f.hub.results[0]).toEqual(f.hub.results[1]); expect(f.calls).toHaveLength(1);
  });
  it("keeps direct Worker stop usable while Router is offline, then reports cancelled without retry", async () => {
    const f = await fixture({ hold: true }); f.hub.queue.push(f.job()); await f.until(() => f.calls.length === 1);
    const handoff = f.auto.handoffs.forRun(1)!; f.hub.offline = true;
    await f.application.catalog.dispatchCatalog({ id: "stop", method: "session.interrupt", commandId: "stop", payload: { sessionId: handoff.sessionId } }, f.ctx);
    await f.until(() => f.auto.handoffs.forRun(1)?.result?.outcome === "cancelled");
    expect(f.auto.handoffs.forRun(1)?.deliveredAt).toBeUndefined();
    f.hub.offline = false; await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt);
    expect(f.hub.results.at(-1)!.body.outcome).toBe("cancelled"); expect(f.calls).toHaveLength(1);
  });
  it("honors Router cancellation and does not treat the accepted stop as a completed execution", async () => {
    const f = await fixture({ hold: true }); f.hub.queue.push(f.job()); await f.until(() => f.calls.length === 1);
    const original = f.auto.handoffs.forRun(1)!;
    const turnId = original.turns[0]!.turnId!;
    const commandId = stableId(f.config.id, original.job.run, original.job.attempt, "stop", turnId);
    const dispatch = vi.spyOn(f.application.catalog, "dispatchCatalog");
    await f.rpc("automation.control", { action: "cancel", run: 1 }, "cancel-1");
    await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt);
    expect(dispatch.mock.calls.filter(([frame]) => frame.method === "session.interrupt").map(([frame]) => frame)).toEqual([
      { id: commandId, method: "session.interrupt", commandId, payload: { sessionId: original.sessionId, turnId } },
    ]);
    expect(f.hub.results.at(-1)!.body.outcome).toBe("cancelled");
  });
  it("reports a timeout as failed after the original execution stops, including after a full Host reopen", async () => {
    const f = await fixture({ hold: true }); f.hub.queue.push(f.job()); await f.until(() => f.calls.length === 1);
    f.hub.offline = true;
    const record = f.auto.handoffs.forRun(1)!; record.acceptedAt = "2000-01-01T00:00:00.000Z"; f.auto.handoffs.save(record);
    await f.until(() => f.auto.handoffs.forRun(1)?.result?.outcome === "failed");
    expect(f.auto.handoffs.forRun(1)?.timedOutAt).toBeTruthy();
    expect(f.store.getTurn(record.turns[0]!.turnId!)?.status).toBe("cancelled");
    const result = f.auto.handoffs.forRun(1)!.result;
    const reopened = await f.restart(); f.hub.offline = false;
    await f.until(() => !!reopened.auto.handoffs.forRun(1)?.deliveredAt, reopened.auto.worker);
    expect(f.hub.results.at(-1)!.body).toEqual(result);
    expect(f.hub.results.at(-1)!.body.error).toContain("timed out"); expect(f.calls).toHaveLength(1);
  });
  it("reopens the whole Host and delivers a finished Turn without running development again", async () => {
    const f = await fixture(); f.hub.loseResult = true; f.hub.queue.push(f.job());
    await f.until(() => f.hub.results.length === 1);
    f.hub.offline = true; const record = f.auto.handoffs.forRun(1)!;
    const reopened = await f.restart(); f.hub.offline = false;
    await f.until(() => !!reopened.auto.handoffs.forRun(1)?.deliveredAt, reopened.auto.worker);
    expect(reopened.auto.handoffs.forRun(1)?.sessionId).toBe(record.sessionId);
    expect(f.hub.results.at(-1)).toEqual(f.hub.results[0]); expect(f.calls).toHaveLength(1);
  });
  it("does not misclassify a completed Turn when polling resumes after the deadline", async () => {
    const f = await fixture({ hold: true }); f.hub.queue.push(f.job()); await f.until(() => f.calls.length === 1, f.auto.worker, 25_000);
    await f.auto.worker.drain(); f.release();
    const record = f.auto.handoffs.forRun(1)!;
    await vi.waitFor(() => expect(f.store.getTurn(record.turns[0]!.turnId!)?.status).toBe("completed"), { timeout: 5_000 });
    record.acceptedAt = "2000-01-01T00:00:00.000Z"; f.auto.handoffs.save(record); f.auto.worker.start();
    await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt, f.auto.worker, 25_000);
    expect(f.hub.results.at(-1)!.body.outcome).toBe("done"); expect(f.auto.handoffs.forRun(1)?.timedOutAt).toBeUndefined();
  }, 65_000);
  it("does not start expired work or restart development when receipt repair expires", async () => {
    const f = await fixture();
    const record = f.auto.handoffs.accept(f.job()); record.acceptedAt = "2000-01-01T00:00:00.000Z"; f.auto.handoffs.save(record);
    await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt);
    expect(f.calls).toHaveLength(0); expect(f.hub.results[0]!.body.outcome).toBe("failed");
    const repair = f.auto.handoffs.accept(f.job(2)); repair.acceptedAt = record.acceptedAt;
    // A repair with no start receipt is still subject to the original deadline.
    repair.sessionId = f.application.catalog.legacySessionId;
    repair.binding = { workspaceId: "workspace", providerInstanceId: "provider" };
    repair.turns = [{ commandId: "original", prompt: "business", expectedRevision: 1, turnId: "original" }, { commandId: "repair", prompt: "repair only", expectedRevision: 1 }]; f.auto.handoffs.save(repair);
    await f.until(() => !!f.auto.handoffs.forRun(2)?.deliveredAt);
    expect(f.calls).toHaveLength(0); expect(f.hub.results.at(-1)!.body).toMatchObject({ outcome: "done", ask: [{ title: "需要处理自动化回执" }] });
  });
  it("only reformats a malformed receipt and does not repeat the development prompt", async () => {
    const malformed = '开发已完成。\n```agent-autoloop\n{broken}\n```';
    const f = await fixture({ messages: [malformed, malformed, '开发已完成。\n```agent-autoloop\n{"notice":[{"title":"结果","text":"已完成","fyi":true}]}\n```'] });
    f.hub.queue.push(f.job());
    // Each repair is planned from the preceding Turn's durable terminal receipt.
    for (const turnCount of [2, 3]) {
      await f.until(() => (f.auto.handoffs.forRun(1)?.turns.length ?? 0) >= turnCount, f.auto.worker, 25_000);
    }
    await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt, f.auto.worker, 25_000);
    expect(f.calls).toHaveLength(3); expect(f.calls.slice(1).every((p) => p.includes("不要重做") && !p.includes("Perform fixture development"))).toBe(true);
    expect(f.hub.results.at(-1)!.body).toMatchObject({ outcome: "done", notice: [{ title: "结果" }] });
  }, 85_000);
  it("includes reported Claude costs from the original Turn and receipt repair", async () => {
    const f = await fixture({ provider: "claude", messages: ['开发完成。\n```agent-autoloop\n{broken}\n```', "开发完成，回执已补正。"] });
    f.hub.queue.push(f.job()); await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt, f.auto.worker, 25_000);
    expect(f.calls).toHaveLength(2); expect(f.hub.results[0]!.body.usage).toEqual({ cost: 0.02 });
  }, 40_000);
  it("persists Codex token usage through terminal receipts and includes receipt repair without invented cost", async () => {
    const f = await fixture({ reportedUsage: true, messages: ['开发完成。\n```agent-autoloop\n{broken}\n```', "已补正。"] });
    f.hub.queue.push(f.job()); await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt, f.auto.worker, 25_000);
    expect(f.hub.results[0]!.body.usage).toEqual({ input: 30, output: 10, cached: 4 });
    expect(f.calls).toHaveLength(2);
    expect(AutomationStateSchema.parse(await f.rpc("automation.state", {})).spending?.today).toMatchObject({ attempts: 1, tokens: 40, missingTokens: 0, missingCost: 1 });
  }, 40_000);
  it("includes an authenticated session navigation link in Router starts and questions without changing retries", async () => {
    const f = await fixture({ publicWebUrl: "https://flyx.example/", messages: ['等待选择。\n```agent-autoloop\n{"ask":[{"title":"继续","text":"选择后继续","options":["继续","结束"]}]}\n```'] });
    f.hub.loseResult = true; f.hub.queue.push(f.job()); await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt);
    const link = f.hub.startedLinks[0]; expect(link).toContain("https://flyx.example/#flyxHost=");
    expect(link).toContain(`flyxSession=${f.auto.handoffs.forRun(1)!.sessionId}`);
    expect(f.hub.results[0]!.body.ask![0]!.text).toContain(`[打开 Flyx 会话](${link})`);
    expect(f.hub.results[1]).toEqual(f.hub.results[0]); expect(f.calls).toHaveLength(1);
  });
  it("denies unbound jobs and still allows ordinary manual sessions without Router", async () => {
    const f = await fixture(); const job = f.job(); job.agent.access = "full"; f.hub.queue.push(job);
    await f.until(() => !!f.auto.worker.status().error); expect(f.calls).toHaveLength(0);
    f.hub.offline = true;
    const sessionId = f.application.catalog.legacySessionId;
    await f.application.catalog.dispatchCatalog({ id: "ordinary", method: "session.startTurn", commandId: "ordinary", payload: { sessionId, prompt: "manual" } }, f.ctx);
    await f.until(() => f.calls.length === 1);
  });
  it("keeps unknown execution blocked instead of accepting a replacement job", async () => {
    const f = await fixture({ unknown: true }); f.hub.queue.push(f.job(), f.job(2));
    await f.until(() => f.auto.worker.status().error === "ROUTER_EXECUTION_UNKNOWN");
    const count = f.hub.heartbeats.length; await f.auto.worker.tick();
    expect(f.calls).toHaveLength(1); expect(f.hub.queue).toHaveLength(1); expect(f.hub.results).toEqual([]);
    expect(f.hub.heartbeats.slice(count).every((v) => !v.capacity)).toBe(true);
  });
  it.each(["claude", "codex"] as const)("accepts a matching %s effort and blocks a Router override before execution", async (provider) => {
    const f = await fixture({ provider, effort: "high" }); const first = f.job(); first.agent.effort = "high"; f.hub.queue.push(first);
    await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt); expect(f.calls).toHaveLength(1);
    const second = f.job(2); second.agent.effort = "low"; f.hub.queue.push(second);
    await f.until(() => f.auto.worker.status().error === "ROUTER_JOB_CONFIGURATION_UNSUPPORTED"); expect(f.calls).toHaveLength(1);
  });
  it("executes independent workspaces concurrently up to capacity and reports every in-flight run", async () => {
    const f = await fixture({ hold: true, capacity: 2, secondWorkspace: true });
    const second = f.job(2); second.rule = { ...second.rule, name: "develop-two", cwd: f.secondWorkspace! };
    f.hub.queue.push(f.job(), second, f.job(3)); await f.until(() => f.calls.length === 2);
    expect(f.auto.handoffs.pending()).toHaveLength(2); expect(f.hub.queue).toHaveLength(1);
    await f.auto.worker.tick(); expect(f.hub.heartbeats.at(-1)!.running.split(",").sort()).toEqual(["1", "2"]);
    f.release();
    await f.until(() => !!f.auto.handoffs.forRun(2)?.deliveredAt && !!f.auto.handoffs.forRun(3)?.deliveredAt, f.auto.worker, 30_000);
    expect(f.calls).toHaveLength(3); expect(readFileSync(join(f.secondWorkspace!, "automation-result.txt"), "utf8")).toBeTruthy();
  });
  it("waits on the original workspace admission without creating another command or overlapping writes", async () => {
    const f = await fixture({ hold: true, capacity: 2 }), second = f.job(2);
    f.hub.queue.push(f.job(), second);
    await f.until(() => f.auto.handoffs.forRun(2)?.waitingForWorkspace === true && f.calls.length === 1);
    expect(f.calls).toHaveLength(1);
    const contextFile = (run: number) => join(f.workspace, ".flyx-router-context", `${stableId(f.config.id, run, 1)}.json`);
    expect(f.calls[0]).toContain(contextFile(1));
    expect(existsSync(contextFile(1))).toBe(true);
    expect(existsSync(contextFile(2))).toBe(false);
    const commandId = f.auto.handoffs.forRun(2)!.turns[0]!.commandId;
    expect(f.store.getCommandReceipt(f.auto.worker.actorId, commandId)).toBeUndefined();
    f.release(); await f.until(() => !!f.auto.handoffs.forRun(2)?.deliveredAt);
    expect(f.calls).toHaveLength(2); expect(f.auto.handoffs.forRun(2)!.turns[0]!.commandId).toBe(commandId);
    expect(f.calls[1]).toContain(contextFile(2));
    expect(readFileSync(contextFile(2), "utf8")).toBe(JSON.stringify(second.context, null, 2));
  });
  it("uses the original accepted Turn when the checkout lease is busy without a catalog hint", async () => {
    const f = await fixture(), job = f.job();
    const lease = WorkspaceLease.acquire({ workspace: f.workspace, owner: f.application.catalog.owner });
    const acquire = vi.spyOn(WorkspaceLease, "tryAcquireForTurn");
    const path = join(f.workspace, ".flyx-router-context", `${stableId(f.config.id, job.run, job.attempt)}.json`);
    let turnId: string | undefined;
    try {
      f.hub.queue.push(job);
      await f.until(() => {
        turnId = f.auto.handoffs.forRun(job.run)?.turns[0]?.turnId;
        return !!turnId && acquire.mock.calls.some(([input]) => input.operationId === turnId);
      });
      expect(f.store.getTurn(turnId!)?.status).toBe("queued");
      expect(existsSync(path)).toBe(false);
      expect(f.calls).toEqual([]);
    } finally { lease.release(); }
    await f.until(() => !!f.auto.handoffs.forRun(job.run)?.deliveredAt);
    expect(f.auto.handoffs.forRun(job.run)?.turns[0]?.turnId).toBe(turnId);
    expect(f.calls).toHaveLength(1);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(job.context, null, 2));
  });
  it("authorizes owners and objects, and never resends an uncertain non-idempotent control", async () => {
    const f = await fixture();
    await expect(f.rpc("automation.state", {}, undefined, f.context("other"))).rejects.toMatchObject({ code: "ROUTER_OWNER_REQUIRED" });
    await expect(f.rpc("automation.control", { action: "answer", card: 2, choice: 0 }, "wrong-card")).rejects.toMatchObject({ code: "ROUTER_OBJECT_NOT_BOUND" });
    f.hub.loseControl = true;
    const payload = { action: "run", rule: "develop" };
    const first = await f.rpc("automation.control", payload, "uncertain-run"); expect(first).toMatchObject({ status: "outcome_unknown" });
    expect(await f.rpc("automation.control", payload, "uncertain-run")).toEqual(first); expect(f.hub.controlCalls).toBe(1);
    await expect(f.rpc("automation.control", { action: "pause", rule: "develop" }, "uncertain-run")).rejects.toMatchObject({ code: "COMMAND_ID_REUSED" });
  });
  it("diagnoses configuration and activation without claiming work or starting a Provider", async () => {
    const f = await fixture(); await f.auto.worker.drain(); f.hub.queue.push(f.job());
    const first = AutomationDiagnosticsSchema.parse(await f.rpc("automation.diagnose", {}));
    expect(first.ready).toBe(true); expect(f.calls).toHaveLength(0); expect(f.hub.queue).toHaveLength(1);
    expect(first.checks.find((c) => c.name === "通知会话链接")?.status).toBe("warning");
    await expect(f.rpc("automation.diagnose", {}, undefined, f.context("other"))).rejects.toMatchObject({ code: "ROUTER_OWNER_REQUIRED" });
    f.hub.provider = "unbound";
    const mismatch = AutomationDiagnosticsSchema.parse(await f.rpc("automation.diagnose", {}));
    expect(mismatch.ready).toBe(false); expect(mismatch.checks.some((c) => c.code === "ROUTER_AGENT_BINDING_MISMATCH")).toBe(true);
    chmodSync(f.config.workerKeyFile, 0o644);
    const permissions = AutomationDiagnosticsSchema.parse(await f.rpc("automation.diagnose", {}));
    expect(permissions.checks.some((c) => c.code === "ROUTER_KEY_FILE_PERMISSIONS")).toBe(true);
    expect(JSON.stringify(permissions)).not.toContain("fixture-worker"); expect(f.calls).toHaveLength(0);
  });
  it("keeps whole questions within the negotiated response budget", async () => {
    const f = await fixture(), current = await f.auto.worker.router.state() as Record<string, unknown>;
    current.cards = Array.from({ length: 12 }, (_, index) => ({ id: index + 1, rule: "develop", title: "完整问题", text: "核对当前结果。".repeat(100), options: ["继续", "结束"], state: "open" }));
    vi.spyOn(f.auto.worker.router, "state").mockResolvedValue(current);
    const frameBudget = new FrameBudget({ responseBytes: 2600 });
    const state = AutomationStateSchema.parse(await f.rpc("automation.state", {}, undefined, { ...f.ctx, frameBudget }));
    expect(frameBudget.fits(state)).toBe(true); expect(state.truncated).toBe(true);
    expect(state.cards).toHaveLength(1); expect(state.cards[0]!.text).toBe("核对当前结果。".repeat(100));
  });
  it.skipIf(!process.env.FLYX_AUTOLOOP_SOURCE)("completes the pinned upstream Router HTTP workflow and optional browser controls", async () => {
    const web = process.env.FLYX_AUTOMATION_BROWSER === "1";
    const f = await fixture({ web, messages: ['已完成开发，等待选择。\n```agent-autoloop\n{"ask":[{"key":"next","title":"下一步","text":"选择后继续","options":["继续","结束"],"about":"只做剩余事项"}],"later":[{"key":"verify","at":"2099-01-01T00:00:00+08:00","about":"核对外部结果"}]}\n```', "已处理后续回答。"] });
    f.auto.worker.stop(); await f.auto.worker.drain();
    const script = fileURLToPath(new URL("../../../../scripts/automation/upstream-router-fixture.mjs", import.meta.url));
    const child = spawn(process.execPath, [script, resolve(process.env.FLYX_AUTOLOOP_SOURCE!), join(f.root, "router"), f.workspace], { stdio: ["ignore", "pipe", "pipe"] });
    cleanup.push(async () => { f.auto.worker.stop(); await f.auto.worker.drain(); if (child.exitCode !== null) return; await new Promise<void>((done) => { const timer = setTimeout(() => child.kill("SIGKILL"), 5000); child.once("exit", () => { clearTimeout(timer); done(); }); child.kill("SIGTERM"); }); });
    let output = "", errors = "";
    child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
    f.hub.upstreamUrl = await new Promise<string>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`Router fixture not ready: ${errors}`)), 10_000);
      child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); const match = /FLYX_ROUTER_FIXTURE_READY (\S+)/.exec(output); if (match) { clearTimeout(timer); done(match[1]!); } });
      child.once("exit", () => { clearTimeout(timer); fail(new Error(`Router fixture exited: ${errors}`)); });
    });
    f.hub.loseResult = true;
    if (web) f.auto.worker.config.publicWebUrl = f.address;
    f.auto.worker.start();
    let page: any, browserExpect: any;
    if (web) {
      const webRequire = createRequire(new URL("../../../mvp-web/package.json", import.meta.url));
      const playwright = await import(webRequire.resolve("@playwright/test"));
      browserExpect = playwright.expect;
      const browser = await playwright.chromium.launch({ headless: true, ...(process.env.FLYX_E2E_BROWSER_CHANNEL ? { channel: process.env.FLYX_E2E_BROWSER_CHANNEL } : {}) }); cleanup.push(() => browser.close());
      page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      // Pairing is covered independently; the existing owner is the browser fixture's principal.
      vi.spyOn(f.application.devices, "createBrowserDevice").mockImplementation(() => f.store.getDevice("actor")!);
      await page.goto(f.address);
      await page.getByPlaceholder("配对 Token").fill(f.application.server.auth.pairingUrlToken);
      await page.getByRole("button", { name: "配对并连接", exact: true }).click();
      await browserExpect(page.locator(".connection[role=status]")).toHaveText("已同步");
      const panel = page.getByRole("region", { name: "自动化总览" });
      await panel.getByRole("button", { name: "打开总览" }).click();
      await browserExpect(panel).toContainText("Router：在线");
      await panel.getByRole("button", { name: "暂停规则" }).click();
      await browserExpect(panel).toContainText("已暂停");
      await panel.getByRole("button", { name: "恢复规则" }).click();
      await browserExpect(panel.getByRole("button", { name: "暂停规则" })).toBeVisible();
      await panel.getByRole("button", { name: "立即运行" }).click();
    } else await f.rpc("automation.control", { action: "run", rule: "develop" }, "real-router-run");
    await f.until(() => !!f.auto.handoffs.forRun(1)?.deliveredAt);
    const first = AutomationStateSchema.parse(await f.rpc("automation.state", {}));
    expect(first.online).toBe(true); expect(first.runs[0]).toMatchObject({ state: "done", attempts: 0, summary: "已完成开发，等待选择。", usage: null });
    expect(first.cards).toHaveLength(1); expect(first.timers[0]).toMatchObject({ key: "verify" });
    const sessionId = first.runs[0]!.sessionId!;
    if (web) {
      const panel = page.getByRole("region", { name: "自动化总览" });
      await panel.getByRole("button", { name: "刷新", exact: true }).click();
      await browserExpect(panel).toContainText("本轮结束");
      await panel.getByRole("button", { name: "继续", exact: true }).click();
    } else await f.rpc("automation.control", { action: "answer", card: first.cards[0]!.id, choice: 0 }, "real-router-answer");
    await f.until(() => !!f.auto.handoffs.forRun(2)?.deliveredAt);
    const second = AutomationStateSchema.parse(await f.rpc("automation.state", {}));
    expect(second.runs[0]).toMatchObject({ state: "done", sessionId });
    expect(second.cards).toEqual([]); expect(f.calls).toHaveLength(2);
    const trace = AutomationTraceSchema.parse(await f.rpc("automation.trace", { run: 2 }));
    expect(trace.rulesVersion).toBeGreaterThan(0); expect(trace.entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(trace)).not.toContain("fixture-worker");
    expect(f.calls[1]).toContain("answers");
    if (web) {
      const panel = page.getByRole("region", { name: "自动化总览" });
      await panel.getByRole("button", { name: "刷新", exact: true }).click();
      await panel.getByRole("button", { name: "检查接入" }).click();
      await browserExpect(panel).toContainText("接入检查：通过");
      await browserExpect(panel).toContainText("费用未报告");
      await browserExpect(panel).toContainText("Token 未报告");
      await panel.getByRole("button", { name: "查看追踪" }).first().click();
      await browserExpect(panel).toContainText("规则版本");
      await panel.getByRole("button", { name: "打开会话" }).first().click();
      await browserExpect(page.getByText("已处理后续回答。", { exact: true }).first()).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
      if (process.env.FLYX_AUTOMATION_SCREENSHOT) await page.screenshot({ path: process.env.FLYX_AUTOMATION_SCREENSHOT, fullPage: true });
      await page.reload();
      await browserExpect(page.locator(".connection[role=status]")).toHaveText("已同步");
      await page.getByRole("region", { name: "自动化总览" }).getByRole("button", { name: "打开总览" }).click();
      await browserExpect(page.getByRole("region", { name: "自动化总览" })).toContainText("已处理后续回答。");
      expect(f.calls).toHaveLength(2);
      await page.goto(f.hub.startedLinks[0] as string);
      await browserExpect(page.locator(".connection[role=status]")).toHaveText("已同步");
      await browserExpect(page.getByText("已处理后续回答。", { exact: true }).first()).toBeVisible();
      expect(f.calls).toHaveLength(2);
    }
  }, 90_000);
});
