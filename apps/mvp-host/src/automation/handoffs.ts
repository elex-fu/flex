import { createHash, randomUUID } from "node:crypto";
import type { SqliteStore } from "../storage/db.js";
import { CatalogError } from "../storage/catalog-store.js";
import type { Job } from "./autoloop/job.js";
import type { Result } from "./autoloop/validate.js";

export type Handoff = {
  job: Job; acceptedAt: string; sessionId?: string;
  binding?: { workspaceId: string; providerInstanceId: string };
  turns: Array<{ commandId: string; prompt: string; expectedRevision: number; turnId?: string }>;
  started?: boolean; cancelRequested?: boolean; timedOutAt?: string; result?: Result; deliveredAt?: string;
  receiptProblem?: string; error?: string; waitingForWorkspace?: boolean;
};
export const stableId = (...parts: Array<string | number>) => `router-${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 48)}`;
const jobDigest = ({ token: _token, ...job }: Job) => JSON.stringify(job);

/** Handoff metadata only, in the Host's existing private state store. Execution facts remain in Session/Turn. */
export class RouterHandoffs {
  private readonly prefix: string;
  constructor(readonly store: SqliteStore, readonly routerId: string, url: string) {
    this.prefix = `router:${routerId}:`;
    const meta = this.read<{ url: string; claim: string }>("meta");
    if (meta && meta.url !== url) throw new CatalogError("ROUTER_IDENTITY_CHANGED");
    if (!meta) this.write("meta", { url, claim: randomUUID() });
  }
  private read<T>(suffix: string): T | undefined {
    const row = this.store.db.prepare("SELECT value_json FROM host_state WHERE key=?").get(this.prefix + suffix) as { value_json: string } | undefined;
    return row ? JSON.parse(row.value_json) as T : undefined;
  }
  private write(suffix: string, value: unknown) {
    this.store.assertWriterOwner();
    this.store.db.prepare("INSERT INTO host_state(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at")
      .run(this.prefix + suffix, JSON.stringify(value), new Date().toISOString());
  }
  private key(run: number, attempt: number) { return `run:${String(run).padStart(16, "0")}:${String(attempt).padStart(6, "0")}`; }
  claim(): string { return this.read<{ claim: string }>("meta")!.claim; }
  get(run: number, attempt: number): Handoff | undefined { return this.read(this.key(run, attempt)); }
  save(value: Handoff) { this.write(this.key(value.job.run, value.job.attempt), value); }
  accept(job: Job): Handoff {
    return this.store.db.transaction(() => {
      const existing = this.get(job.run, job.attempt);
      if (existing && jobDigest(existing.job) !== jobDigest(job)) throw new CatalogError("ROUTER_JOB_CHANGED");
      const record: Handoff = existing ? { ...existing, job } : { job, acceptedAt: new Date().toISOString(), turns: [] };
      this.save(record);
      this.write("meta", { ...this.read<object>("meta"), claim: randomUUID() });
      return record;
    })();
  }
  pending(): Handoff[] {
    return (this.store.db.prepare("SELECT value_json FROM host_state WHERE key GLOB ? AND json_extract(value_json,'$.deliveredAt') IS NULL ORDER BY key")
      .all(this.prefix + "run:*") as Array<{ value_json: string }>).map((r) => JSON.parse(r.value_json) as Handoff);
  }
  forSession(sessionId: string): Handoff | undefined {
    const row = this.store.db.prepare("SELECT value_json FROM host_state WHERE key GLOB ? AND json_extract(value_json,'$.sessionId')=? ORDER BY key DESC LIMIT 1")
      .get(this.prefix + "run:*", sessionId) as { value_json: string } | undefined;
    return row ? JSON.parse(row.value_json) as Handoff : undefined;
  }
  forRun(run: number): Handoff | undefined {
    const row = this.store.db.prepare("SELECT value_json FROM host_state WHERE key GLOB ? ORDER BY key DESC LIMIT 1")
      .get(this.prefix + `run:${String(run).padStart(16, "0")}:*`) as { value_json: string } | undefined;
    return row ? JSON.parse(row.value_json) as Handoff : undefined;
  }
  deliveredSince(since: string): Handoff[] {
    return (this.store.db.prepare("SELECT value_json FROM host_state WHERE key GLOB ? AND json_extract(value_json,'$.deliveredAt')>=? ORDER BY key")
      .all(this.prefix + "run:*", since) as Array<{ value_json: string }>).map((r) => JSON.parse(r.value_json) as Handoff);
  }
}
