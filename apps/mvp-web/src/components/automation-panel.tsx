import { useEffect, useMemo, useRef, useState } from "react";
import { AutomationClient, type AutomationControl, type AutomationState, type AutomationDiagnostics, type AutomationTrace } from "@flyx/client-core";
import type { useHost } from "../use-host.js";

const labels: Record<string, string> = { queued: "待执行", claimed: "执行中", done: "本轮结束", nothing: "本轮无需处理", failed: "失败待重试", cancelled: "已停止", unknown: "需要核对" };
export function AutomationPanel({ host }: { host: ReturnType<typeof useHost> }) {
  // Remount on Host/transport changes so late replies cannot populate a different Host's controls.
  return <AutomationView key={`${host.connection.profile?.hostId}:${host.connection.transportGeneration}`} host={host} />;
}
function AutomationView({ host }: { host: ReturnType<typeof useHost> }) {
  const api = useMemo(() => new AutomationClient(host.client), [host.client]);
  const [expanded, setExpanded] = useState(false), [snapshot, setSnapshot] = useState<AutomationState>(), [error, setError] = useState("");
  const [busy, setBusy] = useState(false), [answers, setAnswers] = useState<Record<number, string>>({}), [before, setBefore] = useState<number>();
  const [diagnostics, setDiagnostics] = useState<AutomationDiagnostics>();
  const [trace, setTrace] = useState<AutomationTrace>();
  const alive = useRef(true), action = useRef(false), sequence = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; ++sequence.current; }; }, []);
  async function refresh(cursor = before) {
    const ticket = ++sequence.current;
    try { const value = await api.state(cursor); if (alive.current && ticket === sequence.current) { setSnapshot(value); setError(""); } }
    catch (cause) { if (alive.current && ticket === sequence.current) setError(cause instanceof Error ? cause.message : "自动化读取失败"); }
  }
  useEffect(() => {
    if (!expanded || !host.online || !api.ready()) return;
    void refresh(); const timer = setInterval(() => { if (!action.current) void refresh(); }, 5000);
    return () => clearInterval(timer);
  }, [api, expanded, host.online, before]);
  async function control(input: AutomationControl) {
    if (action.current) return; action.current = true; setBusy(true); setError("");
    try { await api.control(input); if (alive.current) await refresh(); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : "操作失败，请核对状态"); }
    finally { action.current = false; if (alive.current) setBusy(false); }
  }
  async function diagnose() {
    if (action.current) return; action.current = true; setBusy(true); setError("");
    try { const value = await api.diagnose(); if (alive.current) setDiagnostics(value); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : "诊断失败"); }
    finally { action.current = false; if (alive.current) setBusy(false); }
  }
  async function loadTrace(run: number, before?: number) {
    if (action.current) return; action.current = true; setBusy(true); setError("");
    try { const value = await api.trace(run, before); if (alive.current) setTrace(value); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : "追踪读取失败"); }
    finally { action.current = false; if (alive.current) setBusy(false); }
  }
  const disabled = busy || !host.online || host.connection.sync !== "synced" || !snapshot?.online || !host.deviceScopes.includes("session:write");
  return <section className="card automation-panel" aria-label="自动化总览">
    <div className="section-head"><h2>自动化</h2><button className="ghost" onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "打开总览"}</button></div>
    {expanded && <>
      {!api.ready() ? <p className="muted">此 Host 尚未配置 Router，现有会话仍可正常使用。</p> : <>
        <div className="section-actions"><button className="ghost" disabled={!host.online || busy} onClick={() => void refresh()}>刷新</button><button className="ghost" disabled={!host.online || busy} onClick={() => void diagnose()}>检查接入</button>{before && <button className="ghost" onClick={() => setBefore(undefined)}>返回当前</button>}</div>
        {!host.online && <p role="status">Host 已离线，以下为上次读取的状态。</p>}
        {snapshot && <p role="status">Router：{snapshot.online ? "在线" : "暂不可用"} · Worker：{{ idle: "空闲", working: "处理中", blocked: "需要处理", stopped: "已停止接单" }[snapshot.worker.state]}{snapshot.worker.error ? `（${snapshot.worker.error}）` : ""}</p>}
        {error && <p role="alert">{error}</p>}
        {snapshot?.error && <p role="alert">自动化暂不可用：{snapshot.error}。可继续在会话页操作 Worker。</p>}
        {diagnostics && <details open className="automation-diagnostics"><summary>接入检查：{diagnostics.ready ? "通过" : "需要处理"}</summary><p className="muted">检查不会派发任务或调用模型。{diagnostics.observedAt}</p>{diagnostics.checks.map((check, index) => <p key={index}><strong>{check.name} · {{ ok: "通过", blocked: "需处理", warning: "提示" }[check.status]}</strong>：{check.message}{check.code ? `（${check.code}）` : ""}</p>)}{diagnostics.pending.map((pending) => <p key={pending.run}>#{pending.run}：{pending.action}{pending.sessionId && <button className="ghost" disabled={!host.online} onClick={() => void host.selectSession(pending.sessionId!)}>处理原会话</button>}</p>)}</details>}
        {snapshot?.spending && <div><h3>已交回用量</h3><p className="muted">仅含本 Worker 绑定规则，按交回时间统计（{snapshot.spending.timezone}）；包含重试与回执补正。</p>{(["today", "week"] as const).map((period) => { const value = snapshot.spending![period]; return <p key={period}>{period === "today" ? "今日" : "最近七日"}：{value.attempts} 次交回 · {value.attempts > 0 && value.missingTokens === value.attempts ? "Token 未报告" : `${value.tokens} Token`} · {value.attempts > 0 && value.missingCost === value.attempts ? "费用未报告" : `已报告 $${value.cost.toFixed(4)}`}{value.missingTokens ? ` · ${value.missingTokens} 次未报告 Token` : ""}{value.missingCost ? ` · ${value.missingCost} 次未报告费用` : ""}</p>; })}</div>}
        {snapshot?.rules.map((rule) => <div className="automation-row" key={rule.name}><div><strong>{rule.name}</strong><p>{rule.paused ? `已暂停 ${rule.reason}` : "已启用"}{rule.next ? ` · 下次 ${rule.next}` : ""}</p></div><div className="section-actions"><button disabled={disabled} onClick={() => void control({ action: rule.paused ? "resume" : "pause", rule: rule.name })}>{rule.paused ? "恢复规则" : "暂停规则"}</button><button disabled={disabled || rule.paused} onClick={() => void control({ action: "run", rule: rule.name })}>立即运行</button></div></div>)}
        {!!snapshot?.cards.length && <h3>待回答问题</h3>}
        {snapshot?.cards.map((card) => <div className="automation-row" key={card.id}><div><strong>{card.title}</strong><p className="automation-text">{card.text}</p><div className="section-actions">{card.options.map((option, choice) => <button key={choice} disabled={disabled} onClick={() => void control({ action: "answer", card: card.id, choice })}>{option}</button>)}</div><form onSubmit={(event) => { event.preventDefault(); void control({ action: "answer", card: card.id, text: answers[card.id] ?? "" }); }}><label>补充回答<input maxLength={4000} disabled={disabled} value={answers[card.id] ?? ""} onChange={(event) => setAnswers({ ...answers, [card.id]: event.target.value })} /></label><button disabled={disabled || !answers[card.id]?.trim()}>发送回答</button></form></div></div>)}
        <h3>{before ? "历史轮次" : "执行与最近结果"}</h3><p className="muted">“本轮结束”后仍可能有待回答问题或定时复查。停止轮次与暂停规则分别生效。</p>
        {!snapshot?.runs.length && <p className="muted">暂无轮次记录。</p>}
        {snapshot?.runs.map((run) => <div className="automation-row" key={run.id}><div><strong>{run.rule} · #{run.id}</strong><p>{run.stopping && run.state === "claimed" ? "停止已受理，等待执行结束" : labels[run.state] ?? run.state} · 失败次数 {run.attempts}</p><p className="automation-text">{run.summary || run.error}</p>{run.queueReason && <p>{run.queueReason}{run.notBefore ? ` · 最早 ${run.notBefore}` : ""}</p>}{run.events?.map((event, index) => <p className="automation-text" key={index}>触发：{event.source} · {event.type} · {event.subject} {event.summary}</p>)}<small>用量：{run.usage ? [run.usage.input === undefined ? "" : `输入 ${run.usage.input}`, run.usage.output === undefined ? "" : `输出 ${run.usage.output}`, run.usage.cost === undefined ? "" : `$${run.usage.cost.toFixed(4)}`].filter(Boolean).join(" · ") || "未报告" : "未报告"}</small></div><div className="section-actions"><button className="ghost" disabled={!host.online || busy || !snapshot.online} onClick={() => void loadTrace(run.id)}>查看追踪</button>{run.sessionId && <button className="ghost" disabled={!host.online} onClick={() => void host.selectSession(run.sessionId!)}>打开会话</button>}{["queued", "claimed", "unknown"].includes(run.state) && <button className="danger" disabled={disabled || run.stopping} onClick={() => void control({ action: "cancel", run: run.id })}>停止轮次</button>}</div></div>)}
        {trace && <details open><summary>{trace.rule} #{trace.run} 的追踪{trace.rulesVersion ? ` · 规则版本 ${trace.rulesVersion}` : ""}</summary>{trace.entries.map((entry) => <div key={entry.seq}><small>{entry.at} · {entry.type}</small><p className="automation-text">{entry.summary}</p></div>)}{trace.nextBefore && <button className="ghost" disabled={busy || !host.online} onClick={() => void loadTrace(trace.run, trace.nextBefore!)}>更早追踪</button>}{trace.truncated && <p className="muted">部分条目为摘要；完整内容在 Router 和原会话记录中。</p>}</details>}
        {snapshot?.nextBefore && <button className="ghost" disabled={busy} onClick={() => setBefore(snapshot.nextBefore!)}>更早记录</button>}
        {!!snapshot?.timers.length && <h3>定时复查</h3>}{snapshot?.timers.map((timer) => <p className="automation-text" key={`${timer.rule}:${timer.key}`}>{timer.at} · {timer.rule}：{timer.about}</p>)}
        {snapshot?.truncated && <p className="muted">当前只显示部分记录，请在 Router 查看完整列表。</p>}
      </>}
    </>}
  </section>;
}
