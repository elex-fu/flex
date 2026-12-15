import { z } from "zod";
import { CreateSessionV2Schema, SessionTargetV2Schema, StartTurnV2Schema } from "./session-api.js";
import { CatalogReceiptSchema } from "./session-service.js";

export const HOST_CHILD_TASK_CAPABILITY = "host-child-tasks-v1" as const;
export const HOST_CHILD_TASK_METHOD_SCOPES = Object.freeze({
  "session.createChildTask": "session:write",
  "session.listChildTasks": "session:read",
} as const);

export const CHILD_TASK_LIMIT = 25;
export const CHILD_TASK_RESULT_EXCERPT_LIMIT = 512;
const Id = SessionTargetV2Schema.shape.sessionId;
const ChildTaskTarget = SessionTargetV2Schema.extend({ parentTurnId: Id });

export const CreateChildTaskRequestSchema = ChildTaskTarget.extend({
  workspaceId: CreateSessionV2Schema.shape.workspaceId.optional(),
  prompt: StartTurnV2Schema.shape.prompt.refine((value) => value.trim().length > 0),
});
export const ListChildTasksRequestSchema = ChildTaskTarget;

export const ChildTaskSummarySchema = z.strictObject({
  sessionId: Id,
  parentTurnId: Id,
  workspaceId: Id,
  queueId: Id,
  createdAt: z.string().min(1).max(64),
  state: z.enum(["queued", "blocked", "running", "waiting_approval", "outcome_unknown", "completed", "failed", "cancelled"]),
  turnId: Id.optional(),
  resultExcerpt: z.string().max(CHILD_TASK_RESULT_EXCERPT_LIMIT).optional(),
  reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).optional(),
});
export type ChildTaskSummary = z.infer<typeof ChildTaskSummarySchema>;

export const CreateChildTaskResponseSchema = z.strictObject({
  sessionId: Id,
  child: ChildTaskSummarySchema,
  receipt: CatalogReceiptSchema,
}).refine(({ sessionId, child, receipt }) => sessionId === receipt.targetSessionId && sessionId !== child.sessionId);
export type CreateChildTaskResponse = z.infer<typeof CreateChildTaskResponseSchema>;

export const ListChildTasksResponseSchema = ChildTaskTarget.extend({
  children: z.array(ChildTaskSummarySchema).max(CHILD_TASK_LIMIT),
}).refine(({ sessionId, parentTurnId, children }) => children.every((child) =>
  child.sessionId !== sessionId && child.parentTurnId === parentTurnId));
export type ListChildTasksResponse = z.infer<typeof ListChildTasksResponseSchema>;
