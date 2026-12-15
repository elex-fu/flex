import { z } from "zod";

export const AUTOMATION_CAPABILITY = "router-automation-v1";
export const AUTOMATION_METHOD_SCOPES = { "automation.state": "session:read", "automation.diagnose": "session:read", "automation.trace": "session:read", "automation.control": "session:write" } as const;
const id = z.string().min(1).max(128);
const number = z.number().int().positive();
export const AutomationStateRequestSchema = z.strictObject({ before: number.optional() });
export const AutomationControlSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("pause"), rule: id, reason: z.string().max(500).optional() }),
  z.strictObject({ action: z.literal("resume"), rule: id }),
  z.strictObject({ action: z.literal("run"), rule: id, subject: z.string().max(100).optional() }),
  z.strictObject({ action: z.literal("cancel"), run: number }),
  z.strictObject({ action: z.literal("answer"), card: number, choice: z.number().int().min(0).max(4).optional(), text: z.string().max(4000).optional() })
    .refine((v) => v.choice !== undefined || !!v.text?.trim(), "An answer is required"),
]);
export type AutomationControl = z.infer<typeof AutomationControlSchema>;
export const AutomationControlResponseSchema = z.strictObject({
  commandId: id, status: z.enum(["completed", "failed", "outcome_unknown"]), code: z.string().max(128).optional(),
});
export type AutomationControlResponse = z.infer<typeof AutomationControlResponseSchema>;
const usage = z.object({ input: z.number().nonnegative().optional(), output: z.number().nonnegative().optional(), cached: z.number().nonnegative().optional(), cost: z.number().nonnegative().optional() });
const spending = z.object({ attempts: z.number().int().nonnegative(), tokens: z.number().nonnegative(), cost: z.number().nonnegative(), missingTokens: z.number().int().nonnegative(), missingCost: z.number().int().nonnegative() });
export const AutomationStateSchema = z.strictObject({
  routerId: id, online: z.boolean(), error: z.string().max(128).optional(), observedAt: z.string(),
  worker: z.object({ state: z.enum(["idle", "working", "blocked", "stopped"]), error: z.string().max(128).optional(), capacity: z.number().int().min(1).max(8).optional(), pending: z.number().int().nonnegative().optional() }),
  rules: z.array(z.object({ name: id, paused: z.boolean(), reason: z.string().max(500), next: z.string().nullable() })).max(64),
  runs: z.array(z.object({ id: number, rule: id, state: z.string().max(80), attempts: z.number().int().nonnegative(), summary: z.string().max(500), error: z.string().max(500), stopping: z.boolean(), sessionId: id.optional(), usage: usage.nullable(),
    createdAt: z.string().nullable().optional(), claimedAt: z.string().nullable().optional(), finishedAt: z.string().nullable().optional(), notBefore: z.string().nullable().optional(), queueReason: z.string().max(200).optional(),
    events: z.array(z.object({ source: z.string().max(128), type: z.string().max(128), subject: z.string().max(100), summary: z.string().max(200), link: z.string().max(500) })).max(20).optional(),
  })).max(100),
  cards: z.array(z.object({ id: number, rule: id, title: z.string().max(200), text: z.string().max(4000), options: z.array(z.string().max(200)).max(5), state: z.string().max(40) })).max(50),
  timers: z.array(z.object({ rule: id, key: z.string().max(100), about: z.string().max(4000), at: z.string() })).max(50),
  nextBefore: number.nullable(), truncated: z.boolean(),
  spending: z.object({ basis: z.literal("worker-delivery"), timezone: z.string().max(100), today: spending, week: spending }).optional(),
});
export type AutomationState = z.infer<typeof AutomationStateSchema>;
export const AutomationDiagnosticsSchema = z.strictObject({
  observedAt: z.string(), ready: z.boolean(),
  checks: z.array(z.object({ name: z.string().max(200), status: z.enum(["ok", "blocked", "warning"]), code: z.string().max(128).optional(), message: z.string().max(500) })).max(256),
  pending: z.array(z.object({ run: number, sessionId: id.optional(), error: z.string().max(128).optional(), action: z.string().max(500) })).max(100),
});
export type AutomationDiagnostics = z.infer<typeof AutomationDiagnosticsSchema>;
export const AutomationTraceRequestSchema = z.strictObject({ run: number, before: number.optional() });
export const AutomationTraceSchema = z.strictObject({
  run: number, rule: id, rulesVersion: number.optional(),
  entries: z.array(z.object({ seq: number, at: z.string(), type: z.string().max(100), summary: z.string().max(1000) })).max(50),
  nextBefore: number.nullable(), truncated: z.boolean(),
});
export type AutomationTrace = z.infer<typeof AutomationTraceSchema>;
