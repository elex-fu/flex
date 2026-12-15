import assert from "node:assert/strict";
import test from "node:test";
import { ClientError } from "@flyx/client-core";
import type { TimelineItem, TurnQueueItem } from "@flyx/mvp-protocol";
import { timelineUserTurnId } from "../src/session-catalog.js";
import { queueMoveAnchor, queueWriteError } from "../src/web-turn-queue.js";

test("move anchors preserve order among pending items and use null only at the end", () => {
  const item = (queueId: string, state: TurnQueueItem["state"]): TurnQueueItem => ({ queueId, state, sessionId: "session", queuedAt: "2026-12-12T00:00:00Z" });
  const items = [item("first", "queued"), item("blocked", "blocked"), item("second", "queued"), item("last", "queued"), item("started", "started")];
  assert.equal(queueMoveAnchor(items, "first", "up"), undefined);
  assert.equal(queueMoveAnchor(items, "first", "down"), "last");
  assert.equal(queueMoveAnchor(items, "second", "up"), "first");
  assert.equal(queueMoveAnchor(items, "second", "down"), null);
  assert.equal(queueMoveAnchor(items, "last", "down"), undefined);
  assert.equal(queueMoveAnchor(items, "blocked", "up"), undefined);
});

test("stale queue operations ask for a new explicit decision and unknown outcomes ask for the original receipt", () => {
  assert.match(queueWriteError(new ClientError("QUEUE_PAUSE_CONFLICT", "stale")), /核对后再恢复/);
  assert.match(queueWriteError(new ClientError("QUEUE_ITEM_REVISION_CONFLICT", "stale")), /核对最新顺序或内容/);
  assert.match(queueWriteError(new ClientError("OUTCOME_UNKNOWN", "disconnected")), /查询原队列命令/);
});

test("historical child-task and queue focus comes from the canonical user card's exact Turn", () => {
  const item: TimelineItem = { sessionId: "session", itemId: "user-original-turn", kind: "user_message", status: "completed",
    revision: 1, updatedAt: "2026-12-12T00:00:00Z", content: { turnId: "original-turn" } };
  assert.equal(timelineUserTurnId(item), "original-turn");
  assert.equal(timelineUserTurnId({ ...item, itemId: "user-another-turn" }), undefined);
  assert.equal(timelineUserTurnId({ ...item, kind: "assistant_message" }), undefined);
});
