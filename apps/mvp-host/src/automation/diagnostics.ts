import type { AutomationDiagnostics } from "@flyx/mvp-protocol";
import type { HostCatalog } from "../catalog/host-catalog.js";
import { CatalogError } from "../storage/catalog-store.js";
import type { RouterBinding, RouterConfig } from "./config.js";
import { readRouterKey } from "./config.js";
import { RouterWorker, errorCode } from "./worker.js";

export async function diagnoseRouter(input: { config: RouterConfig; catalog: HostCatalog; worker: RouterWorker; assertReady(): void; assertBindingReady(binding: RouterBinding): void }): Promise<AutomationDiagnostics> {
  const { config, catalog, worker } = input;
  const checks: AutomationDiagnostics["checks"] = [];
  const check = async (name: string, message: string, work: () => unknown | Promise<unknown>) => {
    try { await work(); checks.push({ name, status: "ok", message: "检查通过" }); }
    catch (error) { checks.push({ name, status: "blocked", code: errorCode(error), message }); }
  };
  await check("本地密钥文件", "修正密钥文件路径与 0600 权限；换钥后重启 Host 重新加载。", () => { readRouterKey(config.workerKeyFile); readRouterKey(config.ownerKeyFile); });
  let state: Record<string, unknown> | undefined;
  await check("Router 所有者连接", "核对 Router 地址、网络和 owner 密钥。", async () => {
    const raw = await worker.router.state();
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as Record<string, unknown>).lines)) throw new CatalogError("ROUTER_RESPONSE_INVALID");
    state = raw as Record<string, unknown>;
  });
  await check("Worker 连接", "核对 worker 密钥对应的接单身份；检查只发零容量心跳，不领新任务。", () => worker.checkConnection());
  await check("Host 恢复状态", "到原会话处理恢复或停止核对，完成后重新检查。", input.assertReady);
  for (const binding of config.bindings) {
    await check(`规则 · ${binding.rule}`, "核对 Router 规则和 Agent ID；修改已领取任务的配置需先停止该轮，再重新派工。", () => {
      const line = (state?.lines as Array<Record<string, unknown>> | undefined)?.find((r) => r.name === binding.rule);
      if (!line || line.agent !== binding.agent) throw new CatalogError("ROUTER_RULE_BINDING_MISMATCH");
      const agent = (state?.agents as Array<Record<string, unknown>> | undefined)?.find((r) => r.id === binding.agent);
      if (!agent || agent.use !== catalog.providers.require(binding.providerInstanceId).provider) throw new CatalogError("ROUTER_AGENT_BINDING_MISMATCH");
    });
    await check(`执行激活 · ${binding.rule}`, "在 Host 执行激活页核对 Provider、工作区和运行环境；诊断不会启动模型。", () => {
      catalog.workspaces.requireControl(binding.workspaceId); catalog.providers.require(binding.providerInstanceId);
      input.assertBindingReady(binding);
    });
  }
  if (!config.publicWebUrl) checks.push({ name: "通知会话链接", status: "warning", code: "ROUTER_WEB_URL_MISSING", message: "配置 publicWebUrl 后，通知可打开 Flyx 原会话；链接仍需要设备配对和授权。" });
  const pending = worker.handoffs.pending().slice(0, 100).map((p) => ({ run: p.job.run, ...(p.sessionId ? { sessionId: p.sessionId } : {}), ...(p.error ? { error: p.error } : {}),
    action: p.error === "ROUTER_EXECUTION_UNKNOWN" || p.error === "ROUTER_STOP_UNCONFIRMED" ? "打开原会话完成恢复核对；核实结束前不派发替代执行。" : p.error ? "修正本地接入配置后会自动核对；若是 Job 配置不支持，停止该轮、修正规则，再重新派工。" : p.waitingForWorkspace ? "等待原工作区写入结束；可绑定已隔离并激活的 Worktree。" : p.result ? "执行结果已保存，等待 Router 接收；不会重新开发。" : "执行或停止核对中，可在原会话查看和紧急停止。" }));
  return { observedAt: new Date().toISOString(), ready: checks.every((c) => c.status !== "blocked") && pending.every((p) => !p.error), checks, pending };
}
