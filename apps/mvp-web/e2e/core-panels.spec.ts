import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PendingCommand } from "@flyx/client-core";
import { CreateChildTaskResponseSchema, InterruptTurnV2Schema, ListChildTasksResponseSchema, ListQueuedTurnsResponseSchema,
  SESSION_DIRECTORY_DELTA_CAPABILITY, parseApplicationFrame, type ChildTaskSummary, type InterruptTurnV2, type ListQueuedTurnsResponse,
  type SessionSummaryV2 } from "@flyx/mvp-protocol";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { clientRecords, sendPrompt, storedCommands, waitForIdle } from "./helpers.js";

/**
 * T2 four-panel browser E2E: the Recovery / Turn-Diff / Worktree / Revert
 * panels driven against a real createHostApplication Host with the trusted
 * local execution port (real activation, real managed Git) and a
 * DeterministicAdapter that completes Turns, so checkpoints, previews and
 * recovery run through the production pipeline without contacting a paid
 * Provider. Exit conditions per panel: a page refresh or Host restart must
 * never duplicate a command, replay a Turn or cross sessions.
 */
type PanelsReady = { address: string; token: string; root: string; workspace: string };
type WorktreeStats = { operationId: string; actorId: string; commandId: string; workspaceId: string; checkout: string; state: string; stage: string; errorCode: string | null; intentState: string; published: number; steps: number; checkoutExists: boolean };
type AutomationStats = { sessionId: string; workspaceId: string; commandId: string; turnId: string; turnStatus: string; receipt: string; result?: unknown; deliveredAt?: string; dispatches: string[] };
type TurnBoundary = { turnId: string; sessionId: string; status: string; beforeCheckpoint: string; beforeCheckpointError?: string;
  afterCheckpoint: string; afterCheckpointError?: string; checkoutHeld: boolean; recoveryState?: string };
type Stats = { sessions: number; processes: number; nativeSessions: number; loadedRuntimes: number; writeReceipts: Array<{ method: string; count: number }>; previewPlans: number; diffs: number; captures: number; turns: number; worktrees: WorktreeStats[]; automation?: AutomationStats; automationSessionResidency?: string;
  providerDispatches?: string[];
  turnBoundaries?: TurnBoundary[];
  automationRecovery?: { afterCheckpoint?: string; ownerReclaim: { ready: boolean; blockers: string[] } };
  steer?: {
    calls: Array<{ sessionId: string; turnId: string; prompt: string }>;
    receipts: Array<{ commandId: string; sessionId: string; state: string }>;
  };
};
type PanelsHost = { address: string; token: string; root: string; workspace: string; child: ChildProcess; stats(): Promise<Stats>; mutate(): Promise<void>; pairingToken(): Promise<string>; stop(): Promise<void>; kill(): void };
async function startPanelsHost(options: { keep?: boolean; root?: string; workspace?: string; holdWorktree?: boolean; realGit?: boolean; port?: string; routerConfig?: string; activateWorkspace?: string; reclaimSettledOwner?: boolean; fixtureSteer?: boolean; preserveAfterStop?: boolean; recordDispatches?: boolean; directoryRows?: number } = {}): Promise<PanelsHost> {
  const path = resolve(dirname(fileURLToPath(import.meta.url)), "core-host-panels-main.ts");
  const child = spawn(process.execPath, ["--import", "tsx", path], {
    cwd: resolve(dirname(path), "../../.."),
    env: {
      ...process.env,
      FLYX_CORE_PANELS_RECLAIM_SETTLED_OWNER: options.reclaimSettledOwner ? "1" : "0",
      FLYX_CORE_PANELS_FIXTURE_STEER: options.fixtureSteer ? "1" : "0",
      FLYX_CORE_PANELS_PRESERVE_AFTER_STOP: options.preserveAfterStop ? "1" : "0",
      FLYX_CORE_PANELS_RECORD_DISPATCHES: options.recordDispatches ? "1" : "0",
      FLYX_CORE_PANELS_DIRECTORY_ROWS: String(options.directoryRows ?? 0),
      ...(options.keep ? { FLYX_CORE_PANELS_KEEP: "1" } : {}),
      ...(options.root ? { FLYX_CORE_PANELS_ROOT: options.root } : {}),
      ...(options.workspace ? { FLYX_CORE_PANELS_WORKSPACE: options.workspace } : {}),
      ...(options.port ? { FLYX_CORE_PANELS_PORT: options.port } : {}),
      ...(options.holdWorktree ? { FLYX_CORE_PANELS_HOLD_WORKTREE: "1" } : {}),
      ...(options.realGit ? { FLYX_CORE_PANELS_REAL_GIT: "1" } : {}),
      ...(options.routerConfig ? { FLYX_CORE_PANELS_ROUTER_CONFIG: options.routerConfig } : {}),
      ...(options.activateWorkspace ? { FLYX_CORE_PANELS_ACTIVATE_WORKSPACE: options.activateWorkspace } : {}),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let errors = "";
  child.stderr!.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-8000); if (process.env.FLYX_E2E_VERBOSE) process.stderr.write(`[panels-host] ${chunk}`); });
  const ready = await new Promise<PanelsReady>((yes, no) => {
    const timer = setTimeout(() => { child.kill("SIGTERM"); no(new Error(`Panels Host readiness timeout: ${errors}`)); }, 45_000);
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); const match = /^FLYX_CORE_PANELS_READY (.+)$/m.exec(output); if (match) { clearTimeout(timer); yes(JSON.parse(match[1]!) as PanelsReady); output = ""; } });
    child.once("error", (error) => { clearTimeout(timer); no(error); });
    child.once("exit", (code) => { clearTimeout(timer); no(new Error(`Panels Host exited ${code}: ${errors}`)); });
  });
  let controlId = 0;
  const call = <T,>(action: "stats" | "mutate" | "pairing"): Promise<T> => {
    const id = ++controlId;
    return new Promise((yes, no) => {
      const timer = setTimeout(() => { child.off("message", receive); no(new Error(`Panels Host ${action} timeout`)); }, 10_000);
      const receive = (value: unknown) => { if (value && typeof value === "object" && "id" in value && value.id === id) { clearTimeout(timer); child.off("message", receive); yes(value as T); } };
      child.on("message", receive); child.send!({ id, action });
    });
  };
  return { ...ready, child,
    stats: () => call<Stats>("stats"),
    mutate: () => call("mutate").then(() => undefined),
    pairingToken: () => call<{ token: string }>("pairing").then((result) => result.token),
    stop: () => new Promise<void>((yes) => {
      if (child.exitCode !== null || child.signalCode !== null) { yes(); return; }
      const timer = setTimeout(() => { child.kill("SIGKILL"); yes(); }, 15_000);
      child.once("exit", () => { clearTimeout(timer); yes(); });
      child.kill("SIGTERM");
    }),
    kill: () => { child.kill("SIGKILL"); } };
}
async function pairPanels(page: Page, host: PanelsHost) {
  await page.goto(host.address);
  await page.getByPlaceholder("配对 Token").fill(host.token);
  await page.getByRole("button", { name: "配对并连接", exact: true }).click();
  await expect(page.locator(".connection[role=status]")).toHaveText("已同步");
  const catalog = page.getByRole("region", { name: "会话与资源", exact: true });
  await expect(catalog.getByRole("button", { name: "Initial session", exact: true })).toBeVisible();
  return catalog;
}
const diffPanel = (page: Page) => page.getByRole("region", { name: "Turn 变更与回退", exact: true });
const recoveryPanel = (page: Page) => page.getByRole("region", { name: "恢复核对", exact: true });
const worktreePanel = (page: Page) => page.getByRole("region", { name: "隔离工作区", exact: true });
const decodeFrame = (message: string | Buffer) => {
  try { return parseApplicationFrame(message); }
  catch { return undefined; }
};

test("Desktop P0 takes over the original approval and queues a follow-up in that Session", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const host = await startPanelsHost({ recordDispatches: true });
  const desktopContext = await browser.newContext();
  try {
    const catalog = await pairPanels(page, host);
    await catalog.getByLabel("新会话名称").fill("Approval takeover fixture");
    await catalog.getByRole("button", { name: "创建并选择会话", exact: true }).click();
    await expect(page.locator(".status-grid strong").first()).toHaveText("Approval takeover fixture");
    const desktop = await desktopContext.newPage();
    const desktopCatalog = await pairPanels(desktop, { ...host, token: await host.pairingToken() });
    await expect(desktop.locator(".status-grid strong").first()).toHaveText("Initial session");

    const inbox = desktop.getByRole("region", { name: "Host 待办", exact: true });
    const openRequest = inbox.getByRole("button", { name: "打开请求", exact: true });
    const approval = page.getByRole("region", { name: "Approval request", exact: true });
    const desktopApproval = desktop.getByRole("region", { name: "Approval request", exact: true });
    const originalTurn = await sendPrompt(page, "scenario:approval");
    await expect(approval.getByRole("button", { name: "Allow once", exact: true })).toBeEnabled({ timeout: 20_000 });
    const originalInteraction = await approval.getAttribute("data-interaction-id");
    const overview = desktopCatalog.getByRole("region", { name: "会话总览" });
    const waitingSession = overview.getByRole("listitem").filter({ has: desktop.getByRole("button", { name: "Approval takeover fixture", exact: true }) });
    await expect(waitingSession).toContainText("待审批", { timeout: 15_000 });
    await expect(desktop.locator(".status-grid strong").first()).toHaveText("Initial session");
    await inbox.getByRole("button", { name: "刷新待办", exact: true }).click();
    await openRequest.click();
    await expect(desktop.locator(".status-grid strong").first()).toHaveText("Approval takeover fixture");
    await expect(desktopApproval).toHaveAttribute("data-interaction-id", originalInteraction!);
    const allow = desktopApproval.getByRole("button", { name: "Allow once", exact: true });
    await expect(allow).toBeEnabled();

    await desktop.locator("textarea").fill("scenario:browser-text");
    await desktop.getByRole("button", { name: "加入队列", exact: true }).click();
    const queue = desktop.getByRole("region", { name: "会话队列", exact: true });
    await expect(queue).toContainText("等待执行");
    await allow.click();
    await expect(page.locator(".timeline-item.approval .item-status").last()).toContainText("允许一次");
    const originalBoundary = async () => (await host.stats()).turnBoundaries?.find(({ turnId }) => turnId === originalTurn.turnId);
    await expect.poll(originalBoundary, { timeout: 20_000, message: "Original Turn must finish its after checkpoint and release its checkout" })
      .toMatchObject({ status: "completed", afterCheckpoint: "complete", checkoutHeld: false });
    await expect(page.getByText("browser text scenario finished", { exact: true }).last()).toBeVisible({ timeout: 20_000 });
    await expect(queue).toContainText("Host 已受理", { timeout: 20_000 });
    const settled = await host.stats();
    expect(settled.providerDispatches).toEqual([originalTurn.turnId, expect.any(String)]);
    const followUpTurnId = settled.providerDispatches!.at(-1)!;
    expect(followUpTurnId).not.toBe(originalTurn.turnId);
    const originalSessionId = settled.turnBoundaries?.find(({ turnId }) => turnId === originalTurn.turnId)?.sessionId;
    expect(originalSessionId).toBeTruthy();
    expect(settled.turnBoundaries?.find(({ turnId }) => turnId === followUpTurnId)?.sessionId).toBe(originalSessionId);
    await expect(queue.getByRole("listitem")).toContainText(followUpTurnId);
    const desktopWrites = await storedCommands(desktop);
    expect(desktopWrites.filter(({ method }) => method === "interaction.respondApproval")).toHaveLength(1);
    expect(desktopWrites.filter(({ method }) => method === "session.queueTurn")).toHaveLength(1);
    expect(desktopWrites.filter(({ method }) => method === "session.startTurn")).toHaveLength(0);

    await desktopCatalog.getByRole("button", { name: "Initial session", exact: true }).click();
    await expect(desktop.locator(".status-grid strong").first()).toHaveText("Initial session");
    await sendPrompt(page, "scenario:approval");
    const pendingApproval = approval.filter({ hasText: "Waiting for a response" });
    await expect(pendingApproval.getByRole("button", { name: "Deny", exact: true })).toBeEnabled({ timeout: 20_000 });
    await inbox.getByRole("button", { name: "刷新待办", exact: true }).click();
    await expect(openRequest).toHaveCount(1);
    await pendingApproval.getByRole("button", { name: "Deny", exact: true }).click();
    await expect(page.locator(".timeline-item.approval .item-status").last()).toContainText("拒绝");
    await openRequest.click();
    await expect(desktop.getByText("此待办对应的原请求已处理、变更或过期。")).toBeVisible();
    await expect(desktopApproval.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
    expect((await storedCommands(desktop)).filter(({ method }) => method === "interaction.respondApproval")).toHaveLength(1);
  } catch (error) {
    const facts = await host.stats().catch(() => undefined);
    if (facts) await test.info().attach("approval-dispatch-boundaries", {
      body: JSON.stringify({ providerDispatches: facts.providerDispatches, turns: facts.turnBoundaries }),
      contentType: "application/json",
    });
    throw error;
  } finally {
    await desktopContext.close();
    await host.stop();
  }
});

test("refreshes the watched Session directory without opening the background Timeline", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const host = await startPanelsHost({ directoryRows: 18 });
  const observerContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const legacyContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const originalTitle = "Background directory fixture";
    const actorCatalog = await pairPanels(page, host);
    await actorCatalog.getByLabel("新会话名称", { exact: true }).fill(originalTitle);
    await actorCatalog.getByRole("button", { name: "创建并选择会话", exact: true }).click();
    await expect(page.locator(".status-grid strong").first()).toHaveText(originalTitle);

    const observer = await observerContext.newPage();
    const legacy = await legacyContext.newPage();
    await legacy.routeWebSocket(/\/api\/ws(?:\?|$)/, (client) => {
      const upstream = client.connectToServer();
      client.onMessage((message) => {
        const frame = decodeFrame(message);
        upstream.send(frame?.type === "client.hello"
          ? JSON.stringify({ ...frame, capabilities: frame.capabilities.filter((capability) => capability !== SESSION_DIRECTORY_DELTA_CAPABILITY) })
          : message);
      });
    });
    type WireFrame = { type: string; id?: string; method?: string; sessionId?: string; transportGeneration?: number;
      sessions?: SessionSummaryV2[]; payload?: { enabled?: boolean; sessionId?: string }; bytes: number };
    const observeWire = (target: Page) => {
      const frames: WireFrame[] = [];
      const record = ({ payload }: { payload: string | Buffer }) => {
        try { frames.push({ ...JSON.parse(String(payload)) as Omit<WireFrame, "bytes">, bytes: Buffer.byteLength(payload) }); }
        catch { /* Ignore non-JSON transport traffic. */ }
      };
      target.on("websocket", (socket) => { socket.on("framesent", record); socket.on("framereceived", record); });
      return frames;
    };
    const frames = observeWire(observer);
    const legacyFrames = observeWire(legacy);
    const legacyCatalog = await pairPanels(legacy, { ...host, token: await host.pairingToken() });
    const legacyOverview = legacyCatalog.getByRole("region", { name: "会话总览", exact: true });
    await expect(legacyOverview.getByRole("listitem")).toHaveCount(20);
    const observerCatalog = await pairPanels(observer, { ...host, token: await host.pairingToken() });
    const overview = observerCatalog.getByRole("region", { name: "会话总览", exact: true });
    const initial = overview.getByRole("button", { name: "Initial session", exact: true });
    const watches = () => frames.filter(({ method, payload }) => method === "session.watchDirectory" && payload?.enabled === true);
    await expect.poll(() => watches().length).toBeGreaterThan(0);
    await expect(initial).toHaveAttribute("aria-current", "true");
    await expect(overview.getByRole("listitem")).toHaveCount(20);
    const backgroundId = await overview.getByRole("listitem").filter({ hasText: originalTitle }).getAttribute("data-session-id");
    expect(backgroundId).toBeTruthy();
    const background = overview.locator(`li[data-session-id=${JSON.stringify(backgroundId)}]`);
    await expect(background).toContainText("空闲");

    const directoryBytes = (batch: WireFrame[]) => {
      const reads = new Set(batch.filter(({ method }) => method === "session.list").map(({ id }) => id));
      return batch.filter(({ type, id }) => type === "session.directory.changed" || reads.has(id))
        .reduce((total, { bytes }) => total + bytes, 0);
    };
    const fromModern = frames.length;
    const fromLegacy = legacyFrames.length;
    const title = "Background directory fixture renamed live";
    await actorCatalog.getByLabel("会话名称", { exact: true }).fill(title);
    await actorCatalog.getByRole("button", { name: "保存名称", exact: true }).click();
    await expect(background.getByRole("button", { name: title, exact: true })).toBeVisible();
    await expect(legacyOverview.getByRole("button", { name: title, exact: true })).toBeVisible();
    const modernBatch = frames.slice(fromModern);
    const legacyBatch = legacyFrames.slice(fromLegacy);
    expect(modernBatch.filter(({ method }) => method === "session.list")).toHaveLength(0);
    expect(legacyBatch.filter(({ method }) => method === "session.list")).toHaveLength(1);
    const modernBytes = directoryBytes(modernBatch);
    const legacyBytes = directoryBytes(legacyBatch);
    expect(modernBytes).toBeGreaterThan(0);
    expect(legacyBytes).toBeGreaterThanOrEqual(modernBytes * 10);
    await test.info().attach("session-directory-wire", { contentType: "application/json",
      body: JSON.stringify({ visibleRows: 20, modernBytes, legacyBytes, ratio: legacyBytes / modernBytes }) });
    await legacyContext.close();

    const expectDirectoryDeltaAfter = (start: number, activityState: SessionSummaryV2["activityState"]) =>
      expect.poll(() => frames.slice(start).some(({ sessions, transportGeneration }) => transportGeneration === watches().at(-1)?.transportGeneration
        && sessions?.some((session) => session.sessionId === backgroundId && session.activityState === activityState)), { timeout: 4_000 }).toBe(true);

    const beforeStart = frames.length;
    const turn = await sendPrompt(page, "scenario:approval");
    const allow = page.getByRole("region", { name: "Approval request", exact: true }).getByRole("button", { name: "Allow once", exact: true });
    await expect(allow).toBeEnabled({ timeout: 20_000 });
    await expectDirectoryDeltaAfter(beforeStart, "waiting_approval");
    await expect(background).toContainText("待审批", { timeout: 4_000 });

    const beforeApprove = frames.length;
    await allow.click();
    await waitForIdle(page, turn);
    await expectDirectoryDeltaAfter(beforeApprove, "idle");
    await expect(background).toContainText("空闲", { timeout: 4_000 });
    await expect(background).not.toContainText("待审批");
    const actorApproval = page.locator(".timeline-item.approval").last();
    await expect(actorApproval.locator(".item-status")).toContainText("允许一次");
    const approvalItemId = await actorApproval.getAttribute("data-item-id");
    expect(approvalItemId).toBeTruthy();

    const oldWatchGeneration = watches().at(-1)?.transportGeneration;
    await observerContext.setOffline(true);
    await expect(overview).toContainText("离线 · 上次同步的会话状态");
    const renamed = "Renamed while observer was offline";
    await actorCatalog.getByLabel("会话名称", { exact: true }).fill(renamed);
    await actorCatalog.getByRole("button", { name: "保存名称", exact: true }).click();
    await expect(page.locator(".status-grid strong").first()).toHaveText(renamed);
    await expect(background).toBeVisible();

    await observerContext.setOffline(false);
    await expect(observer.locator(".connection[role=status]")).toHaveText("已同步", { timeout: 15_000 });
    await expect.poll(() => watches().at(-1)?.transportGeneration).not.toBe(oldWatchGeneration);
    await expect(initial).toHaveAttribute("aria-current", "true");
    const renamedRow = overview.getByRole("button", { name: renamed, exact: true });
    await expect(renamedRow).toBeEnabled();
    await expect(overview.getByRole("button", { name: title, exact: true })).toHaveCount(0);
    expect(frames.some(({ type, method, payload, sessionId }) => (method === "session.openView" && payload?.sessionId === backgroundId)
      || (type === "event" && sessionId === backgroundId))).toBe(false);

    await renamedRow.click();
    await expect(renamedRow).toHaveAttribute("aria-current", "true");
    await waitForIdle(observer, turn);
    const originalApproval = observer.locator(".timeline-item.approval").last();
    await expect(originalApproval).toHaveAttribute("data-item-id", approvalItemId!);
    await expect(originalApproval.locator(".item-status")).toContainText("允许一次");
    expect(frames.some(({ method, payload }) => method === "session.openView" && payload?.sessionId === backgroundId)).toBe(true);
    expect((await host.stats()).turns).toBe(1);
    expect(await storedCommands(observer)).toEqual([]);
  } finally {
    await legacyContext.close();
    await observerContext.close();
    await host.stop();
  }
});

test("runs edited queue items in the new order and rejects an earlier pause version", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const host = await startPanelsHost({ recordDispatches: true });
  const otherContext = await browser.newContext();
  try {
    await pairPanels(page, host);
    const approvalPrompt = "scenario:approval";
    const oldPrompt = "scenario:browser-slow", editedPrompt = "scenario:browser-text";
    const firstTurn = await sendPrompt(page, approvalPrompt);
    const pendingApproval = page.getByRole("region", { name: "Approval request", exact: true }).filter({ hasText: "Waiting for a response" });
    const allow = pendingApproval.getByRole("button", { name: "Allow once", exact: true });
    const firstBoundary = async () => (await host.stats()).turnBoundaries?.find(({ turnId }) => turnId === firstTurn.turnId);
    await expect.poll(firstBoundary, { timeout: 35_000 }).toMatchObject({ beforeCheckpoint: "complete", status: "waiting_approval" });
    await expect(allow).toBeEnabled({ timeout: 10_000 });
    const queue = page.getByRole("region", { name: "会话队列", exact: true });
    for (const prompt of [oldPrompt, approvalPrompt]) {
      await page.locator("textarea").fill(prompt);
      await page.getByRole("button", { name: "加入队列", exact: true }).click();
      await expect(queue).toContainText(prompt);
    }
    const interrupt = page.getByRole("button", { name: "中止当前 Turn", exact: true });
    const resume = queue.getByRole("button", { name: "恢复队列", exact: true });
    await interrupt.click();
    await waitForIdle(page, firstTurn);
    await expect(pendingApproval).toHaveCount(0);
    await expect(resume).toBeEnabled();

    const rows = queue.getByRole("listitem");
    const order = () => rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-queue-id")));
    const [editedId, movedId] = await order();
    expect(editedId).toBeTruthy();
    expect(movedId).toBeTruthy();
    const editRow = queue.locator(`li[data-queue-id=${JSON.stringify(editedId)}]`);
    await editRow.getByRole("button", { name: "编辑排队", exact: true }).click();
    await editRow.getByLabel("新的排队指令", { exact: true }).fill(editedPrompt);
    await editRow.getByRole("button", { name: "保存排队指令", exact: true }).click();
    await expect(editRow).toContainText(editedPrompt);
    await expect(editRow).not.toContainText(oldPrompt);
    const movedRow = queue.locator(`li[data-queue-id=${JSON.stringify(movedId)}]`);
    await movedRow.getByRole("button", { name: "上移", exact: true }).click();
    await expect.poll(order).toEqual([movedId, editedId]);

    const other = await otherContext.newPage();
    let delayedResume: { id: string; pauseVersion: unknown; release(): void } | undefined;
    let staleError: string | undefined;
    await other.routeWebSocket(/\/api\/ws(?:\?|$)/, (client) => {
      const upstream = client.connectToServer();
      client.onMessage((message) => {
        const frame = decodeFrame(message);
        if (!delayedResume && frame?.type === "request" && frame.method === "session.resumeQueuedTurns") {
          const { expectedPauseVersion } = frame.payload as { expectedPauseVersion?: string };
          delayedResume = { id: frame.id, pauseVersion: expectedPauseVersion, release: () => upstream.send(message) };
          return;
        }
        upstream.send(message);
      });
      upstream.onMessage((message) => {
        const frame = decodeFrame(message);
        if (frame?.type === "response" && frame.id === delayedResume?.id && !frame.ok) staleError = frame.error.code;
        client.send(message);
      });
    });
    await pairPanels(other, { ...host, token: await host.pairingToken() });
    await expect.poll(firstBoundary, { timeout: 30_000 }).toMatchObject({ status: "cancelled", afterCheckpoint: "complete", checkoutHeld: false });
    const otherQueue = other.getByRole("region", { name: "会话队列", exact: true });
    const otherResume = otherQueue.getByRole("button", { name: "恢复队列", exact: true });
    await otherResume.click();
    await expect.poll(() => delayedResume?.pauseVersion).toEqual(expect.any(String));

    // The original request is still in flight when another browser replaces the pause.
    await resume.click();
    await expect.poll(async () => (await host.stats()).turnBoundaries?.filter(({ turnId }) => turnId !== firstTurn.turnId), { timeout: 30_000 })
      .toMatchObject([{ beforeCheckpoint: "complete", status: "waiting_approval" }]);
    await expect(allow).toBeEnabled({ timeout: 10_000 });
    await expect(movedRow).toContainText("Host 已受理");
    const beforeNewPause = await host.stats();
    expect(beforeNewPause.turns).toBe(2);
    expect(beforeNewPause.providerDispatches).toHaveLength(2);
    await interrupt.click();
    await expect(resume).toBeEnabled({ timeout: 15_000 });
    delayedResume!.release();
    await expect.poll(() => staleError).toBe("QUEUE_PAUSE_CONFLICT");
    await expect(otherQueue).toContainText("暂停状态已更新，请核对后再恢复。");
    await expect(editRow).toContainText("等待执行");
    expect((await host.stats()).providerDispatches).toEqual(beforeNewPause.providerDispatches);

    await otherResume.click();
    await expect(page.getByText("browser text scenario finished", { exact: true })).toBeVisible({ timeout: 25_000 });
    await expect(editRow).toContainText("Host 已受理");
    const final = await host.stats();
    expect(final.turns).toBe(3);
    expect(final.providerDispatches).toHaveLength(3);
    expect(new Set(final.providerDispatches).size).toBe(3);
    expect(await page.locator(".timeline-item.user_message pre").allTextContents()).toEqual([approvalPrompt, approvalPrompt, editedPrompt]);
  } finally {
    await otherContext.close();
    await host.stop();
  }
});

test("rejects a delayed interrupt for a finished Turn and leaves the newer approval actionable", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const host = await startPanelsHost({ recordDispatches: true });
  const otherContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const other = await otherContext.newPage();
    let held: { id: string; commandId: string | undefined; payload: InterruptTurnV2; release(): void } | undefined;
    let staleError: { code: string; retryable: boolean } | undefined;
    let readQueueAfterStale = false;
    let freshQueue: ListQueuedTurnsResponse | undefined;
    const queueReads = new Set<string>();
    await other.routeWebSocket(/\/api\/ws(?:\?|$)/, (client) => {
      const upstream = client.connectToServer();
      client.onMessage((message) => {
        const frame = decodeFrame(message);
        if (frame?.type === "request") {
          if (readQueueAfterStale && frame.method === "session.listQueuedTurns") queueReads.add(frame.id);
          if (!held && frame.method === "session.interrupt") {
            const interrupt = InterruptTurnV2Schema.safeParse(frame.payload);
            if (interrupt.success) {
              held = { id: frame.id, commandId: frame.commandId, payload: interrupt.data, release: () => upstream.send(message) };
              return;
            }
          }
        }
        upstream.send(message);
      });
      upstream.onMessage((message) => {
        const frame = decodeFrame(message);
        if (frame?.type === "response") {
          if (frame.id === held?.id && !frame.ok) staleError = frame.error;
          if (queueReads.delete(frame.id) && frame.ok) {
            const queue = ListQueuedTurnsResponseSchema.safeParse(frame.payload);
            if (queue.success) freshQueue = queue.data;
          }
        }
        client.send(message);
      });
    });
    await pairPanels(page, host);
    await pairPanels(other, { ...host, token: await host.pairingToken() });
    const pending = (client: Page) => client.getByRole("region", { name: "Approval request", exact: true })
      .filter({ hasText: "Waiting for a response" });
    const allow = (client: Page) => pending(client).getByRole("button", { name: "Allow once", exact: true });
    const interrupt = other.getByRole("button", { name: "中止当前 Turn", exact: true });
    const boundary = async (id: string) => (await host.stats()).turnBoundaries?.find(({ turnId }) => turnId === id);
    const original = await sendPrompt(page, "scenario:approval");
    await expect.poll(() => boundary(original.turnId), { timeout: 40_000 }).toMatchObject({ beforeCheckpoint: "complete", status: "waiting_approval" });
    await expect(allow(other)).toBeEnabled({ timeout: 12_000 });
    const originalInteractionId = await pending(other).getAttribute("data-interaction-id");
    const originalSessionId = (await boundary(original.turnId))?.sessionId;
    expect(originalSessionId).toBeTruthy();
    expect(originalInteractionId).toBeTruthy();

    await interrupt.click();
    await expect.poll(() => held).toMatchObject({ commandId: expect.any(String), payload: { sessionId: originalSessionId, turnId: original.turnId } });
    await allow(page).click();
    await waitForIdle(page, original);
    const newer = await sendPrompt(page, "scenario:approval");
    expect(newer.turnId).not.toBe(original.turnId);
    await expect.poll(() => boundary(newer.turnId)).toMatchObject({ sessionId: originalSessionId, status: expect.stringMatching(/^(queued|running|waiting_approval)$/) });

    held!.release();
    await expect.poll(() => staleError).toMatchObject({ code: "INTERRUPT_TARGET_NOT_ACTIVE", retryable: false });
    await expect(other.getByText("原轮次已结束，中止未发送。", { exact: true })).toBeVisible();
    await expect.poll(() => boundary(newer.turnId), { timeout: 40_000 }).toMatchObject({ beforeCheckpoint: "complete", status: "waiting_approval" });
    await expect(allow(page)).toBeEnabled({ timeout: 12_000 });
    const newerInteractionId = await pending(page).getAttribute("data-interaction-id");
    expect(newerInteractionId).toBeTruthy();
    expect(newerInteractionId).not.toBe(originalInteractionId);

    await expect(pending(other)).toHaveAttribute("data-interaction-id", newerInteractionId!);
    await expect(interrupt).toBeEnabled();
    await expect(allow(other)).toBeEnabled();
    const queue = other.getByRole("region", { name: "会话队列", exact: true });
    readQueueAfterStale = true;
    await queue.getByRole("button", { name: "刷新队列", exact: true }).click();
    await expect.poll(() => freshQueue).toMatchObject({ sessionId: originalSessionId, paused: false, items: [] });
    const preserved = await host.stats();
    expect(preserved.providerDispatches).toEqual([original.turnId, newer.turnId]);
    expect(preserved.turnBoundaries).toMatchObject([
      { turnId: original.turnId, sessionId: originalSessionId, status: "completed", afterCheckpoint: "complete", checkoutHeld: false },
      { turnId: newer.turnId, sessionId: originalSessionId, status: "waiting_approval" },
    ]);

    await allow(other).click();
    await waitForIdle(page, newer);
    const completed = await host.stats();
    expect(completed.providerDispatches).toEqual(preserved.providerDispatches);
    expect(completed.turnBoundaries?.find(({ turnId }) => turnId === newer.turnId)?.status).toBe("completed");
    expect((await storedCommands(other)).filter(({ method }) => method === "session.interrupt").map(({ commandId }) => commandId)).toEqual([held!.commandId]);
  } finally {
    await otherContext.close();
    await host.stop();
  }
});

test("opens the original child task and reads its result after Host restart", async ({ page }) => {
  test.setTimeout(120_000);
  const initial = await startPanelsHost({ preserveAfterStop: true, recordDispatches: true });
  let restarted: PanelsHost | undefined;
  try {
    const childLists: ChildTaskSummary[] = [];
    page.on("websocket", (socket) => {
      const listRequests = new Set<string>();
      socket.on("framesent", ({ payload }) => {
        const frame = decodeFrame(payload);
        if (frame?.type === "request" && frame.method === "session.listChildTasks") listRequests.add(frame.id);
      });
      socket.on("framereceived", ({ payload }) => {
        const frame = decodeFrame(payload);
        if (frame?.type !== "response" || !listRequests.delete(frame.id) || !frame.ok) return;
        const list = ListChildTasksResponseSchema.safeParse(frame.payload);
        if (list.success) childLists.push(...list.data.children);
      });
    });
    const catalog = await pairPanels(page, initial);
    const overview = catalog.getByRole("region", { name: "会话总览", exact: true });
    const parent = await sendPrompt(page, "scenario:approval");
    const allow = page.getByRole("button", { name: "Allow once", exact: true });
    await expect(allow).toBeEnabled({ timeout: 15_000 });
    const showChildren = page.locator(".timeline-item.user_message").filter({ hasText: "scenario:approval" })
      .getByRole("button", { name: "查看子任务", exact: true });
    await showChildren.click();
    const children = page.getByRole("region", { name: "子任务", exact: true });
    await expect(children).toContainText(parent.turnId);
    await children.getByLabel("子任务指令", { exact: true }).fill("scenario:browser-text");
    await children.getByRole("button", { name: "创建子任务", exact: true }).click();

    const createWrites = async () => (await clientRecords<PendingCommand>(page, "commands"))
      .filter(({ method }) => method === "session.createChildTask");
    await expect.poll(async () => (await createWrites())[0]?.state).toBe("terminal");
    const [create] = await createWrites();
    expect(create).toBeDefined();
    const original = CreateChildTaskResponseSchema.parse(create!.result);
    expect(original.child.parentTurnId).toBe(parent.turnId);
    expect(original.receipt.commandId).toBe(create!.commandId);
    await expect.poll(() => childLists.some((child) => child.sessionId === original.child.sessionId && child.state === "queued")).toBe(true);
    // Host may accept the child's original Turn while it waits for the parent checkout lease.
    expect(await initial.stats()).toMatchObject({ sessions: 2, providerDispatches: [parent.turnId] });

    await allow.click();
    const settledChild = (after = 0) => childLists.slice(after).reverse().find((child) =>
      child.sessionId === original.child.sessionId && child.state === "completed");
    await expect.poll(() => settledChild()?.turnId, { timeout: 30_000 }).toEqual(expect.any(String));
    const settled = settledChild()!;
    expect(settled).toMatchObject({ parentTurnId: parent.turnId, queueId: original.child.queueId, workspaceId: original.child.workspaceId,
      resultExcerpt: "deterministic result: browser text scenario completed" });
    await expect(children).toContainText(settled.resultExcerpt!);
    const openChild = children.getByRole("button", { name: "打开子会话", exact: true });
    await openChild.click();
    const originalChildRow = overview.locator(`li[data-session-id=${JSON.stringify(original.child.sessionId)}] button`);
    await expect(originalChildRow).toHaveAttribute("aria-current", "true");
    const terminal = page.locator(`article[data-item-id=${JSON.stringify(`result-${settled.turnId}`)}]`);
    await expect(terminal).toContainText(settled.resultExcerpt!);

    await initial.stop();
    expect(initial.child.exitCode).toBe(0);
    restarted = await startPanelsHost({ keep: true, root: initial.root, workspace: initial.workspace,
      port: new URL(initial.address).port, recordDispatches: true });
    const beforeReopen = childLists.length;
    await page.reload();
    await expect(page.locator(".connection[role=status]")).toHaveText("已同步", { timeout: 15_000 });
    await overview.getByRole("button", { name: "Initial session", exact: true }).click();
    await showChildren.click();
    await expect.poll(() => settledChild(beforeReopen)).toEqual(settled);
    await expect(children).toContainText(settled.resultExcerpt!);
    await openChild.click();
    await expect(originalChildRow).toHaveAttribute("aria-current", "true");
    await expect(terminal).toContainText(settled.resultExcerpt!);
    await expect(page.locator(`article[data-item-id=${JSON.stringify(`user-${settled.turnId}`)}]`)).toBeFocused();
    expect((await createWrites()).map(({ commandId }) => commandId)).toEqual([original.receipt.commandId]);
    expect(await restarted.stats()).toMatchObject({ sessions: 2, turns: 2, providerDispatches: [parent.turnId, settled.turnId] });
  } finally {
    await restarted?.stop();
    await initial.stop();
    await Promise.all([initial.root, initial.workspace].map((path) => rm(path, { recursive: true, force: true })));
  }
});

test.describe("Current Turn steer with a deterministic native acknowledgement", () => {
  test("steers the original Turn across two clients and queues a separate next Turn", async ({ page, browser }) => {
    test.setTimeout(90_000);
    const host = await startPanelsHost({ fixtureSteer: true });
    const secondClient = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const observer = await secondClient.newPage();
      await pairPanels(page, host);
      await pairPanels(observer, { ...host, token: await host.pairingToken() });
      const original = await sendPrompt(page, "scenario:browser-steer");
      const steerPrompt = "Keep working on the original task";
      const steer = observer.getByRole("button", { name: "追加到当前轮", exact: true });
      await observer.locator("textarea").fill(steerPrompt);
      await expect(steer).toBeEnabled({ timeout: 10_000 });
      await steer.click();

      await expect.poll(async () => (await host.stats()).steer?.receipts.map(({ state }) => state)).toEqual(["completed"]);
      const [command] = (await storedCommands(observer)).filter(({ method }) => method === "session.steerTurn");
      expect(command?.payload).toMatchObject({ turnId: original.turnId, prompt: steerPrompt });
      const afterSteer = await host.stats();
      expect(afterSteer.turns).toBe(1);
      const [receipt] = afterSteer.steer!.receipts;
      expect(receipt).toMatchObject({ commandId: command?.commandId, sessionId: expect.any(String) });
      expect(afterSteer.steer!.calls).toEqual([{ sessionId: receipt!.sessionId, turnId: original.turnId, prompt: steerPrompt }]);
      const confirmation = `fixture steer consumed: ${steerPrompt}`;
      await expect(page.getByText(confirmation, { exact: true })).toBeVisible();
      await expect(observer.getByText(confirmation, { exact: true })).toBeVisible();
      const steerReceipt = observer.getByRole("region", { name: "命令回执核对" });
      await steerReceipt.getByRole("button", { name: "查询原回执", exact: true }).click();
      await expect(steerReceipt).toContainText("追加指令已交给 Provider");

      await page.locator("textarea").fill("scenario:browser-text");
      await page.getByRole("button", { name: "加入队列", exact: true }).click();
      const queue = page.getByRole("region", { name: "会话队列", exact: true });
      await expect(queue).toContainText("等待执行");

      await observer.reload();
      await expect(observer.locator(".connection[role=status]")).toHaveText("已同步");
      await expect(observer.getByText(confirmation, { exact: true })).toBeVisible();
      await waitForIdle(observer, original);
      await expect(queue).toContainText("Host 已受理", { timeout: 20_000 });
      await expect(page.getByText("browser text scenario finished", { exact: true })).toBeVisible({ timeout: 20_000 });

      expect((await host.stats()).steer).toEqual(afterSteer.steer);
      expect((await host.stats()).turns).toBe(2);
      expect((await storedCommands(observer)).map(({ method }) => method)).toEqual(["session.steerTurn"]);
      expect((await storedCommands(page)).filter(({ method }) => method === "session.queueTurn")).toHaveLength(1);
      await observer.locator("textarea").fill("A new draft after completion");
      await expect(steer).toBeHidden();
    } finally {
      await secondClient.close();
      await host.stop();
    }
  });

  test("reads an uncertain steer receipt after reload without sending the instruction again", async ({ page }) => {
    test.setTimeout(90_000);
    const host = await startPanelsHost({ fixtureSteer: true });
    try {
      const sentRequests: Array<{ method: string; commandId?: string }> = [];
      page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
        try {
          const frame = JSON.parse(String(payload));
          if (frame.type === "request" && typeof frame.method === "string") {
            sentRequests.push({ method: frame.method, commandId: frame.commandId ?? frame.payload?.commandId });
          }
        } catch { /* Ignore non-JSON frames. */ }
      }));
      await pairPanels(page, host);
      const original = await sendPrompt(page, "scenario:browser-steer");
      await page.locator("textarea").fill("fixture:uncertain-steer");
      await page.getByRole("button", { name: "追加到当前轮", exact: true }).click();
      await expect.poll(async () => (await host.stats()).steer?.receipts.map(({ state }) => state)).toEqual(["outcome_unknown"]);
      const originalReceipt = (await host.stats()).steer!.receipts[0]!;
      const readOriginalCommand = async () => (await clientRecords<PendingCommand>(page, "commands"))
        .find(({ commandId }) => commandId === originalReceipt.commandId);
      await expect.poll(readOriginalCommand).toMatchObject({ payload: { turnId: original.turnId } });

      const originalReceiptReads = () => sentRequests.filter(({ method, commandId }) => method === "command.getReceipt" && commandId === originalReceipt.commandId).length;
      const readsBeforeReload = originalReceiptReads();
      await page.reload();
      await expect(page.locator(".connection[role=status]")).toHaveText("已同步", { timeout: 15_000 });
      const review = page.getByRole("region", { name: "命令回执核对" });
      const originalSteer = review.locator(".pending-command").filter({ hasText: `原轮次 ${original.turnId}` });
      await expect(originalSteer).toContainText("追加结果未知");
      await expect(originalSteer.getByRole("button", { name: "发送已保存命令", exact: true })).toHaveCount(0);
      await originalSteer.getByRole("button", { name: "查询原回执", exact: true }).click();
      // Manual review can join the reconnect query for the same command.
      await expect.poll(originalReceiptReads).toBeGreaterThan(readsBeforeReload);
      await expect(originalSteer).toContainText("追加结果未知");
      await waitForIdle(page, original);

      const afterReview = await host.stats();
      expect(afterReview.turns).toBe(1);
      expect(afterReview.steer).toEqual({
        calls: [{ sessionId: originalReceipt.sessionId, turnId: original.turnId, prompt: "fixture:uncertain-steer" }],
        receipts: [originalReceipt],
      });
      expect(sentRequests.filter(({ method }) => method === "session.steerTurn"))
        .toEqual([{ method: "session.steerTurn", commandId: originalReceipt.commandId }]);
      expect(await readOriginalCommand()).toMatchObject({ outcomeUnknown: true, commandId: originalReceipt.commandId });
    } finally {
      await host.stop();
    }
  });
});

test.describe("Turn Diff and Revert preview panels over real checkpoints", () => {
  test("renders the Turn boundary diff with real file content and a revert preview, and survives a refresh without duplicating commands", async ({ page }) => {
    const host = await startPanelsHost();
    try {
      await pairPanels(page, host);
      // One Turn whose workspace mutates between its before/after checkpoints.
      await page.locator("textarea").fill("scenario:browser-slow");
      await page.getByRole("button", { name: "发送任务", exact: true }).click();
      // The mutation must land after the Turn's before-capture, so wait until
      // the Turn is active (interrupt becomes available) and inside its delay.
      await expect(page.getByRole("button", { name: "中止当前 Turn", exact: true })).toBeEnabled({ timeout: 15_000 });
      await page.waitForTimeout(1_000);
      await host.mutate();
      await expect(page.getByText("browser slow scenario finished").last()).toBeVisible({ timeout: 30_000 });
      await expect(page.locator("textarea")).toBeEnabled({ timeout: 30_000 });
      const panel = diffPanel(page);
      await expect(panel).toBeVisible();
      // The completed Turn must appear as a checkpoint boundary.
      await expect.poll(async () => (await storedCommands(page)).filter((command) => command.method === "session.startTurn").length, { timeout: 10_000 }).toBe(1);
      await panel.getByRole("button", { name: "查看所选任务 Diff", exact: true }).click();
      await expect(panel).toContainText("available · 开始 complete / 结束 complete · 1 个文件", { timeout: 30_000 });
      const fileButton = panel.getByRole("button", { name: /tracked\.txt · \w+/ });
      await expect(fileButton).toBeVisible();
      await fileButton.click();
      await expect(panel.getByRole("heading", { name: "tracked.txt", exact: true })).toBeVisible();
      await expect(panel.locator("pre").filter({ hasText: "driver mutation" }).first()).toBeVisible();
      // The preview reverts exactly the mutated file back to the Turn start.
      await panel.getByRole("button", { name: "预览回到任务之前", exact: true }).click();
      await expect(panel.getByRole("heading", { name: "回退预览", exact: true })).toBeVisible();
      await expect(panel).toContainText("可支持的预览 · 1 个文件");
      await expect(panel).toContainText("workspace · tracked.txt · write");
      // A revert execution needs the Provider conversation-rewind capability;
      // the deterministic runtime advertises none, so the panel must project a
      // concrete unavailability instead of dispatching a revert command.
      await expect(panel).toContainText("Host 未提供完整回退能力");
      expect((await storedCommands(page)).filter((command) => command.method.startsWith("checkpoint.executeRevert") || command.method === "checkpoint.workspaceRestore")).toEqual([]);
      // Read RPCs (getTurnDiff / previewRevert) leave no command receipts; the
      // server-side plan/diff rows carry the no-duplicate proof instead.
      const stats = await host.stats();
      expect(stats.writeReceipts).toEqual([]);
      expect(stats.previewPlans).toBe(1);
      expect(stats.diffs).toBe(1);
      // A5/A6: reload does not re-issue any diff/preview command or replay the Turn.
      await page.reload();
      await expect(page.locator(".connection[role=status]")).toHaveText("已同步", { timeout: 15_000 });
      await expect(page.getByText("browser slow scenario finished").last()).toBeVisible({ timeout: 15_000 });
      expect((await storedCommands(page)).filter((command) => command.method === "session.startTurn")).toHaveLength(1);
      const after = await host.stats();
      expect(after.previewPlans).toBe(1);
      expect(after.diffs).toBe(1);
      expect(after.captures).toBe(stats.captures);
      await page.screenshot({ path: test.info().outputPath("panels-diff-revert-preview.png"), fullPage: true });
    } finally { await host.stop(); }
  });
});

test.describe("Recovery panel across a Host crash", () => {
  test("inspects the crashed Turn, projects the local-inspection verdict and never replays it", async ({ page }) => {
    const host = await startPanelsHost();
    const root = host.root, workspace = host.workspace;
    try {
      await pairPanels(page, host);
      // Crash window: the slow Turn is inside its delay.
      await page.locator("textarea").fill("scenario:browser-slow");
      await page.getByRole("button", { name: "发送任务", exact: true }).click();
      await expect(page.getByRole("button", { name: "中止当前 Turn", exact: true })).toBeEnabled({ timeout: 10_000 });
      host.kill();
      await expect(async () => {
        if (host.child.exitCode === null && host.child.signalCode === null) throw new Error("Panels Host is still running after SIGKILL");
      }).toPass({ timeout: 10_000 });
      const restarted = await startPanelsHost({ keep: true, root, workspace });
      try {
        await page.goto(restarted.address);
        await expect(page.locator(".connection[role=status]")).toHaveText("已同步", { timeout: 30_000 });
        // The crashed Turn keeps the workspace busy; the composer stays locked
        // until the recovery flow reconciles the original execution.
        await expect(page.getByRole("button", { name: "发送任务", exact: true })).toBeDisabled({ timeout: 30_000 });
        const recovery = recoveryPanel(page);
        await expect(recovery.getByRole("button", { name: "检查原执行", exact: true })).toBeEnabled({ timeout: 30_000 });
        // Inspect the original execution: the panel must produce fresh evidence
        // and project the Host's fail-closed verdict — a remote client can
        // never infer the original producer stopped, so the Host demands local
        // inspection and keeps the composer locked (the reconcile release path
        // itself is covered by the R4 recovery chain on real Producer runs).
        await recovery.getByRole("button", { name: "检查原执行", exact: true }).click();
        await expect(recovery).toContainText("证据采集于", { timeout: 30_000 });
        await expect(recovery).toContainText("Host 要求本地检查");
        await expect(recovery.getByRole("button", { name: "重新检查证据", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "发送任务", exact: true })).toBeDisabled();
        // The inspect path read only; it must not have replayed or duplicated
        // the crashed Turn or issued any recovery write. (The restarted Host
        // serves a new origin, so the proof is server-side, not IndexedDB.)
        const stats = await restarted.stats();
        expect(stats.turns).toBe(1);
        expect(stats.writeReceipts.filter((receipt) => receipt.method.startsWith("session.recovery."))).toEqual([]);
        await page.screenshot({ path: test.info().outputPath("panels-recovery-inspection.png"), fullPage: true });
      } finally { await restarted.stop(); }
    } finally { await host.stop(); }
  });
});

test.describe("Worktree panel refresh and receipt review", () => {
  test("reviews the original unclaimed create after killing and restarting the Host", async ({ page }) => {
    const realGit = process.platform === "darwin";
    const host = await startPanelsHost({ holdWorktree: true, realGit });
    let restarted: PanelsHost | undefined;
    const rpcErrors: string[] = [];
    page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      try { const frame = JSON.parse(payload) as { type?: string; error?: { code?: string } }; if (frame.type === "response" && frame.error?.code) rpcErrors.push(frame.error.code); } catch { /* not an RPC response */ }
    }));
    try {
      await pairPanels(page, host);
      const panel = worktreePanel(page);
      await panel.getByRole("button", { name: "创建隔离工作区", exact: true }).click();
      await expect(panel).toContainText("工作区回执：");
      const before = await host.stats();
      expect(before.worktrees).toHaveLength(1);
      const original = before.worktrees[0]!;
      expect(original).toMatchObject({ state: "pending", intentState: "pending", published: 0, steps: 0, checkoutExists: false });
      const command = (await storedCommands(page)).find((entry) => entry.method === "worktree.create");
      expect(command?.commandId).toBeTruthy();
      const exited = once(host.child, "exit"); host.kill(); await exited;
      restarted = await startPanelsHost({ keep: true, root: host.root, workspace: host.workspace, port: new URL(host.address).port, realGit });
      await page.goto(restarted.address);
      await expect(page.locator(".connection[role=status]")).toHaveText("已同步", { timeout: 30_000 });
      const recovered = worktreePanel(page);
      await recovered.getByRole("button", { name: "检查原工作区操作 · worktree.create", exact: true }).click();
      await expect(recovered).toContainText("WORKTREE_RESTARTED_BEFORE_DISPATCH");
      const after = await restarted.stats();
      expect(after.writeReceipts).toEqual([{ method: "worktree.create", count: 1 }]);
      expect(after.worktrees).toEqual([{ ...original, state: "failed", stage: "not_dispatched", errorCode: "WORKTREE_RESTARTED_BEFORE_DISPATCH", intentState: "settled" }]);
      expect((await storedCommands(page)).filter((entry) => entry.method === "worktree.create").map((entry) => entry.commandId)).toEqual([command!.commandId]);
      // The verified non-invocation releases the gate. A second operation
      // only appears when the user explicitly requests it.
      // Fixture stop proofs do not authorize new writes across owners.
      if (!realGit) return;
      await recovered.getByRole("button", { name: "创建隔离工作区", exact: true }).click();
      await expect.poll(async () => {
        const current = (await restarted!.stats()).worktrees.find((worktree) => worktree.operationId !== original.operationId);
        return current?.state === "completed" ? "completed" : current ? `${current.state}:${current.stage}:${current.errorCode ?? ""}` : rpcErrors.at(-1) ?? "pending";
      }, { timeout: 15_000 }).toBe("completed");
      const retried = await restarted.stats();
      expect(retried.worktrees).toHaveLength(2);
      expect(retried.worktrees.find((worktree) => worktree.operationId === original.operationId)).toEqual(after.worktrees[0]);
      expect(retried.worktrees.filter((worktree) => worktree.checkoutExists && worktree.published === 1)).toHaveLength(1);
    } finally {
      await restarted?.stop(); await host.stop();
      await Promise.all([host.root, host.workspace].map((path) => rm(path, { recursive: true, force: true })));
    }
  });

  test("reviews the original worktree operation after a page refresh without creating a second resource", async ({ page }) => {
    const host = await startPanelsHost();
    try {
      await pairPanels(page, host);
      const panel = worktreePanel(page);
      await panel.getByRole("button", { name: "创建隔离工作区", exact: true }).click();
      const receipt = panel.getByText("工作区回执：");
      await expect(receipt).toBeVisible();
      await expect.poll(async () => {
        await panel.getByRole("button", { name: "核对原工作区操作", exact: true }).click({ timeout: 2_000 }).catch(() => {});
        return (await receipt.textContent()) ?? "";
      }, { timeout: 60_000 }).toContain("completed");
      // A6/A13: refresh mid-flight state; only the original command is reviewed,
      // never a second worktree.create or a duplicate checkout.
      await page.reload();
      await expect(page.locator(".connection[role=status]")).toHaveText("已同步", { timeout: 15_000 });
      const refreshed = worktreePanel(page);
      await refreshed.getByRole("button", { name: "检查原工作区操作 · worktree.create", exact: true }).click();
      await expect(refreshed).toContainText("completed", { timeout: 30_000 });
      const commands = await storedCommands(page);
      expect(commands.filter((command) => command.method === "worktree.create")).toHaveLength(1);
      const stats = await host.stats();
      expect(stats.writeReceipts).toEqual([{ method: "worktree.create", count: 1 }]);
      await page.screenshot({ path: test.info().outputPath("panels-worktree-review.png"), fullPage: true });
    } finally { await host.stop(); }
  });
});

for (const commitBeforeCrash of [false, true]) {
  test(`recovers the original Autoloop Turn, Worktree and result after SIGKILL ${commitBeforeCrash ? "after Router commit" : "before Router commit"}`, async ({ page, browser }) => {
    const source = process.env.FLYX_AUTOLOOP_SOURCE;
    test.skip(!source, "Requires the pinned Autoloop checkout used by the Router integration test");
    test.setTimeout(120_000);
    const realGit = process.platform === "darwin";
    const initial = await startPanelsHost({ realGit });
    const { root, workspace } = initial;
    const reconnect = { keep: true, root, workspace, realGit, port: new URL(initial.address).port };
    let router: ChildProcess | undefined;
    let proxy: ReturnType<typeof createServer> | undefined;
    let observerContext: BrowserContext | undefined;
    let host = initial;
    try {
      await pairPanels(page, initial);
      await worktreePanel(page).getByRole("button", { name: "创建隔离工作区", exact: true }).click();
      await expect.poll(async () => (await initial.stats()).worktrees[0]?.state, { timeout: 30_000 }).toBe("completed");
      const original = (await initial.stats()).worktrees[0]!;
      expect(original).toMatchObject({ published: 1, checkoutExists: true });

      const script = fileURLToPath(new URL("../../../scripts/automation/upstream-router-fixture.mjs", import.meta.url));
      router = spawn(process.execPath, [script, source!, join(root, "router"), original.checkout], { stdio: ["ignore", "pipe", "pipe"] });
      const routerUrl = await new Promise<string>((done, fail) => {
        const timer = setTimeout(() => fail(new Error("Router fixture did not start")), 10_000);
        let output = "", errors = "";
        router!.stderr!.on("data", (chunk: Buffer) => { errors = (errors + chunk).slice(-2000); });
        router!.stdout!.on("data", (chunk: Buffer) => {
          output += chunk;
          const match = /FLYX_ROUTER_FIXTURE_READY (\S+)/.exec(output);
          if (match) { clearTimeout(timer); done(match[1]!); }
        });
        router!.once("error", (error) => { clearTimeout(timer); fail(error); });
        router!.once("exit", (code) => { clearTimeout(timer); fail(new Error(`Router fixture exited ${code}: ${errors}`)); });
      });

      const deliveries: Array<{ body: string; ack?: unknown }> = [];
      let reachedCrashWindow = false;
      // Withhold the first delivery, or let the real Router commit it and
      // withhold only its ACK. The Host's only input is the normal Router API.
      proxy = createServer((request, response) => {
        void (async () => {
          let body = "";
          for await (const chunk of request) body += chunk;
          const isResult = request.url === "/v1/runs/1/result";
          const delivery = { body, ack: undefined as unknown };
          if (isResult) deliveries.push(delivery);
          if (isResult && deliveries.length === 1 && !commitBeforeCrash) { reachedCrashWindow = true; return; }
          const upstream = await fetch(routerUrl + request.url, {
            method: request.method!, headers: { authorization: request.headers.authorization ?? "", "content-type": "application/json" },
            ...(body ? { body } : {}), signal: AbortSignal.timeout(8_000),
          });
          const json = await upstream.text();
          if (isResult && upstream.ok) {
            delivery.ack = JSON.parse(json);
            if (deliveries.length === 1) { reachedCrashWindow = true; return; }
          }
          response.writeHead(upstream.status, { "content-type": "application/json" });
          response.end(json);
        })().catch(() => response.destroy());
      });
      await new Promise<void>((done) => proxy!.listen(0, "127.0.0.1", done));
      const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
      const workerKeyFile = join(root, "worker.key"), ownerKeyFile = join(root, "owner.key"), routerConfig = join(root, "router.json");
      await Promise.all([writeFile(workerKeyFile, "fixture-worker", { mode: 0o600 }), writeFile(ownerKeyFile, "fixture-owner", { mode: 0o600 })]);
      await writeFile(routerConfig, JSON.stringify({
        id: "test-router", url, workerKeyFile, ownerKeyFile, ownerDeviceIds: [original.actorId], capacity: 1,
        bindings: [{ rule: "develop", agent: "dev", workspaceId: original.workspaceId, providerInstanceId: "configured-provider" }],
      }));
      const preparedExit = once(initial.child, "exit");
      initial.kill();
      expect(await preparedExit).toEqual([null, "SIGKILL"]);
      host = await startPanelsHost({ ...reconnect, routerConfig, activateWorkspace: original.workspaceId });
      await page.goto(host.address);
      await expect(page.locator(".connection[role=status]")).toHaveText("已同步");
      const panel = page.getByRole("region", { name: "自动化总览" });
      await panel.getByRole("button", { name: "打开总览" }).click();
      await panel.getByRole("button", { name: "立即运行", exact: true }).click();
      await expect(panel.getByRole("button", { name: "打开会话" })).toBeEnabled({ timeout: 25_000 });
      await panel.getByRole("button", { name: "打开会话" }).click();
      const approval = page.getByRole("button", { name: "Allow once", exact: true });
      await expect(approval).toBeEnabled({ timeout: 25_000 });
      if (commitBeforeCrash) {
        observerContext = await browser.newContext();
        const observer = await observerContext.newPage();
        const observerCatalog = await pairPanels(observer, host);
        await observerCatalog.getByRole("button", { name: /^develop #\d+$/ }).click();
        const originalInteraction = await page.getByRole("region", { name: "Approval request", exact: true }).getAttribute("data-interaction-id");
        expect(originalInteraction).toBeTruthy();
        const observedApproval = observer.getByRole("region", { name: "Approval request", exact: true });
        await expect(observedApproval).toHaveAttribute("data-interaction-id", originalInteraction!);
        await expect(observedApproval.getByRole("button", { name: "Deny", exact: true })).toBeEnabled();
        // Preserve this paired device's local state while it misses the decision and Host exit.
        await observerContext.setOffline(true);
        await observer.close();
      }
      await approval.click();
      await expect.poll(() => reachedCrashWindow).toBe(true);
      if (realGit) {
        // Router delivery and durable checkpoint settlement can finish in either order.
        await expect.poll(async () => (await host.stats()).automationRecovery).toMatchObject({
          afterCheckpoint: "complete", ownerReclaim: { ready: true },
        });
      }

      const before = await host.stats();
      const record = before.automation!;
      expect(record).toMatchObject({ workspaceId: original.workspaceId, turnStatus: "completed", receipt: "completed", result: { outcome: "done" } });
      if (realGit) expect(before.automationSessionResidency).toBe("loaded");
      expect(record.deliveredAt).toBeUndefined();
      expect(record.dispatches).toEqual([record.turnId]);
      expect(deliveries).toHaveLength(1);
      expect(JSON.parse(deliveries[0]!.body)).toEqual(record.result);
      const originalApproval = (await storedCommands(page)).filter((command) => command.method === "interaction.respondApproval");
      expect(originalApproval).toHaveLength(1);

      const exited = once(host.child, "exit");
      host.kill();
      expect(await exited).toEqual([null, "SIGKILL"]);
      host = await startPanelsHost({ ...reconnect, routerConfig, reclaimSettledOwner: realGit });
      await expect.poll(async () => (await host.stats()).automation?.deliveredAt).toBeTruthy();
      const restored = await host.stats();
      expect(restored.automation).toEqual({ ...record, deliveredAt: restored.automation!.deliveredAt });
      if (realGit) expect(restored.automationSessionResidency).toBe("unloaded");
      expect(restored.worktrees).toEqual([original]);
      expect(restored.turns).toBe(1);
      expect(deliveries.map((delivery) => delivery.body)).toEqual([deliveries[0]!.body, deliveries[0]!.body]);
      expect(deliveries.at(-1)!.ack).toMatchObject(commitBeforeCrash ? { rejected: [], duplicate: true } : { rejected: [] });

      if (observerContext) {
        await observerContext.setOffline(false);
        const lateObserver = await observerContext.newPage();
        await lateObserver.goto(host.address);
        await expect(lateObserver.locator(".connection[role=status]")).toHaveText("已同步");
        const originalSession = lateObserver.getByRole("region", { name: "会话总览" }).getByRole("button", { name: /^develop #\d+$/ });
        await originalSession.click();
        await expect(lateObserver.locator(".status-grid strong").first()).toHaveText(/^develop #\d+$/);
        await expect(lateObserver.locator(".timeline-item.approval .item-status")).toContainText("允许一次");
        await expect(lateObserver.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
        expect((await storedCommands(lateObserver)).filter((command) => command.method === "interaction.respondApproval")).toHaveLength(0);
      }

      await page.reload();
      await expect(page.locator(".connection[role=status]")).toHaveText("已同步");
      await panel.getByRole("button", { name: "打开总览" }).click();
      await expect(panel).toContainText("本轮结束");
      await panel.getByRole("button", { name: "打开会话" }).click();
      await expect(page.getByText("Router fixture development completed", { exact: true }).first()).toBeVisible();
      await expect(page.locator(".timeline-item.approval .item-status")).toContainText("允许一次");
      const catalog = page.getByRole("region", { name: "会话与资源", exact: true });
      await catalog.getByRole("button", { name: "Initial session", exact: true }).click();
      await worktreePanel(page).getByRole("button", { name: "检查原工作区操作 · worktree.create", exact: true }).click();
      await expect(worktreePanel(page)).toContainText("completed");
      const commands = await storedCommands(page);
      expect(commands.filter((command) => command.method === "worktree.create").map((command) => command.commandId)).toEqual([original.commandId]);
      expect(commands.filter((command) => command.method === "interaction.respondApproval").map((command) => command.commandId)).toEqual(originalApproval.map((command) => command.commandId));
      if (realGit) {
        const afterInspection = await host.stats();
        expect(afterInspection).toMatchObject({ automationSessionResidency: "unloaded", loadedRuntimes: 0, turns: 1 });
        expect(afterInspection.automation).toEqual(restored.automation);
        await host.stop();
        expect(host.child.exitCode, "The recovered Host can stop cleanly after reading the original records").toBe(0);
      }
    } finally {
      await observerContext?.close();
      await host.stop();
      if (proxy) { proxy.closeAllConnections(); await new Promise<void>((done) => proxy!.close(() => done())); }
      if (router?.pid && router.exitCode === null && router.signalCode === null) {
        const exited = once(router, "exit");
        router.kill("SIGTERM");
        await exited;
      }
      await Promise.all([root, workspace].map((path) => rm(path, { recursive: true, force: true })));
    }
  });
}
