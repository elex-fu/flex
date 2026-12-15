import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexAdapter } from "./adapter.js";
import type { AdapterEvent, ProviderControlOutcome } from "../provider/types.js";

const realIt = process.env.RUN_REAL_CODEX_SPIKE === "1" ? it : it.skip;
const realFlowIt = process.env.RUN_REAL_CODEX_FLOW === "1" ? it : it.skip;
const realSteerIt = process.env.RUN_REAL_CODEX_STEER === "1" ? it : it.skip;

realIt("runs and resumes a real Codex app-server thread", async () => {
  const events: AdapterEvent[] = [];
  const adapter = new CodexAdapter({
    workspace: resolve(process.cwd(), "../../packages/claude-fixtures"),
    onEvent: (event) => events.push(event),
  });
  try {
    const status = await adapter.preflight();
    expect(status.provider).toBe("codex");

    const first = await adapter.runTurn(
      "real-codex-turn-1",
      "Reply with exactly FLYX_CODEX_READY. Do not use tools and do not modify files.",
    );
    expect(first).toMatchObject({ status: "completed", evidence: { kind: "native-terminal" } });
    if (first.status !== "completed") return;
    expect(events.some((event) => event.kind === "assistant_message" && event.text.includes("FLYX_CODEX_READY"))).toBe(true);

    const second = await adapter.runTurn(
      "real-codex-turn-2",
      "Reply with exactly FLYX_CODEX_RESUMED. Do not use tools and do not modify files.",
      first.providerSessionId,
    );
    expect(second).toMatchObject({ status: "completed", providerSessionId: first.providerSessionId, evidence: { kind: "native-terminal" } });
    expect(events.some((event) => event.kind === "assistant_message" && event.text.includes("FLYX_CODEX_RESUMED"))).toBe(true);
  } finally {
    adapter.close();
  }
}, 300_000);

realFlowIt("executes an approved real Codex command inside an isolated workspace", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "flyx-codex-flow-"));
  const events: AdapterEvent[] = [];
  let adapter!: CodexAdapter;
  adapter = new CodexAdapter({
    workspace,
    onEvent: (event) => {
      events.push(event);
      if (event.kind === "approval_requested") adapter.respondApproval(event.request.approvalId, "allow_once");
    },
  });
  try {
    await adapter.preflight();
    const outcome = await adapter.runTurn(
      "real-codex-flow-turn",
      "Use the shell exactly once to run `printf FLYX_CODEX_WRITE_OK > flyx-codex-proof.txt` in the current workspace. Do not use any other tool. Then reply with exactly FLYX_CODEX_FLOW_DONE.",
    );
    expect(outcome.status).toBe("completed");
    expect(await readFile(join(workspace, "flyx-codex-proof.txt"), "utf8")).toBe("FLYX_CODEX_WRITE_OK");
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "tool_started", toolName: "Bash" }),
      expect.objectContaining({ kind: "approval_requested", request: expect.objectContaining({ toolName: "Bash" }) }),
      expect.objectContaining({ kind: "assistant_message", text: expect.stringContaining("FLYX_CODEX_FLOW_DONE") }),
    ]));
  } finally {
    adapter.close();
    await rm(workspace, { recursive: true, force: true });
  }
}, 240_000);

realSteerIt("accepts a text-only native steer on the original Turn and rejects stale Flyx targets", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "flyx-codex-steer-"));
  const events: AdapterEvent[] = [];
  const marker = `FLYX_NATIVE_STEER_${randomUUID().replaceAll("-", "")}`;
  let steering: Promise<ProviderControlOutcome> | undefined;
  let wrongTarget: Promise<ProviderControlOutcome> | undefined;
  const adapter = new CodexAdapter({
    workspace,
    turnTimeoutMs: 120_000,
    onEvent: (event) => {
      events.push(event);
      if (event.kind !== "native_binding" || steering) return;
      wrongTarget = adapter.steerTurn({ ...event.dispatchContext, attemptId: "wrong-attempt" }, "Reply with FLYX_WRONG_TARGET.");
      steering = adapter.steerTurn(event.dispatchContext, `Replace the previous writing instruction. Reply with exactly ${marker}. Do not use tools or modify files.`);
    },
  });
  try {
    const outcome = await adapter.runTurn("real-codex-steer-turn", "Write a short poem about morning fog. Do not use tools or modify files.");
    expect(outcome).toMatchObject({ status: "completed", evidence: { kind: "native-terminal" } });
    const bindings = events.filter((event) => event.kind === "native_binding");
    expect(bindings).toHaveLength(1);
    const original = bindings[0]!;
    expect(await wrongTarget).toMatchObject({ status: "not_dispatched", error: "STEER_TARGET_UNAVAILABLE" });
    expect(await steering).toMatchObject({ status: "delivered", evidence: { kind: "native-ack", sourceId: expect.stringContaining(`${original.nativeTurnId}:steer:`) } });
    expect(events).toContainEqual(expect.objectContaining({ kind: "turn_completed", dispatchContext: original.dispatchContext, result: marker }));
    expect(events.filter((event) => event.kind === "tool_started")).toHaveLength(0);
    await expect(adapter.steerTurn(original.dispatchContext, "Reply with FLYX_ENDED_TARGET.")).resolves.toMatchObject({ status: "already_terminal", error: "STEER_TURN_ENDED" });
  } finally {
    await adapter.closeAndWait();
    await rm(workspace, { recursive: true, force: true });
  }
}, 240_000);
