import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, parseNativeEvidence, parseReadiness, readReadiness, evaluateVerification, nativeCounts, digest, canonicalJson, verifySignedPayload, compatibilitySceneCommandIds, sceneSegments, sceneCommandCount, SCENE_REGISTRY, SCENE_NAMES, SCENE_STEER_PROMPT, SCENE_STEER_RESULT, STEER_SCENE_VERSION } from "./evidence.mjs";
import { openClient, RpcClient, approvalCardEvent, approvalIdOf, approvalVersionOf } from "./run-matrix.mjs";

const h = (character) => character.repeat(64);
const combo = { provider: "claude", status: "pending", nodeVersion: "24.18.0", os: "macOS 25.5.0 arm64", sdkVersion: "0.3.220", claudeCliVersion: "2.1.220", capabilities: ["interrupt"] };
const observed = { providerVersion: "2.1.220", executableDigest: h("d"), configFingerprint: h("e"), adapterId: "claude-sdk", adapterVersion: "1", runtimeVersion: "1", runtimeDigest: h("f"), supervisionContractId: "verified-test-contract", nodeVersion: "24.18.0", os: "darwin 25.5.0 arm64", sdkVersion: "0.3.220", cliVersion: "2.1.220", executablePath: "/resolved/claude", authMode: "signed_in", capabilities: ["interrupt"] };
const requirements = { deterministic: { turns: 1 }, real: { turns: 1, approvals: 1, interrupts: 1, recoveries: 1 } };
const passed = { status: "passed", completed: 1 };
const signingKey = generateKeyPairSync("ed25519").privateKey;
const signingPublicKey = signingKey.export({ format: "jwk" }).x;
const hostPublicKey = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x;
const host = { hostId: "11111111-1111-4111-8111-111111111111", hostPublicKey, signingPublicKey, fingerprint: "sha256:" + digest({ v: 1, hostPublicKey, signingPublicKey }) };
function signed(payload) {
  const unsigned = JSON.parse(JSON.stringify({ ...payload, host }));
  const value = digest(unsigned);
  return { ...unsigned, digest: value, signature: sign(null, Buffer.from("flyx-compatibility-v2\n" + value), signingKey).toString("base64url") };
}
const expected = { runId: "run-1", provider: "claude", host, domain: "fixture", entryDigest: h("a"), artifact: observed };
function record(kind, overrides = {}) {
  return signed({ v: 2, domain: "fixture", capability: kind, sceneVersion: "flyx-c3-basic-v1", entryDigest: h("a"), artifact: observed, launchRef: "launch-1", stopRef: "stop-1", nativeResultIdHash: h("d"), runId: "run-1", source: "native", provider: "claude", kind, result: "passed", nativeEvent: "result", evidenceCode: "NATIVE_VERIFIED", attemptIdHash: h("a"), nativeSessionIdHash: h("b"), ...(kind === "approval" ? { nativeRequestIdHash: h("c") } : {}), at: new Date().toISOString(), ...overrides });
}
test("argument parser rejects traversal, missing values and contradictory execution gates", () => {
  assert.deepEqual(parseArgs(["--deterministic-only", "--turns", "10", "--combo", "valid-id"]), { deterministicOnly: true, real: false, scene: "basic", turns: 10, combo: "valid-id" });
  assert.equal(parseArgs(["--scene", "interactive"]).scene, "interactive");
  assert.throws(() => parseArgs(["--scene", "unknown"]), /MATRIX_SCENE_UNSUPPORTED/);
  assert.throws(() => parseArgs(["--scene", "--real"]), /MATRIX_ARGUMENT_INVALID/);
  assert.equal(compatibilitySceneCommandIds("flyx-c3-basic-v1", "run-1").length, 10);
  assert.deepEqual(compatibilitySceneCommandIds("flyx-c3-basic-v1", "run-1"), compatibilitySceneCommandIds("flyx-c3-basic-v1", "run-1"));
  assert.notDeepEqual(compatibilitySceneCommandIds("flyx-c3-basic-v1", "run-1"), compatibilitySceneCommandIds("flyx-c3-basic-v1", "run-2"));
  assert.equal(parseArgs(["--prepare", "--run-id", "run-1"]).prepare, true);
  for (const args of [["--prepare", "--real"], ["--run-id", "../escape"], ["--combo", "../identity"], ["--turns", "0"], ["--turns", "2.5"], ["--config", "--real"], ["--real", "--deterministic-only"], ["--unknown"]]) assert.throws(() => parseArgs(args));
});
test("readiness parsing allows only controlled loopback metadata and private relative credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "flyx-matrix-readiness-"));
  try {
    const input = { v: 1, pid: 1234, provider: "deterministic", baseUrl: "http://127.0.0.1:4173", credentialFile: "pairing-" + "a".repeat(32) + ".secret", observed, createdAt: new Date().toISOString() };
    assert.equal(parseReadiness(JSON.stringify(input), { expectedPid: 1234, expectedProvider: "deterministic" }).provider, "deterministic");
    assert.throws(() => parseReadiness(JSON.stringify({ ...input, credentialFile: "../identity/host-identity.json" }), { expectedProvider: "deterministic" }), /READINESS_INVALID/);
    assert.throws(() => parseReadiness(JSON.stringify({ ...input, baseUrl: "https://remote.example" }), { expectedProvider: "deterministic" }), /READINESS_LOOPBACK_REQUIRED/);
    assert.throws(() => parseReadiness(JSON.stringify(input), { expectedPid: 99, expectedProvider: "deterministic" }), /READINESS_INVALID/);
    const path = join(root, "ready.json");
    await writeFile(path, JSON.stringify(input), { mode: 0o600 });
    const credentialPath = join(root, input.credentialFile);
    await writeFile(credentialPath, "s".repeat(43) + "\n", { mode: 0o600 });
    assert.equal((await readReadiness(path, { expectedPid: 1234, expectedProvider: "deterministic" })).token, "s".repeat(43));
    await chmod(credentialPath, 0o644);
    await assert.rejects(readReadiness(path, { expectedProvider: "deterministic" }), /READINESS_PERMISSIONS/);
    await chmod(credentialPath, 0o600);
    await chmod(root, 0o755);
    await assert.rejects(readReadiness(path, { expectedProvider: "deterministic" }), /READINESS_PERMISSIONS/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("fixture/local terminal events and stale native runs cannot qualify as real evidence", () => {
  const text = [record("turn", { source: "flyx-terminal" }), record("turn", { runId: "old-run" }), record("approval", { nativeRequestIdHash: undefined }), "{broken"].map((value) => typeof value === "string" ? value : JSON.stringify(value)).join("\n");
  const native = parseNativeEvidence(text, expected);
  assert.equal(native.records.length, 0);
  assert.equal(native.invalid, 4);
  const result = evaluateVerification({ combo, deterministic: passed, real: passed, observed, native, requirements });
  assert.equal(result.currentVerification, "deterministic-verified");
  assert.equal(result.nativeComplete, false);
});
test("full promotion requires current native turn approval interrupt recovery plus matching runtime", () => {
  const turns = Array.from("0123456789", (index) => record("turn", { nativeResultIdHash: h(index) }));
  const native = parseNativeEvidence([...turns, ...["approval", "interrupt", "recovery"].map((kind) => record(kind))].map(JSON.stringify).join("\n"), expected);
  const input = { combo, deterministic: passed, real: { ...passed, completed: 10 }, observed, native, requirements };
  assert.equal(evaluateVerification(input).currentVerification, "fully-verified");
  for (const missing of ["approval", "interrupt", "recovery"]) assert.equal(evaluateVerification({ ...input, native: { records: native.records.filter((record) => record.kind !== missing), invalid: 0 } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, observed: { ...observed, nodeVersion: "22.0.0" } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, observed: { ...observed, os: "linux 6.1 x64" } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, observed: { ...observed, authMode: "unknown" } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, combo: { provider: "claude", status: "pending" } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, observed: { ...observed, executablePath: "claude" } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, real: { status: "skipped", completed: 0 } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, real: { status: "failed", completed: 0 } }).currentVerification, "broken");
});
test("skips, unsupported cases and duplicate event lines never increase proof counts", () => {
  const turn = record("turn");
  assert.equal(nativeCounts([turn, turn, { ...turn, result: "skipped" }, { ...turn, result: "unsupported" }]).turn, 1);
  const native = { records: ["turn", "approval", "interrupt", "recovery"].map((kind) => record(kind, { result: "unsupported" })), invalid: 0 };
  const result = evaluateVerification({ combo, deterministic: { status: "blocked", completed: 0 }, real: { status: "skipped", completed: 0 }, native, observed: {}, requirements });
  assert.equal(result.currentVerification, "pending");
  assert.equal(result.status, "pending");
});
test("terminal events received before start RPC response are retained", async () => {
  const ws = { send() {}, close() {} };
  const client = new RpcClient(ws);
  client.handleFrame({ type: "event", event: { type: "turn.completed", payload: { turnId: "fast" } } });
  assert.equal((await client.waitTerminal("fast", 1)).type, "turn.completed");
});

test("approval responder matches canonical interaction.requested cards and legacy approval.requested commits", async () => {
  const ws = { send() {}, close() {} };
  const client = new RpcClient(ws);
  // Canonical card: the Host's interaction system; interactionId is the legacy approvalId, version nested.
  client.handleFrame({ type: "event", event: { type: "interaction.requested", payload: { itemId: "approval-card-1", interactionId: "card-1", turnId: "turn-1", interactionKind: "approval", status: "pending", interaction: { version: 3 } } } });
  // Non-approval interactions and other turns must never satisfy the wait.
  client.handleFrame({ type: "event", event: { type: "interaction.requested", payload: { interactionId: "q-1", turnId: "turn-1", interactionKind: "question", status: "pending", interaction: { version: 0 } } } });
  client.handleFrame({ type: "event", event: { type: "interaction.requested", payload: { interactionId: "card-2", turnId: "other-turn", interactionKind: "approval", status: "pending", interaction: { version: 0 } } } });
  const card = await client.waitEvent(approvalCardEvent("turn-1"), 1);
  assert.equal(approvalIdOf(card.payload), "card-1");
  assert.equal(approvalVersionOf(card.payload), 3);
  // Legacy card: approval.requested carries approvalId and top-level version.
  client.handleFrame({ type: "event", event: { type: "approval.requested", payload: { approvalId: "legacy-1", turnId: "turn-2", version: 2 } } });
  const legacy = await client.waitEvent(approvalCardEvent("turn-2"), 1);
  assert.equal(approvalIdOf(legacy.payload), "legacy-1");
  assert.equal(approvalVersionOf(legacy.payload), 2);
  // A card without any id is rejected rather than silently answered.
  assert.equal(approvalIdOf({ turnId: "turn-1" }), null);
  assert.equal(approvalVersionOf({}), 0);
});

test("matrix client sends the exact loopback Origin through real HTTP/WebSocket auth", { timeout: 5_000 }, async () => {
  const { createServer } = await import("node:http");
  const { createRequire } = await import("node:module");
  const require = createRequire(new URL("../../apps/mvp-host/package.json", import.meta.url));
  const { WebSocketServer } = require("ws");
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    response.setHeader("content-type", "application/json");
    if (request.url === "/api/pairing/exchange") {
      assert.equal(body.token, "test-pairing-secret");
      response.end(JSON.stringify({ credential: "fixture-credential" }));
    } else if (request.url === "/api/auth/browser-session") {
      assert.equal(body.credential, "fixture-credential");
      response.setHeader("set-cookie", "flyx_session=fixture; HttpOnly");
      response.end("{}");
    } else if (request.url === "/api/auth/websocket-ticket") {
      assert.equal(request.headers.cookie, "flyx_session=fixture");
      response.end(JSON.stringify({ ticket: "fixture-ticket" }));
    } else { response.statusCode = 404; response.end("{}"); }
  });
  const sockets = new WebSocketServer({ noServer: true });
  let origin;
  server.on("upgrade", (request, socket, head) => {
    origin = request.headers.origin;
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, request));
  });
  sockets.on("connection", (ws) => {
    ws.on("message", (bytes) => {
      const frame = JSON.parse(bytes.toString());
      ws.send(JSON.stringify({ type: "response", id: frame.id, ok: true, payload: {} }));
    });
  });
  let client;
  try {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const baseUrl = "http://127.0.0.1:" + server.address().port;
    client = await openClient({ baseUrl, token: "test-pairing-secret" });
    assert.equal(origin, baseUrl);
    const response = await client.call("host.probe", {});
    assert.equal(response.ok, true);
  } finally {
    client?.close();
    for (const ws of sockets.clients) ws.terminate();
    await new Promise((done) => sockets.close(done));
    server.closeIdleConnections();
    await new Promise((done) => server.close(done));
  }
});

test("production readiness binds current run, build, identity, and age", () => {
  const payload = { v: 2, domain: "fixture", pid: 42, provider: "claude", baseUrl: "http://127.0.0.1:1234", credentialFile: "pairing-" + "a".repeat(32) + ".secret", observed,
    createdAt: new Date().toISOString(), runId: "run-1", entry: "production-main", entryPath: "/host/dist/main.js", entryDigest: h("a"), buildDigest: observed.runtimeDigest, sceneVersion: "flyx-c3-basic-v1" };
  const constraints = { expectedPid: 42, expectedProvider: "claude", expectedRunId: "run-1", expectedEntryDigest: h("a"), expectedHost: host, expectedDomain: "fixture" };
  assert.equal(parseReadiness(JSON.stringify(signed(payload)), constraints).entry, "production-main");
  assert.throws(() => parseReadiness(JSON.stringify(signed(payload)), { ...constraints, expectedRunId: "old" }), /READINESS_RUN_MISMATCH/);
  assert.throws(() => parseReadiness(JSON.stringify(signed(payload)), { ...constraints, expectedEntryDigest: h("b") }), /READINESS_BUILD_MISMATCH/);
  assert.throws(() => parseReadiness(JSON.stringify(signed({ ...payload, createdAt: new Date(Date.now() - 600_000).toISOString() })), constraints), /READINESS_STALE/);
  const tampered = { ...signed(payload), observed: { ...observed, adapterVersion: "forged" } };
  assert.throws(() => parseReadiness(JSON.stringify(tampered), constraints), /READINESS_SIGNATURE_INVALID/);
  assert.equal(verifySignedPayload({ ...signed(payload), host: { ...host, hostId: "22222222-2222-4222-8222-222222222222" } }), false);
});
test("canonical signatures reject tampering and old unsigned evidence; basic scope publishes only proved capabilities", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  const native = parseNativeEvidence(Array.from({ length: 10 }, (_, index) => JSON.stringify(record("turn", {
    nativeResultIdHash: h(String(index)), attemptIdHash: h(String(index)),
  }))).join("\n"), expected);
  assert.equal(native.records.length, 10);
  const result = evaluateVerification({ combo: { ...combo, capabilities: ["turn"], status: "fully-verified" }, deterministic: passed, real: { status: "passed", completed: 10 }, observed, native,
    requirements: { deterministic: { turns: 1 }, real: { turns: 1 } } });
  assert.equal(result.currentVerification, "fully-verified");
  assert.equal(result.capabilities.recovery, undefined);
  const forged = { ...record("turn"), result: "unsupported" };
  assert.equal(parseNativeEvidence(JSON.stringify(forged), expected).invalid, 1);
  assert.equal(parseNativeEvidence(JSON.stringify(record("turn", { v: 1 })), expected).invalid, 1);
  assert.equal(evaluateVerification({ combo: { ...combo, status: "fully-verified" }, deterministic: { status: "blocked", completed: 0 }, real: passed, observed, native, requirements }).status, "pending");
});

test("scene registry mirror: registered scenes, segment order, and per-scene command families", () => {
  assert.deepEqual([...SCENE_NAMES.keys()].sort(), ["approval", "basic", "interactive", "interrupt", "reconnect", "recovery", "recovery-readback", "resume", "steer"]);
  assert.equal(SCENE_REGISTRY.size, 9);
  assert.equal(sceneSegments("flyx-c99-unknown-v1"), undefined);
  assert.deepEqual(sceneSegments("flyx-c4-approval-v1").map((segment) => segment.id), ["basic", "approval"]);
  assert.deepEqual(sceneSegments("flyx-c7-interactive-v1").map((segment) => segment.id), ["basic", "approval", "interrupt", "reconnect"]);
  assert.deepEqual(sceneSegments("flyx-c8-resume-v1").map((segment) => segment.id), ["basic", "resume"]);
  assert.equal(sceneCommandCount("flyx-c3-basic-v1"), 10);
  assert.equal(sceneCommandCount("flyx-c7-interactive-v1"), 14);
  assert.equal(sceneCommandCount("flyx-c8-resume-v1"), 11);
  assert.equal(sceneCommandCount("flyx-c9-recovery-v1"), 13);
  assert.equal(sceneCommandCount("flyx-c9-recovery-v2"), 10);
  assert.equal(sceneSegments("flyx-c9-recovery-v2")[1].repetitions, 3);
  assert.deepEqual(sceneSegments(STEER_SCENE_VERSION).map((segment) => segment.id), ["basic", "approval", "steer"]);
  assert.equal(sceneCommandCount(STEER_SCENE_VERSION), 13);
  assert.equal(sceneCommandCount("flyx-c99-unknown-v1"), 0);
  // The legacy c3 family keeps its pre-registry shape byte-for-byte.
  const legacy = compatibilitySceneCommandIds("flyx-c3-basic-v1", "run-1");
  assert.ok(legacy.every((id) => /^compat-[a-f0-9]{32}-\d+$/.test(id)));
  // New families are segmented and keep the same digest prefix per scene run.
  const interactive = compatibilitySceneCommandIds("flyx-c7-interactive-v1", "run-1");
  assert.ok(interactive.every((id) => /^compat-[a-f0-9]{32}-(basic|approval|interrupt|reconnect)-\d+$/.test(id)));
  assert.equal(interactive.filter((id) => id.includes("-basic-")).length, 10);
  assert.equal(interactive.filter((id) => id.includes("-approval-")).length, 2);
  assert.equal(interactive.filter((id) => id.includes("-interrupt-")).length, 1);
  assert.equal(interactive.filter((id) => id.includes("-reconnect-")).length, 1);
  const resume = compatibilitySceneCommandIds("flyx-c8-resume-v1", "run-1");
  assert.ok(resume.every((id) => /^compat-[a-f0-9]{32}-(basic|resume)-\d+$/.test(id)));
  assert.equal(resume.filter((id) => id.includes("-resume-")).length, 1);
  assert.equal(compatibilitySceneCommandIds("flyx-c9-recovery-v1", "run-1").filter((id) => id.includes("-recovery-")).length, 3);
  assert.throws(() => compatibilitySceneCommandIds("flyx-c99-unknown-v1", "run-1"), /MATRIX_SCENE_UNSUPPORTED/);
});

test("scene-aware verification: reconnect scenes demand reconnect evidence, interactive demands all kinds", () => {
  const layers10 = { status: "passed", completed: 10 };
  const sceneRequirements = { deterministic: { turns: 1 }, real: { turns: 10 } };
  const turn = (index, sceneVersion) => record("turn", { attemptIdHash: h(String(index)), nativeTurnIdHash: h(String(index)), nativeResultIdHash: h(String(index)), sceneVersion });
  const scene = (records, sceneVersion) => parseNativeEvidence(records.map((value) => JSON.stringify(value)).join("\n"), { ...expected, sceneVersion });
  // A reconnect-scene run needs one passed reconnect record on top of ten turns.
  const reconnectRecords = [Array.from({ length: 10 }, (_, index) => turn(index, "flyx-c6-reconnect-v1")),
    record("reconnect", { sceneVersion: "flyx-c6-reconnect-v1", nativeEvent: "resume", evidenceCode: "NATIVE_SESSION_RESUMED" })].flat();
  const input = { combo: { ...combo, capabilities: ["turn", "reconnect"] }, deterministic: layers10, real: layers10, observed, native: scene(reconnectRecords, "flyx-c6-reconnect-v1"), requirements: sceneRequirements, sceneVersion: "flyx-c6-reconnect-v1" };
  assert.equal(evaluateVerification(input).currentVerification, "fully-verified");
  // Without the reconnect record the same scene stays short.
  const without = scene(reconnectRecords.filter((value) => value.kind !== "reconnect"), "flyx-c6-reconnect-v1");
  assert.equal(evaluateVerification({ ...input, native: without }).currentVerification, "deterministic-verified");
  // Interactive needs two approvals (scene repetitions), one interrupt, one reconnect.
  const interactiveRecords = [Array.from({ length: 10 }, (_, index) => turn(index, "flyx-c7-interactive-v1")),
    record("approval", { sceneVersion: "flyx-c7-interactive-v1", nativeRequestIdHash: h("1"), nativeResultIdHash: undefined, nativeTurnIdHash: h("a") }),
    record("approval", { sceneVersion: "flyx-c7-interactive-v1", nativeRequestIdHash: h("2"), nativeResultIdHash: undefined, nativeTurnIdHash: h("b") }),
    record("interrupt", { sceneVersion: "flyx-c7-interactive-v1", nativeTurnIdHash: h("c") }),
    record("reconnect", { sceneVersion: "flyx-c7-interactive-v1", nativeEvent: "resume", evidenceCode: "NATIVE_SESSION_RESUMED" })].flat();
  const interactiveInput = { combo: { ...combo, capabilities: ["turn", "approval", "interrupt", "reconnect"] }, deterministic: layers10, real: layers10, observed, native: scene(interactiveRecords, "flyx-c7-interactive-v1"), requirements: sceneRequirements, sceneVersion: "flyx-c7-interactive-v1" };
  assert.equal(evaluateVerification(interactiveInput).currentVerification, "fully-verified");
  // A single approval observation is not enough: the scene demands two.
  const oneApproval = scene(interactiveRecords.filter((value) => !(value.kind === "approval" && value.nativeRequestIdHash === h("2"))), "flyx-c7-interactive-v1");
  assert.equal(evaluateVerification({ ...interactiveInput, native: oneApproval }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...interactiveInput, native: oneApproval, requirements: { ...sceneRequirements, real: { turns: 1, approvals: 1 } } }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...interactiveInput, requirements: { ...sceneRequirements, real: { approvals: 3 } } }).currentVerification, "deterministic-verified");
  // T3 resume scene: the adoption record (reconnect kind, NATIVE_RESUME_ADOPTED)
  // is the scene's continuity evidence on top of its turns. (Single-character
  // turn indexes: the fixture h() is repeat-based, so two-digit indexes would
  // exceed the 64-char hash shape and invalidate the record.)
  const resumeRecords = [Array.from("0123456789a", (character) => turn(character, "flyx-c8-resume-v1")),
    record("reconnect", { sceneVersion: "flyx-c8-resume-v1", nativeEvent: "turn/completed", evidenceCode: "NATIVE_RESUME_ADOPTED" })].flat();
  const resumeInput = { combo: { ...combo, capabilities: ["turn", "reconnect"] }, deterministic: layers10, real: layers10, observed, native: scene(resumeRecords, "flyx-c8-resume-v1"), requirements: sceneRequirements, sceneVersion: "flyx-c8-resume-v1" };
  assert.equal(evaluateVerification(resumeInput).currentVerification, "fully-verified");
  const withoutAdoption = scene(resumeRecords.filter((value) => value.kind !== "reconnect"), "flyx-c8-resume-v1");
  assert.equal(evaluateVerification({ ...resumeInput, native: withoutAdoption }).currentVerification, "deterministic-verified");

  const recoveryVersion = "flyx-c9-recovery-v1";
  const recoveryRecords = [...Array.from({ length: 10 }, (_, index) => turn(index, recoveryVersion)),
    ...["a", "b", "c"].map((key) => record("recovery", { sceneVersion: recoveryVersion,
      attemptIdHash: h(key), nativeTurnIdHash: h(key), nativeResultIdHash: undefined,
      nativeEvent: "inspect", evidenceCode: "NATIVE_HISTORY_INSPECT_VERIFIED" }))];
  const recoveryInput = { ...input, combo: { ...combo, capabilities: ["turn", "recovery"] }, sceneVersion: recoveryVersion,
    native: scene(recoveryRecords, recoveryVersion), requirements: { ...sceneRequirements, real: { recoveries: 1 } } };
  assert.equal(evaluateVerification(recoveryInput).currentVerification, "fully-verified");
  assert.equal(evaluateVerification({ ...recoveryInput, native: scene(recoveryRecords.slice(0, -1), recoveryVersion) }).currentVerification, "deterministic-verified");
});

test("steer promotion requires original terminal proof and same-run approval evidence in isolated Codex scope", () => {
  const artifact = { ...observed, executablePath: "/resolved/codex", adapterId: "codex-app-server" };
  const parseOptions = { ...expected, provider: "codex", artifact, domain: "isolated-real", sceneVersion: STEER_SCENE_VERSION };
  const authorizedRecord = { provider: "codex", artifact, domain: "isolated-real", sceneVersion: STEER_SCENE_VERSION,
    nativeTurnIdHash: h("c"), provenance: { provider: "codex", attemptIdHash: h("a"), launchRecordDigest: h("1"), nativeObservationDigest: h("2"),
      stopRecordDigest: h("3"), executableDigest: artifact.executableDigest, runtimeDigest: artifact.runtimeDigest, configFingerprint: artifact.configFingerprint,
      supervisionContractId: artifact.supervisionContractId } };
  const steerRecord = { ...authorizedRecord, nativeEvent: "turn/steer", evidenceCode: "NATIVE_STEER_VERIFIED" };
  const native = (...records) => parseNativeEvidence(records.map(JSON.stringify).join("\n"), parseOptions);
  const steer = record("steer", steerRecord);
  assert.equal(native(steer).invalid, 0);
  assert.equal(native(record("steer", { ...steerRecord, provenance: { ...steerRecord.provenance, stopRecordDigest: undefined } })).invalid, 1);
  assert.equal(parseNativeEvidence(JSON.stringify(record("steer", { ...steerRecord, domain: "fixture" })), { ...parseOptions, domain: "fixture" }).invalid, 1);
  const baseline = record("turn", { ...authorizedRecord, nativeEvent: "turn/completed" });
  const input = { combo: { ...combo, provider: "codex", capabilities: ["turn", "approval", "steer"], codexCliVersion: artifact.cliVersion }, deterministic: passed,
    real: { status: "passed", completed: 10 }, observed: artifact, requirements: { deterministic: { turns: 1 } }, sceneVersion: STEER_SCENE_VERSION };
  const others = Array.from({ length: 9 }, (_, index) => record("turn", { ...authorizedRecord, nativeTurnIdHash: digest(index) }));
  const approvals = ["1", "2"].map((key) => record("approval", { ...authorizedRecord, nativeRequestIdHash: h(key), nativeEvent: "item/commandExecution/requestApproval" }));
  assert.equal(evaluateVerification({ ...input, native: native(...others, ...approvals, baseline, steer) }).currentVerification, "fully-verified");
  assert.equal(evaluateVerification({ ...input, native: native(...others, approvals[0], baseline, steer) }).currentVerification, "deterministic-verified");
  assert.equal(evaluateVerification({ ...input, native: native(...others, ...approvals, record("turn", { ...authorizedRecord, nativeTurnIdHash: h("5") }), steer) }).currentVerification, "deterministic-verified");
});

// The script-side registry must never drift from the built host registry
// (design §7). The dist file appears only after a rebuild; before that, the
// tooling suite (which runs before build) verifies the mirror on its own.
test("script scene registry matches the built dist registry when present", async () => {
  const { fileURLToPath } = await import("node:url");
  const distPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../apps/mvp-host/dist/diagnostics/compatibility-scenes.js");
  let module;
  try { module = await import("file://" + distPath); } catch { module = undefined; }
  if (!module) return; // dist registry not built yet (task #27 rebuilds it)
  assert.equal(module.COMPATIBILITY_SCENE_STEER_PROMPT, SCENE_STEER_PROMPT);
  assert.equal(module.COMPATIBILITY_SCENE_STEER_RESULT, SCENE_STEER_RESULT);
  assert.deepEqual([...module.SCENE_REGISTRY.keys()].sort(), [...SCENE_REGISTRY.keys()].sort());
  for (const [sceneVersion, segments] of SCENE_REGISTRY) {
    const distSegments = module.SCENE_REGISTRY.get(sceneVersion);
    assert.deepEqual(distSegments.map((segment) => segment.id), segments.map((segment) => segment.id));
    assert.deepEqual(distSegments.map((segment) => segment.repetitions), segments.map((segment) => segment.repetitions));
    assert.deepEqual(distSegments.map((segment) => segment.prompt), segments.map((segment) => segment.prompt));
    assert.deepEqual(distSegments.map((segment) => segment.prompts ?? null), segments.map((segment) => segment.prompts ?? null));
  }
});
