import assert from "node:assert/strict";
import test from "node:test";
import { ClientError, type CoreControls, type FlyxClient, type PendingCommand } from "@flyx/client-core";
import { SESSION_CATALOG_CAPABILITY, TURN_INTERRUPT_TARGET_CAPABILITY } from "@flyx/mvp-protocol";
import { webInterrupt, type WebInterruptTarget } from "../src/use-host.js";

const shown: WebInterruptTarget = { hostId: "host", sessionId: "session", turnId: "original-turn", transportGeneration: 1 };
const current = () => {};
type Call = { method: string; payload: unknown };
function fakeClient(options: { catalog: boolean; targeted?: boolean; projection: "canonical" | "legacy"; pending?: PendingCommand[]; activeTurnId?: string }) {
  const commands: Call[] = [];
  const capabilities: string[] = options.catalog ? [SESSION_CATALOG_CAPABILITY] : [];
  if (options.targeted) capabilities.push(TURN_INTERRUPT_TARGET_CAPABILITY);
  const client = {
    getNegotiatedHello: () => ({ capabilities }),
    supportsCapability: (capability: string) => capabilities.includes(capability),
    getProjectionMode: () => options.projection,
    replica: { getState: () => ({ mode: options.projection, sync: "synced", sessionId: shown.sessionId, transportGeneration: shown.transportGeneration,
      stale: false, interactionsAuthoritative: true, snapshot: options.activeTurnId === undefined ? undefined : {
        session: { sessionId: shown.sessionId, activityState: "running" },
        activeTurn: { id: options.activeTurnId, sessionId: shown.sessionId, status: "running" },
      },
    }) },
    listPendingCommands: async () => options.pending ?? [],
    command: async (method: string, payload?: unknown) => { commands.push({ method, payload }); return { ok: true }; },
  };
  return { client: client as unknown as FlyxClient, commands };
}
function fakeControls(options: { failWith?: ClientError; initialError?: string } = {}) {
  let error = options.initialError, errorCode: string | undefined;
  const interrupts: Array<string | undefined> = [];
  return {
    controls: {
      interrupt: async (turnId?: string) => {
        interrupts.push(turnId);
        if (options.failWith) { error = options.failWith.message; errorCode = options.failWith.code; return; }
        return { status: "interrupt_requested" };
      },
      getState: () => ({ error, errorCode }),
    } as unknown as CoreControls,
    interrupts,
  };
}

test("negotiated interrupt sends the rendered Turn only through CoreControls", async () => {
  const { client, commands } = fakeClient({ catalog: true, targeted: true, projection: "canonical", activeTurnId: shown.turnId });
  const fake = fakeControls({ initialError: "previous read failed" });
  await webInterrupt(client, fake.controls, shown, current);
  assert.deepEqual(fake.interrupts, ["original-turn"]);
  assert.equal(commands.length, 0);
});

test("repeated rejection preserves the typed original target error and never falls back", async () => {
  const { client, commands } = fakeClient({ catalog: true, targeted: true, projection: "canonical", activeTurnId: shown.turnId });
  const fake = fakeControls({ failWith: new ClientError("INTERRUPT_TARGET_NOT_ACTIVE", "Original target ended"), initialError: "Original target ended" });
  await assert.rejects(() => webInterrupt(client, fake.controls, shown, current), { code: "INTERRUPT_TARGET_NOT_ACTIVE" });
  assert.deepEqual(fake.interrupts, ["original-turn"]);
  assert.equal(commands.length, 0);
});

test("negotiating exact interruption without canonical detail does not fall back to a session command", async () => {
  const { client, commands } = fakeClient({ catalog: true, targeted: true, projection: "legacy" });
  const fake = fakeControls();
  await assert.rejects(() => webInterrupt(client, fake.controls, shown, current), { code: "INTERRUPT_VIEW_REQUIRED" });
  assert.deepEqual(fake.interrupts, []);
  assert.equal(commands.length, 0);
});

test("older canonical catalog Host keeps its session interrupt through CoreControls", async () => {
  const { client, commands } = fakeClient({ catalog: true, projection: "canonical" });
  const fake = fakeControls();
  await webInterrupt(client, fake.controls, shown, current);
  assert.deepEqual(fake.interrupts, [undefined]);
  assert.equal(commands.length, 0);
});

test("canonical Timeline alone preserves legacy session interrupt while exact capability requires its own Turn", async () => {
  const previous = fakeClient({ catalog: false, projection: "canonical" });
  const modern = fakeClient({ catalog: true, targeted: true, projection: "canonical", activeTurnId: "new-turn" });
  const fake = fakeControls();
  await webInterrupt(previous.client, fake.controls, shown, current);
  assert.deepEqual(previous.commands, [{ method: "session.interrupt", payload: {} }]);
  await assert.rejects(() => webInterrupt(modern.client, fake.controls, shown, current), { code: "INTERRUPT_TARGET_NOT_ACTIVE" });
  assert.equal(modern.commands.length, 0);
  assert.deepEqual(fake.interrupts, []);
});

test("legacy Host receives the unchanged raw payload for its negotiated catalog availability", async () => {
  for (const catalog of [false, true]) {
    const { client, commands } = fakeClient({ catalog, projection: "legacy" });
    const fake = fakeControls();
    await webInterrupt(client, fake.controls, shown, current);
    assert.deepEqual(fake.interrupts, []);
    assert.deepEqual(commands, [{ method: "session.interrupt", payload: catalog ? { sessionId: "session" } : {} }]);
  }
});

test("legacy dispatch rechecks selection after the outbox read and keeps an unknown original receipt", async () => {
  const fake = fakeControls();
  const { client, commands } = fakeClient({ catalog: false, projection: "legacy" });
  let checks = 0;
  await assert.rejects(() => webInterrupt(client, fake.controls, shown, () => {
    if (++checks > 1) throw new ClientError("INTERRUPT_SELECTION_CHANGED", "Different Session");
  }), { code: "INTERRUPT_SELECTION_CHANGED" });
  const other = fakeClient({ catalog: false, projection: "legacy", pending: [{
    commandId: "original", hostId: shown.hostId, method: "session.interrupt", payloadHash: "hash", payload: {},
    createdAt: "2026-12-12T00:00:00Z", state: "receipt_unknown", dispatchState: "possibly_dispatched",
  }] });
  await assert.rejects(() => webInterrupt(other.client, fake.controls, shown, current), { code: "COMMAND_REVIEW_REQUIRED" });
  assert.equal(commands.length + other.commands.length, 0);
});
