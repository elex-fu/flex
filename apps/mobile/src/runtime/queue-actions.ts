import type { ListQueuedTurnsResponse } from "@flyx/mvp-protocol";

export function queueResumeTarget(queue: ListQueuedTurnsResponse | undefined, versioned: boolean) {
  if (!queue?.paused) return;
  if (!versioned) return { sessionId: queue.sessionId };
  if (queue.pauseVersion) return { sessionId: queue.sessionId, expectedPauseVersion: queue.pauseVersion };
}

export function queueMoveTarget(queue: ListQueuedTurnsResponse | undefined, queueId: string, direction: "up" | "down") {
  if (!queue?.queueVersion) return;
  const queued = queue.items.filter((item) => item.state === "queued");
  const index = queued.findIndex((item) => item.queueId === queueId);
  if (index < 0 || queued[index]?.itemRevision === undefined) return;
  const neighbor = queued[index + (direction === "up" ? -1 : 1)];
  if (!neighbor) return;
  const beforeQueueId = direction === "up" ? neighbor.queueId : queued[index + 2]?.queueId ?? null;
  return { sessionId: queue.sessionId, queueId, beforeQueueId, expectedQueueVersion: queue.queueVersion };
}
