import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FullConfig } from "@playwright/test";
import { waitForHostReady } from "./host-control.js";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(webRoot, "../..");
const distRoot = resolve(webRoot, "dist");

function buildWeb(): void {
  if (process.env.FLYX_SKIP_WEB_BUILD === "1" && existsSync(resolve(distRoot, "index.html"))) return;
  const result = spawnSync("pnpm", ["--filter", "@flyx/mvp-web", "build"], { cwd: repoRoot, stdio: "inherit" });
  if (result.status !== 0) throw new Error("mvp-web build failed; cannot start browser E2E");
}

function prepareFixtureWorkspace(): string | undefined {
  if (process.env.FLYX_WORKSPACE) {
    const root = realpathSync(process.env.FLYX_WORKSPACE);
    const top = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
    if (top.status !== 0 || realpathSync(top.stdout.trim()) !== root) throw new Error("FLYX_WORKSPACE must be its own Git fixture root");
    return undefined;
  }
  const temporary = mkdtempSync(resolve(tmpdir(), "flyx-browser-fixture-"));
  const workspace = resolve(temporary, "workspace");
  const result = spawnSync(process.execPath, [resolve(repoRoot, "scripts/provision-fixture-workspace.mjs"), workspace], { cwd: repoRoot, stdio: "inherit" });
  if (result.status !== 0) { rmSync(temporary, { recursive: true, force: true }); throw new Error("Failed to provision isolated E2E fixture"); }
  process.env.FLYX_WORKSPACE = workspace;
  return temporary;
}

export default async function globalSetup(_config: FullConfig): Promise<() => Promise<void>> {
  buildWeb();
  const fixtureTemporary = prepareFixtureWorkspace();
  const e2eRoot = mkdtempSync(resolve(tmpdir(),"flyx-browser-host-"));
  const hostCommand = {
    command: process.execPath,
    args: ["--import", "tsx", "src/test-support/e2e-main.ts"],
    cwd: resolve(repoRoot, "apps/mvp-host"),
    env: { FLYX_WEB_ROOT: distRoot, FLYX_E2E_ROOT: e2eRoot, FLYX_WORKSPACE: process.env.FLYX_WORKSPACE! },
  };
  const child = spawn(hostCommand.command, hostCommand.args, {
    cwd: hostCommand.cwd,
    env: { ...process.env, ...hostCommand.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const cleanup = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((done) => {
        const timeout = setTimeout(() => { child.kill("SIGKILL"); done(); }, 10_000);
        child.once("exit", () => { clearTimeout(timeout); done(); });
        child.kill("SIGTERM");
      });
    }
    rmSync(e2eRoot, { recursive: true, force: true });
    if (fixtureTemporary) rmSync(fixtureTemporary, { recursive: true, force: true });
  };
  const { baseUrl, token, tokens, pid } = await waitForHostReady(child).catch(async (error) => {
    await cleanup();
    throw error;
  });
  // Env mutations here propagate to every test worker.
  process.env.FLYX_E2E_BASE_URL = baseUrl;
  process.env.FLYX_E2E_PAIRING_TOKEN = token;
  // The QR grant can expire before a test first pairs against the shared Host.
  process.env.FLYX_E2E_PAIRING_TOKENS = JSON.stringify(tokens.filter((grant) => grant !== token));
  // Resilience workers restart the same process and workspace fixture.
  process.env.FLYX_E2E_HOST_PID = String(pid);
  process.env.FLYX_E2E_HOST_CMD = JSON.stringify(hostCommand);
  // A file-based claim counter survives worker restarts (Playwright recycles
  // the worker after a failed test, which would otherwise reset in-memory
  // token queues and hand out already-consumed tokens).
  const claimFile = resolve(e2eRoot,"token-claims.txt");
  mkdirSync(dirname(claimFile), { recursive: true });
  writeFileSync(claimFile, "");
  process.env.FLYX_E2E_CLAIM_FILE = claimFile;

  return cleanup;
}
