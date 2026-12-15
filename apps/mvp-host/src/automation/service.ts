import { AUTOMATION_CAPABILITY, AUTOMATION_METHOD_SCOPES, AutomationStateRequestSchema, AutomationControlSchema, AutomationStateSchema, AutomationDiagnosticsSchema, AutomationTraceRequestSchema, type AutomationState, type AutomationControlResponse } from "@flyx/mvp-protocol";
import type { RpcContext, RpcDomainPort } from "../api/rpc-dispatcher.js";
import type { HostCatalog } from "../catalog/host-catalog.js";
import type { DeviceRegistry } from "../auth/device-registry.js";
import { CatalogError } from "../storage/catalog-store.js";
import { hashCommandRequest } from "../orchestration/command-engine.js";
import { parseRouterConfig, readRouterKey, type RouterConfig, type RouterBinding } from "./config.js";
import { RouterClient, RouterError, type RouterTransport } from "./router-client.js";
import { RouterHandoffs } from "./handoffs.js";
import { RouterWorker, errorCode } from "./worker.js";
import { diagnoseRouter } from "./diagnostics.js";
import { projectSpending, projectTrace } from "./projections.js";

type Row = Record<string, unknown>;
function row(value: unknown): Row { if (!value || typeof value !== "object" || Array.isArray(value)) throw new CatalogError("ROUTER_RESPONSE_INVALID"); return value as Row; }
function rows(value: unknown): Row[] { if (!Array.isArray(value)) throw new CatalogError("ROUTER_RESPONSE_INVALID"); return value.map(row); }
const text = (value: unknown, max = 500) => typeof value === "string" ? value.slice(0, max) : "";

export function createRouterAutomation(options: { config: RouterConfig; catalog: HostCatalog; devices: DeviceRegistry; assertReady(): void; assertBindingReady(binding: RouterBinding): void; router?: RouterTransport }) {
  const config = parseRouterConfig(options.config), { catalog, devices } = options;
  const router = options.router ?? new RouterClient(config.url, readRouterKey(config.workerKeyFile), readRouterKey(config.ownerKeyFile));
  const handoffs = new RouterHandoffs(catalog.store, config.id, config.url);
  const worker = new RouterWorker(config, catalog, handoffs, router, options.assertReady);
  const rules = new Set(config.bindings.map((b) => b.rule));
  let sealed = false;
  const active = () => { if (sealed || !catalog.store.db.open) throw new CatalogError("HOST_CLOSED"); };
  // A Host restart cannot establish whether an external non-idempotent control was accepted.
  for (const prior of catalog.store.db.prepare("SELECT auth_subject_id,command_id FROM command_receipts WHERE method='automation.control' AND state='accepted'").all() as Array<{ auth_subject_id: string; command_id: string }>) {
    catalog.store.updateCommandReceipt(prior.auth_subject_id, prior.command_id, "outcome_unknown", { commandId: prior.command_id, status: "outcome_unknown", code: "ROUTER_CONTROL_UNCONFIRMED" });
  }
  const authorize = (context: RpcContext, method: string) => {
    active(); context.assertAuthorized(method);
    if (context.protocolVersion !== 2 || !context.capabilities?.has(AUTOMATION_CAPABILITY) || !context.leaseId || context.transportGeneration === undefined) throw new CatalogError("AUTH_REQUIRED");
    const device = devices.assertLease(context.leaseId, context.transportGeneration);
    if (device.deviceId !== context.subjectId || !config.ownerDeviceIds.includes(device.deviceId)) throw new CatalogError("ROUTER_OWNER_REQUIRED");
  };
  function project(raw: unknown): AutomationState {
    const state = row(raw), lines = rows(state.lines).filter((r) => rules.has(String(r.name))), runs = rows(state.runs).filter((r) => rules.has(String(r.rule))), cards = rows(state.cards).filter((r) => rules.has(String(r.rule))), timers = rows(state.timers).filter((r) => rules.has(String(r.rule)));
    return AutomationStateSchema.parse({ routerId: config.id, online: true, observedAt: new Date().toISOString(), worker: worker.status(),
      rules: lines.map((r) => ({ name: r.name, paused: r.paused !== null && r.paused !== undefined, reason: r.paused ? text(row(r.paused).reason) : "", next: typeof r.next === "string" ? r.next : null })),
      runs: runs.slice(0, 100).map((r) => {
        const record = typeof r.id === "number" ? handoffs.forRun(r.id) : undefined;
        const paused = lines.some((line) => line.name === r.rule && line.paused);
        return { id: r.id, rule: r.rule, state: text(r.state, 80), attempts: r.attempts, summary: text(r.summary), error: text(r.error), stopping: r.stopping === true,
          ...(record?.sessionId ? { sessionId: record.sessionId } : {}), usage: r.usage ?? null,
          createdAt: typeof r.createdAt === "string" ? r.createdAt : null, claimedAt: typeof r.claimedAt === "string" ? r.claimedAt : null,
          finishedAt: typeof r.finishedAt === "string" ? r.finishedAt : null, notBefore: typeof r.notBefore === "string" ? r.notBefore : null,
          queueReason: r.state === "queued" ? paused ? "规则已暂停" : typeof r.notBefore === "string" && Date.parse(r.notBefore) > Date.now() ? "等待重试或计划时间" : "等待 Router 派发及 Worker 工作区准入" : "",
          events: (Array.isArray(r.events) ? rows(r.events) : []).slice(0, 20).map((event) => ({ source: text(event.source, 128), type: text(event.type, 128), subject: text(event.subject, 100), summary: text(event.summary, 200), link: text(event.link, 500) })) };
      }),
      cards: cards.slice(0, 50).map((r) => ({ id: r.id, rule: r.rule, title: text(r.title, 200), text: text(r.text, 4000), options: r.options, state: text(r.state, 40) })),
      timers: timers.slice(0, 50).map((r) => ({ rule: r.rule, key: r.key, about: text(r.about, 4000), at: r.at })),
      nextBefore: state.nextBefore ?? null, truncated: runs.length > 100 || cards.length > 50 || timers.length > 50,
      spending: projectSpending(handoffs, rules),
    });
  }
  async function state(before?: number): Promise<AutomationState> {
    try { const raw = await router.state(before); active(); return project(raw); }
    catch (error) { active(); return { routerId: config.id, online: false, observedAt: new Date().toISOString(), error: errorCode(error), worker: worker.status(), rules: [], runs: [], cards: [], timers: [], nextBefore: null, truncated: false, spending: projectSpending(handoffs, rules) }; }
  }
  const port: RpcDomainPort = {
    methodScopes: AUTOMATION_METHOD_SCOPES, ready: () => !sealed && catalog.store.db.open, capabilities: () => [AUTOMATION_CAPABILITY],
    dispatch: async (frame, context) => {
      if (!Object.hasOwn(AUTOMATION_METHOD_SCOPES, frame.method)) return { handled: false };
      authorize(context, frame.method);
      if (frame.method === "automation.trace") {
        const input = AutomationTraceRequestSchema.parse(frame.payload);
        const payload = projectTrace(await router.trace(input.run), input.run, rules, input.before);
        authorize(context, frame.method);
        if (context.frameBudget) {
          while (!context.frameBudget.fits(context.responseEnvelope?.(payload) ?? payload) && payload.entries.length > 1) {
            payload.entries.pop(); payload.nextBefore = payload.entries.at(-1)!.seq;
          }
          context.frameBudget.assert(context.responseEnvelope?.(payload) ?? payload);
        }
        return { handled: true, payload };
      }
      if (frame.method === "automation.diagnose") {
        if (!frame.payload || typeof frame.payload !== "object" || Object.keys(frame.payload).length) throw new CatalogError("INVALID_PAYLOAD");
        const payload = AutomationDiagnosticsSchema.parse(await diagnoseRouter({ config, catalog, worker, assertReady: options.assertReady, assertBindingReady: options.assertBindingReady }));
        authorize(context, frame.method);
        context.frameBudget?.assert(context.responseEnvelope?.(payload) ?? payload);
        return { handled: true, payload };
      }
      if (frame.method === "automation.state") {
        const input = AutomationStateRequestSchema.parse(frame.payload);
        const payload = await state(input.before); authorize(context, frame.method);
        const budget = context.frameBudget, envelope = () => context.responseEnvelope?.(payload) ?? payload;
        // Keep whole cards/options and mark omission; never cut an answer's meaning to fit a frame.
        if (budget) {
          const groups = ["rules", "runs", "cards", "timers"] as const;
          // A usage roll-up must not displace a whole actionable question.
          if (!budget.fits(envelope()) && payload.spending) { delete payload.spending; payload.truncated = true; }
          while (!budget.fits(envelope())) {
            const other = groups.filter((key) => payload[key].length && (key !== "cards" || payload.cards.length > 1));
            const largest = (other.length ? other : groups.filter((key) => payload[key].length)).sort((a, b) => budget.bytes(payload[b]) - budget.bytes(payload[a]))[0];
            if (!largest) break;
            payload[largest].pop(); payload.truncated = true;
            if (largest === "runs" && payload.runs.length) payload.nextBefore = payload.runs.at(-1)!.id;
          }
          budget.assert(envelope());
        }
        return { handled: true, payload };
      }
      const input = AutomationControlSchema.parse(frame.payload), commandId = frame.commandId;
      if (!commandId || commandId.length > 128) throw new CatalogError("COMMAND_ID_REQUIRED");
      const hash = hashCommandRequest(frame.method, input), old = catalog.store.getCommandReceipt(context.subjectId, commandId);
      if (old) {
        if (old.method !== frame.method || old.requestHash !== hash) throw new CatalogError("COMMAND_ID_REUSED");
        return { handled: true, payload: old.state === "accepted" ? { commandId, status: "outcome_unknown", code: "ROUTER_CONTROL_UNCONFIRMED" } : old.response };
      }
      // Verify rule/card/run ownership using the configured Hub; no generic proxy path is accepted.
      const current = row(await router.state()); authorize(context, frame.method);
      let path: string, body: unknown;
      if ("rule" in input) {
        if (!rules.has(input.rule) || !rows(current.lines).some((r) => r.name === input.rule)) throw new CatalogError("ROUTER_OBJECT_NOT_BOUND");
        path = `/v1/rules/${encodeURIComponent(input.rule)}/${input.action}`;
        body = input.action === "pause" ? { ...(input.reason ? { reason: input.reason } : {}) } : input.action === "run" ? { ...(input.subject ? { subject: input.subject } : {}) } : {};
      } else if (input.action === "cancel") {
        if (!rows(current.runs).some((r) => r.id === input.run && rules.has(String(r.rule)))) throw new CatalogError("ROUTER_OBJECT_NOT_BOUND");
        path = `/v1/runs/${input.run}/cancel`; body = {};
      } else {
        if (!rows(current.cards).some((r) => r.id === input.card && rules.has(String(r.rule)) && r.state === "open")) throw new CatalogError("ROUTER_OBJECT_NOT_BOUND");
        path = `/v1/cards/${input.card}/answer`; body = { ...(input.choice === undefined ? {} : { choice: input.choice }), ...(input.text === undefined ? {} : { text: input.text }), by: context.subjectId };
      }
      // Persist BEFORE sending. There is no upstream idempotency key for 'run'; an uncertain reply is never resent.
      const raced = catalog.store.getCommandReceipt(context.subjectId, commandId);
      if (raced) {
        if (raced.method !== frame.method || raced.requestHash !== hash) throw new CatalogError("COMMAND_ID_REUSED");
        return { handled: true, payload: raced.state === "accepted" ? { commandId, status: "outcome_unknown", code: "ROUTER_CONTROL_UNCONFIRMED" } : raced.response };
      }
      catalog.store.putCommandReceipt({ authSubjectId: context.subjectId, commandId, method: frame.method, requestHash: hash, requestFormatVersion: 2, state: "accepted", response: { commandId, status: "outcome_unknown" } });
      let response: AutomationControlResponse;
      try { await router.control(path, body); active(); response = { commandId, status: "completed" }; }
      catch (error) { active(); response = { commandId, status: error instanceof RouterError && error.status >= 400 && error.status < 500 ? "failed" : "outcome_unknown", code: errorCode(error) }; }
      catalog.store.updateCommandReceipt(context.subjectId, commandId, response.status, response);
      authorize(context, frame.method);
      return { handled: true, payload: response };
    },
  };
  return { worker, handoffs, port,
    async authorizeStart(subjectId: string, sessionId: string) {
      if (subjectId === worker.actorId) { worker.assertBoundSession(sessionId, true); return; }
      const owned = handoffs.forSession(sessionId); if (!owned) return;
      if (handoffs.pending().some((p) => p.sessionId === sessionId)) throw new CatalogError("ROUTER_SESSION_OWNED");
      let state: unknown;
      try { state = await router.state(); }
      catch (error) {
        if (error instanceof RouterError && (error.status === 401 || error.status === 403)) throw new CatalogError(error.code, "Router state access denied");
        throw new CatalogError("ROUTER_UNAVAILABLE", "Router state is unavailable", true);
      }
      active(); const current = row(state);
      const rule = rows(current.lines).find((r) => r.name === owned.job.rule.name);
      if (rule && !rule.paused) throw new CatalogError("ROUTER_RULE_PAUSE_REQUIRED");
    },
    shutdownService: {
      stopProducers: async () => { worker.stop(); if (router instanceof RouterClient) router.close(); },
      drain: async () => { await worker.drain(); },
      seal: () => { sealed = true; worker.seal(); if (router instanceof RouterClient) router.close(); },
    },
  };
}
