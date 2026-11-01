import { spawn, type ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { storedCommands } from "./helpers.js";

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
type Stats = { sessions: number; processes: number; nativeSessions: number; loadedRuntimes: number; writeReceipts: Array<{ method: string; count: number }>; previewPlans: number; diffs: number; captures: number; turns: number };
type PanelsHost = { address: string; token: string; root: string; workspace: string; child: ChildProcess; stats(): Promise<Stats>; mutate(): Promise<void>; stop(): Promise<void>; kill(): void };
async function startPanelsHost(options: { keep?: boolean; root?: string; workspace?: string } = {}): Promise<PanelsHost> {
  const path = resolve(dirname(fileURLToPath(import.meta.url)), "core-host-panels-main.ts");
  const child = spawn(process.execPath, ["--import", "tsx", path], {
    cwd: resolve(dirname(path), "../../.."),
    env: {
      ...process.env,
      ...(options.keep ? { FLYX_CORE_PANELS_KEEP: "1" } : {}),
      ...(options.root ? { FLYX_CORE_PANELS_ROOT: options.root } : {}),
      ...(options.workspace ? { FLYX_CORE_PANELS_WORKSPACE: options.workspace } : {}),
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
  const call = (action: "stats" | "mutate"): Promise<Stats | { mutated: boolean }> => {
    const id = ++controlId;
    return new Promise((yes, no) => {
      const timer = setTimeout(() => { child.off("message", receive); no(new Error(`Panels Host ${action} timeout`)); }, 10_000);
      const receive = (value: unknown) => { if (value && typeof value === "object" && "id" in value && value.id === id) { clearTimeout(timer); child.off("message", receive); yes(value as unknown as Stats); } };
      child.on("message", receive); child.send!({ id, action });
    });
  };
  return { ...ready, child,
    stats: () => call("stats") as Promise<Stats>,
    mutate: () => call("mutate").then(() => undefined),
    stop: () => new Promise<void>((yes) => {
      if (child.exitCode !== null) { yes(); return; }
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
