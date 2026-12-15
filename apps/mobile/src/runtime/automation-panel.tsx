import { useEffect, useMemo, useRef, useState } from "react";
import { View, Text, Button, TextInput, StyleSheet } from "react-native";
import { AutomationClient, type AutomationControl, type AutomationState, type AutomationDiagnostics, type AutomationTrace, type FlyxClient } from "@flyx/client-core";

export function NativeAutomationPanel({ client, online, writable, openSession }: { client: FlyxClient; online: boolean; writable: boolean; openSession(sessionId: string): Promise<void> }) {
  const api = useMemo(() => new AutomationClient(client), [client]);
  const [expanded, setExpanded] = useState(false), [state, setState] = useState<AutomationState>(), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [answers, setAnswers] = useState<Record<number, string>>({}), [before, setBefore] = useState<number>();
  const [diagnostics, setDiagnostics] = useState<AutomationDiagnostics>();
  const [trace, setTrace] = useState<AutomationTrace>();
  const alive = useRef(true), sequence = useRef(0), acting = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; ++sequence.current; }; }, []);
  async function refresh() {
    const ticket = ++sequence.current;
    try { const next = await api.state(before); if (alive.current && ticket === sequence.current) { setState(next); setError(""); } }
    catch (cause) { if (alive.current && ticket === sequence.current) setError(cause instanceof Error ? cause.message : "读取失败"); }
  }
  useEffect(() => { if (!expanded || !online || !api.ready()) return; void refresh(); const timer = setInterval(() => { if (!acting.current) void refresh(); }, 5000); return () => clearInterval(timer); }, [api, expanded, online, before]);
  async function control(input: AutomationControl) {
    if (acting.current) return; acting.current = true; setBusy(true); setError("");
    try { await api.control(input); if (alive.current) await refresh(); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : "操作失败，请核对状态"); }
    finally { acting.current = false; if (alive.current) setBusy(false); }
  }
  async function diagnose() {
    if (acting.current) return; acting.current = true; setBusy(true); setError("");
    try { const next = await api.diagnose(); if (alive.current) setDiagnostics(next); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : "诊断失败"); }
    finally { acting.current = false; if (alive.current) setBusy(false); }
  }
  async function loadTrace(run: number, before?: number) {
    if (acting.current) return; acting.current = true; setBusy(true); setError("");
    try { const next = await api.trace(run, before); if (alive.current) setTrace(next); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : "追踪读取失败"); }
    finally { acting.current = false; if (alive.current) setBusy(false); }
  }
  const disabled = !online || !writable || busy || !state?.online;
  const labels: Record<string, string> = { queued: "待执行", claimed: "执行中", done: "本轮结束", nothing: "本轮无需处理", failed: "失败待重试", cancelled: "已停止", unknown: "需要核对" };
  return <View style={styles.card}><Text style={styles.title}>自动化</Text><Button title={expanded ? "收起" : "打开总览"} onPress={() => setExpanded(!expanded)} />{expanded && <>
    {!api.ready() ? <Text>此 Host 尚未配置 Router，现有会话仍可使用。</Text> : <>
      <Button title="刷新" disabled={!online || busy} onPress={() => void refresh()} />{before && <Button title="返回当前" onPress={() => setBefore(undefined)} />}
      <Button title="检查接入" disabled={!online || busy} onPress={() => void diagnose()} />
      {diagnostics && <View style={styles.row}><Text style={styles.title}>接入检查：{diagnostics.ready ? "通过" : "需要处理"}</Text><Text>不会派发任务或调用模型。</Text>{diagnostics.checks.map((check, index) => <Text key={index}>{check.name} · {{ ok: "通过", blocked: "需处理", warning: "提示" }[check.status]}：{check.message}{check.code ? ` (${check.code})` : ""}</Text>)}{diagnostics.pending.map((pending) => <Text key={pending.run}>#{pending.run}：{pending.action}</Text>)}</View>}
      {!online && <Text>Host 已离线，以下为上次读取的状态。</Text>}{error !== "" && <Text accessibilityRole="alert">{error}</Text>}
      {state && <Text>Router：{state.online ? "在线" : "暂不可用"} · Worker：{{ idle: "空闲", working: "处理中", blocked: "需要处理", stopped: "已停止接单" }[state.worker.state]}{state.worker.error ? ` · ${state.worker.error}` : ""}</Text>}
      {state?.error && <Text accessibilityRole="alert">自动化暂不可用：{state.error}。可继续在会话页操作 Worker。</Text>}
      {state?.spending && <View style={styles.row}><Text style={styles.title}>已交回用量</Text><Text>仅含本 Worker 绑定规则，按交回时间统计（{state.spending.timezone}），含重试与回执补正。</Text>{(["today", "week"] as const).map((period) => { const value = state.spending![period]; return <Text key={period}>{period === "today" ? "今日" : "最近七日"}：{value.attempts} 次交回 · {value.attempts > 0 && value.missingTokens === value.attempts ? "Token 未报告" : `${value.tokens} Token`} · {value.attempts > 0 && value.missingCost === value.attempts ? "费用未报告" : `已报告 $${value.cost.toFixed(4)}`} · {value.missingTokens} 次未报告 Token，{value.missingCost} 次未报告费用</Text>; })}</View>}
      {state?.rules.map((rule) => <View style={styles.row} key={rule.name}><Text style={styles.title}>{rule.name}</Text><Text>{rule.paused ? "已暂停" : "已启用"}{rule.reason}</Text><Button title={rule.paused ? "恢复规则" : "暂停规则"} disabled={disabled} onPress={() => void control({ action: rule.paused ? "resume" : "pause", rule: rule.name })} /><Button title="立即运行" disabled={disabled || rule.paused} onPress={() => void control({ action: "run", rule: rule.name })} /></View>)}
      {state?.cards.map((card) => <View key={card.id} style={styles.row}><Text style={styles.title}>{card.title}</Text><Text>{card.text}</Text>{card.options.map((option, choice) => <Button key={choice} title={option} disabled={disabled} onPress={() => void control({ action: "answer", card: card.id, choice })} />)}<TextInput style={styles.input} placeholder="补充回答" value={answers[card.id] ?? ""} maxLength={4000} editable={!disabled} onChangeText={(text) => setAnswers({ ...answers, [card.id]: text })} /><Button title="发送回答" disabled={disabled || !answers[card.id]?.trim()} onPress={() => void control({ action: "answer", card: card.id, text: answers[card.id] ?? "" })} /></View>)}
      <Text style={styles.title}>{before ? "历史轮次" : "执行与最近结果"}</Text><Text>本轮结束后仍可能有待回答问题或复查。暂停规则不会停止在途执行。</Text>
      {state?.runs.map((run) => <View key={run.id} style={styles.row}><Text>{run.rule} #{run.id} · {run.stopping && run.state === "claimed" ? "等待执行停止" : labels[run.state] ?? run.state}</Text><Text>{run.summary || run.error}</Text>{run.queueReason ? <Text>{run.queueReason} · 最早 {run.notBefore}</Text> : null}{run.events?.map((event, index) => <Text key={index}>触发：{event.type} · {event.subject} {event.summary}</Text>)}<Text>用量：{run.usage ? [run.usage.input === undefined ? "" : `输入 ${run.usage.input}`, run.usage.output === undefined ? "" : `输出 ${run.usage.output}`, run.usage.cost === undefined ? "" : `$${run.usage.cost.toFixed(4)}`].filter(Boolean).join(" · ") || "未报告" : "未报告"}</Text><Button title="查看追踪" disabled={!online || busy || !state.online} onPress={() => void loadTrace(run.id)} />{run.sessionId && <Button title="打开会话" disabled={!online} onPress={() => { void openSession(run.sessionId!).catch((cause: unknown) => { if (alive.current) setError(cause instanceof Error ? cause.message : "会话不可用"); }); }} />}{["queued", "claimed", "unknown"].includes(run.state) && <Button title="停止轮次" disabled={disabled || run.stopping} onPress={() => void control({ action: "cancel", run: run.id })} />}</View>)}
      {trace && <View style={styles.row}><Text style={styles.title}>{trace.rule} #{trace.run} · 规则版本 {trace.rulesVersion ?? "未报告"}</Text>{trace.entries.map((entry) => <Text key={entry.seq}>{entry.at} · {entry.type}{"\n"}{entry.summary}</Text>)}{trace.nextBefore && <Button title="更早追踪" disabled={busy || !online} onPress={() => void loadTrace(trace.run, trace.nextBefore!)} />}{trace.truncated && <Text>部分条目为摘要；完整内容见 Router 和原会话。</Text>}</View>}
      {state?.nextBefore && <Button title="更早记录" disabled={busy} onPress={() => setBefore(state.nextBefore!)} />}
      {state?.timers.map((timer) => <Text key={`${timer.rule}:${timer.key}`}>{timer.at} · {timer.rule}：{timer.about}</Text>)}
      {state?.truncated && <Text>当前显示部分记录，请在 Router 查看完整列表。</Text>}
    </>}
  </>}</View>;
}
const styles = StyleSheet.create({ card: { borderWidth: 1, borderColor: "#ddd", borderRadius: 12, padding: 12, gap: 8 }, row: { borderTopWidth: 1, borderColor: "#ddd", paddingVertical: 12, gap: 6 }, title: { fontSize: 17, fontWeight: "600" }, input: { borderWidth: 1, borderColor: "#aaa", borderRadius: 6, padding: 8 } });
