import assert from "node:assert/strict";
import test from "node:test";
import type { PendingCommand } from "@flyx/client-core";
import { canSendSavedCommand, needsCommandReview, pendingSessionCommand, pendingSteerCommand } from "../src/command-review.js";
const command:PendingCommand={commandId:"command",hostId:"host",method:"session.startTurn",payloadHash:"hash",payload:{prompt:"task"},createdAt:"2026-10-15T00:00:00.000Z",state:"queued",dispatchState:"not_dispatched"};
test("only persisted not-dispatched mutations expose an explicit send action",()=>{
  assert.equal(canSendSavedCommand(command),true);
  for(const value of [{...command,dispatchState:undefined},{...command,dispatchState:"possibly_dispatched"},{...command,state:"accepted"},{...command,outcomeUnknown:true},{...command,method:"access.revokeSelf"}]) assert.equal(canSendSavedCommand(value as PendingCommand),false);
});
test("accepted, unknown and failed commands retain their independent review entry",()=>{
  assert.equal(needsCommandReview({...command,state:"accepted"}),true);assert.equal(needsCommandReview({...command,state:"receipt_unknown",outcomeUnknown:true}),true);assert.equal(needsCommandReview({...command,state:"terminal",error:{code:"FORBIDDEN",message:"Denied"}}),true);assert.equal(needsCommandReview({...command,state:"terminal"}),false);
});

test("only an unresolved receipt for the original steer target blocks another steer", () => {
  const steer: PendingCommand = { ...command, method: "session.steerTurn", payload: { sessionId: "session", turnId: "turn" } };
  assert.equal(canSendSavedCommand(steer), false);
  assert.equal(pendingSteerCommand([steer], "host", "session", "turn"), false);
  const uncertain: PendingCommand = { ...steer, state: "receipt_unknown", dispatchState: "possibly_dispatched" };
  assert.equal(pendingSteerCommand([uncertain], "host", "session", "turn"), true);
  assert.equal(pendingSteerCommand([uncertain], "host", "session", "another-turn"), false);
  assert.equal(pendingSteerCommand([uncertain], "host", "another-session", "turn"), false);
  assert.equal(pendingSteerCommand([uncertain], "another-host", "session", "turn"), false);
  assert.equal(pendingSteerCommand([{ ...uncertain, state: "terminal" }], "host", "session", "turn"), false);
});

test("queue and child commands retain their exact original receipt review scope", () => {
  const target = { hostId: "host", sessionId: "session" };
  const edit: PendingCommand = { ...command, method: "session.editQueuedTurn", state: "receipt_unknown", dispatchState: "possibly_dispatched",
    payload: { sessionId: "session", queueId: "queue-a", expectedItemRevision: 2, prompt: "edited prompt" } };
  const child: PendingCommand = { ...command, method: "session.createChildTask",
    payload: { sessionId: "session", parentTurnId: "parent-turn-a", prompt: "child prompt" } };
  assert.equal(canSendSavedCommand(edit), false);
  assert.equal(canSendSavedCommand(child), true);
  assert.equal(pendingSessionCommand([edit], edit.method, { ...target, queueId: "queue-a" }), true);
  assert.equal(pendingSessionCommand([edit], edit.method, { ...target, queueId: "queue-b" }), false);
  assert.equal(pendingSessionCommand([edit], edit.method, { ...target, hostId: "another-host", queueId: "queue-a" }), false);
  assert.equal(pendingSessionCommand([child], child.method, { ...target, parentTurnId: "parent-turn-a" }), true);
  assert.equal(pendingSessionCommand([child], child.method, { ...target, parentTurnId: "parent-turn-b" }), false);
  assert.equal(pendingSessionCommand([{ ...child, state: "terminal" }], child.method, { ...target, parentTurnId: "parent-turn-a" }), false);
});
