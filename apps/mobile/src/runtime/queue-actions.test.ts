import { expect, it } from "vitest";
import type { ListQueuedTurnsResponse, TurnQueueItem } from "@flyx/mvp-protocol";
import { queueMoveTarget, queueResumeTarget } from "./queue-actions";

const item = (queueId: string, state: TurnQueueItem["state"] = "queued"): TurnQueueItem => ({
  queueId, sessionId: "session", queuedAt: "2026-12-12", state, itemRevision: 0,
});

it("captures the displayed pause for new Hosts and supports the original legacy request", () => {
  const queue: ListQueuedTurnsResponse = { sessionId: "session", paused: true, pauseVersion: "first-pause", items: [] };
  const olderAction = queueResumeTarget(queue, true);
  expect(olderAction).toEqual({ sessionId: "session", expectedPauseVersion: "first-pause" });
  expect(queueResumeTarget({ ...queue, pauseVersion: "later-pause" }, true)?.expectedPauseVersion).toBe("later-pause");
  expect(olderAction?.expectedPauseVersion).toBe("first-pause");
  expect(queueResumeTarget({ ...queue, pauseVersion: undefined }, true)).toBeUndefined();
  expect(queueResumeTarget({ ...queue, pauseVersion: undefined }, false)).toEqual({ sessionId: "session" });
  expect(queueResumeTarget({ ...queue, paused: false }, true)).toBeUndefined();
});

it("moves relative to the displayed queued order while leaving blocked entries in place", () => {
  const queue: ListQueuedTurnsResponse = { sessionId: "session", paused: false, queueVersion: "original-order", items: [
    item("first"), item("blocked", "blocked"), item("second"), item("last"), item("cancelled", "cancelled"),
  ] };
  expect(queueMoveTarget(queue, "second", "up")).toEqual({ sessionId: "session", queueId: "second", beforeQueueId: "first", expectedQueueVersion: "original-order" });
  expect(queueMoveTarget(queue, "first", "down")?.beforeQueueId).toBe("last");
  expect(queueMoveTarget(queue, "second", "down")?.beforeQueueId).toBeNull();
  for (const [queueId, direction] of [["first", "up"], ["last", "down"], ["blocked", "up"], ["cancelled", "up"]] as const) {
    expect(queueMoveTarget(queue, queueId, direction)).toBeUndefined();
  }
  expect(queueMoveTarget({ ...queue, queueVersion: undefined }, "second", "up")).toBeUndefined();
});
