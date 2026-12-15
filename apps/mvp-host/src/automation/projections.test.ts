import { describe, expect, it } from "vitest";
import { projectSpending, projectTrace } from "./projections.js";
import type { Handoff, RouterHandoffs } from "./handoffs.js";

const run = (seq: number, rule = "develop") => ({ seq, at: Date.UTC(2026, 10, 18, 0, 0, seq), type: "run.updated", changes: [{ table: "runs", key: "1", row: { id: 1, rule, state: "claimed", attempts: 2, rules_version: 1 } }] });
describe("scoped Router projections", () => {
  it("retains run history and bound events while excluding credentials and other projects in shared facts", () => {
    const facts = [{ seq: 1, at: 1, type: "rules", meta: { token: "secret-token" }, changes: [{ table: "config", key: "rules", row: { version: 1, value: { agents: { private: { program: "secret-program" } } } } }] },
      { seq: 2, at: 2, type: "event", changes: [
        { table: "run_events", key: "1:7", row: { run_id: 1, event_id: 7 } },
        { table: "events", key: "7", row: { type: "issues.updated", subject: "repo#7", summary: "Selected issue" } },
        { table: "events", key: "8", row: { type: "private", subject: "other#8", summary: "secret-project" } },
      ] }, run(3)];
    const trace = projectTrace(facts, 1, new Set(["develop"]));
    expect(trace.rulesVersion).toBe(1); expect(trace.entries).toHaveLength(3);
    expect(JSON.stringify(trace)).toContain("Selected issue"); expect(JSON.stringify(trace)).not.toContain("secret");
    expect(() => projectTrace(facts, 1, new Set(["other"]))).toThrow("ROUTER_OBJECT_NOT_BOUND");
  });
  it("paginates the entire run trace without repeating boundary facts", () => {
    const facts = Array.from({ length: 60 }, (_, i) => run(i + 1));
    const first = projectTrace(facts, 1, new Set(["develop"]));
    expect(first.entries).toHaveLength(50); expect(first.nextBefore).toBe(11);
    const next = projectTrace(facts, 1, new Set(["develop"]), first.nextBefore!);
    expect(next.entries.map((e) => e.seq)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]); expect(next.nextBefore).toBeNull();
  });
  it("counts acknowledged attempts once and keeps unreported usage distinct from zero", () => {
    const now = new Date("2026-11-18T12:00:00Z");
    const records = [
      { job: { rule: { name: "develop" } }, deliveredAt: now.toISOString(), result: { usage: { input: 10, output: 5 } } },
      { job: { rule: { name: "develop" } }, deliveredAt: now.toISOString(), result: { usage: { cost: 0 } } },
      { job: { rule: { name: "other" } }, deliveredAt: now.toISOString(), result: { usage: { input: 100, output: 200, cost: 50 } } },
    ] as Handoff[];
    const handoffs = { deliveredSince: () => records } as unknown as RouterHandoffs;
    const spending = projectSpending(handoffs, new Set(["develop"]), now);
    expect(spending.today).toEqual({ attempts: 2, tokens: 15, cost: 0, missingTokens: 1, missingCost: 1 });
    expect(spending.week).toEqual(spending.today);
  });
});
