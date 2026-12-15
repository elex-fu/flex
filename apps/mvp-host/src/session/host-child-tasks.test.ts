import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_TASK_RESULT_EXCERPT_LIMIT, CreateChildTaskResponseSchema, HOST_CHILD_TASK_CAPABILITY,
  ListChildTasksResponseSchema, ListSessionsV2ResponseSchema, SESSION_CATALOG_CAPABILITY } from "@flyx/mvp-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessError } from "../auth/connection-authorizer.js";
import { createHostCatalogBindings, type CatalogRpcContext, type HostCatalog, type HostCatalogOptions } from "../catalog/host-catalog.js";
import { HostOwnerLock } from "../lifecycle/host-owner.js";
import type { TurnRow } from "../storage/db.js";
import { ExecutionStore } from "../storage/execution-store.js";
import { openOwned } from "../storage/open-store.js";
import { rawWorkspaceGitQuery } from "../test-support/managed-git-fixtures.js";
import { HostTurnQueue } from "./host-turn-queue.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(grants: Pick<HostCatalogOptions, "assertSessionAccess" | "assertWorkspaceAccess"> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "flyx-child-tasks-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const parentRoot = join(root, "parent"), childRoot = join(root, "managed-child"), unrelatedRoot = join(root, "unrelated");
  const data = join(root, "data"), identityDirectory = join(data, "identity"), databasePath = join(data, "host.sqlite");
  mkdirSync(identityDirectory, { recursive: true, mode: 0o700 });
  execFileSync("git", ["init", "--quiet", parentRoot]);
  execFileSync("git", ["-C", parentRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "Fixture"]);
  execFileSync("git", ["-C", parentRoot, "worktree", "add", "--quiet", "--detach", childRoot]);
  execFileSync("git", ["init", "--quiet", unrelatedRoot]);
  const configuration: HostCatalogOptions["configuration"] = {
    workspaces: [{ workspaceId: "parent-ws", repositoryId: "parent-repo", root: parentRoot }, { workspaceId: "unrelated-ws", root: unrelatedRoot }],
    providerInstances: [{ providerInstanceId: "configured-provider", provider: "codex", executable: process.execPath }],
  };

  async function open() {
    const owner = HostOwnerLock.acquire({ databasePath, identityDirectory, coordinationDirectory: join(root, "coordination") });
    const store = openOwned({ databasePath, owner });
    let host: HostCatalog | undefined;
    const queue = new HostTurnQueue({ store, pollMs: 10, admissionReady: () => false,
      publish: (event) => host?.registry.publishCommittedEvents([event]), promote: (item) => host!.promoteQueuedTurn(item) });
    const runtimeFactory = vi.fn(() => { throw new Error("Test must not start a Provider"); });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      queue.seal();
      await queue.drain(100);
      await host?.closeAndWait(500);
      store.close();
      owner.release();
    };
    cleanup.push(close);
    if (!store.getHostIdentityMirror()) store.setHostIdentityMirror({ hostId: "host", fingerprint: "a".repeat(64) });
    for (const [id, scopes] of [["writer", ["session:read", "session:write"]], ["reader", ["session:read"]]] as const) {
      if (!store.getDevice(id)) store.createDevice({ id, scopes: [...scopes], hostId: "host", platform: "test", credentialKind: "browser-session",
        credentialRevision: 1, createdAt: new Date().toISOString() });
    }
    const catalog = await createHostCatalogBindings({ store, owner, configuration, readOnlyGit: rawWorkspaceGitQuery(), turnQueue: queue, runtimeFactory, ...grants,
      initialLegacySession: { workspaceId: "parent-ws", providerInstanceId: "configured-provider" } });
    host = catalog;
    if (!host.catalog.workspace("child-ws")) await host.workspaces.registerWorktree({ workspaceId: "child-ws", root: childRoot, repositoryId: "parent-repo", operationId: "managed-fixture-worktree" });
    const rpc = async (method: string, payload: unknown, commandId?: string, subjectId = "writer", negotiated = true) => {
      const capabilities = new Set([SESSION_CATALOG_CAPABILITY, ...(negotiated ? [HOST_CHILD_TASK_CAPABILITY] : [])]);
      const context: CatalogRpcContext = { subjectId, protocolVersion: 2, capabilities, assertAuthorized: () => {},
        assertSessionScope: (sessionId, scope) => catalog.assertActorSession(subjectId, sessionId, scope), subscribe: async () => ({}), access: async () => ({}) };
      const result = await catalog.dispatchCatalog({ id: "rpc", method, payload, ...(commandId ? { commandId } : {}) }, context);
      expect(result.handled).toBe(true);
      return result.handled ? result.payload : undefined;
    };
    const list = async (input: { sessionId: string; parentTurnId: string }, subjectId = "writer") =>
      ListChildTasksResponseSchema.parse(await rpc("session.listChildTasks", input, undefined, subjectId)).children;
    const accept = (sessionId: string, commandId: string, prompt: string, turnId: string, generation = 1) => store.acceptTurn({
      authSubjectId: "writer", commandId, sessionId, turnId, prompt, generation, requestFormatVersion: 2,
      requestHash: catalog.registry.hashRequest("session.startTurn", { sessionId, prompt }, sessionId),
    }).turn;
    const record = (turn: TurnRow, status: "completed" | "outcome_unknown", receiptResult?: string, resultItem = receiptResult) => {
      store.commitEvent(turn.sessionId, "turn.reconciled", { turnId: turn.id }, {
        activityState: status === "completed" ? "idle" : "outcome_unknown", turnId: turn.id, turnStatus: status,
        commandReceipt: { authSubjectId: "writer", commandId: turn.commandId, requestHash: turn.requestHash, state: status,
          response: { turnId: turn.id, status, ...(receiptResult ? { result: receiptResult } : {}) }, required: true },
        ...(resultItem ? { timeline: { itemId: `result-${turn.id}`, kind: "system" as const, status: "completed", content: { message: resultItem } } } : {}),
      });
    };
    return { accept, close, host, list, queue, record, rpc, runtimeFactory, store };
  }

  return { childRoot, open };
}

function startCommand(store: ReturnType<typeof openOwned>, queueId: string): string {
  return (store.db.prepare("SELECT start_command_id FROM host_turn_queue WHERE queue_id = ?").get(queueId) as { start_command_id: string }).start_command_id;
}

describe("same-Host child tasks", () => {
  it("commits the original child Session, queue item, and parent receipt together after admission", async () => {
    let denyCreatedSession = false;
    const f = await (await fixture({ assertSessionAccess: (_actor, target, scope) => {
      if (denyCreatedSession && scope === "session:write" && target.session.title === "Child task") throw new AccessError("FORBIDDEN", "Child Session is outside the device grant");
    } })).open();
    const sessionId = f.host.legacySessionId;
    f.accept(sessionId, "parent-start", "coordinate a child", "parent-turn");
    const input = { sessionId, parentTurnId: "parent-turn", workspaceId: "child-ws", prompt: "private assignment" };
    const parentUpdates = vi.fn(() => f.store.db.inTransaction);
    f.host.registry.subscribe(sessionId, parentUpdates);
    expect(f.host.capabilities()).toContain(HOST_CHILD_TASK_CAPABILITY);
    await expect(f.rpc("session.createChildTask", input, "create-child", "writer", false)).rejects.toMatchObject({ code: "CAPABILITY_REQUIRED" });
    await expect(f.rpc("session.createChildTask", input, "create-child", "reader")).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
    await expect(f.rpc("session.createChildTask", { ...input, parentTurnId: "unknown-turn" }, "create-child")).rejects.toMatchObject({ code: "CHILD_PARENT_TURN_NOT_FOUND" });
    await expect(f.rpc("session.createChildTask", { ...input, workspaceId: "unrelated-ws" }, "create-child")).rejects.toMatchObject({ code: "CHILD_WORKSPACE_REPOSITORY_MISMATCH" });
    denyCreatedSession = true;
    await expect(f.rpc("session.createChildTask", input, "create-child")).rejects.toMatchObject({ code: "FORBIDDEN" });
    denyCreatedSession = false;
    const detach = f.store.registerCommitHook((events) => {
      if (events.some((event) => event.type === "session.child.created")) throw new Error("roll back parent commit");
    });
    try { await expect(f.rpc("session.createChildTask", input, "create-child")).rejects.toThrow("roll back parent commit"); }
    finally { detach(); }
    expect(f.host.catalog.allSessions()).toHaveLength(1);
    expect(f.store.db.prepare("SELECT queue_id FROM host_turn_queue").all()).toEqual([]);
    expect(f.store.getCommandReceipt("writer", "create-child")).toBeUndefined();
    expect(parentUpdates).not.toHaveBeenCalled();

    const created = CreateChildTaskResponseSchema.parse(await f.rpc("session.createChildTask", input, "create-child"));
    expect(created.child).toMatchObject({ workspaceId: "child-ws", parentTurnId: input.parentTurnId, state: "queued" });
    expect(f.host.catalog.requireSession(created.child.sessionId)).toMatchObject({ title: "Child task", providerInstanceId: "configured-provider", nativeSessionAvailable: false });
    expect(f.store.getSession(created.child.sessionId)?.workspaceId).toBe("child-ws");
    expect(f.queue.list(created.child.sessionId).items).toEqual([expect.objectContaining({ queueId: created.child.queueId, state: "queued" })]);
    expect(parentUpdates).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "session.child.created", payload: { parentTurnId: input.parentTurnId } }));
    expect(parentUpdates).toHaveReturnedWith(false);
    expect(await f.rpc("session.createChildTask", input, "create-child")).toEqual(created);
    await expect(f.rpc("session.createChildTask", { ...input, prompt: "changed" }, "create-child")).rejects.toMatchObject({ code: "COMMAND_ID_REUSED" });
    expect(parentUpdates).toHaveBeenCalledOnce();
    expect(await f.list({ sessionId, parentTurnId: input.parentTurnId })).toEqual([created.child]);
    const childTurn = f.accept(created.child.sessionId, startCommand(f.store, created.child.queueId), input.prompt, "unknown-child-turn");
    f.record(childTurn, "outcome_unknown");
    expect(await f.list({ sessionId, parentTurnId: input.parentTurnId })).toEqual([{
      ...created.child, turnId: childTurn.id, state: "outcome_unknown", reasonCode: "RECOVERY_BLOCKED",
    }]);
    expect(f.runtimeFactory).not.toHaveBeenCalled();
  });

  it("rechecks child workspace grants for original receipt lookup and keeps the parent directory usable", async () => {
    let workspaceRevoked = false;
    const f = await (await fixture({ assertWorkspaceAccess: (_actor, workspaceId) => {
      if (workspaceRevoked && workspaceId === "child-ws") throw new AccessError("FORBIDDEN", "Workspace access was revoked");
    } })).open();
    const sessionId = f.host.legacySessionId;
    const original = f.accept(sessionId, "parent-start", "coordinate a child", "original-parent");
    const parent = { sessionId, parentTurnId: original.id };
    const input = { ...parent, workspaceId: "child-ws", prompt: "restricted child task" };
    const created = CreateChildTaskResponseSchema.parse(await f.rpc("session.createChildTask", input, "child-command"));
    expect(await f.rpc("command.getReceipt", { commandId: "child-command" })).toMatchObject({ found: true, response: created });
    expect(await f.list(parent, "reader")).toEqual([created.child]);
    const alternate = await f.rpc("session.createNew", { workspaceId: "parent-ws", providerInstanceId: "configured-provider", title: "Other session" }, "ordinary-session") as { session: { sessionId: string } };
    await expect(f.list({ sessionId: alternate.session.sessionId, parentTurnId: original.id })).rejects.toMatchObject({ code: "CHILD_PARENT_TURN_NOT_FOUND" });

    workspaceRevoked = true;
    expect(await f.list(parent, "reader")).toEqual([]);
    await expect(f.rpc("command.getReceipt", { commandId: "child-command" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.rpc("session.createChildTask", input, "child-command")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(f.rpc("session.getSnapshot", { sessionId: created.child.sessionId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const visible = [];
    let nextSessionId: string | undefined;
    do {
      const page = ListSessionsV2ResponseSchema.parse(await f.rpc("session.list", { limit: 1, ...(nextSessionId ? { afterSessionId: nextSessionId } : {}) }));
      nextSessionId = page.nextSessionId;
      expect(nextSessionId).not.toBe(created.child.sessionId);
      visible.push(...page.sessions.map((session) => session.sessionId));
    } while (nextSessionId);
    expect(visible).toEqual([sessionId, alternate.session.sessionId].sort());
  });

  it("replays the accepted original child from the same Worktree after restart and preserves its result across later Turns", async () => {
    const fixtureStore = await fixture();
    const f = await fixtureStore.open();
    const sessionId = f.host.legacySessionId;
    const parent = { sessionId, parentTurnId: f.accept(sessionId, "parent-start", "coordinate a child", "parent-turn").id };
    const input = { ...parent, workspaceId: "child-ws", prompt: "return the original result" };
    const created = CreateChildTaskResponseSchema.parse(await f.rpc("session.createChildTask", input, "create-child"));
    const childId = created.child.sessionId;
    const commandId = startCommand(f.store, created.child.queueId);
    const turn = f.accept(childId, commandId, input.prompt, "original-child");
    expect((await f.list(parent))[0]).toMatchObject({ sessionId: childId, turnId: turn.id, state: "queued" });
    // This represents a recovered receipt without prose paired with the original completed result item.
    const result = `Original result in ${fixtureStore.childRoot}. ${"x".repeat(CHILD_TASK_RESULT_EXCERPT_LIMIT)}`;
    f.record(turn, "completed", undefined, result);
    expect(f.queue.list(childId).items[0]?.state).toBe("queued");
    await f.close();

    const reopened = await fixtureStore.open();
    expect(await reopened.rpc("session.createChildTask", input, "create-child")).toEqual(created);
    reopened.queue.start();
    await vi.waitFor(() => expect(reopened.queue.list(childId).items[0]).toMatchObject({ queueId: created.child.queueId, state: "started", turnId: turn.id }));
    const [original] = await reopened.list(parent);
    expect(original).toMatchObject({ sessionId: childId, workspaceId: "child-ws", turnId: turn.id, state: "completed" });
    expect(original?.resultExcerpt).toHaveLength(CHILD_TASK_RESULT_EXCERPT_LIMIT);
    expect(original?.resultExcerpt).toContain("Original result in ..");
    expect(original?.resultExcerpt).not.toContain(fixtureStore.childRoot);
    expect(reopened.host.catalog.workspace("child-ws")).toMatchObject({ kind: "worktree", worktreeRoot: fixtureStore.childRoot, registrationOperationId: "managed-fixture-worktree" });
    expect(new ExecutionStore(reopened.store).forCommand("writer", commandId)).toEqual([expect.objectContaining({ turnId: turn.id, state: "settled" })]);

    const later = reopened.accept(childId, "later-command", "separate follow-up", "later-child", 2);
    reopened.record(later, "outcome_unknown");
    expect(reopened.store.getSession(childId)).toMatchObject({ activeTurnId: later.id, recoveryState: "blocked" });
    expect(await reopened.list(parent)).toEqual([original]);
    expect(reopened.store.db.prepare("SELECT id FROM turns WHERE session_id = ? ORDER BY generation").all(childId)).toEqual([{ id: turn.id }, { id: later.id }]);
    expect(f.runtimeFactory).not.toHaveBeenCalled();
    expect(reopened.runtimeFactory).not.toHaveBeenCalled();
  });
});
