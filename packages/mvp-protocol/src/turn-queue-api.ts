import { z } from "zod";
import { SessionTargetV2Schema, StartTurnV2Schema } from "./session-api.js";
import { CatalogReceiptSchema } from "./session-service.js";

export const HOST_TURN_QUEUE_CAPABILITY = "host-turn-queue-v1" as const;
export const HOST_TURN_QUEUE_CONTROL_CAPABILITY = "host-turn-queue-control-v1" as const;
export const HOST_TURN_QUEUE_METHOD_SCOPES = Object.freeze({
  "session.queueTurn": "session:write",
  "session.listQueuedTurns": "session:read",
  "session.cancelQueuedTurn": "session:write",
  "session.resumeQueuedTurns": "session:write",
  "session.editQueuedTurn": "session:write",
  "session.moveQueuedTurn": "session:write",
} as const);

export const TURN_QUEUE_LIST_LIMIT = 200;
const SessionId = SessionTargetV2Schema.shape.sessionId;
const QueueId = z.string().min(1).max(256);
const QueueVersion = z.string().min(1).max(128);
const ItemRevision = z.number().int().nonnegative();

export const QueueTurnRequestSchema = StartTurnV2Schema;
export const ListQueuedTurnsRequestSchema = SessionTargetV2Schema;
export const CancelQueuedTurnRequestSchema = SessionTargetV2Schema.extend({ queueId: QueueId });
export const ResumeQueuedTurnsRequestSchema = SessionTargetV2Schema.extend({ expectedPauseVersion: QueueVersion.optional() });
export const EditQueuedTurnRequestSchema = CancelQueuedTurnRequestSchema.extend({
  prompt: StartTurnV2Schema.shape.prompt.refine((value) => value.trim().length > 0),
  expectedItemRevision: ItemRevision,
});
export const MoveQueuedTurnRequestSchema = CancelQueuedTurnRequestSchema.extend({
  beforeQueueId: QueueId.nullable(),
  expectedQueueVersion: QueueVersion,
});

export const TurnQueueItemSchema = z.strictObject({
  queueId: QueueId,
  sessionId: SessionId,
  queuedAt: z.string().min(1).max(64),
  state: z.enum(["queued", "started", "cancelled", "blocked"]),
  turnId: z.string().min(1).max(256).optional(),
  reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).optional(),
  itemRevision: ItemRevision.optional(),
  promptExcerpt: z.string().max(256).optional(),
}).refine((value) => value.state !== "started" || value.turnId !== undefined, {
  message: "A started item must identify its original Turn",
});
export type TurnQueueItem = z.infer<typeof TurnQueueItemSchema>;

export const ListQueuedTurnsResponseSchema = z.strictObject({
  sessionId: SessionId,
  paused: z.boolean(),
  pauseVersion: QueueVersion.optional(),
  queueVersion: QueueVersion.optional(),
  items: z.array(TurnQueueItemSchema).max(TURN_QUEUE_LIST_LIMIT),
});
export type ListQueuedTurnsResponse = z.infer<typeof ListQueuedTurnsResponseSchema>;

export const TurnQueueItemResponseSchema = z.strictObject({
  sessionId: SessionId,
  item: TurnQueueItemSchema,
  receipt: CatalogReceiptSchema,
}).refine((value) => value.sessionId === value.receipt.targetSessionId && value.sessionId === value.item.sessionId, {
  message: "Queue item and receipt must belong to their Session",
});
export type TurnQueueItemResponse = z.infer<typeof TurnQueueItemResponseSchema>;

export const ResumeQueuedTurnsResponseSchema = z.strictObject({
  sessionId: SessionId,
  paused: z.boolean(),
  receipt: CatalogReceiptSchema,
}).refine((value) => value.sessionId === value.receipt.targetSessionId, {
  message: "Receipt target differs from its Session",
});
export type ResumeQueuedTurnsResponse = z.infer<typeof ResumeQueuedTurnsResponseSchema>;
