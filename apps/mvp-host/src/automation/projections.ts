import { AutomationTraceSchema, type AutomationState } from "@flyx/mvp-protocol";
import { CatalogError } from "../storage/catalog-store.js";
import type { RouterHandoffs } from "./handoffs.js";

type Row = Record<string, unknown>;
const object = (v: unknown): Row | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Row : undefined;
const text = (v: unknown) => typeof v === "string" ? v : "";

/** A scoped projection of Router facts. Never forward config, credentials,
 * claim tokens, prompts or other rules' changes from a shared fact. */
export function projectTrace(raw: unknown, run: number, rules: ReadonlySet<string>, before?: number) {
  if (!Array.isArray(raw)) throw new CatalogError("ROUTER_RESPONSE_INVALID");
  const facts = raw.map((v) => {
    const fact = object(v);
    if (!fact || !Number.isSafeInteger(fact.seq) || (fact.seq as number) <= 0 || typeof fact.at !== "number" || !Number.isFinite(new Date(fact.at).getTime()) || !Array.isArray(fact.changes)) throw new CatalogError("ROUTER_RESPONSE_INVALID");
    return { seq: fact.seq as number, at: new Date(fact.at).toISOString(), type: text(fact.type).slice(0, 100), changes: fact.changes.map(object).filter((c): c is Row => !!c) };
  }).sort((a, b) => a.seq - b.seq);
  const matching = facts.flatMap((f) => f.changes).filter((c) => c.table === "runs" && String(c.key) === String(run)).map((c) => object(c.row)).filter((r): r is Row => !!r);
  const rule = text(matching.at(-1)?.rule);
  if (!rule || !rules.has(rule) || matching.some((r) => r.rule && r.rule !== rule)) throw new CatalogError("ROUTER_OBJECT_NOT_BOUND");
  const version = matching.at(-1)?.rules_version;
  const eventIds = new Set(facts.flatMap((f) => f.changes).filter((c) => c.table === "run_events" && object(c.row)?.run_id === run).map((c) => String(object(c.row)!.event_id)));
  let truncated = false;
  const entries = facts.filter((f) => before === undefined || f.seq < before).flatMap((f) => {
    const summaries: string[] = [];
    for (const change of f.changes) {
      const row = object(change.row); if (!row) continue;
      if (change.table === "runs" && String(change.key) === String(run)) summaries.push([text(row.state), `失败次数 ${row.attempts ?? 0}`, row.rules_version ? `规则版本 ${row.rules_version}` : "", text(row.summary) || text(row.error)].filter(Boolean).join(" · "));
      if (change.table === "events" && eventIds.has(String(change.key))) summaries.push(`事件：${text(row.type)} ${text(row.subject)} ${text(row.summary)}`);
      if (change.table === "cards" && row.rule === rule && (row.run_id === run || eventIds.has(String(row.answer_event)))) summaries.push(`卡片：${text(row.state)} ${text(row.title)} ${text(row.answer) || text(row.result)}`);
      if (change.table === "config" && row.version === version) summaries.push(`规则版本 ${version}`);
    }
    if (!summaries.length) return [];
    const summary = [...new Set(summaries)].join("\n"); if (summary.length > 1000) truncated = true;
    return [{ seq: f.seq, at: f.at, type: f.type, summary: summary.slice(0, 1000) }];
  }).reverse();
  return AutomationTraceSchema.parse({ run, rule, ...(Number.isSafeInteger(version) && (version as number) > 0 ? { rulesVersion: version } : {}), entries: entries.slice(0, 50), nextBefore: entries.length > 50 ? entries[49]!.seq : null, truncated });
}

/** Only this Worker, this Router and currently bound rules. Global Router
 * spending may include unrelated projects, so it must not be copied here. */
export function projectSpending(handoffs: RouterHandoffs, rules: ReadonlySet<string>, now = new Date()): NonNullable<AutomationState["spending"]> {
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const week = new Date(now.getTime() - 7 * 86400_000);
  const records = handoffs.deliveredSince(week.toISOString()).filter((r) => rules.has(r.job.rule.name));
  const sum = (since: Date) => {
    const result = { attempts: 0, tokens: 0, cost: 0, missingTokens: 0, missingCost: 0 };
    for (const record of records) {
      if (!record.deliveredAt || record.deliveredAt < since.toISOString() || record.deliveredAt > now.toISOString()) continue;
      result.attempts++;
      const usage = record.result?.usage;
      if (usage?.input === undefined || usage.output === undefined) result.missingTokens++;
      else result.tokens += usage.input + usage.output;
      if (usage?.cost === undefined) result.missingCost++;
      else result.cost += usage.cost;
    }
    return result;
  };
  return { basis: "worker-delivery", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, today: sum(today), week: sum(week) };
}
