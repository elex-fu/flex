import { AUTOMATION_CAPABILITY, AutomationStateRequestSchema, AutomationStateSchema, AutomationControlSchema, AutomationControlResponseSchema, AutomationDiagnosticsSchema, AutomationTraceSchema, AutomationTraceRequestSchema, type AutomationTrace, type AutomationDiagnostics, type AutomationControl, type AutomationState } from "@flyx/mvp-protocol";
import { ClientError } from "./common.js";
import type { SessionClientPort } from "./session-client.js";
import type { ClientState, PendingCommand } from "./types.js";

export interface AutomationClientPort extends SessionClientPort {
  getState(): ClientState;
  listPendingCommands(): Promise<PendingCommand[]>;
  queryCommandReceipt(commandId: string): Promise<PendingCommand>;
}
/** Both Web and native use the Host's authenticated transport and durable command Outbox. */
export class AutomationClient {
  constructor(readonly port: AutomationClientPort) {}
  ready() { return this.port.supportsCapability(AUTOMATION_CAPABILITY); }
  private requireReady() { if (!this.ready()) throw new ClientError("CAPABILITY_UNSUPPORTED", "此 Host 尚未配置 Router"); }
  private fence() {
    const current = this.port.getState(), hostId = current.profile?.hostId, generation = current.transportGeneration;
    if (!hostId) throw new ClientError("NOT_CONNECTED", "尚未连接 Host");
    return () => {
      const latest = this.port.getState();
      if (latest.profile?.hostId !== hostId || latest.transportGeneration !== generation) throw new ClientError("CONNECTION_REPLACED", "连接已变化，请在当前 Host 重新核对自动化状态。");
    };
  }
  async state(before?: number): Promise<AutomationState> {
    this.requireReady(); const current = this.fence();
    const payload = AutomationStateRequestSchema.parse(before ? { before } : {});
    const parsed = AutomationStateSchema.safeParse(await this.port.request("automation.state", payload));
    current();
    if (!parsed.success) throw new ClientError("INVALID_RPC_RESPONSE", "自动化状态格式不正确");
    return parsed.data;
  }
  async diagnose(): Promise<AutomationDiagnostics> {
    this.requireReady(); const current = this.fence();
    const parsed = AutomationDiagnosticsSchema.safeParse(await this.port.request("automation.diagnose", {}));
    current();
    if (!parsed.success) throw new ClientError("INVALID_RPC_RESPONSE", "自动化诊断格式不正确");
    return parsed.data;
  }
  async trace(run: number, before?: number): Promise<AutomationTrace> {
    this.requireReady(); const current = this.fence();
    const input = AutomationTraceRequestSchema.parse({ run, ...(before === undefined ? {} : { before }) });
    const parsed = AutomationTraceSchema.safeParse(await this.port.request("automation.trace", input));
    current();
    if (!parsed.success || parsed.data.run !== run) throw new ClientError("INVALID_RPC_RESPONSE", "自动化追踪与请求不匹配");
    return parsed.data;
  }
  async control(value: AutomationControl): Promise<void> {
    this.requireReady(); const current = this.fence(), input = AutomationControlSchema.parse(value);
    const same = (command: PendingCommand) => command.method === "automation.control" && (command.state !== "terminal" || command.outcomeUnknown) && JSON.stringify(command.payload) === JSON.stringify(input);
    const prior = (await this.port.listPendingCommands()).find(same);
    current();
    if (prior) {
      const reviewed = await this.port.queryCommandReceipt(prior.commandId);
      current();
      if (reviewed.state !== "terminal" || reviewed.outcomeUnknown) throw new ClientError("OUTCOME_UNKNOWN", "上次操作结果尚未确认，请核对自动化状态；不会重复发送。");
      const response = AutomationControlResponseSchema.parse(reviewed.result);
      if (response.status !== "completed") throw new ClientError(response.code ?? "ROUTER_CONTROL_FAILED", "上次操作未完成，请刷新后再处理。");
      return;
    }
    const commandId = globalThis.crypto.randomUUID();
    const parsed = AutomationControlResponseSchema.safeParse(await this.port.command("automation.control", input, commandId));
    current();
    if (!parsed.success || parsed.data.commandId !== commandId) throw new ClientError("INVALID_RPC_RESPONSE", "自动化操作回执不匹配，请核对原操作。");
    await this.port.queryCommandReceipt(commandId);
    current();
    if (parsed.data.status !== "completed") throw new ClientError(parsed.data.code ?? "ROUTER_CONTROL_FAILED", "操作结果尚未确认，请核对自动化状态。");
  }
}
export type { AutomationState, AutomationControl, AutomationDiagnostics, AutomationTrace };
