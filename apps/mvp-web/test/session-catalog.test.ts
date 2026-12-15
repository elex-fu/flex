import assert from "node:assert/strict";
import test from "node:test";
import type { SessionReplicaState } from "@flyx/client-core";
import { currentWebInterruptTurn, currentWebSteerTurn, normalizeWebSnapshot } from "../src/session-catalog.js";
const session={sessionId:"explicit-session",workspaceId:"workspace",providerInstanceId:"provider-instance",provider:"codex",title:"Task",status:"active",activityState:"idle",headSequence:1,revision:1,residency:"unloaded",nativeSessionAvailable:false,createdAt:"2026-10-15",updatedAt:"2026-10-15"};
test("V2 snapshots use the frozen public DTO and cannot leak private native handles",()=>{
  const result=normalizeWebSnapshot({session,activeTurn:{id:"turn",sessionId:"explicit-session",commandId:"command",status:"running",prompt:"task",generation:1},pendingApprovals:[]});assert.equal(result.session.id,"explicit-session");assert.equal(result.session.provider,"codex");assert.equal(result.activeTurn?.id,"turn");
  assert.throws(()=>normalizeWebSnapshot({session:{...session,nativeSessionId:"private"},pendingApprovals:[]}));
});

test("steer requires the live, same-generation active Turn to advertise availability", () => {
  const activeTurn = { id: "original-turn", sessionId: session.sessionId, status: "running", steerAvailable: true };
  const snapshot = { session: { ...session, activityState: "running" }, activeTurn };
  const replica: SessionReplicaState = {
    mode: "canonical", sync: "synced", sessionId: session.sessionId, transportGeneration: 2, replicaGeneration: 1,
    items: [], loadedWindow: { hasOlder: false }, snapshot, stale: false, interactionsAuthoritative: true,
  };
  assert.equal(currentWebSteerTurn(replica, session.sessionId, 2), "original-turn");
  assert.equal(currentWebSteerTurn(replica, session.sessionId, 3), undefined);
  assert.equal(currentWebSteerTurn(replica, "another-session", 2), undefined);
  for (const unavailable of [
    { ...replica, stale: true },
    { ...replica, interactionsAuthoritative: false },
    { ...replica, snapshot: { ...snapshot, activeTurn: { ...activeTurn, status: "waiting_approval" } } },
    { ...replica, snapshot: { ...snapshot, activeTurn: { ...activeTurn, steerAvailable: false } } },
    { ...replica, snapshot: { ...snapshot, activeTurn: { ...activeTurn, sessionId: "another-session" } } },
  ]) assert.equal(currentWebSteerTurn(unavailable, session.sessionId, 2), undefined);
});

test("targeted interrupt requires the authoritative eligible Turn in the original Session and generation", () => {
  const activeTurn = { id: "original-turn", sessionId: session.sessionId, status: "waiting_approval" };
  const snapshot = { session: { ...session, activityState: "waiting_approval" }, activeTurn };
  const replica: SessionReplicaState = {
    mode: "canonical", sync: "synced", sessionId: session.sessionId, transportGeneration: 2, replicaGeneration: 1,
    items: [], loadedWindow: { hasOlder: false }, snapshot, stale: false, interactionsAuthoritative: true,
  };
  assert.equal(currentWebInterruptTurn(replica, session.sessionId, 2), "original-turn");
  assert.equal(currentWebInterruptTurn(replica, session.sessionId, 1), undefined);
  for (const unavailable of [
    { ...replica, stale: true },
    { ...replica, interactionsAuthoritative: false },
    { ...replica, snapshot: { ...snapshot, activeTurn: { ...activeTurn, status: "interrupting" } } },
    { ...replica, snapshot: { ...snapshot, activeTurn: { ...activeTurn, sessionId: "another-session" } } },
    { ...replica, snapshot: { ...snapshot, session: { ...snapshot.session, activityState: "outcome_unknown" } } },
  ]) assert.equal(currentWebInterruptTurn(unavailable, session.sessionId, 2), undefined);
});
