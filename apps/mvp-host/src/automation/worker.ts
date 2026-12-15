import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { SESSION_CATALOG_CAPABILITY, CatalogMutationResponseSchema, SessionExecutionResponseV2Schema, automationSessionLink } from "@flyx/mvp-protocol";
import type { HostCatalog } from "../catalog/host-catalog.js";
import type { RpcContext } from "../api/rpc-dispatcher.js";
import type { ExecutionIntentRow } from "../orchestration/command-contract.js";
import { CatalogError } from "../storage/catalog-store.js";
import type { TurnRow } from "../storage/db.js";
import { ExecutionStore } from "../storage/execution-store.js";
import type { WorkspaceLease } from "../workspace/workspace-lease.js";
import type { RouterBinding, RouterConfig } from "./config.js";
import type { Job } from "./autoloop/job.js";
import { promptFor, readMessage, resultFrom, repairPrompt } from "./autoloop/contract.js";
import type { Result, Usage } from "./autoloop/validate.js";
import type { RouterTransport } from "./router-client.js";
import { RouterHandoffs, stableId, type Handoff } from "./handoffs.js";

export function errorCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : error instanceof Error ? error.message : "";
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(code) ? code : "ROUTER_UNAVAILABLE";
}

function canInterrupt(turn: TurnRow): boolean {
  return turn.status === "queued" || turn.status === "running" || turn.status === "waiting_approval";
}

export class RouterWorker {
  readonly actorId: string;
  private stopped = true;
  private sealed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private lastError: string | undefined;
  constructor(readonly config: RouterConfig, readonly catalog: HostCatalog, readonly handoffs: RouterHandoffs,
    readonly router: RouterTransport, private readonly assertReady: () => void) {
    this.actorId = stableId("identity", config.id);
    const store = catalog.store;
    // No credential is issued for this local integration identity. It can only act through the bound adapter below.
    if (!store.getDevice(this.actorId)) store.createDevice({ id: this.actorId, hostId: store.getHostIdentityMirror()!.hostId,
      displayName: `Router Worker (${config.id})`, platform: "router-worker", credentialKind: "browser-session", scopes: ["session:read", "session:write"], credentialRevision: 1, createdAt: new Date().toISOString() });
  }
  status(): { state: "idle" | "working" | "blocked" | "stopped"; error?: string; capacity: number; pending: number } {
    const pending = this.handoffs.pending();
    const error = pending.find((p) => p.error)?.error ?? this.lastError;
    return { state: this.stopped ? "stopped" : error ? "blocked" : pending.length ? "working" : "idle", ...(error ? { error } : {}), capacity: this.config.capacity ?? 1, pending: pending.length };
  }
  start() { if (!this.stopped || this.sealed) return; this.stopped = false; this.schedule(0); }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); }
  seal() { this.stop(); this.sealed = true; }
  async drain() { this.stop(); await this.inFlight; }
  async checkConnection(): Promise<void> {
    await this.inFlight;
    this.active();
    const heartbeat = await this.router.work(this.handoffs.claim(), this.handoffs.pending().map((p) => p.job.run), false);
    this.active();
    if (heartbeat.job) throw new CatalogError("ROUTER_UNEXPECTED_JOB");
  }
  private active() { if (this.sealed || !this.catalog.store.db.open) throw new CatalogError("HOST_CLOSED"); }
  private schedule(ms = 2000) {
    if (this.stopped) return;
    this.timer = setTimeout(() => { void this.tick().finally(() => this.schedule()); }, ms); this.timer.unref();
  }
  tick(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.cycle().catch((error: unknown) => { this.lastError = errorCode(error); }).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  private async cycle() {
    this.active(); this.lastError = undefined;
    // Always reconcile/heartbeat with zero capacity before considering new development work.
    const pending = this.handoffs.pending();
    let cancel: number[] = [];
    try {
      const heartbeat = await this.router.work(this.handoffs.claim(), pending.map((p) => p.job.run), false);
      this.active(); cancel = heartbeat.cancel;
      if (heartbeat.job) throw new CatalogError("ROUTER_UNEXPECTED_JOB");
    } catch (error) { this.lastError = errorCode(error); }
    for (const record of this.handoffs.pending()) {
      if (this.stopped) return;
      if (cancel.includes(record.job.run)) { record.cancelRequested = true; this.handoffs.save(record); }
      try { await this.advance(record); }
      catch (error) { this.active(); record.error = errorCode(error); this.handoffs.save(record); }
    }
    for (let claims = 0; claims < (this.config.capacity ?? 1); claims++) {
      const current = this.handoffs.pending();
      if (this.stopped || this.lastError || current.some((p) => p.error) || current.length >= (this.config.capacity ?? 1)) return;
      this.assertReady();
      const claimed = await this.router.work(this.handoffs.claim(), current.map((p) => p.job.run), true);
      this.active(); if (!claimed.job) return;
      const record = this.handoffs.accept(claimed.job);
      if (claimed.cancel.includes(record.job.run)) { record.cancelRequested = true; this.handoffs.save(record); }
      if (!this.stopped) {
        try { await this.advance(record); }
        catch (error) { this.active(); record.error = errorCode(error); this.handoffs.save(record); return; }
      }
    }
  }
  private binding(job: Job): RouterBinding {
    const binding = this.config.bindings.find((b) => b.rule === job.rule.name && b.agent === job.agent.id);
    if (!binding) throw new CatalogError("ROUTER_JOB_NOT_BOUND");
    const workspace = this.catalog.workspaces.requireControl(binding.workspaceId), provider = this.catalog.providers.require(binding.providerInstanceId);
    const cwd = realpathSync(resolve(job.rule.cwd.startsWith("~/") ? join(homedir(), job.rule.cwd.slice(2)) : job.rule.cwd));
    if (cwd !== realpathSync(workspace.worktreeRoot) || job.agent.use !== provider.provider || job.agent.access !== "edit" ||
      job.agent.program || job.agent.command || job.agent.tier || job.agent.effort && job.agent.effort !== provider.config.effort || job.agent.model && job.agent.model !== provider.config.model) throw new CatalogError("ROUTER_JOB_CONFIGURATION_UNSUPPORTED");
    return binding;
  }
  assertBoundSession(sessionId: string, starting = false) {
    const record = this.handoffs.forSession(sessionId);
    if (!record?.binding) throw new CatalogError("ROUTER_SESSION_NOT_BOUND");
    const binding = record.binding, target = this.catalog.registry.resolve(sessionId);
    if (target.session.workspaceId !== binding.workspaceId || target.session.providerInstanceId !== binding.providerInstanceId) throw new CatalogError("ROUTER_SESSION_BINDING_CHANGED");
    if (starting) {
      const current = this.binding(record.job);
      if (current.workspaceId !== binding.workspaceId || current.providerInstanceId !== binding.providerInstanceId) throw new CatalogError("ROUTER_SESSION_BINDING_CHANGED");
    }
  }
  private context(): RpcContext {
    return { subjectId: this.actorId, protocolVersion: 2, capabilities: new Set([SESSION_CATALOG_CAPABILITY]),
      assertAuthorized: (method) => { if (!["session.createNew", "session.startTurn", "session.interrupt"].includes(method)) throw new CatalogError("SCOPE_REQUIRED"); },
      assertSessionScope: (sessionId) => this.assertBoundSession(sessionId), subscribe: async () => { throw new Error("SCOPE_REQUIRED"); }, access: async () => { throw new Error("SCOPE_REQUIRED"); } };
  }
  private async dispatch(method: string, payload: unknown, commandId: string) {
    this.active();
    const result = await this.catalog.dispatchCatalog({ id: commandId, method, commandId, payload }, this.context());
    this.active(); if (!result.handled) throw new CatalogError("ROUTER_WORKER_METHOD_UNAVAILABLE"); return result.payload;
  }
  private contextFile(record: Handoff, checkout: string): string {
    return join(checkout, ".flyx-router-context", `${stableId(this.config.id, record.job.run, record.job.attempt)}.json`);
  }
  /** Runs under the original Turn's checkout lease, before baseline/checkpoint capture. */
  stageContext(intent: ExecutionIntentRow, lease: WorkspaceLease): void {
    this.active();
    const record = this.handoffs.pending().find((value) => value.sessionId === intent.sessionId && value.turns.some((turn) => turn.commandId === intent.commandId));
    const turn = record?.turns.find((value) => value.commandId === intent.commandId);
    const receipt = this.catalog.store.getCommandReceipt(this.actorId, intent.commandId);
    if (intent.kind !== "start_turn" || intent.state !== "pending" || intent.authSubjectId !== this.actorId || !record?.binding || !turn
      || !intent.turnId || (turn.turnId && turn.turnId !== intent.turnId) || lease.operationId !== intent.turnId
      || receipt?.method !== "session.startTurn" || receipt.state !== "accepted" || receipt.targetSessionId !== intent.sessionId
      || receipt.requestHash !== intent.requestHash || (receipt.response as { turnId?: unknown } | null)?.turnId !== intent.turnId
      || (intent.payload as { prompt?: unknown } | null)?.prompt !== turn.prompt) {
      throw new CatalogError("ROUTER_CONTEXT_BINDING_INVALID");
    }
    const { session } = this.catalog.registry.resolve(intent.sessionId);
    const workspace = this.catalog.workspaces.requireControl(record.binding.workspaceId);
    if (session.workspaceId !== record.binding.workspaceId || session.providerInstanceId !== record.binding.providerInstanceId
      || lease.workspace !== workspace.worktreeRoot) throw new CatalogError("ROUTER_CONTEXT_BINDING_INVALID");
    lease.assertActive();
    if (turn !== record.turns[0]) return; // Receipt-format repair already has the original conversation context.

    const file = this.contextFile(record, lease.workspace), directory = dirname(file);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new CatalogError("ROUTER_CONTEXT_PATH_INVALID");
    const content = Buffer.from(JSON.stringify(record.job.context, null, 2));
    try { writeFileSync(file, content, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) throw error;
      this.assertContextFile(file, content);
    }
  }
  private assertContextFile(file: string, content: Buffer): void {
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (stat.isFile() && stat.nlink === 1 && stat.size === content.length) {
          const existing = Buffer.allocUnsafe(content.length);
          if (readSync(fd, existing) === content.length && existing.equals(content)) return;
        }
      } finally { closeSync(fd); }
    } catch { /* Existing checkout content could not be verified. */ }
    throw new CatalogError("ROUTER_CONTEXT_CHANGED");
  }
  private async prepare(record: Handoff) {
    // Once execution was admitted, configuration changes cannot prevent observing/stopping that original execution.
    if (record.sessionId && record.turns.length) { this.assertBoundSession(record.sessionId); return; }
    const binding = this.binding(record.job);
    if (record.binding && (record.binding.workspaceId !== binding.workspaceId || record.binding.providerInstanceId !== binding.providerInstanceId)) throw new CatalogError("ROUTER_SESSION_BINDING_CHANGED");
    record.binding = { workspaceId: binding.workspaceId, providerInstanceId: binding.providerInstanceId }; this.handoffs.save(record);
    if (!record.sessionId) {
      if (record.job.session) {
        const prior = this.handoffs.forSession(record.job.session);
        if (!prior?.deliveredAt || prior.job.agent.id !== record.job.agent.id || prior.job.rule.name !== record.job.rule.name) throw new CatalogError("ROUTER_RESUME_NOT_BOUND");
        record.sessionId = record.job.session;
      } else {
        const value = CatalogMutationResponseSchema.parse(await this.dispatch("session.createNew", { workspaceId: binding.workspaceId, providerInstanceId: binding.providerInstanceId, title: `${record.job.rule.name} #${record.job.run}`.slice(0, 120) }, stableId(this.config.id, record.job.run, record.job.attempt, "create")));
        record.sessionId = value.session.sessionId;
      }
      this.handoffs.save(record);
    }
    this.assertBoundSession(record.sessionId);
    if (!record.turns.length) {
      this.assertReady();
      const snapshot = this.catalog.store.getSession(record.sessionId)!;
      if (snapshot.activeTurnId || snapshot.recoveryState === "blocked") throw new CatalogError("ROUTER_SESSION_BUSY");
      const workspace = this.catalog.workspaces.requireControl(binding.workspaceId);
      const prompt = promptFor(record.job, this.contextFile(record, workspace.worktreeRoot));
      if (Buffer.byteLength(prompt, "utf8") > 16 * 1024) throw new CatalogError("ROUTER_PROMPT_TOO_LARGE");
      record.turns.push({ commandId: stableId(this.config.id, record.job.run, record.job.attempt, "turn", 0), prompt, expectedRevision: snapshot.revision });
      this.handoffs.save(record);
    }
  }
  private workspaceBusy(record: Handoff): boolean {
    const workspace = this.catalog.workspaces.requireControl(record.binding!.workspaceId);
    const shared = this.catalog.workspaces.list().filter((item) => item.checkoutKey === workspace.checkoutKey);
    return shared.some((item) => this.catalog.catalog.allSessions({ workspaceId: item.workspaceId }).some((session) =>
      !!this.catalog.store.getActiveTurn(session.sessionId) || !!this.catalog.registry.loaded(session.sessionId)?.workspaceLease));
  }

  private originalTurn(sessionId: string, turn: Handoff["turns"][number]): TurnRow {
    const original = turn.turnId ? this.catalog.store.getTurn(turn.turnId) : undefined;
    if (!original || original.sessionId !== sessionId || original.authSubjectId !== this.actorId || original.commandId !== turn.commandId)
      throw new CatalogError("ROUTER_TURN_UNCONFIRMED");
    return original;
  }

  private async interruptOriginal(record: Handoff, turn: Handoff["turns"][number], original: TurnRow): Promise<TurnRow> {
    const { sessionId, id: turnId } = original;
    const method = "session.interrupt";
    const input = { sessionId, turnId };
    const commandId = stableId(this.config.id, record.job.run, record.job.attempt, "stop", turnId);
    const prior = this.catalog.store.getCommandReceipt(this.actorId, commandId);
    if (prior) {
      // An older Host hashed the Session-only payload. Observe its original receipt without sending another stop.
      const legacy = prior.requestHash === this.catalog.registry.hashRequest(method, { sessionId }, sessionId);
      const response = prior.response as { status?: unknown; turnId?: unknown } | null;
      const legacyTerminal = legacy && prior.state === "completed" && response?.status === "already_terminal" && response.turnId === undefined
        && ["completed", "failed", "cancelled"].includes(original.status);
      const matchingRequest = legacy || prior.requestHash === this.catalog.registry.hashRequest(method, input, sessionId);
      const matchingTarget = response?.turnId === turnId || legacyTerminal;
      if (prior.method !== method || prior.targetSessionId !== sessionId || prior.requestFormatVersion !== 2
        || !matchingRequest || !matchingTarget || typeof response?.status !== "string") {
        throw new CatalogError("ROUTER_STOP_UNCONFIRMED");
      }
      return original;
    }
    if (!canInterrupt(original)) return original;
    try {
      const response = SessionExecutionResponseV2Schema.parse(await this.dispatch(method, input, commandId));
      if (response.turnId !== turnId || response.receipt.commandId !== commandId || response.receipt.targetSessionId !== sessionId)
        throw new CatalogError("ROUTER_STOP_UNCONFIRMED");
    } catch (error) {
      if (errorCode(error) !== "INTERRUPT_TARGET_NOT_ACTIVE") throw error;
      this.active();
      const current = this.originalTurn(sessionId, turn);
      if (canInterrupt(current)) throw error;
      return current;
    }
    return this.originalTurn(sessionId, turn);
  }

  private async advance(record: Handoff) {
    this.active(); delete record.error;
    if (record.result) { await this.deliver(record); return; }
    if (!record.turns.length && (record.cancelRequested || this.expired(record))) {
      record.result = record.cancelRequested ? { outcome: "cancelled", summary: "Cancelled before execution" } : this.timeoutResult(record);
      this.handoffs.save(record); await this.deliver(record); return;
    }
    await this.prepare(record);
    const turn = record.turns.at(-1)!;
    if (!turn.turnId) {
      if (this.stopped) return;
      if ((record.cancelRequested || this.expired(record)) && !this.catalog.store.getCommandReceipt(this.actorId, turn.commandId)) {
        record.result = record.cancelRequested ? { outcome: "cancelled", session: record.sessionId!, summary: "Cancelled before execution" } : this.timeoutResult(record);
        this.handoffs.save(record); await this.deliver(record); return;
      }
      // Host permits accept first and acquire the checkout lease asynchronously.
      // Wait on known writers/finalization before acceptance; this is only a
      // scheduling hint and never substitutes for the original execution lock.
      if (!this.catalog.store.getCommandReceipt(this.actorId, turn.commandId) && this.workspaceBusy(record)) {
        record.waitingForWorkspace = true; this.handoffs.save(record); return;
      }
      // Checkpoint completion may have advanced the revision while queued.
      // Freeze it at dispatch, and never change an already accepted payload.
      if (!this.catalog.store.getCommandReceipt(this.actorId, turn.commandId)) {
        turn.expectedRevision = this.catalog.store.getSession(record.sessionId!)!.revision;
        this.handoffs.save(record);
      }
      // Same payload and command identity survive acceptance followed by a lost reply or process restart.
      let payload: unknown;
      try { payload = await this.dispatch("session.startTurn", { sessionId: record.sessionId!, prompt: turn.prompt, expectedRevision: turn.expectedRevision }, turn.commandId); }
      catch (error) {
        // Original workspace admission owns contention. No failed command or
        // replacement identity is created while the checkout is still busy.
        if (errorCode(error) === "WORKSPACE_BUSY" && !this.catalog.store.getCommandReceipt(this.actorId, turn.commandId)) {
          record.waitingForWorkspace = true; this.handoffs.save(record); return;
        }
        throw error;
      }
      delete record.waitingForWorkspace;
      const response = SessionExecutionResponseV2Schema.parse(payload);
      if (!response.turnId) throw new CatalogError("ROUTER_TURN_UNCONFIRMED");
      turn.turnId = response.turnId; this.handoffs.save(record);
    }
    let actual = this.originalTurn(record.sessionId!, turn);
    // Persist the cause before interrupting. A delayed poll must not convert an
    // already finished Turn (or a user's pending interrupt) into a timeout.
    if (!record.cancelRequested && !record.timedOutAt && this.expired(record) && canInterrupt(actual)) {
      record.timedOutAt = new Date().toISOString(); this.handoffs.save(record);
    }
    if (record.cancelRequested || record.timedOutAt) actual = await this.interruptOriginal(record, turn, actual);
    if (!record.started && actual.status !== "queued") {
      // A missed started response never blocks local cancellation or terminal observation.
      try { await this.router.started(record.job, record.sessionId!, this.sessionLink(record)); this.active(); record.started = true; this.handoffs.save(record); }
      catch (error) { this.lastError = errorCode(error); }
    }
    if (actual.status === "outcome_unknown" || this.catalog.store.getSession(record.sessionId!)?.recoveryState === "blocked") throw new CatalogError("ROUTER_EXECUTION_UNKNOWN");
    if (!["completed", "failed", "cancelled"].includes(actual.status)) { this.handoffs.save(record); return; }
    const intents = new ExecutionStore(this.catalog.store).forCommand(this.actorId, turn.commandId);
    if (!intents.length || intents.some((intent) => intent.state !== "settled")) throw new CatalogError("ROUTER_STOP_UNCONFIRMED");
    const receipt = this.catalog.store.getCommandReceipt(this.actorId, turn.commandId);
    if (!receipt || receipt.state === "accepted" || receipt.state === "outcome_unknown") throw new CatalogError("ROUTER_STOP_UNCONFIRMED");
    if (record.cancelRequested) record.result = { outcome: "cancelled", summary: "Execution stopped", session: record.sessionId! };
    else if (record.timedOutAt) record.result = this.timeoutResult(record);
    else if (actual.status === "cancelled") record.result = { outcome: "cancelled", summary: "Execution stopped", session: record.sessionId! };
    else if (actual.status === "failed") {
      // A formatting repair failing must never turn completed business work into a fresh development retry.
      record.result = record.turns.length > 1 ? this.receiptFailure(record) : { outcome: "failed", error: "Worker execution failed; see the Session log", session: record.sessionId! };
    } else {
      const data = receipt.response as { result?: string };
      const said = typeof data.result === "string" ? data.result : this.lastMessage(record.sessionId!, turn.turnId);
      const parsed = resultFrom(readMessage(said), { session: record.sessionId! });
      if (parsed.problem) {
        record.receiptProblem = parsed.problem;
        if (record.turns.length < 3) {
          // Only rewrite the receipt in the same Session; never rerun the development prompt.
          record.turns.push({ commandId: stableId(this.config.id, record.job.run, record.job.attempt, "turn", record.turns.length), prompt: repairPrompt(parsed.problem), expectedRevision: this.catalog.store.getSession(record.sessionId!)!.revision });
          this.handoffs.save(record); return;
        }
        record.result = this.receiptFailure(record);
      } else { record.result = parsed.result; delete record.receiptProblem; }
    }
    const usage = this.usage(record);
    if (usage) record.result.usage = usage;
    this.linkCards(record);
    this.handoffs.save(record); await this.deliver(record);
  }
  private sessionLink(record: Handoff): string | undefined {
    return this.config.publicWebUrl && record.sessionId ? automationSessionLink(this.config.publicWebUrl, this.catalog.store.getHostIdentityMirror()!.hostId, record.sessionId) : undefined;
  }
  private linkCards(record: Handoff) {
    const link = this.sessionLink(record); if (!link || !record.result) return;
    const suffix = `\n\n[打开 Flyx 会话](${link})`;
    // Preserve every question and option; a full card still has the run link in Router.
    for (const card of [...(record.result.ask ?? []), ...(record.result.notice ?? [])]) {
      if ([...card.text, ...suffix].length <= 4000) card.text += suffix;
    }
  }
  private expired(record: Handoff): boolean {
    return Date.now() - Date.parse(record.acceptedAt) >= (record.job.agent.timeout ?? 180) * 60_000;
  }
  private timeoutResult(record: Handoff): Result {
    record.timedOutAt ??= new Date().toISOString();
    // Receipt formatting is follow-up work: timing it out cannot retry business work.
    return record.turns.length > 1 ? this.receiptFailure(record) : {
      outcome: "failed", error: `Worker execution timed out after ${record.job.agent.timeout ?? 180} minutes`,
      ...(record.sessionId ? { session: record.sessionId } : {}),
    };
  }
  private usage(record: Handoff): Usage | undefined {
    const responses = record.turns.map((turn) => this.catalog.store.getCommandReceipt(this.actorId, turn.commandId)?.response as { costUsd?: unknown; usage?: Usage } | undefined).filter((r) => r !== undefined);
    if (!responses.length) return undefined;
    const usage: Usage = {}, valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
    for (const field of ["input", "output", "cached"] as const) {
      if (responses.every((r) => valid(r.usage?.[field]))) usage[field] = responses.reduce((sum, r) => sum + r.usage![field]!, 0);
    }
    // Codex's legacy costUsd=0 is a placeholder, never a reported price.
    if (record.job.agent.use === "claude" && responses.every((r) => valid(r.costUsd))) usage.cost = responses.reduce((sum, r) => sum + (r.costUsd as number), 0);
    return Object.keys(usage).length ? usage : undefined;
  }
  private lastMessage(sessionId: string, turnId: string): string {
    const row = this.catalog.store.db.prepare("SELECT content_json FROM timeline_items WHERE session_id=? AND kind='assistant_message' AND status='completed' AND json_extract(content_json,'$.turnId')=? ORDER BY updated_at DESC,rowid DESC LIMIT 1").get(sessionId, turnId) as { content_json: string } | undefined;
    const content = row ? JSON.parse(row.content_json) as { text?: unknown } : undefined;
    return typeof content?.text === "string" ? content.text : "";
  }
  private receiptFailure(record: Handoff): Result {
    return { outcome: "done", session: record.sessionId!, summary: "开发执行已结束，自动化回执需处理；请查看会话结果。", ask: [{ key: `receipt-${record.job.run}`, title: "需要处理自动化回执", text: "已保留开发结果。回执格式补正未成功，请查看会话，决定是否继续处理。", options: ["只补正回执", "保持当前结果"], about: "只处理回执格式，不重做开发。" }] };
  }
  private async deliver(record: Handoff) {
    await this.router.result(record.job, record.result!); this.active();
    record.deliveredAt = new Date().toISOString(); delete record.error; this.handoffs.save(record);
  }
}
