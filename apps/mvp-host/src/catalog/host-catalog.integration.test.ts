import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOUNDED_CONTENT_CAPABILITY, SESSION_CATALOG_CAPABILITY, TIMELINE_PROJECTION_CAPABILITY, TURN_STEER_CAPABILITY, CatalogMutationResponseSchema, SessionSnapshotV2Schema, type SessionEvent, type CatalogMutationResponse } from "@flyx/mvp-protocol";
import { SESSION_DIRECTORY_WATCH_CAPABILITY, TURN_INTERRUPT_TARGET_CAPABILITY } from "@flyx/mvp-protocol";
import { createTestHostOwner, HostOwnerLock } from "../lifecycle/host-owner.js";
import { openOwned } from "../storage/open-store.js";
import { SqliteStore } from "../storage/db.js";
import { FROZEN_V6_SCHEMA } from "../test-support/frozen-v6-schema.js";
import { rawWorkspaceGitQuery } from "../test-support/managed-git-fixtures.js";
import { applyCatalogMigration } from "../storage/migrations/007-catalog.js";
import { applyInteractionMigration } from "../storage/migrations/008-interactions.js";
import { CommandEngine, hashCommandRequest } from "../orchestration/command-engine.js";
import { decideAcceptTurn, decideInterrupt } from "../orchestration/decider.js";
import type { CommandRequest } from "../orchestration/command-contract.js";
import type { SessionRuntimeContext, RuntimeCloseReport } from "../session/session-registry.js";
import { HostTurnQueue } from "../session/host-turn-queue.js";
import { SessionOrchestrator } from "../session/orchestrator.js";
import { ClaudeAdapter } from "../claude/adapter.js";
import type { NativeBoundaryAssessment } from "../lifecycle/native-execution-boundary.js";
import { fenceAdapterEvent, type DispatchContext, type ProviderAdapter, type ProviderControlOutcome, type ProviderOutcome } from "../provider/types.js";
import { JsonTimelineBudget } from "../timeline/contracts.js";
import { createHostCatalogBindings, HostCatalog, type CatalogExecutionRuntime, type CatalogRpcContext, type HostCatalogOptions } from "./host-catalog.js";
const clean: RuntimeCloseReport = { closed: true, producerStopped: true, clean: true, state: "stopped" };
const roots: string[] = [];
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse())
    await close(); for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true }); });
function barrier<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((yes) => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
class EngineRuntime implements CatalogExecutionRuntime {
    readonly ownsStore = false;
    readonly recoverOnStart = false;
    readonly requestFormatVersions = [1, 2];
    readonly store;
    readonly owner;
    readonly sessionId;
    readonly runtimeId;
    readonly listeners = new Set<(event: SessionEvent) => void>();
    readonly engine: CommandEngine;
    readonly closeAndWait = vi.fn(async () => clean);
    readonly sealBeforeStoreClose = vi.fn();
    constructor(readonly context: SessionRuntimeContext) {
        this.store = context.store;
        this.owner = context.owner;
        this.sessionId = context.session.sessionId;
        this.runtimeId = context.runtimeId;
        this.engine = new CommandEngine(this.store, { publish: (event) => { for (const listener of this.listeners)
                listener(event); } });
    }
    subscribe(listener: (event: SessionEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    private request(actor: string, commandId: string, method: string, payload: unknown, trusted?: CommandRequest): CommandRequest {
        return { ...(trusted ?? { authSubjectId: actor, commandId, method, requestHash: hashCommandRequest(method, payload), requestFormatVersion: 1, targetSessionId: this.sessionId }), actorKind: "device", dispatchBinding: { hostOwnerId: this.owner.ownerId, hostOwnerGeneration: this.owner.generation, runtimeId: this.runtimeId } };
    }
    startTurn = vi.fn(async (actor: string, commandId: string, prompt: string, trusted?: CommandRequest) => { const request = this.request(actor, commandId, "session.startTurn", { prompt }, trusted); return this.engine.commitRequest(request, (facts, clock) => decideAcceptTurn(facts, request, { prompt }, clock)).result; });
    interrupt = vi.fn(async (actor: string, commandId: string, trusted?: CommandRequest) => { const request = this.request(actor, commandId, "session.interrupt", {}, trusted); return this.engine.commitRequest(request, (facts, clock) => decideInterrupt(facts, request, clock)).result; });
    respondApproval = vi.fn(async (actor: string, commandId: string, approvalId: string, action: "allow_once" | "deny", trusted?: CommandRequest) => {
        const request = this.request(actor, commandId, "approval.respond", { approvalId, action }, trusted);
        const result = { approvalId, status: "already_terminal" };
        return this.engine.commitRequest(request, () => ({ result, receipts: [{ ...request, state: "completed", response: result }] })).result;
    });
}
async function fixture(options: Partial<HostCatalogOptions> = {}, withInteractions = false, actualDefault = false, fileBacked = false) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "flyx-host-catalog-")));
    roots.push(root);
    const checkout = join(root, "checkout");
    const providerRoot = join(checkout, "app");
    mkdirSync(providerRoot, { recursive: true });
    execFileSync("git", ["init", "--quiet", checkout]);
    const databasePath = fileBacked ? join(root, "data", "host.sqlite") : ":memory:";
    if (fileBacked) mkdirSync(join(root, "data", "identity"), { recursive: true, mode: 0o700 });
    const owner = fileBacked ? HostOwnerLock.acquire({ databasePath, identityDirectory: join(root, "data", "identity"), coordinationDirectory: join(root, "coordination") }) : createTestHostOwner();
    const store = openOwned({ databasePath, owner });
    cleanup.push(() => { if (store.db.open)
        store.close(); try {
        owner.release();
    }
    catch { /* Explicit unknown fixtures retain their in-memory owner. */ } });
    store.setHostIdentityMirror({ hostId: "host-one", fingerprint: "a".repeat(64) });
    for (const [id, scopes, hostId] of [["writer", ["session:read", "session:write", "approval:write"], "host-one"], ["reader", ["session:read"], "host-one"], ["approver", ["approval:write"], "host-one"], ["foreign-host", ["session:read", "session:write"], "another-host"]] as const)
        store.createDevice({ id, scopes: [...scopes], hostId, platform: "test", credentialKind: "browser-session", credentialRevision: 1, createdAt: new Date().toISOString() });
    applyCatalogMigration(store.db);
    if (withInteractions)
        applyInteractionMigration(store.db);
    const runtimeFactory = vi.fn((context: SessionRuntimeContext) => new EngineRuntime(context));
    const configuration = { workspaces: [{ workspaceId: "workspace-one", root: providerRoot }], providerInstances: (["claude", "codex"] as const).map((provider) => ({ providerInstanceId: `instance-${provider}`, provider, executable: process.execPath, policyCapabilities: ["streamingText", "workspaceWrite", "interrupt", "interactiveApprovals", "gitDiff"] })) };
    const host = await createHostCatalogBindings({ store, owner, readOnlyGit: rawWorkspaceGitQuery(), configuration, initialLegacySession: { workspaceId: "workspace-one", providerInstanceId: "instance-claude", title: "Default" }, ...(actualDefault ? {} : { runtimeFactory }), ...options });
    cleanup.push(async () => { await host.closeAndWait(50); });
    for (const provider of ["claude", "codex"] as const)
        host.providers.recordVerification(`instance-${provider}`, { state: "verified", runtimeVersion: "fixture-1", capabilities: ["streamingText", "workspaceWrite", "interrupt", "interactiveApprovals", "gitDiff"] });
    const context = (subjectId = "writer", change: Partial<CatalogRpcContext> = {}): CatalogRpcContext => ({ subjectId, capabilities: new Set([SESSION_CATALOG_CAPABILITY, TIMELINE_PROJECTION_CAPABILITY, BOUNDED_CONTENT_CAPABILITY]), assertAuthorized: () => { }, assertSessionScope: (id, scope) => host.assertActorSession(subjectId, id, scope), subscribe: async () => ({}), access: async () => ({}), ...change });
    const rpc = async (method: string, payload: unknown = {}, commandId?: string, ctx = context()) => { const result = await host.dispatchCatalog({ id: "request", method, payload, ...(commandId ? { commandId } : {}) }, ctx); expect(result.handled).toBe(true); return result.handled ? result.payload : undefined; };
    const create = async (commandId: string, provider = "codex") => CatalogMutationResponseSchema.parse(await rpc("session.createNew", { workspaceId: "workspace-one", providerInstanceId: `instance-${provider}`, title: commandId }, commandId));
    return { root, checkout, providerRoot, host, owner, store, configuration, runtimeFactory, context, rpc, create };
}
describe("production Host catalog binding", () => {
    it("admits only a strict negotiated directory watch with Session read scope", async () => {
        const f = await fixture();
        const watchSessionDirectory = vi.fn();
        const reader = f.context("reader", { protocolVersion: 2,
            capabilities: new Set([SESSION_CATALOG_CAPABILITY, SESSION_DIRECTORY_WATCH_CAPABILITY]), watchSessionDirectory });
        expect(f.host.capabilities()).toContain(SESSION_DIRECTORY_WATCH_CAPABILITY);
        await expect(f.rpc("session.watchDirectory", { enabled: true }, undefined, f.context("reader", { protocolVersion: 2, watchSessionDirectory })))
            .rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" });
        await expect(f.rpc("session.watchDirectory", { enabled: true }, undefined, { ...reader, protocolVersion: 1 }))
            .rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" });
        await expect(f.rpc("session.watchDirectory", { enabled: true }, undefined, { ...reader, subjectId: "approver" }))
            .rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
        await expect(f.rpc("session.watchDirectory", { enabled: true, sessionId: f.host.legacySessionId }, undefined, reader))
            .rejects.toMatchObject({ code: "INVALID_PARAMS" });
        expect(watchSessionDirectory).not.toHaveBeenCalled();
        await expect(f.rpc("session.watchDirectory", { enabled: true }, undefined, reader)).resolves.toEqual({ watching: true });
        await expect(f.rpc("session.watchDirectory", { enabled: false }, undefined, reader)).resolves.toEqual({ watching: false });
        expect(watchSessionDirectory.mock.calls).toEqual([[true], [false]]);
        expect(f.runtimeFactory).not.toHaveBeenCalled();
    });
    it("requires negotiated scope and never loads a runtime for a stale steer target", async () => {
        const f = await fixture();
        const sessionId = (await f.create("steer-session")).session.sessionId;
        const input = { sessionId, turnId: "stale-turn", prompt: "Continue the original task" };
        const capabilities = new Set([SESSION_CATALOG_CAPABILITY, TURN_STEER_CAPABILITY]);
        const writer = f.context("writer", { protocolVersion: 2, capabilities });
        const reader = f.context("reader", { protocolVersion: 2, capabilities });
        await expect(f.rpc("session.steerTurn", input, "no-capability", f.context("writer", { protocolVersion: 2 })))
            .rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" });
        await expect(f.rpc("session.steerTurn", input, "no-scope", reader)).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
        await expect(f.rpc("session.steerTurn", input, "stale-target", writer)).rejects.toMatchObject({ code: "STEER_TARGET_NOT_ACTIVE" });
        expect(f.runtimeFactory).not.toHaveBeenCalled();
        expect(f.store.getCommandReceipt("writer", "stale-target")).toBeUndefined();
    });
    it("returns the original steer disposition on retry and receipt readback", async () => {
        const f = await fixture();
        const sessionId = (await f.create("steer-session")).session.sessionId;
        const context = f.context("writer", { protocolVersion: 2, capabilities: new Set([SESSION_CATALOG_CAPABILITY, TURN_STEER_CAPABILITY]) });
        const { turnId } = await f.rpc("session.startTurn", { sessionId, prompt: "Original" }, "original", context) as { turnId: string };
        const method = "session.steerTurn";
        const commandId = "existing-steer";
        const input = { sessionId, turnId, prompt: "Follow-up instruction" };
        f.store.putCommandReceipt({ authSubjectId: "writer", commandId, method,
            requestHash: f.host.registry.hashRequest(method, input, sessionId), targetSessionId: sessionId, requestFormatVersion: 2,
            state: "failed", response: { turnId, status: "not_dispatched", reason: "STEER_TARGET_NOT_ACTIVE" } });
        const response = { sessionId, turnId, status: "not_dispatched", reasonCode: "STEER_TARGET_NOT_ACTIVE",
            receipt: { commandId, targetSessionId: sessionId, state: "failed" } };
        expect(await f.rpc(method, input, commandId, context)).toEqual(response);
        expect(await f.rpc("command.getReceipt", { commandId }, undefined, context)).toMatchObject({ found: true, method, state: "failed", response });
        expect(f.runtimeFactory).toHaveBeenCalledTimes(1);
    });
    it("uses the existing Workspace write grant to expose and deliver native steering", async () => {
        const original = barrier<ProviderOutcome>();
        let dispatch: DispatchContext | undefined;
        const nativeSteer = vi.fn(async (): Promise<ProviderControlOutcome> => ({
            status: "delivered", evidence: { kind: "native-ack", sourceId: "steer-ack" },
        }));
        const f = await fixture({ runtimeOptions: ({ workspace }) => ({
            canReleaseWorkspace: () => true,
            adapter: { provider: "codex", workspace: workspace.canonicalRoot,
                status: async () => ({ provider: "codex", transport: "deterministic", adapterVersion: "fixture", executable: "fixture",
                    runtimeVersion: "fixture-1", workspace: workspace.canonicalRoot, sandboxRequired: true }),
                preflight: async () => { throw new Error("Paid preflight forbidden"); },
                runTurn: async (_id, _prompt, _native, fence) => { dispatch = fence; return original.promise; },
                interrupt: async () => "unavailable", respondApproval: () => false, steerTurn: nativeSteer,
            },
        }) }, true, true);
        const workspace = f.host.catalog.workspace("workspace-one")!;
        expect(workspace.capabilities).toContain("workspaceWrite");
        expect(workspace.capabilities).not.toContain("steerTurn");
        const provider = f.host.providers.require("instance-codex");
        f.host.catalog.putProvider({ ...provider, policyCapabilities: [...provider.policyCapabilities, "steerTurn"] });
        f.host.providers.recordVerification(provider.providerInstanceId, { state: "verified", runtimeVersion: "fixture-1",
            capabilities: [...provider.verification.capabilities, "steerTurn"] });
        const sessionId = (await f.create("steer-with-existing-grant")).session.sessionId;
        const context = f.context("writer", { protocolVersion: 2, capabilities: new Set([SESSION_CATALOG_CAPABILITY, TURN_STEER_CAPABILITY]) });
        try {
            const { turnId } = await f.rpc("session.startTurn", { sessionId, prompt: "Original" }, "original", context) as { turnId: string };
            await vi.waitFor(() => expect(dispatch?.flyxTurnId).toBe(turnId));
            const runtime = f.host.registry.loaded(sessionId) as SessionOrchestrator;
            runtime.ingestAdapterEvent(fenceAdapterEvent(dispatch!, { kind: "native_binding", nativeSessionId: "native-thread", nativeTurnId: "native-turn" }));
            await runtime.ingestion.drain();
            expect(f.host.snapshot(sessionId)).toMatchObject({ activeTurn: { id: turnId, steerAvailable: true } });
            const instruct = (commandId: string) => f.rpc("session.steerTurn", { sessionId, turnId, prompt: "Use the original checkout" }, commandId, context);
            await instruct("workspace-write-granted");
            await runtime.worker.drainDispatch();
            expect(f.store.getCommandReceipt("writer", "workspace-write-granted")).toMatchObject({ state: "completed" });
            f.host.catalog.putWorkspace({ ...workspace, capabilities: workspace.capabilities.filter((value) => value !== "workspaceWrite") });
            expect(f.host.snapshot(sessionId)).not.toMatchObject({ activeTurn: { steerAvailable: true } });
            await expect(instruct("workspace-read-only")).rejects.toMatchObject({ code: "TURN_STEER_UNAVAILABLE" });
            expect(f.store.getCommandReceipt("writer", "workspace-read-only")).toBeUndefined();
            expect(nativeSteer).toHaveBeenCalledTimes(1);
        } finally {
            original.resolve({ status: "completed", providerSessionId: "native-thread", evidence: { kind: "native-terminal", sourceId: "original-result" } });
            await (f.host.registry.loaded(sessionId) as SessionOrchestrator | undefined)?.worker.drainOperations();
        }
    });
    it("keeps access command receipts private when called directly through the catalog port", async () => {
        const f = await fixture();
        f.store.putCommandReceipt({ authSubjectId: "reader", commandId: "access-private", method: "access.deviceRevoke", requestHash: "private-hash", state: "completed", response: { credential: "private-response" } });
        expect(await f.rpc("command.getReceipt", { commandId: "access-private" }, undefined, f.context("reader")))
            .toEqual({ found: false, commandId: "access-private" });
    });
    it("rejects foreign View interactions and applies restore/policy gates before selecting a response port", async () => {
        const foreign={interactionId:"foreign-interaction",sessionId:"foreign-session",turnId:"foreign-turn",kind:"approval" as const,version:1,status:"pending" as const,deliveryState:"none" as const,evidenceKind:"native_request" as const,request:{toolName:"Edit"},allowedActions:["deny" as const],createdAt:new Date().toISOString(),expiresAt:"2099-01-01T00:00:00.000Z",responseAvailable:true};
        const response=vi.fn(()=>({status:"accepted"}));
        const f=await fixture({readViewInteractions:()=>({interactions:[foreign],hasMore:false}),interactionsForSession:()=>({rpc:response})},true);
        const id=f.host.legacySessionId;
        expect(()=>f.host.readViewInteractions(id)).toThrow("SESSION_SCOPE_MISMATCH");
        const port=f.host.interactionsForSession(id)!;
        // Design §7.1 checks the original control binding before policy evidence:
        // without a loaded runtime there is no channel to deliver a response to.
        expect(()=>port.rpc("question.respond",{sessionId:id,interactionId:"question",expectedVersion:1,answers:[]},{authSubjectId:"approver",commandId:"question"})).toThrow("RUNTIME_CONTROL_UNAVAILABLE");
        f.store.db.prepare("INSERT INTO host_state VALUES('restore_readiness',?,?)").run("{}",new Date().toISOString());
        expect(()=>port.rpc("interaction.respondApproval",{sessionId:id,interactionId:"approval",expectedVersion:1,action:"deny"},{authSubjectId:"approver",commandId:"approval"})).toThrow("RESTORE_EXTERNAL_STATE_UNVERIFIED");
        expect(response).not.toHaveBeenCalled();expect(f.runtimeFactory).not.toHaveBeenCalled();
    });
    it("routes two Providers and fixed legacy history through one writer without loading runtimes", async () => {
        const f = await fixture();
        const defaultId = f.host.legacySessionId;
        const second = await f.create("new-codex");
        expect(second.session.provider).toBe("codex");
        expect(second.receipt).toEqual({ commandId: "new-codex", targetSessionId: second.session.sessionId, state: "completed" });
        const before = f.store.db.prepare("SELECT COUNT(*) AS count FROM sessions").get();
        const legacy = await f.rpc("session.create") as {
            session: {
                id: string;
                workspaceId: string;
            };
        };
        expect(legacy.session).toMatchObject({ id: defaultId, workspaceId: "default" });
        expect(f.store.db.prepare("SELECT COUNT(*) AS count FROM sessions").get()).toEqual(before);
        expect(SessionSnapshotV2Schema.parse(await f.rpc("session.getSnapshot", { sessionId: second.session.sessionId })).session.sessionId).toBe(second.session.sessionId);
        expect((await f.rpc("session.list") as {
            sessions: unknown[];
        }).sessions).toHaveLength(2);
        expect(await f.rpc("workspace.list")).toMatchObject({ workspaces: [{ workspaceId: "workspace-one" }] });
        expect(await f.rpc("provider.list")).toMatchObject({ providerInstances: [{ provider: "claude" }, { provider: "codex" }] });
        expect(f.host.workspaces.require("workspace-one")).toMatchObject({ canonicalRoot: f.providerRoot, worktreeRoot: f.checkout });
        expect(f.runtimeFactory).not.toHaveBeenCalled();
        expect(f.host.capabilities()).toContain(SESSION_CATALOG_CAPABILITY);
        expect(JSON.stringify(await f.rpc("session.getSnapshot", { sessionId: second.session.sessionId }))).not.toContain(f.providerRoot);
    });
    it("adopts the source Session's native conversation into a new Session (T3 resume)", async () => {
        const f = await fixture();
        const source = f.host.legacySessionId;
        // Seed the legacy Session with a native binding as a bound native Turn would.
        f.host.catalog.setNativeHandle(source, { v: 1, provider: "claude", providerInstanceId: "instance-claude", workspaceId: "workspace-one", nativeSessionId: "native-conversation-1", provenance: "native" });        const adopted = CatalogMutationResponseSchema.parse(await f.rpc("session.createNew", { workspaceId: "workspace-one", providerInstanceId: "instance-claude", title: "adopt-native", adoptNativeFrom: source }, "adopt-native"));
        // The adopted Session carries the source's native conversation before its first Turn.
        expect(f.host.catalog.session(adopted.session.sessionId)?.nativeHandle).toMatchObject({ nativeSessionId: "native-conversation-1", provider: "claude" });
        expect(f.store.db.prepare("SELECT provider_session_id FROM sessions WHERE id=?").get(adopted.session.sessionId)).toEqual({ provider_session_id: "native-conversation-1" });
        expect(f.runtimeFactory).not.toHaveBeenCalled();
        // Adoption scopes: the source must live in the same workspace and Provider instance.
        await expect(f.rpc("session.createNew", { workspaceId: "workspace-one", providerInstanceId: "instance-codex", title: "wrong-provider", adoptNativeFrom: source }, "adopt-wrong-provider"))
            .rejects.toMatchObject({ code: "NATIVE_ADOPT_SCOPE_MISMATCH" });
        // The source must own a native conversation.
        const bare = await f.create("bare-source", "codex");
        await expect(f.rpc("session.createNew", { workspaceId: "workspace-one", providerInstanceId: "instance-codex", title: "no-handle", adoptNativeFrom: bare.session.sessionId }, "adopt-no-handle"))
            .rejects.toMatchObject({ code: "NATIVE_ADOPT_SOURCE_UNAVAILABLE" });
        // The source must be settled: an active Turn blocks the handoff.
        f.store.db.prepare("UPDATE sessions SET activity_state='running' WHERE id=?").run(source);
        await expect(f.rpc("session.createNew", { workspaceId: "workspace-one", providerInstanceId: "instance-claude", title: "busy-source", adoptNativeFrom: source }, "adopt-busy"))
            .rejects.toMatchObject({ code: "SESSION_BUSY" });
        f.store.db.prepare("UPDATE sessions SET activity_state='idle' WHERE id=?").run(source);
        // The actor must hold read access to the concrete source Session: a foreign-Host device is rejected before the adoption runs.
        await expect(f.rpc("session.createNew", { workspaceId: "workspace-one", providerInstanceId: "instance-claude", title: "foreign-blocked", adoptNativeFrom: source }, "adopt-foreign", f.context("foreign-host")))
            .rejects.toMatchObject({ code: "DEVICE_REVOKED" });
        // Replaying the same command reuses the adopted Session — one adoption, no second resource.
        const replay = CatalogMutationResponseSchema.parse(await f.rpc("session.createNew", { workspaceId: "workspace-one", providerInstanceId: "instance-claude", title: "adopt-native", adoptNativeFrom: source }, "adopt-native"));
        expect(replay.session.sessionId).toBe(adopted.session.sessionId);
        // The legacy default, the adopted Session and the bare-source Session: exactly three, no fourth from the replay.
        expect(f.host.catalog.sessions({ workspaceId: "workspace-one" })).toHaveLength(3);
    });
    it("fails closed on missing capability, concrete grants, wrong Host, revoked and insufficient actors", async () => {
        const f = await fixture();
        const id = f.host.legacySessionId;
        await expect(f.rpc("session.getSnapshot", { sessionId: id }, undefined, f.context("writer", { capabilities: new Set() }))).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" });
        const noTarget = f.context();
        delete noTarget.assertSessionScope;
        await expect(f.rpc("session.getSnapshot", { sessionId: id }, undefined, noTarget)).rejects.toMatchObject({ code: "SESSION_SCOPE_REQUIRED" });
        await expect(f.rpc("session.getSnapshot", { sessionId: id }, undefined, f.context("foreign-host"))).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
        await expect(f.rpc("session.rename", { sessionId: id, expectedRevision: 1, title: "No" }, "reader-write", f.context("reader"))).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
        f.store.db.prepare("UPDATE devices SET revoked_at=? WHERE id='writer'").run(new Date().toISOString());
        await expect(f.rpc("session.getSnapshot", { sessionId: id })).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
        expect(f.runtimeFactory).not.toHaveBeenCalled();
        expect(f.store.getCommandReceipt("reader", "reader-write")).toBeUndefined();
    });
    it("uses one parsed V2 binding for acceptance and returns an identical prior receipt without loading", async () => {
        const f = await fixture();
        const second = (await f.create("second")).session;
        const events: SessionEvent[] = [];
        f.host.registry.subscribe(second.sessionId, (event) => events.push(event));
        const input = { sessionId: second.sessionId, expectedRevision: second.revision, prompt: "only codex", clientMessageId: "persistent-message" };
        const result = await f.rpc("session.startTurn", input, "start-second") as {
            sessionId: string;
            turnId: string;
            receipt: {
                state: string;
            };
        };
        expect(result.sessionId).toBe(second.sessionId);
        expect(result.receipt.state).toBe("accepted");
        expect(f.store.getTurn(result.turnId)?.sessionId).toBe(second.sessionId);
        expect(f.store.getActiveTurn(f.host.legacySessionId)).toBeUndefined();
        expect(f.store.getCommandReceipt("writer", "start-second")).toMatchObject({ requestFormatVersion: 2, requestHash: f.host.registry.hashRequest("session.startTurn", input, second.sessionId), targetSessionId: second.sessionId });
        expect(events.every((event) => event.sessionId === second.sessionId)).toBe(true);
        expect(f.runtimeFactory).toHaveBeenCalledTimes(1);
        expect(await f.rpc("session.startTurn", input, "start-second")).toEqual(result);
        expect(f.runtimeFactory).toHaveBeenCalledTimes(1);
        await expect(f.rpc("session.startTurn", { ...input, sessionId: f.host.legacySessionId }, "start-second")).rejects.toMatchObject({ code: "COMMAND_ID_REUSED" });
        await expect(f.rpc("session.startTurn", { ...input, prompt: "changed" }, "start-second")).rejects.toMatchObject({ code: "COMMAND_ID_REUSED" });
    });
    it("accepts an interrupt whose expectedRevision trails a streaming session but never one ahead of the Host", async () => {
        const f = await fixture();
        const id = f.host.legacySessionId;
        // Simulate the streaming race: every appended timeline item advances the
        // session revision, so the client's replica snapshot trails the Host.
        f.store.db.prepare("UPDATE sessions SET revision=revision+5 WHERE id=?").run(id);
        const trailing = (f.store.getSession(id)!.revision ?? 0) - 5;
        expect(await f.rpc("session.interrupt", { sessionId: id, expectedRevision: trailing }, "trailing-interrupt")).toMatchObject({ sessionId: id, status: "already_terminal", receipt: { state: "completed" } });
        await expect(f.rpc("session.interrupt", { sessionId: id, expectedRevision: (f.store.getSession(id)!.revision ?? 0) + 1 }, "ahead-interrupt")).rejects.toMatchObject({ code: "SESSION_REVISION_CONFLICT" });
        // startTurn and approval.respond keep the exact-match guard.
        await expect(f.rpc("session.startTurn", { sessionId: id, prompt: "stale", expectedRevision: trailing }, "stale-start")).rejects.toMatchObject({ code: "SESSION_REVISION_CONFLICT" });
    });
    it("requires a Turn from negotiated interrupt callers and retains earlier untargeted receipts", async () => {
        const f = await fixture();
        const input = { sessionId: f.host.legacySessionId };
        const older = f.context("writer", { protocolVersion: 2 });
        const current = f.context("writer", { protocolVersion: 2, capabilities: new Set([SESSION_CATALOG_CAPABILITY, TURN_INTERRUPT_TARGET_CAPABILITY]) });
        const prior = await f.rpc("session.interrupt", input, "old-interrupt", older);
        expect(prior).toMatchObject({ status: "already_terminal", receipt: { state: "completed" } });
        await expect(f.rpc("session.interrupt", input, "old-interrupt", current)).resolves.toEqual(prior);
        await expect(f.rpc("session.interrupt", input, "missing-target", current)).rejects.toMatchObject({ code: "INTERRUPT_TARGET_REQUIRED" });
        await expect(f.rpc("session.interrupt", {}, "missing-target-legacy-shape", current)).rejects.toMatchObject({ code: "INTERRUPT_TARGET_REQUIRED" });
        expect(f.store.getCommandReceipt("writer", "missing-target")).toBeUndefined();
        expect(f.store.getCommandReceipt("writer", "missing-target-legacy-shape")).toBeUndefined();
    }, 15_000);
    it("rechecks the exact interrupt target after an awaited load and replays only its original receipt", async () => {
        const active = new Map<string, ReturnType<typeof barrier<ProviderOutcome>>>();
        const nativeInterrupt = vi.fn<NonNullable<ProviderAdapter["deliverControl"]>>().mockResolvedValue({
            status: "delivered", evidence: { kind: "native-ack", sourceId: "original-interrupt" },
        });
        const f = await fixture({ runtimeOptions: ({ workspace }) => ({
            canReleaseWorkspace: () => true,
            adapter: { provider: "codex", workspace: workspace.canonicalRoot,
                status: async () => ({ provider: "codex", transport: "deterministic", adapterVersion: "fixture", executable: "fixture",
                    runtimeVersion: "fixture-1", workspace: workspace.canonicalRoot, sandboxRequired: true }),
                preflight: async () => { throw new Error("Paid preflight forbidden"); },
                runTurn: (turnId) => {
                    const finished = barrier<ProviderOutcome>();
                    active.set(turnId, finished);
                    return finished.promise;
                },
                interrupt: async () => "unavailable", respondApproval: () => false, deliverControl: nativeInterrupt,
            },
        }) }, true, true);
        const sessionId = (await f.create("interrupt-session")).session.sessionId;
        const context = f.context("writer", { protocolVersion: 2, capabilities: new Set([SESSION_CATALOG_CAPABILITY, TURN_INTERRUPT_TARGET_CAPABILITY]) });
        const entered = barrier<void>();
        const release = barrier<void>();
        const queue = new HostTurnQueue({ store: f.store, admissionReady: () => false,
            promote: async () => { throw new Error("Test controls queue admission"); } });
        queue.start(); cleanup.push(() => queue.seal());
        const start = async (commandId: string) => {
            const result = await f.rpc("session.startTurn", { sessionId, prompt: commandId }, commandId, context) as { turnId: string };
            await vi.waitFor(() => expect(active.has(result.turnId)).toBe(true));
            return result.turnId;
        };
        const finish = (turnId: string, status: "completed" | "cancelled") => active.get(turnId)?.resolve({
            status, providerSessionId: "interrupt-fixture-thread", evidence: { kind: "native-terminal", sourceId: `terminal-${turnId}` },
        });
        try {
            expect(f.host.capabilities()).toContain(TURN_INTERRUPT_TARGET_CAPABILITY);
            const first = await start("first-turn");
            const runtime = f.host.registry.loaded(sessionId) as SessionOrchestrator;
            const load = f.host.registry.ensureLoaded.bind(f.host.registry);
            const loading = vi.spyOn(f.host.registry, "ensureLoaded").mockImplementationOnce(async (...args) => {
                entered.resolve();
                await release.promise;
                return load(...args);
            });
            const input = { sessionId, turnId: first, expectedRevision: 0 };
            const late = expect(f.rpc("session.interrupt", input, "delayed-interrupt", context))
                .rejects.toMatchObject({ code: "INTERRUPT_TARGET_NOT_ACTIVE", retryable: false });
            await entered.promise;
            loading.mockRestore();

            const accepted = await f.rpc("session.interrupt", input, "original-interrupt", context);
            expect(accepted).toMatchObject({ turnId: first, status: "accepted", receipt: { commandId: "original-interrupt" } });
            await runtime.worker.drainDispatch();
            expect(nativeInterrupt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ flyxTurnId: first }),
                { kind: "interrupt_turn", reason: "user_interrupt" });
            finish(first, "cancelled");
            await runtime.worker.drainOperations();

            const second = await start("second-turn");
            f.store.commitEvent(sessionId, "approval.requested", { approvalId: "second-approval" }, {
                activityState: "waiting_approval", turnId: second, turnStatus: "waiting_approval",
                approval: { approvalId: "second-approval", sessionId, turnId: second, toolUseId: "second-tool", version: 0,
                    status: "pending", request: { toolName: "Bash", input: { command: "git status" } }, createdAt: new Date().toISOString() },
            });
            queue.enqueue({ authSubjectId: "writer", commandId: "next-queue", requestHash: "fixture-queue" }, { sessionId, prompt: "Next task" });
            const before = f.store.getSnapshot(sessionId);
            release.resolve();
            await late;
            await expect(f.rpc("session.interrupt", { turnId: first }, "missing-session", context)).rejects.toMatchObject({ code: "INVALID_PARAMS" });
            await expect(f.rpc("session.interrupt", input, "already-ended", context)).rejects.toMatchObject({ code: "INTERRUPT_TARGET_NOT_ACTIVE" });
            await expect(f.rpc("session.interrupt", { ...input, turnId: second }, "original-interrupt", context)).rejects.toMatchObject({ code: "COMMAND_ID_REUSED" });
            const prior = f.store.getCommandReceipt("writer", "original-interrupt")!;
            expect(await f.rpc("session.interrupt", input, "original-interrupt", context)).toMatchObject({
                turnId: first, receipt: { commandId: "original-interrupt", state: prior.state },
            });
            expect(await f.rpc("command.getReceipt", { commandId: "original-interrupt" }, undefined, context))
                .toMatchObject({ found: true, response: { turnId: first } });
            expect(f.store.getCommandReceipt("writer", "delayed-interrupt")).toBeUndefined();
            expect(runtime.execution.forCommand("writer", "delayed-interrupt")).toEqual([]);
            expect(f.store.getSnapshot(sessionId)).toEqual(before);
            expect(before).toMatchObject({ activeTurn: { id: second, status: "waiting_approval" },
                pendingApprovals: [{ approvalId: "second-approval", status: "pending", version: 0 }] });
            expect(queue.list(sessionId)).toMatchObject({ paused: false, items: [{ state: "queued" }] });
            expect(nativeInterrupt).toHaveBeenCalledTimes(1);
        } finally {
            release.resolve();
            for (const turnId of active.keys()) finish(turnId, "completed");
            await (f.host.registry.loaded(sessionId) as SessionOrchestrator | undefined)?.worker.drainOperations();
        }
    }, 15_000);
    it("reads persisted terminal receipts for unloaded/archived targets and never crosses V1 hashes", async () => {
        const f = await fixture();
        const second = (await f.create("second")).session;
        const input = { sessionId: second.sessionId, prompt: "original" };
        f.store.putCommandReceipt({ authSubjectId: "writer", commandId: "known", method: "session.startTurn", requestFormatVersion: 2, targetSessionId: second.sessionId, requestHash: f.host.registry.hashRequest("session.startTurn", input, second.sessionId), state: "completed", response: { status: "completed" } });
        await f.rpc("session.archive", { sessionId: second.sessionId, expectedRevision: f.host.registry.get(second.sessionId).revision }, "archive");
        expect(await f.rpc("session.startTurn", input, "known")).toMatchObject({ sessionId: second.sessionId, status: "completed", receipt: { state: "completed" } });
        f.store.putCommandReceipt({ authSubjectId: "writer", commandId: "legacy", method: "session.startTurn", requestFormatVersion: 1, targetSessionId: second.sessionId, requestHash: hashCommandRequest("session.startTurn", { prompt: "original" }), state: "completed", response: { status: "completed" } });
        await expect(f.rpc("session.startTurn", input, "legacy")).rejects.toMatchObject({ code: "COMMAND_ID_REUSED" });
        expect(f.runtimeFactory).not.toHaveBeenCalled();
    });
    it("rechecks actor authority after an awaited shared load and rejects client paths/extra payload fields", async () => {
        const gate = barrier<CatalogExecutionRuntime>();
        let captured!: SessionRuntimeContext;
        const f = await fixture({ runtimeFactory: (context) => { captured = context; return gate.promise; } });
        const id = f.host.legacySessionId;
        const pending = f.rpc("session.interrupt", { sessionId: id }, "wait");
        const denied = expect(pending).rejects.toMatchObject({ code: "DEVICE_REVOKED" });
        await tick();
        f.store.db.prepare("UPDATE devices SET revoked_at=? WHERE id='writer'").run(new Date().toISOString());
        gate.resolve(new EngineRuntime(captured));
        await denied;
        const fresh = await fixture();
        await expect(fresh.rpc("session.startTurn", { sessionId: fresh.host.legacySessionId, prompt: "hello", cwd: "/arbitrary-client" }, "path")).rejects.toMatchObject({ code: "INVALID_PARAMS" });
        expect(fresh.runtimeFactory).not.toHaveBeenCalled();
    });
    it("rechecks the requested execution capability after an awaited load before accepting or dispatching a Turn", async () => {
        const gate = barrier<CatalogExecutionRuntime>();
        let captured!: SessionRuntimeContext;
        const f = await fixture({ runtimeFactory: (context) => { captured = context; return gate.promise; } });
        const id = f.host.legacySessionId;
        const pending = f.rpc("session.startTurn", { sessionId: id, prompt: "revoked capability" }, "revoked-capability");
        const denied = expect(pending).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNVERIFIED" });
        await tick();
        f.host.providers.recordVerification("instance-claude", { state: "verified", runtimeVersion: "fixture", capabilities: ["interrupt"] });
        const runtime = new EngineRuntime(captured);
        gate.resolve(runtime);
        await denied;
        expect(runtime.startTurn).not.toHaveBeenCalled();
        expect(f.store.getCommandReceipt("writer", "revoked-capability")).toBeUndefined();
        expect(f.store.getActiveTurn(id)).toBeUndefined();
    });
    it("journals accepted runtime-close before its effect, reports unknown stop, and never replays it", async () => {
        const f = await fixture();
        const id = f.host.legacySessionId;
        const runtime = await f.host.registry.ensureLoaded(id) as EngineRuntime;
        const stopped = barrier<RuntimeCloseReport>();
        runtime.closeAndWait.mockImplementation(() => stopped.promise);
        const input = { sessionId: id, expectedRevision: f.host.registry.get(id).revision };
        const close = f.rpc("session.closeRuntime", input, "close-runtime");
        await tick();
        expect(f.store.getCommandReceipt("writer", "close-runtime")?.state).toBe("accepted");
        expect(f.host.catalog.runtimeCloseForSession(id)?.state).toBe("accepted");
        expect(await f.rpc("session.closeRuntime", input, "close-runtime")).toMatchObject({ receipt: { state: "accepted" } });
        expect(runtime.closeAndWait).toHaveBeenCalledTimes(1);
        stopped.resolve({ closed: true, producerStopped: false, clean: false, state: "recovery_required" });
        expect(await close).toMatchObject({ session: { residency: "blocked" }, receipt: { state: "outcome_unknown" } });
        expect(await f.rpc("session.closeRuntime", input, "close-runtime")).toMatchObject({ receipt: { state: "outcome_unknown" } });
        expect(runtime.closeAndWait).toHaveBeenCalledTimes(1);
        await expect(f.host.registry.ensureLoaded(id)).rejects.toMatchObject({ code: "RECOVERY_BLOCKED" });
    });
    it("blocks all restored writes/loads while history remains readable and never closes the shared writer", async () => {
        const f = await fixture();
        const id = f.host.legacySessionId;
        f.store.db.prepare("INSERT INTO host_state VALUES('restore_readiness',?,?)").run(JSON.stringify({ state: "ready" }), new Date().toISOString());
        expect(SessionSnapshotV2Schema.parse(await f.rpc("session.getSnapshot", { sessionId: id })).session.residency).toBe("blocked");
        await expect(f.rpc("session.rename", { sessionId: id, expectedRevision: 1, title: "blocked" }, "restore")).rejects.toMatchObject({ code: "RESTORE_EXTERNAL_STATE_UNVERIFIED" });
        await expect(f.host.registry.ensureLoaded(id)).rejects.toMatchObject({ code: "RECOVERY_BLOCKED" });
        expect(f.runtimeFactory).not.toHaveBeenCalled();
        const close = vi.spyOn(f.store, "close");
        await f.host.closeAndWait();
        expect(close).not.toHaveBeenCalled();
        f.owner.assertActive();
    });
    it("requires Provider capability evidence and approval authority does not require session:write", async () => {
        const f = await fixture();
        const id = f.host.legacySessionId;
        f.host.providers.recordVerification("instance-claude", { state: "unverified", capabilities: [] });
        await expect(f.rpc("session.startTurn", { sessionId: id, prompt: "hello" }, "unverified")).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNVERIFIED" });
        expect(f.store.getCommandReceipt("writer", "unverified")).toBeUndefined();
        f.host.providers.recordVerification("instance-claude", { state: "verified", runtimeVersion: "fixture", capabilities: ["interactiveApprovals"] });
        expect(await f.rpc("approval.respond", { sessionId: id, approvalId: "old", action: "deny" }, "approval-only", f.context("approver"))).toMatchObject({ sessionId: id, receipt: { state: "completed" } });
    });
    it("opens Views and reads Interaction directories for unloaded Sessions without starting a Provider", async () => {
        const f = await fixture({}, true);
        const second = (await f.create("history")).session;
        const id = second.sessionId;
        f.store.commitEvent(id, "assistant.message.completed", { itemId: "saved", text: `history ${f.providerRoot}`, dispatchContext: { nativeRequestId: "private-request" } }, { providerSessionId: "private-conversation" });
        const viewOwner = { subjectId: "writer", leaseId: "lease-one", generation: 1 };
        const connection = f.host.views!.connect(viewOwner, new JsonTimelineBudget(), () => f.host.assertActorSession("writer", id, "session:read"));
        cleanup.push(() => connection.close());
        const context = f.context("writer", { viewOwner: () => viewOwner, openView: (request) => connection.openView(request, async () => { }).response });
        const opened = await f.rpc("session.openView", { sessionId: id, tailLimit: 20 }, undefined, context) as {
            snapshot: unknown;
        };
        expect(opened.snapshot).toMatchObject({ session: { sessionId: id, nativeSessionAvailable: true }, pendingInteractions: [] });
        expect(await f.host.interactionsForSession(id)!.rpc("interaction.list", { sessionId: id }, { authSubjectId: "writer" })).toEqual({ interactions: [], hasMore: false });
        expect(JSON.stringify(opened)).not.toContain("private-conversation");
        expect(JSON.stringify(opened)).not.toContain("private-request");
        expect(f.runtimeFactory).not.toHaveBeenCalled();
        await f.rpc("session.archive", { sessionId: id, expectedRevision: f.host.registry.get(id).revision }, "archive-history");
        expect(f.host.views!.ready(id)).toBe(true);
    });
    it("constructs the actual shared Orchestrator with the global Views and closes only its Session", async () => {
        let runtime: SessionOrchestrator | undefined;
        const f = await fixture({ runtimeFactory: (context, services) => {
                const adapter: ProviderAdapter = { provider: context.session.provider, workspace: context.workspace.canonicalRoot, status: async () => ({ provider: context.session.provider, transport: "deterministic", adapterVersion: "fixture", executable: "fixture", runtimeVersion: "fixture", workspace: context.workspace.canonicalRoot, sandboxRequired: true }), preflight: async () => { throw new Error("Paid preflight forbidden"); }, runTurn: async () => { throw new Error("Real Provider forbidden"); }, interrupt: async () => "already_terminal", respondApproval: () => false };
                runtime = new SessionOrchestrator({ owner: context.owner, store: context.store, sessionId: context.session.sessionId, ownsStore: false, recoverOnStart: false, runtimeId: context.runtimeId, workspace: context.workspace.canonicalRoot, checkoutRoot: context.workspace.worktreeRoot, provider: context.session.provider, adapter, ...(services.views ? { hostViews: services.views } : {}) });
                return runtime;
            } });
        const loaded = await f.host.registry.ensureLoaded(f.host.legacySessionId);
        expect(loaded).toBe(runtime);
        expect(runtime!.views).toBe(f.host.views);
        expect(runtime!.checkoutRoot).toBe(f.checkout);
        expect(await f.rpc("session.closeRuntime", { sessionId: f.host.legacySessionId, expectedRevision: f.host.registry.get(f.host.legacySessionId).revision }, "real-close")).toMatchObject({ session: { residency: "unloaded" }, receipt: { state: "completed" } });
        expect(f.store.db.open).toBe(true);
        expect(f.host.views!.ready(f.host.legacySessionId)).toBe(true);
        f.owner.assertActive();
    });
    it("keeps the Server/Gateway legacy facade read-only and delegates global lifecycle without a default worker", async () => {
        const f = await fixture();
        const legacy = f.host.legacyHost;
        expect(legacy.sessionId).toBe(f.host.legacySessionId);
        expect(legacy.workspace).toBe(f.providerRoot);
        expect(legacy.checkoutRoot).toBe(f.checkout);
        expect(legacy.publicSnapshot().session.workspaceId).toBe("default");
        expect(legacy.snapshot().session.id).toBe(f.host.legacySessionId);
        expect((await legacy.providerStatus()).runtimeVersion).toBe("fixture-1");
        await legacy.gitStatus();
        legacy.timeline();
        await expect(legacy.startTurn("writer", "fallback", "hello")).rejects.toMatchObject({ code: "SESSION_ROUTING_REQUIRED" });
        expect(f.runtimeFactory).not.toHaveBeenCalled();
        const closeTransport = vi.fn(async () => { expect(f.store.db.open).toBe(true); });
        legacy.registerTransportShutdown(closeTransport);
        const first = legacy.closeAndWait();
        expect(legacy.closeAndWait()).toBe(first);
        expect(await first).toMatchObject({ clean: true });
        expect(closeTransport).toHaveBeenCalledTimes(1);
        expect(f.store.db.open).toBe(true);
    });
    it("rejects a foreign runtime without stopping the other Session or closing the shared writer", async () => {
        let first: EngineRuntime | undefined;
        const f = await fixture({ runtimeFactory: (context) => first ??= new EngineRuntime(context) });
        await f.host.registry.ensureLoaded(f.host.legacySessionId);
        const second = (await f.create("second")).session;
        await expect(f.host.registry.ensureLoaded(second.sessionId)).rejects.toMatchObject({ code: "CATALOG_RUNTIME_BINDING_INVALID" });
        expect(first!.closeAndWait).not.toHaveBeenCalled();
        expect(f.host.registry.loaded(f.host.legacySessionId)).toBe(first);
        expect(f.host.catalog.requireSession(second.sessionId).residency).toBe("blocked");
        expect(f.store.db.open).toBe(true);
        f.owner.assertActive();
    });
    it("uses the actual unpaid native preparation path, journals a bounded close during loading and keeps a late result blocked", async () => {
        const prepared = barrier<NativeBoundaryAssessment>();
        const started = barrier<void>();
        const preflight = vi.spyOn(ClaudeAdapter.prototype, "preflight").mockImplementation(async () => { throw new Error("Paid preflight forbidden"); });
        const f = await fixture({ runtimeCloseDeadlineMs: 5, runtimeOptions: () => ({ nativeBoundaryFactory: async () => { started.resolve(); return prepared.promise; } }) }, false, true);
        const id = f.host.legacySessionId;
        const loading = f.rpc("session.interrupt", { sessionId: id }, "preparing");
        const rejected = expect(loading).rejects.toThrow();
        await started.promise;
        try {
            const close = await f.rpc("session.closeRuntime", { sessionId: id, expectedRevision: f.host.registry.get(id).revision }, "bounded-close") as CatalogMutationResponse;
            expect(close.receipt.state).toBe("outcome_unknown");
            expect(close.session.residency).toBe("blocked");
            expect(f.host.catalog.runtimeCloseForSession(id)?.runtimeId).toBeTypeOf("string");
            expect(preflight).not.toHaveBeenCalled();
            expect(f.store.db.open).toBe(true);
        }
        finally {
            prepared.resolve({ ready: false, code: "NATIVE_BOUNDARY_BACKEND_UNAVAILABLE", summary: { ready: false, code: "NATIVE_BOUNDARY_BACKEND_UNAVAILABLE", platform: process.platform } });
            await rejected;
            preflight.mockRestore();
        }
        expect(f.host.catalog.runtimeCloseForSession(id)?.state).toBe("outcome_unknown");
        await expect(f.host.registry.ensureLoaded(id)).rejects.toMatchObject({ code: "RECOVERY_BLOCKED" });
    });
    it("rejects a duplicate graph and bounds an uncertain global drain", async () => {
        const f = await fixture({ globalServices: [{ drain: () => new Promise(() => { }), seal: vi.fn() }] });
        await expect(createHostCatalogBindings({ store: f.store, owner: f.owner, configuration: f.configuration })).rejects.toMatchObject({ code: "CATALOG_ALREADY_OPEN" });
        const closing = f.host.closeAndWait(5);
        expect(f.host.closeAndWait(5000)).toBe(closing);
        expect(await closing).toContainEqual(expect.objectContaining({ clean: false, state: "recovery_required" }));
        expect(f.host.capabilities()).toEqual([]);
        expect(f.store.db.open).toBe(true);
    });
    it("fences late successful stop settlement at the Catalog deadline while admitted Recovery remains available", async () => {
        const f = await fixture({}, false, false, true);
        const id = f.host.legacySessionId;
        const runtime = await f.host.registry.ensureLoaded(id) as EngineRuntime;
        const stop = barrier<RuntimeCloseReport>();
        runtime.closeAndWait.mockImplementation(() => stop.promise);
        const listener = vi.fn();
        f.host.registry.subscribe(id, listener);
        const event = f.host.registry.readEvents(id).events[0]!;
        expect(await f.host.closeAndWait(5)).toContainEqual(expect.objectContaining({ clean: false, producerStopped: false }));
        expect(f.host.catalog.requireSession(id).residency).toBe("closing");
        const residency = vi.spyOn(f.host.catalog, "setResidency");
        stop.resolve(clean);
        await tick();
        expect(residency).not.toHaveBeenCalled();
        expect(f.host.registry.resolve(id).session.residency).toBe("closing");
        for (const callback of runtime.listeners) callback(event);
        expect(listener).not.toHaveBeenCalled();
        f.host.registry.publishCommittedEvents([event]);
        expect(listener).toHaveBeenCalledOnce();
        f.host.sealBeforeStoreClose();
        f.host.sealBeforeStoreClose();
        expect(runtime.sealBeforeStoreClose).toHaveBeenCalledOnce();
        f.host.registry.publishCommittedEvents([event]);
        expect(listener).toHaveBeenCalledOnce();
        expect(f.owner.retainedReason).toBe("Catalog shutdown has unverified Session or service work");
        f.owner.assertActive();
        expect(() => f.owner.release()).toThrow("retained");
    });
    it("fences a factory result returned after shared Store closure without any late SQL or publication", async () => {
        const gate = barrier<CatalogExecutionRuntime>();
        let captured!: SessionRuntimeContext;
        const f = await fixture({ runtimeFactory: (context) => { captured = context; return gate.promise; } });
        const id = f.host.legacySessionId;
        const listener = vi.fn();
        f.host.registry.subscribe(id, listener);
        const event = f.host.registry.readEvents(id).events[0]!;
        const loading = f.host.registry.ensureLoaded(id);
        const rejected = expect(loading).rejects.toMatchObject({ code: "HOST_CLOSING" });
        await tick();
        const runtime = new EngineRuntime(captured);
        runtime.closeAndWait.mockImplementation(async () => { expect(runtime.sealBeforeStoreClose).toHaveBeenCalledOnce(); return clean; });
        expect(await f.host.closeAndWait(5)).toContainEqual(expect.objectContaining({ clean: false }));
        expect(f.host.catalog.requireSession(id).residency).toBe("closing");
        const sql = vi.spyOn(f.store.db, "prepare");
        f.host.sealBeforeStoreClose();
        f.store.close();
        const residency = vi.spyOn(f.host.catalog, "setResidency");
        gate.resolve(runtime);
        await rejected;
        await tick();
        f.host.registry.publishCommittedEvents([event]);
        expect(sql).not.toHaveBeenCalled();
        expect(residency).not.toHaveBeenCalled();
        expect(listener).not.toHaveBeenCalled();
        expect(runtime.closeAndWait).toHaveBeenCalledOnce();
        expect(runtime.sealBeforeStoreClose).toHaveBeenCalledOnce();
    });
    it("guards the Catalog close continuation when the final fence overtakes its own deadline", async () => {
        const f = await fixture();
        const runtime = await f.host.registry.ensureLoaded(f.host.legacySessionId) as EngineRuntime;
        const stop = barrier<RuntimeCloseReport>();
        runtime.closeAndWait.mockImplementation(() => stop.promise);
        const closing = f.host.closeAndWait(5000);
        await tick();
        f.host.sealBeforeStoreClose();
        f.store.close();
        const sql = vi.spyOn(f.store.db, "prepare");
        stop.resolve(clean);
        expect(await closing).toContainEqual(expect.objectContaining({ clean: false, producerStopped: false }));
        expect(sql).not.toHaveBeenCalled();
        expect(runtime.sealBeforeStoreClose).toHaveBeenCalledOnce();
    });
    it("leaves the accepted runtime-close journal unchanged when its stop proof arrives after the final fence", async () => {
        const f = await fixture({ runtimeCloseDeadlineMs: 5000 });
        const id = f.host.legacySessionId;
        const runtime = await f.host.registry.ensureLoaded(id) as EngineRuntime;
        const stop = barrier<RuntimeCloseReport>();
        runtime.closeAndWait.mockImplementation(() => stop.promise);
        const command = f.rpc("session.closeRuntime", { sessionId: id, expectedRevision: f.host.registry.get(id).revision }, "late-command");
        const rejected = expect(command).rejects.toMatchObject({ code: "HOST_CLOSING" });
        await tick();
        expect(await f.host.closeAndWait(5)).toContainEqual(expect.objectContaining({ clean: false }));
        expect(f.store.getCommandReceipt("writer", "late-command")?.state).toBe("accepted");
        expect(f.host.catalog.runtimeCloseForSession(id)?.state).toBe("accepted");
        expect(f.host.catalog.requireSession(id).residency).toBe("closing");
        f.host.sealBeforeStoreClose();
        f.store.close();
        const sql = vi.spyOn(f.store.db, "prepare");
        const settlement = vi.spyOn(f.host.catalog, "settleRuntimeClose");
        stop.resolve(clean);
        await rejected;
        expect(sql).not.toHaveBeenCalled();
        expect(settlement).not.toHaveBeenCalled();
    });
    it("fences actual late native preparation before closing SQL and never invokes paid preflight", async () => {
        const prepared = barrier<NativeBoundaryAssessment>();
        const started = barrier<void>();
        const preflight = vi.spyOn(ClaudeAdapter.prototype, "preflight").mockImplementation(async () => { throw new Error("Paid preflight forbidden"); });
        const f = await fixture({ runtimeOptions: () => ({ nativeBoundaryFactory: async () => { started.resolve(); return prepared.promise; } }) }, false, true);
        const loading = f.host.registry.ensureLoaded(f.host.legacySessionId);
        const rejected = expect(loading).rejects.toThrow();
        await started.promise;
        try {
            expect(await f.host.closeAndWait(5)).toContainEqual(expect.objectContaining({ clean: false }));
            f.host.sealBeforeStoreClose();
            f.store.close();
            const sql = vi.spyOn(f.store.db, "prepare");
            prepared.resolve({ ready: false, code: "NATIVE_BOUNDARY_BACKEND_UNAVAILABLE", summary: { ready: false, code: "NATIVE_BOUNDARY_BACKEND_UNAVAILABLE", platform: process.platform } });
            await rejected;
            await tick();
            expect(sql).not.toHaveBeenCalled();
            expect(preflight).not.toHaveBeenCalled();
        } finally {
            prepared.resolve({ ready: false, code: "NATIVE_BOUNDARY_BACKEND_UNAVAILABLE", summary: { ready: false, code: "NATIVE_BOUNDARY_BACKEND_UNAVAILABLE", platform: process.platform } });
            await rejected;
            preflight.mockRestore();
        }
    });
    it("does not advertise or install007 until the central runner declares its validated shape", async () => {
        const owner = createTestHostOwner();
        const store = new SqliteStore(":memory:", { mode: "test-fixture", fixtureSchema: FROZEN_V6_SCHEMA });
        cleanup.push(() => { store.close(); owner.release(); });
        const before = store.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all();
        await expect(createHostCatalogBindings({ owner, store, configuration: {} })).rejects.toMatchObject({ code: "CATALOG_SCHEMA_UNAVAILABLE" });
        expect(store.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all()).toEqual(before);
    });
});


describe("admitted Catalog authorization continuations", () => {
    it("captures only while open and rechecks exact current SQL authority during logical close", async () => {
        const grants = vi.fn((_subject: string, target: { session: { sessionId: string } }, scope: string) => { expect(target.session.sessionId).toBe(sessionId); expect(scope).toBe("session:write"); });
        let sessionId = ""; const f = await fixture({ assertSessionAccess: grants }); sessionId = f.host.legacySessionId;
        const continuation = f.host.captureSessionAuthorization("writer", sessionId, "session:write");
        await f.host.closeAndWait(100); expect(f.store.db.open).toBe(true); expect(f.host.ready).toBe(false);
        expect(() => f.host.assertActorSession("writer", sessionId, "session:write")).toThrow("HOST_CLOSED");
        expect(() => f.host.captureSessionAuthorization("writer", sessionId, "session:write")).toThrow("HOST_CLOSED");
        expect(() => continuation()).not.toThrow(); expect(grants).toHaveBeenCalledTimes(2);
        expect(f.runtimeFactory).not.toHaveBeenCalled();
    });

    it.each(["revoked", "expired", "scope", "host", "grant", "resource"])("denies current %s changes through an already captured continuation", async (changed) => {
        let allowed = true; const grant = vi.fn(() => { if (!allowed) throw Object.assign(new Error("Grant revoked"), { code: "FORBIDDEN" }); });
        const f = await fixture({ assertSessionAccess: grant }); const id = f.host.legacySessionId;
        const continuation = f.host.captureSessionAuthorization("writer", id, "session:write"); await f.host.closeAndWait(100);
        if (changed === "revoked") f.store.db.prepare("UPDATE devices SET revoked_at='2026-10-15T00:00:00Z' WHERE id='writer'").run();
        if (changed === "expired") f.store.db.prepare("UPDATE devices SET expires_at='2020-01-01T00:00:00Z' WHERE id='writer'").run();
        if (changed === "scope") f.store.db.prepare("UPDATE devices SET scopes_json='[\"session:read\"]' WHERE id='writer'").run();
        if (changed === "host") f.store.db.prepare("UPDATE devices SET host_id='different-host' WHERE id='writer'").run();
        if (changed === "grant") allowed = false;
        if (changed === "resource") f.host.catalog.putProvider({ ...f.host.catalog.provider("instance-claude")!, config: { ...f.host.catalog.provider("instance-claude")!.config, model: "different" } });
        expect(() => continuation()).toThrow(changed === "grant" ? "Grant revoked" : changed === "scope" ? "SCOPE_REQUIRED" : changed === "resource" ? "SESSION_BINDING_CHANGED" : "DEVICE_REVOKED");
        expect(f.runtimeFactory).not.toHaveBeenCalled();
    });

    it("checks Store-open and owner-current guards before any continuation SQL", async () => {
        const f = await fixture(); const continuation = f.host.captureSessionAuthorization("writer", f.host.legacySessionId, "session:write");
        await f.host.closeAndWait(100); f.owner.release(); const sql = vi.spyOn(f.store.db, "prepare");
        expect(() => continuation()).toThrow(expect.objectContaining({ code: "HOST_OWNER_LOST" })); expect(sql).not.toHaveBeenCalled();
        f.store.close(); expect(() => continuation()).toThrow("HOST_CLOSED"); expect(sql).not.toHaveBeenCalled();
    });
});
