#!/usr/bin/env node
/** Controlled compatibility evidence. Real calls require --real AND RUN_REAL_<PROVIDER>=1. */
import { execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { openSync } from "node:fs";
import { arch, release, tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compatibilitySceneCommandIds, environmentMatches, evaluateVerification, parseArgs, parseNativeEvidence, readPrivateArtifact, readReadiness, sceneSegments, SCENE_NAMES, SCENE_BASIC_PROMPT, SCENE_STEER_PROMPT, SCENE_STEER_RESULT, STEER_SCENE_VERSION } from "./evidence.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TERMINALS = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);
const USAGE = "node scripts/compatibility/run-matrix.mjs [--prepare | --deterministic-only | --real] [--scene basic|approval|interrupt|reconnect|interactive|resume|recovery|recovery-readback|steer] [--run-id id] [--combo id] [--turns 1-100] [--config path] [--evidence-root path]\nReal calls also require RUN_REAL_CLAUDE=1 or RUN_REAL_CODEX=1. Existing authentication and built artifacts are required.\n";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const code = (error) => typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code) ? error.code : "MATRIX_OPERATION_FAILED";
const coded = (value) => Object.assign(new Error(value), { code: value });
const log = (value) => process.stdout.write("[matrix] " + value + "\n");

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await chmod(path, 0o600);
}
async function waitForReady(child, path, expected, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw coded("HOST_EXITED_BEFORE_READY");
    try { return await readReadiness(path, { ...expected, expectedPid: child.pid }); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    await new Promise((done) => setTimeout(done, 50));
  }
  throw coded("HOST_READY_TIMEOUT");
}
async function stopHost(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return { status: "already_exited", code: child.exitCode };
  let forced = false;
  const exited = new Promise((done) => child.once("exit", done));
  child.kill("SIGTERM");
  // The Host gives producers 30s and draining another 10s. Killing earlier
  // can leave retained ownership blocking the restart.
  const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 45_000);
  await exited;
  clearTimeout(timer);
  return { status: forced ? "forced" : "graceful", code: child.exitCode };
}
/** Candidate artifact via the exact Host composition module; providerVersion is the signed candidate, never an observation. */
async function composeCandidateArtifact({ provider, executable, providerVersion }) {
  const run = await import(pathToFileURL(join(ROOT, "apps/mvp-host/dist/diagnostics/compatibility-run.js")).href);
  const { MACOS_MANAGED_STOP_CONTRACT } = await import(pathToFileURL(join(ROOT, "apps/mvp-host/dist/lifecycle/managed-stop-contract.js")).href);
  if (process.platform !== "darwin") throw coded("MATRIX_CANDIDATE_PLATFORM_REQUIRED");
  return run.composeCompatibilityCandidateArtifact({ provider, executable, providerVersion,
    config: { environment: {}, sandboxRequired: true }, policyVersion: 1, supervisionContractId: MACOS_MANAGED_STOP_CONTRACT });
}
/** parseConnectivityConfig requires a concrete PORT; reserve one loopback port per Host start. */
function reservePort() {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}
async function startHost({ layer, combo, scratch, nativePath, runId, sceneVersion }) {
  const controlled = join(scratch, layer);
  await mkdir(controlled, { recursive: true, mode: 0o700 });
  await chmod(controlled, 0o700);
  // recursive: the reconnect segment restarts the Host in the same controlled
  // root and a plain mkdir would fail EEXIST against the surviving web/ dir.
  await mkdir(join(controlled, "web"), { recursive: true, mode: 0o700 });
  const readinessPath = join(controlled, "ready.json");
  // A restart re-awaits readiness with the new pid: the previous process's
  // readiness file must be removed first or the pid comparison refuses it.
  await rm(readinessPath, { force: true });
  const workspace = join(controlled, "workspace");
  await cp(join(ROOT, "packages/claude-fixtures"), workspace, { recursive: true, filter: (path) => !path.split(/[\\/]/).includes(".git") });
  const git = promisify(execFile);
  await git("git", ["init", "--quiet", workspace]);
  await git("git", ["-C", workspace, "add", "."]);
  // --allow-empty: the approval segment deletes approval-scene.txt between
  // repetitions, so a restart may find a fixture tree with nothing new to
  // commit; the baseline commit must still succeed deterministically.
  await git("git", ["-C", workspace, "-c", "user.name=Flyx compatibility", "-c", "user.email=compatibility@localhost", "commit", "--quiet", "--allow-empty", "-m", "isolated compatibility fixture"]);
  const real = layer === "real";
  if (real && (!combo.authorizationPath || !combo.destinationHostPath)) throw coded("MATRIX_PREAUTHORIZED_RUN_REQUIRED");
  const candidateVersion = real ? (combo.provider === "codex" ? combo.codexCliVersion : combo.claudeCliVersion) : undefined;
  if (real && (typeof candidateVersion !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(candidateVersion))) throw coded("MATRIX_CANDIDATE_VERSION_REQUIRED");
  const entryPath = real ? await realpath(join(ROOT, "apps/mvp-host/dist/main.js")) : undefined;
  const entryDigest = real ? hash(await readFile(entryPath)) : undefined;
  const expectedHost = real ? JSON.parse(await readPrivateArtifact(join(dirname(nativePath), "source-host.json"))) : undefined;
  const startedAt = Date.now();
  const provider = combo.provider ?? "claude";
  const sceneCatalog = real && sceneSegments(sceneVersion)?.some((segment) => segment.capability === "recovery") ? join(controlled, "catalog.json") : "";
  if (sceneCatalog) {
    // Recovery proves its own native read contract over the turn baseline.
    // Other native capabilities must not enter this scene's source policy.
    await writeJson(sceneCatalog, { workspaces: [{ workspaceId: "default-workspace", root: workspace, capabilities: ["streamingText", "workspaceWrite"] }],
      providerInstances: [{ providerInstanceId: `default-${provider}`, provider, executable: combo.executableSource === "sdk-bundled" ? "" : combo.executablePath ?? provider,
        policyCapabilities: ["streamingText", "workspaceWrite"] }] });
  }
  const child = spawn(process.execPath, real ? [join(ROOT, "apps/mvp-host/dist/main.js")] : ["--import", "tsx", "src/test-support/e2e-main.ts"], {
    cwd: join(ROOT, "apps/mvp-host"),
    env: {
      ...process.env, PORT: String(await reservePort()), FLYX_PROVIDER: provider, FLYX_WORKSPACE: workspace,
      ...(sceneCatalog ? { FLYX_CATALOG_CONFIG: sceneCatalog } : {}),
      // The DB must live in a sibling directory of the workspace, never in an
      // ancestor: dirname(FLYX_DB) is a Host private root, and both the managed
      // Git query and the workspace privacy contract reject a workspace that
      // overlaps a private root. Keeping DB/identity/workspace as siblings
      // under the controlled root also satisfies the scene policy's isolation
      // requirement (all three inside FLYX_COMPATIBILITY_ROOT).
      FLYX_DB: join(controlled, "state", "host.sqlite"), FLYX_IDENTITY_DIR: join(controlled, "identity"),
      FLYX_WORKTREES_ROOT: join(controlled, "worktrees"),
      FLYX_E2E_ROOT: join(controlled, "e2e"), FLYX_WEB_ROOT: join(controlled, "web"),
      FLYX_ALLOW_INSECURE_HTTP: "1", FLYX_REQUIRE_PAIRING_CONFIRM: "0",
      FLYX_CONNECTIVITY_MODE: "local", FLYX_RELAY_ENABLED: "0", FLYX_PUBLIC_BASE_URL: "", FLYX_SKIP_PREFLIGHT: "0",
      FLYX_TEST_CONTROLLED_ENTRY: "1", FLYX_TEST_READINESS_PATH: readinessPath, FLYX_COMPATIBILITY_READINESS_PATH: readinessPath,
      FLYX_COMPATIBILITY_EVIDENCE_PATH: nativePath, FLYX_COMPATIBILITY_RUN_ID: runId,
      FLYX_COMPATIBILITY_MODE: "isolated", FLYX_COMPATIBILITY_ROOT: controlled,
      FLYX_COMPATIBILITY_AUTHORIZATION_PATH: combo.authorizationPath ?? "", FLYX_COMPATIBILITY_DESTINATION_HOST_PATH: combo.destinationHostPath ?? "",
      FLYX_COMPATIBILITY_REAL_ENABLED: real ? "1" : "0", FLYX_COMPATIBILITY_ENTRY_DIGEST: entryDigest ?? "",
      ...(real ? { FLYX_COMPATIBILITY_CANDIDATE_VERSION: candidateVersion } : {}),
      ...(provider === "claude" ? { FLYX_CLAUDE_EXECUTABLE: combo.executableSource === "sdk-bundled" ? "" : combo.executablePath ?? "claude" } : { FLYX_CODEX_EXECUTABLE: combo.executablePath ?? "codex" }),
    }, stdio: ["ignore", process.env.MATRIX_HOST_LOG === "1" ? openSync(join(dirname(nativePath), `host-${layer}.log`), "a") : "ignore", process.env.MATRIX_DEBUG_STDERR === "1" ? "inherit" : "ignore"],
  });
  let spawnError;
  child.once("error", () => { spawnError = coded("HOST_SPAWN_FAILED"); });
  try {
    const info = await waitForReady(child, readinessPath, { expectedProvider: real ? provider : "deterministic", expectedRunId: runId, expectedEntryDigest: entryDigest, expectedEntryPath: entryPath, expectedHost, expectedSceneVersion: sceneVersion, startedAt }, real ? 180_000 : 60_000);
    if (spawnError) throw spawnError;
    if (info.pid !== child.pid) throw coded("READINESS_PID_MISMATCH");
    return { child, info };
  } catch (error) { await stopHost(child); throw spawnError ?? error; }
}
export class RpcClient {
  constructor(ws) {
    this.ws = ws; this.next = 0; this.pending = new Map(); this.waiters = new Set(); this.events = [];
    this.generation = null; this.serverHello = null;
    ws.onmessage = (message) => { try { this.handleFrame(JSON.parse(typeof message.data === "string" ? message.data : "")); } catch {} };
    ws.onclose = () => {
      for (const settle of this.pending.values()) settle({ ok: false, error: { code: "WS_CLOSED" } });
      this.pending.clear();
      for (const waiter of this.waiters) waiter(null, coded("WS_CLOSED"));
      this.waiters.clear();
    };
  }
  handleFrame(frame) {
    // v2 heartbeat: answer every ping so the gateway's liveness lease holds.
    if (frame?.type === "ping") { try { this.ws.send(JSON.stringify({ type: "pong", nonce: frame.nonce, ...(this.generation !== null ? { transportGeneration: this.generation } : {}) })); } catch {} return; }
    if (frame?.type === "server.hello") { this.serverHello = frame; return; }
    if (frame?.type === "pong") return;
    if (frame?.type === "response") { const settle = this.pending.get(frame.id); if (settle) { this.pending.delete(frame.id); settle(frame); } }
    if (frame?.type === "event") {
      this.events.push(frame.event); if (this.events.length > 1024) this.events.shift();
      for (const waiter of [...this.waiters]) if (waiter(frame.event)) this.waiters.delete(waiter);
    }
    // MATRIX_DEBUG_EVENTS=1 traces every inbound frame so a failed approval
    // answer distinguishes "card never delivered" from "respond rejected with
    // error code X" without re-reading host state after the fact.
    if (process.env.MATRIX_DEBUG_EVENTS === "1") {
      if (frame?.type === "event") log("event " + (frame.event?.type ?? "?") + " seq=" + (frame.event?.sequence ?? "?") + " turn=" + (frame.event?.payload?.turnId ?? "-") + " kind=" + (frame.event?.payload?.interactionKind ?? frame.event?.payload?.interactionId ?? "-") + " keys=" + Object.keys(frame.event?.payload ?? {}).join(","));
      else if (frame?.type === "response") log("rpc#" + frame.id + (frame.ok ? " ok" : " error=" + JSON.stringify(frame.error ?? null)));
    }
  }
  /** v2 protocol hello: required for catalog RPCs (session.createNew, explicit session.startTurn). */
  hello({ clientId, hostId, capabilities = ["session-registry-v1"] }) {
    this.generation = Date.now();
    return new Promise((done, reject) => {
      const timer = setTimeout(() => { reject(coded("HELLO_TIMEOUT")); }, 15_000);
      const poll = setInterval(() => { if (this.serverHello) { clearInterval(poll); clearTimeout(timer); done(this.serverHello); } }, 20);
      const stop = () => { clearInterval(poll); clearTimeout(timer); };
      this.ws.once("close", () => { stop(); reject(coded("WS_CLOSED")); });
      try { this.ws.send(JSON.stringify({ type: "client.hello", clientId, hostId, protocol: { min: 2, max: 2 }, capabilities, transportGeneration: this.generation })); }
      catch (error) { stop(); reject(error); }
    });
  }
  call(method, payload, commandId, timeoutMs = 30_000) {
    const id = "matrix-" + (++this.next);
    return new Promise((done, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(coded("RPC_TIMEOUT")); }, timeoutMs);
      this.pending.set(id, (response) => { clearTimeout(timer); done(response); });
      try { this.ws.send(JSON.stringify({ type: "request", id, method, payload, ...(commandId ? { commandId } : {}), ...(this.generation !== null ? { transportGeneration: this.generation } : {}) })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  waitEvent(predicate, timeoutMs) {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    if (this.ws.readyState === 3) return Promise.reject(coded("WS_CLOSED"));
    return new Promise((done, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(waiter); reject(coded("EVENT_TIMEOUT")); }, timeoutMs);
      const waiter = (event, error) => { if (!error && !predicate(event)) return false; clearTimeout(timer); if (error) reject(error); else done(event); return true; };
      this.waiters.add(waiter);
    });
  }
  waitTerminal(turnId, timeoutMs) { return this.waitEvent((event) => TERMINALS.has(event?.type) && event?.payload?.turnId === turnId, timeoutMs); }
  close() { this.ws.close(); }
}
export async function openClient(info, options = {}) {
  const require = createRequire(join(ROOT, "apps/mvp-host/package.json"));
  const WebSocket = require("ws");
  const post = async (path, body, cookie) => {
    const response = await fetch(new URL(path, info.baseUrl), { method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw coded("AUTH_EXCHANGE_FAILED"); return response;
  };
  // A second connection on the same Host reuses the primary client's
  // browser-session cookie: the pairing token is single-use and already
  // consumed, but the cookie mints fresh per-connection WS tickets.
  let cookie = options.cookie;
  if (!cookie) {
    const { credential } = await (await post("/api/pairing/exchange", { token: info.token })).json();
    const auth = await post("/api/auth/browser-session", { credential });
    cookie = (auth.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).find((value) => value.startsWith("flyx_session="));
    if (!cookie) throw coded("AUTH_COOKIE_MISSING");
  }
  const { ticket } = await (await post("/api/auth/websocket-ticket", {}, cookie)).json();
  const ws = new WebSocket(info.baseUrl.replace(/^http/, "ws") + "/api/ws?ticket=" + encodeURIComponent(ticket), { origin: info.baseUrl });
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(coded("WS_CONNECT_TIMEOUT")), 15_000);
    ws.onopen = () => { clearTimeout(timer); done(); }; ws.onerror = () => { clearTimeout(timer); reject(coded("WS_CONNECT_FAILED")); };
  });
  const client = new RpcClient(ws); client.cookie = cookie;
  // A v2-hello connection unlocks catalog RPCs (session.createNew, explicit
  // session.startTurn/getEvents). Kept opt-in: the primary scene connection
  // stays on the legacy no-hello path so existing segments keep the exact
  // r-series behavior. Segments with explicit Session RPCs open a hello client.
  if (options.hello) {
    if (!info.host?.hostId) throw coded("HELLO_HOST_IDENTITY_UNAVAILABLE");
    await client.hello({ clientId: "matrix-" + randomUUID(), hostId: info.host.hostId, capabilities: options.capabilities });
  }
  const subscribed = await client.call("session.subscribe", { afterSequence: 0 });
  if (!subscribed.ok) { client.close(); throw coded("SUBSCRIBE_FAILED"); }
  return client;
}
// The host commits turn.completed and notifies subscribers before the
// after-terminal finalize chain (verified stop, compatibility recorder,
// workspace-lease release) completes, so an immediately following startTurn can
// observe a still-held lease. WORKSPACE_BUSY/TURN_BUSY are documented
// retryable admission codes: wait for the previous finalization, bounded.
const RETRYABLE_ADMISSION = new Set(["WORKSPACE_BUSY", "TURN_BUSY"]);
const ADMISSION_RETRY_DELAY_MS = 1_000;
const ADMISSION_RETRY_LIMIT = 90;
/** Matches an approval card for one turn across both wire shapes: the canonical interaction.requested (interactionKind "approval") and the legacy approval.requested commit. */
export const approvalCardEvent = (turnId) => (event) => (event?.type === "approval.requested" || (event?.type === "interaction.requested" && event?.payload?.interactionKind === "approval")) && event?.payload?.turnId === turnId;
/** Legacy approvalId for a matched card: approval.requested carries approvalId; an approval-kind interaction reuses its interactionId as the legacy approvalId (interaction-service.ts itemId()). */
export function approvalIdOf(card) { return typeof card?.approvalId === "string" ? card.approvalId : typeof card?.interactionId === "string" ? card.interactionId : null; }
/** Card version for the respond request: top-level on legacy commits, nested on interaction cards; 0 before any reservation. */
export function approvalVersionOf(card) { return typeof card?.version === "number" ? card.version : typeof card?.interaction?.version === "number" ? card.interaction.version : 0; }
async function runTurn(client, { layer, index, prompt, scenario = "turn", commandId, approvalAction = "deny", provider = "claude", afterTerminal, steer }) {
  const start = Date.now();
  const record = { layer, scenario, index, promptHash: hash(prompt), startedAt: new Date(start).toISOString(), turnIdHash: null, terminalType: null, result: "failed", errorCode: null, admissionRetries: 0 };
  let turnId;
  try {
    const admissionId = commandId ?? randomUUID();
    let response;
    for (let attempt = 0; ; attempt += 1) {
      response = await client.call("session.startTurn", { prompt }, admissionId, 120_000);
      if (response.ok || !RETRYABLE_ADMISSION.has(response.error?.code) || attempt >= ADMISSION_RETRY_LIMIT) break;
      record.admissionRetries += 1;
      await new Promise((done) => setTimeout(done, ADMISSION_RETRY_DELAY_MS));
    }
    if (!response.ok || typeof response.payload?.turnId !== "string") throw coded(response.error?.code ?? "TURN_ADMISSION_FAILED");
    turnId = response.payload.turnId; record.turnIdHash = hash(turnId);
    if (scenario === "approval") {
      // The Host's canonical interaction system raises approval cards as
      // interaction.requested (interactionKind "approval"); for approval cards
      // the interactionId IS the legacy approvalId (interaction-service.ts
      // itemId()). Older hosts commit approval.requested directly. Accept both
      // shapes so the responder matches whichever card the Host published.
      // Codex turns routinely run 2-3 minutes under backend load and its
      // model stream retries ("Reconnecting... n/5") can delay the first
      // disk-writing tool call well past a minute; the card wait must cover
      // the full turn budget, not just the median turn. r13/r14 (2026-10-31,
      // gpt-6-luna at reasoning effort max) observed the first approval card
      // at +360s — 60s past the previous 300s bound — while the second same
      // prompt arrived at ~175s, so the bound tracks the cold first turn.
      const request = await client.waitEvent(approvalCardEvent(turnId), 600_000);
      const card = request.payload ?? {};
      const approvalId = approvalIdOf(card);
      if (!approvalId) throw coded("APPROVAL_ID_MISSING");
      const answer = await client.call("approval.respond", { approvalId, expectedVersion: approvalVersionOf(card), action: approvalAction }, randomUUID());
      // Surface the Host's own rejection code (APPROVAL_NOT_FOUND,
      // INTERACTION_VERSION_CONFLICT, ...) in the turn record instead of
      // masking it behind a generic wrapper.
      if (!answer.ok) throw coded(answer.error?.code ?? "APPROVAL_RESPONSE_FAILED");
    } else if (scenario === "interrupt") {
      await client.waitEvent((event) => event?.type === "turn.started" && event?.payload?.turnId === turnId, 60_000);
      // Interrupt only after the native turn is bound — but only for providers
      // that have a native turn binding: codex app-server can still be
      // establishing or reconnecting its stream when the Flyx turn starts, and
      // an interrupt issued then has no native target, never confirms, and
      // strands the execution in outcome_unknown with the workspace retained.
      // The Claude adapter exposes no native turn id (the SDK query is
      // abortable from dispatch), so it never emits provider.turn.bound;
      // waiting for it unconditionally makes every Claude interrupt segment
      // time out while the turn runs to natural completion (observed r9).
      // For Claude, turn.started is the binding boundary (verified r8).
      if (provider === "codex") {
        await client.waitEvent((event) => event?.type === "provider.turn.bound" && event?.payload?.turnId === turnId, 60_000);
      }
      const interrupt = await client.call("session.interrupt", {}, randomUUID());
      if (!interrupt.ok) throw coded(interrupt.error?.code ?? "INTERRUPT_REQUEST_FAILED");
    } else if (steer) {
      await client.waitEvent((event) => event?.type === "provider.turn.bound" && event?.payload?.turnId === turnId, 60_000);
      const steerCommandId = `${admissionId}-steer`;
      const response = await steer.client.call("session.steerTurn", { sessionId: steer.sessionId, turnId, prompt: SCENE_STEER_PROMPT }, steerCommandId);
      if (!response.ok) throw coded(response.error?.code ?? "STEER_REQUEST_FAILED");
      const settled = await client.waitEvent((event) => event?.type === "turn.steer.settled" && event?.payload?.turnId === turnId
        && event?.payload?.commandId === steerCommandId, 60_000);
      if (settled.payload.status !== "delivered") throw coded("STEER_DELIVERY_NOT_CONFIRMED");
    }
    // Same cold-turn tail-latency class as the approval card wait above:
    // r16 (2026-10-31) saw the second approval card arrive at ~489s while the
    // terminal budget was still 300s, so align the real-layer terminal wait
    // with the widened card budget instead of the median turn.
    const terminal = await client.waitTerminal(turnId, layer === "real" ? 600_000 : 30_000);
    record.terminalType = terminal.type;
    const passed = scenario === "interrupt" ? terminal.type === "turn.cancelled" : terminal.type === "turn.completed";
    if (passed && steer) {
      const message = client.events.findLast((event) => event?.type === "assistant.message.completed" && event?.payload?.turnId === turnId);
      if (message?.payload?.text?.trim() !== SCENE_STEER_RESULT) throw coded("STEER_RESULT_UNVERIFIED");
    }
    if (passed && afterTerminal) await afterTerminal(turnId, record);
    record.result = passed ? "passed" : "failed";
  } catch (error) {
    record.errorCode = code(error);
    if (turnId && !record.terminalType && !steer) {
      try { await client.call("session.interrupt", {}, randomUUID(), 15_000); await client.waitTerminal(turnId, 15_000); } catch {}
    }
  }
  record.durationMs = Date.now() - start;
  return record;
}

// A terminal event is published before the producer stop/checkpoint chain and
// lease release. Wait for that exact checkout fence before opening a recovery
// inspection or switching Sessions; avoid retrying a native inspection RPC.
async function waitForReleasedSceneCheckout(workspace) {
  const resource = `workspace:${await realpath(workspace)}`;
  const owner = join(tmpdir(), `flyx-owners-${process.getuid?.() ?? "user"}`, `${hash(resource)}.owner`);
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try { await lstat(owner); } catch (error) { if (error.code === "ENOENT") return; throw error; }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw coded("SCENE_CHECKOUT_NOT_RELEASED");
}

function recoveryClient(info, client) {
  return openClient(info, { hello: true, capabilities: ["session-registry-v1", "session-recovery-v1"], ...(client.cookie ? { cookie: client.cookie } : {}) });
}

async function inspectRecoveryTurn(inspector, turnId, record) {
  const snapshot = await inspector.call("host.getSnapshot", {});
  const sessionId = snapshot.payload?.session?.id;
  if (!snapshot.ok || !sessionId) throw coded(snapshot.error?.code ?? "RECOVERY_SESSION_UNAVAILABLE");
  const inspected = await inspector.call("session.recovery.inspect", { sessionId, turnId }, undefined, 75_000);
  if (!inspected.ok) throw coded(inspected.error?.code ?? "NATIVE_RECOVERY_INSPECTION_FAILED");
  const { nativeState, nativeOutcome, processState, workspaceState, processStopScope } = inspected.payload ?? {};
  record.recovery = { nativeState, nativeOutcome, processState, workspaceState, processStopScope };
  if (nativeState !== "terminal" || nativeOutcome !== "completed" || processState !== "stopped" || workspaceState !== "clear") throw coded("NATIVE_RECOVERY_INSPECTION_UNVERIFIED");
}
/** One scene segment's driving, against the currently-open client (design §4). */
async function runSegment(segment, slot, commandIds, client, { layer, promptOverrides, workspace, provider = "claude", info, baselineTurnIds }) {
  const records = [];
  if (segment.id === "recovery-readback") {
    const targets = [...new Set(baselineTurnIds)].slice(-segment.repetitions);
    if (targets.length !== segment.repetitions) throw coded("RECOVERY_BASELINE_INCOMPLETE");
    await waitForReleasedSceneCheckout(workspace);
    const inspector = await recoveryClient(info, client);
    try {
      for (const turnId of targets) {
        const start = Date.now();
        const record = { layer, scenario: "recovery", index: records.length + 1, promptHash: null, startedAt: new Date(start).toISOString(),
          turnIdHash: hash(turnId), terminalType: "turn.completed", result: "failed", errorCode: null, admissionRetries: 0 };
        try { await inspectRecoveryTurn(inspector, turnId, record); record.result = "passed"; }
        catch (error) { record.errorCode = code(error); }
        records.push({ ...record, durationMs: Date.now() - start });
        if (record.result !== "passed") break;
      }
    } finally { inspector.close(); }
    return records;
  }
  for (let index = 1; index <= segment.repetitions; index += 1) {
    // Per-slot prompt: the approval segment pins distinct content per
    // repetition, so repetition 2 (whose history already contains repetition
    // 1's identical request) must issue a fresh Write — a deterministic second
    // approval card — instead of answering DONE text-only.
    const prompt = promptOverrides?.[segment.id] ?? (segment.prompts?.[index - 1] ?? segment.prompt);
    if (segment.id === "approval") {
      // Repetition 1's allow_once executed the Write and left
      // approval-scene.txt behind. Delete the file so every repetition
      // re-runs against a clean slate (defense in depth on top of the
      // distinct per-slot prompts).
      await rm(join(workspace, "approval-scene.txt"), { force: true });
      // First repetition allows the tool once (it executes), the second denies.
      records.push(await runTurn(client, { layer, index, prompt, scenario: "approval", approvalAction: index === 1 ? "allow_once" : "deny", ...(commandIds ? { commandId: commandIds[slot + index - 1] } : {}) }));
    } else if (segment.id === "interrupt") {
      records.push(await runTurn(client, { layer, index, prompt, scenario: "interrupt", provider, ...(commandIds ? { commandId: commandIds[slot + index - 1] } : {}) }));
    } else if (segment.id === "steer") {
      const snapshot = await client.call("host.getSnapshot", {});
      const sessionId = snapshot.payload?.session?.id;
      if (!snapshot.ok || typeof sessionId !== "string") throw coded("LEGACY_SNAPSHOT_UNAVAILABLE");
      const steerClient = await openClient(info, { hello: true, cookie: client.cookie, capabilities: ["session-registry-v1", "turn-steer-v1"] });
      try {
        if (!steerClient.serverHello?.capabilities?.includes("turn-steer-v1")) throw coded("STEER_CAPABILITY_NOT_NEGOTIATED");
        records.push(await runTurn(client, { layer, index, prompt, scenario: "steer", commandId: commandIds[slot + index - 1], steer: { client: steerClient, sessionId } }));
      } finally { steerClient.close(); }
    } else if (segment.id === "resume") {
      // A dedicated v2-hello connection carries the catalog RPCs; the primary
      // scene connection keeps its legacy v1 frames untouched. Its cookie
      // mints this connection's ticket (the pairing token is single-use).
      const resumeClient = await openClient(info, { hello: true, ...(client.cookie ? { cookie: client.cookie } : {}) });
      try {
        records.push(await runResumeTurn(resumeClient, { layer, index, prompt, provider, workspace, ...(commandIds ? { commandId: commandIds[slot + index - 1] } : {}) }));
      } finally { resumeClient.close(); }
    } else if (segment.id === "recovery") {
      const inspector = await recoveryClient(info, client);
      try {
        records.push(await runTurn(client, { layer, index, prompt, scenario: "recovery", commandId: commandIds[slot + index - 1],
          afterTerminal: async (turnId, record) => {
            await waitForReleasedSceneCheckout(workspace);
            await inspectRecoveryTurn(inspector, turnId, record);
          } }));
      } finally { inspector.close(); }
    } else {
      records.push(await runTurn(client, { layer, index, prompt, ...(commandIds ? { commandId: commandIds[slot + index - 1] } : {}),
        ...(segment.id === "basic" ? { afterTerminal: (turnId) => { baselineTurnIds.push(turnId); } } : {}) }));
    }
    if (layer === "real" && records.at(-1)?.result !== "passed") break;
  }
  return records;
}
/**
 * T3 resume segment: create a NEW Session that adopts the basic segment's
 * native conversation (session.createNew adoptNativeFrom) and run its first
 * Turn through the catalog (explicit sessionId). The v1 event subscription
 * covers only the legacy Session, so the adopted Session's terminal is read
 * by polling session.getEvents; the native adoption evidence itself is signed
 * by the Host recorder (NATIVE_RESUME_ADOPTED) and enforced by the run
 * evaluation's reconnect requirement.
 */
async function runResumeTurn(client, { layer, index, prompt, provider, commandId, workspace }) {
  const start = Date.now();
  const record = { layer, scenario: "resume", index, promptHash: hash(prompt), startedAt: new Date(start).toISOString(), turnIdHash: null, terminalType: null, result: "failed", errorCode: null, admissionRetries: 0, resumed: true };
  try {
    await waitForReleasedSceneCheckout(workspace);
    const snapshot = await client.call("host.getSnapshot", {}, undefined, 30_000);
    if (!snapshot.ok || typeof snapshot.payload?.session?.id !== "string") { if (!snapshot.ok) log("resume getSnapshot error " + JSON.stringify(snapshot.error)); throw coded(snapshot.error?.code ?? "LEGACY_SNAPSHOT_UNAVAILABLE"); }
    const adoptCommandId = (commandId ?? randomUUID()) + "-create";
    // The workspace checkout is exclusive: close the source Session's resident
    // runtime first so its lease frees for the adopted Session's turn. This is
    // the product's own model — leaving the old Session to continue in a new one.
    const close = await client.call("session.closeRuntime", { sessionId: snapshot.payload.session.id, expectedRevision: snapshot.payload.session.revision }, adoptCommandId + "-close", 60_000);
    if (!close.ok) throw coded(close.error?.code ?? "RESUME_SOURCE_CLOSE_FAILED");
    // Idempotent per commandId: a replay after a mid-segment retry reuses the adopted Session.
    const created = await client.call("session.createNew", { workspaceId: "default-workspace", providerInstanceId: `default-${provider}`, title: "resume-adopted", adoptNativeFrom: snapshot.payload.session.id }, adoptCommandId, 30_000);
    if (!created.ok || typeof created.payload?.session?.sessionId !== "string") { if (!created.ok) log("resume createNew error " + JSON.stringify(created.error)); throw coded(created.error?.code ?? "RESUME_SESSION_CREATE_FAILED"); }
    const adoptedSessionId = created.payload.session.sessionId;
    const admissionId = commandId ?? randomUUID();
    let response;
    for (let attempt = 0; ; attempt += 1) {
      response = await client.call("session.startTurn", { sessionId: adoptedSessionId, prompt }, admissionId, 120_000);
      if (response.ok || !RETRYABLE_ADMISSION.has(response.error?.code) || attempt >= ADMISSION_RETRY_LIMIT) break;
      record.admissionRetries += 1;
      await new Promise((done) => setTimeout(done, ADMISSION_RETRY_DELAY_MS));
    }
    if (!response.ok || typeof response.payload?.turnId !== "string") {
      if (!response.ok) log("resume startTurn error " + JSON.stringify(response.error));
      throw coded(response.error?.code ?? "TURN_ADMISSION_FAILED");
    }
    const turnId = response.payload.turnId; record.turnIdHash = hash(turnId);
    const deadline = Date.now() + (layer === "real" ? Number(process.env.MATRIX_RESUME_POLL_MS ?? 600_000) : 30_000);
    let terminal = null, afterSequence = 0;
    while (Date.now() < deadline && !terminal) {
      const page = await client.call("session.getEvents", { sessionId: adoptedSessionId, afterSequence, limit: 200 }, undefined, 30_000);
      if (!page.ok) throw coded(page.error?.code ?? "RESUME_EVENTS_UNAVAILABLE");
      const events = page.payload?.events ?? [];
      terminal = events.find((event) => TERMINALS.has(event?.type) && event?.payload?.turnId === turnId) ?? null;
      // A dispatch failure settles as turn.reconciled (the recovery marking),
      // not turn.failed; treat a settled outcome as this turn's terminal.
      if (!terminal) {
        const reconciled = events.find((event) => ["turn.reconciled", "turn.outcome_unknown"].includes(event?.type) && event?.payload?.turnId === turnId);
        if (reconciled) terminal = { type: "turn.failed", reconciled: true };
      }
      afterSequence = Math.max(afterSequence, ...events.map((event) => event.sequence));
      if (!terminal && events.length < 200) await new Promise((done) => setTimeout(done, layer === "real" ? 1_000 : 100));
    }
    if (!terminal) throw coded("EVENT_TIMEOUT");
    record.terminalType = terminal.type;
    if (terminal.type === "turn.completed") {
      await waitForReleasedSceneCheckout(workspace);
      record.result = "passed";
    }
  } catch (error) { record.errorCode = code(error); }
  record.durationMs = Date.now() - start;
  return record;
}
async function runLayer(layer, combo, context) {
  let host;
  let layerResult;
  const records = [];
  let restartBlocked = null;
  try {
    host = await startHost({ layer, combo, ...context });
    // The persisted readiness must be the FIRST launch's handshake. The
    // reconnect segment restarts the Host mid-run (host is reassigned below)
    // and the restart's createdAt would post-date earlier native evidence
    // records; the destination import window (entry.at >= handshake.createdAt
    // - 1000) would then reject them as untrusted (COMPATIBILITY_SOURCE_
    // MISMATCH). The first handshake's window covers the whole run: entries
    // only need at >= createdAt - 1s, and there is no upper bound beyond now.
    // Both processes sign with the same runId/entryDigest/sceneVersion and the
    // same source identity, so downstream parsing is unaffected.
    const firstHandshake = host.info;
    const observed = { nodeVersion: process.versions.node, os: process.platform + " " + release() + " " + arch(), ...host.info.observed };
    if (layer === "real") {
      const match = environmentMatches(combo, observed);
      if (!match.matched) return layerResult = { outcome: { status: "skipped", completed: 0, reasonCode: "RUNTIME_COMBINATION_UNVERIFIED", reasons: match.reasonCodes }, observed, records, handshake: firstHandshake };
    }
    let client = await openClient(host.info);
    try {
      // Deterministic layer always runs the basic segment only (the
      // deterministic adapter never emits approval requests); the real layer
      // runs the full registered scene set in consumption order.
      const segments = layer === "real" ? sceneSegments(context.sceneVersion) : [sceneSegments("flyx-c3-basic-v1")[0]];
      const commandIds = layer === "real" ? compatibilitySceneCommandIds(context.sceneVersion, context.runId) : null;
      let slot = 0;
      const baselineTurnIds = [];
      for (const segment of segments) {
        if (segment.id === "reconnect") {
          // The reconnect event IS the host restart: same env/DB/identity and
          // the same runId, a new pid; the resumed turn's decider attaches
          // resumeSessionId to the pre-restart native session (design §4).
          client.close();
          const stopped = await stopHost(host.child);
          if (stopped.status === "forced" || stopped.code !== 0) restartBlocked = stopped.status === "forced" ? "HOST_STOP_FORCED" : "HOST_STOP_UNVERIFIED";
          host = await startHost({ layer, combo, ...context });
          client = await openClient(host.info);
        }
        records.push(...await runSegment(segment, slot, commandIds, client, { layer, workspace: join(context.scratch, layer, "workspace"), provider: combo.provider, info: host.info, baselineTurnIds }));
        if (records.at(-1)?.result !== "passed") break;
        slot += segment.commandCount;
      }
    } finally { client.close(); }
    const turns = records.filter((record) => record.scenario === "turn");
    return layerResult = { records, observed, handshake: firstHandshake, outcome: { status: restartBlocked || records.some((record) => record.result !== "passed") ? "failed" : "passed", completed: turns.filter((record) => record.result === "passed").length, ...(restartBlocked ? { reasonCode: restartBlocked } : {}),
      scenarioResults: Object.fromEntries(["approval", "interrupt", "reconnect", "recovery", "resume", "steer"].map((kind) => [kind, { status: records.some((record) => record.scenario === kind) ? records.filter((record) => record.scenario === kind).every((record) => record.result === "passed") ? "passed" : "failed" : "skipped", reasonCode: records.some((record) => record.scenario === kind) ? null : "SCENARIO_NOT_CONFIGURED" }])) } };
  } catch (error) { return layerResult = { records, observed: host?.info.observed ?? {}, outcome: { status: "blocked", completed: 0, reasonCode: code(error) } }; }
  finally {
    if (host) {
      const stopped = await stopHost(host.child);
      if (layerResult) {
        layerResult.outcome.shutdown = stopped.status;
        if (stopped.status === "forced" || stopped.code !== 0) {
          layerResult.outcome.status = "blocked";
          layerResult.outcome.reasonCode = "HOST_STOP_UNVERIFIED";
        }
      }
    }
  }
}
export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv, { config: join(ROOT, "config/claude-compatibility.json"), evidenceRoot: join(ROOT, ".flyx-evidence") });
  if (options.help) { process.stdout.write(USAGE); return 0; }
  const config = JSON.parse(await readFile(resolve(options.config), "utf8"));
  const combos = config.lockedCombinations ?? [];
  if (!Array.isArray(combos) || combos.some((combo) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(combo.id) || !["claude", "codex"].includes(combo.provider ?? "claude"))) throw coded("MATRIX_CONFIG_INVALID");
  const selected = options.combo ? combos.filter((combo) => combo.id === options.combo) : combos.filter((combo) => ["pending", "deterministic-verified"].includes(combo.status));
  const runId = options.runId ?? randomUUID();
  const evidenceRoot = resolve(options.evidenceRoot);
  await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
  if (selected.length === 0) {
    await writeJson(join(evidenceRoot, "run-" + runId + ".json"), { v: 1, runId, status: "skipped", reasonCode: "NO_SELECTED_COMBINATIONS" });
    log("skipped: NO_SELECTED_COMBINATIONS"); return options.combo ? 2 : 0;
  }
  const sceneVersion = SCENE_NAMES.get(options.scene);
  if (config.sceneVersion !== sceneVersion || config.matrixPrompt?.text !== SCENE_BASIC_PROMPT) throw coded("MATRIX_FIXED_SCENE_REQUIRED");
  if (sceneVersion === STEER_SCENE_VERSION && selected.some((combo) => combo.provider !== "codex")) throw coded("MATRIX_STEER_REQUIRES_CODEX");
  const turns = options.turns ?? config.deterministicRequirements?.turns ?? 10;
  if (options.real && turns !== 10) throw coded("MATRIX_REAL_SCENE_REQUIRES_TEN_TURNS");
  if (!Number.isInteger(turns) || turns < 1 || turns > 100) throw coded("MATRIX_CONFIG_INVALID");
  // Interactive repetition counts come from the registered scene itself
  // (config realRequirements may raise, never lower, them).
  let exitCode = 0;
  for (const original of selected) {
    const combo = { ...original, authorizationPath: options.authorization ? resolve(options.authorization) : undefined, destinationHostPath: options.destinationHost ? resolve(options.destinationHost) : undefined, provider: original.provider ?? "claude" };
    const directory = join(evidenceRoot, combo.id, runId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const scratch = join(directory, "scratch");
    const nativePath = join(directory, "native.jsonl");
    if (options.prepare) {
      const controlled = join(scratch, "real"); await mkdir(controlled, { recursive: true, mode: 0o700 }); await chmod(controlled, 0o700);
      const { loadOrCreateHostIdentity, publicHostIdentity } = await import(pathToFileURL(join(ROOT, "apps/mvp-host/dist/identity/host-identity.js")).href);
      const identity = await loadOrCreateHostIdentity({ directory: join(controlled, "identity") });
      const sourceHost = publicHostIdentity(identity);
      const entryPath = await realpath(join(ROOT, "apps/mvp-host/dist/main.js"));
      const entryDigest = hash(await readFile(entryPath));
      await writeJson(join(directory, "source-host.json"), sourceHost);
      // Candidate artifact facts use the exact host composition (dist import):
      // the destination ticket binds this candidate, never an observed version.
      const candidateVersion = combo.provider === "codex" ? combo.codexCliVersion : combo.claudeCliVersion;
      const candidate = typeof combo.executablePath === "string" && combo.executablePath.startsWith("/") && typeof candidateVersion === "string"
        ? await composeCandidateArtifact({ provider: combo.provider, executable: combo.executablePath, providerVersion: candidateVersion }) : undefined;
      const artifactDigest = candidate ? (await import(pathToFileURL(join(ROOT, "apps/mvp-host/dist/diagnostics/compatibility-evidence.js")).href)).compatibilityEvidenceArtifactDigest({ ...candidate, provider: combo.provider }) : undefined;
      await writeJson(join(directory, "preparation.json"), { v: 2, runId, comboId: combo.id, provider: combo.provider, sourceHost, entryPath, entryDigest,
        ...(candidate ? { candidate: { ...candidate, candidateVersion }, artifactDigest, runtimeDigest: candidate.runtimeDigest,
          supervisionContractId: candidate.supervisionContractId, config: { environment: {}, sandboxRequired: true }, policyVersion: 1 } : {}),
        sourceHostPath: join(directory, "source-host.json"), sceneVersion, commandIds: compatibilitySceneCommandIds(sceneVersion, runId), note: candidate
          ? "Authorize this source before --real --run-id; the destination ticket must bind exactly this candidate artifactDigest/runtimeDigest/entryDigest. No model was called and no version was observed."
          : "No absolute executablePath: this combination cannot be authorized for a real run until one is measured. No model was called." });
      log(combo.id + ": prepared run=" + runId + (candidate ? " artifact=" + artifactDigest : " (no candidate)")); continue;
    }
    const context = { scratch, nativePath, runId, turns, sceneVersion };
    let deterministic, real;
    try {
      deterministic = await runLayer("deterministic", combo, context);
      const allowed = options.real && !options.deterministicOnly && process.env[combo.provider === "claude" ? "RUN_REAL_CLAUDE" : "RUN_REAL_CODEX"] === "1";
      real = !allowed ? { records: [], observed: {}, outcome: { status: "skipped", completed: 0, reasonCode: "REAL_EXECUTION_NOT_ENABLED" } }
        : deterministic.outcome.status !== "passed" ? { records: [], observed: {}, outcome: { status: "skipped", completed: 0, reasonCode: "DETERMINISTIC_LAYER_NOT_PASSED" } }
          : await runLayer("real", combo, context);
      if (real.handshake) {
        const { token: _credential, ...signedReadiness } = real.handshake;
        await writeJson(join(directory, "readiness.json"), signedReadiness);
      }
      const records = [...deterministic.records, ...real.records];
      if (records.length) await writeFile(join(directory, "turns.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n", { mode: 0o600 });
      let native = { records: [], invalid: 0 };
      try { native = parseNativeEvidence(await readPrivateArtifact(nativePath, 8 * 1024 * 1024), { runId, provider: combo.provider, host: real.handshake?.host, entryDigest: real.handshake?.entryDigest, sceneVersion: real.handshake?.sceneVersion, artifact: real.observed }); }
      catch (error) { if (error?.code !== "ENOENT") native = { records: [], invalid: 1 }; }
      const evaluation = evaluateVerification({ combo, deterministic: deterministic.outcome, real: real.outcome, native, observed: real.observed, requirements: { deterministic: config.deterministicRequirements, real: config.realRequirements }, sceneVersion });
      const summary = { v: 2, runId, comboId: combo.id, provider: combo.provider, ranAt: new Date().toISOString(), expected: { nodeVersion: combo.nodeVersion, os: combo.os, sdkVersion: combo.sdkVersion, cliVersion: combo.claudeCliVersion ?? combo.codexCliVersion, executableSource: combo.executableSource, capabilities: combo.capabilities ?? [] }, observed: real.observed, deterministicObserved: deterministic.observed, layers: { deterministic: deterministic.outcome, real: real.outcome }, nativeEvidence: { counts: evaluation.counts, invalid: evaluation.invalidEvidence, complete: evaluation.nativeComplete, capabilities: evaluation.capabilities }, result: evaluation.currentVerification, persistedStatus: evaluation.status, environment: evaluation.environment };
      await writeJson(join(directory, "summary.json"), summary);
      original.status = evaluation.status;
      original.lastRun = { runId, at: summary.ranAt, deterministic: deterministic.outcome, real: real.outcome, result: evaluation.currentVerification, nativeEvidence: summary.nativeEvidence };
      original.evidence = { readiness: join(directory, "readiness.json"), summary: join(directory, "summary.json"), turns: join(directory, "turns.jsonl"), native: nativePath };
      await writeJson(resolve(options.config), config);
      log(combo.id + ": det=" + deterministic.outcome.status + " real=" + real.outcome.status + " current=" + evaluation.currentVerification);
      if (evaluation.currentVerification === "broken") exitCode = 1;
    } finally { if (process.env.MATRIX_KEEP_SCRATCH !== "1") await rm(scratch, { recursive: true, force: true }); }
  }
  return exitCode;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((value) => { process.exitCode = value; }, (error) => { log("blocked: " + code(error)); process.exitCode = 2; });
}
