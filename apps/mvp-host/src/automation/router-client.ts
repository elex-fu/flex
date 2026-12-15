import { z } from "zod";
import type { Job } from "./autoloop/job.js";
import type { Result } from "./autoloop/validate.js";

export class RouterError extends Error {
  readonly code: string;
  constructor(readonly status: number) { super(`Router request failed (${status})`); this.code = `ROUTER_HTTP_${status}`; }
}
const text = z.string().max(16384);
const array = z.array(z.record(z.string(), z.unknown())).max(1000);
const jobSchema = z.object({
  run: z.number().int().positive(), attempt: z.number().int().positive(), token: z.string().min(1).max(4096),
  rule: z.object({ name: text, cwd: text, skill: text.optional(), prompt: text.optional(), emits: z.object({ source: text, types: z.array(text) }).optional() }),
  agent: z.object({ id: text, name: text, use: text, access: text, model: text.optional(), effort: text.optional(), tier: text.optional(), command: z.array(text).optional(), program: text.optional(), timeout: z.number().positive().optional() }),
  session: text.nullable(), askFirst: z.array(text).max(100),
  context: z.object({ events: array, answers: array, timers: array, waiting: array, open: array, decided: array }),
});
export interface RouterTransport {
  work(claim: string, running: number[], capacity: boolean): Promise<{ job: Job | null; cancel: number[] }>;
  started(job: Job, session: string, link?: string): Promise<unknown>;
  result(job: Job, result: Result): Promise<unknown>;
  state(before?: number): Promise<unknown>;
  trace(run: number): Promise<unknown>;
  control(path: string, body: unknown): Promise<unknown>;
}
/** Fixed origin, bounded replies and no redirects; credentials never enter projections or model prompts. */
export class RouterClient implements RouterTransport {
  private readonly controller = new AbortController();
  constructor(private readonly url: string, private readonly workerKey: string, private readonly ownerKey: string) {}
  close() { this.controller.abort(); }
  private async call(path: string, key: string, body?: unknown): Promise<unknown> {
    const response = await fetch(this.url + path, {
      method: body === undefined ? "GET" : "POST", redirect: "error",
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(8000)]),
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) { await response.body?.cancel(); throw new RouterError(response.status); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("ROUTER_EMPTY_RESPONSE");
    const chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 4 * 1024 * 1024) throw new Error("ROUTER_RESPONSE_TOO_LARGE"); chunks.push(value); } }
    finally { await reader.cancel(); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  }
  async work(claim: string, running: number[], capacity: boolean) {
    const raw = z.object({ job: jobSchema.nullable(), cancel: z.array(z.number().int().positive()).max(1000) }).parse(await this.call(`/v1/work?${new URLSearchParams({ claim, wait: "0", running: running.join(","), capacity: capacity ? "1" : "0" })}`, this.workerKey));
    // Remaining context fields are data only; the pinned contract consumes their documented shape.
    return { job: raw.job as Job | null, cancel: raw.cancel };
  }
  started(job: Job, session: string, link?: string) { return this.call(`/v1/runs/${job.run}/started`, job.token, { session, ...(link ? { link } : {}) }); }
  result(job: Job, result: Result) { return this.call(`/v1/runs/${job.run}/result`, job.token, result); }
  state(before?: number) { return this.call(`/v1/state${before ? `?before=${before}` : ""}`, this.ownerKey); }
  trace(run: number) { return this.call(`/v1/runs/${run}/why`, this.ownerKey); }
  control(path: string, body: unknown) { return this.call(path, this.ownerKey, body); }
}
