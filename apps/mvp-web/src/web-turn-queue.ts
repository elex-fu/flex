import { ClientError } from "@flyx/client-core";
import type { TurnQueueItem } from "@flyx/mvp-protocol";

export function isQueueMutation(method: string): boolean {
  return method === "session.queueTurn" || method === "session.cancelQueuedTurn" || method === "session.resumeQueuedTurns"
    || method === "session.editQueuedTurn" || method === "session.moveQueuedTurn";
}

/** Use the Host's queued order, retaining accepted rows as neighbours until reconciliation. */
export function queueMoveAnchor(items: readonly TurnQueueItem[], queueId: string, direction: "up" | "down"): string | null | undefined {
  const queued = items.filter((item) => item.state === "queued");
  const index = queued.findIndex((item) => item.queueId === queueId);
  if (index < 0) return undefined;
  if (direction === "up") return queued[index - 1]?.queueId;
  return index < queued.length - 1 ? queued[index + 2]?.queueId ?? null : undefined;
}

export function queueWriteError(cause: unknown): string {
  const code = cause instanceof ClientError ? cause.code : cause instanceof Error ? cause.message : undefined;
  switch (code) {
    case "QUEUE_PAUSE_CONFLICT":
    case "QUEUE_PAUSE_VERSION_REQUIRED": return "暂停状态已更新，请核对后再恢复。";
    case "QUEUE_ITEM_REVISION_CONFLICT":
    case "QUEUE_ORDER_CONFLICT":
    case "QUEUE_MOVE_ANCHOR_NOT_PENDING": return "队列已变化，请核对最新顺序或内容。";
    case "QUEUE_ITEM_NOT_PENDING":
    case "QUEUE_ITEM_ALREADY_STARTED":
    case "QUEUE_ITEM_PROMOTING": return "该任务已进入受理或离开队列，请核对最新状态。";
    case "COMMAND_REVIEW_REQUIRED":
    case "OUTCOME_UNKNOWN": return "请先在命令回执核对中查询原队列命令。";
    case "SESSION_WRITE_REQUIRED": return "当前设备没有操作会话队列的权限。";
    default: return cause instanceof Error ? cause.message : "队列操作失败。";
  }
}
