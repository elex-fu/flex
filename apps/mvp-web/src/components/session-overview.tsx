import type { SessionOverviewRow } from "@flyx/client-core";
import type { useHost } from "../use-host.js";

const activityLabels: Record<SessionOverviewRow["activityState"], string> = {
  idle: "空闲",
  running: "运行中",
  waiting_approval: "等待响应",
  interrupting: "正在中止",
  outcome_unknown: "执行结果未知",
  runtime_unavailable: "运行时不可用",
};

const attentionLabels: Record<SessionOverviewRow["attention"][number], string> = {
  approval: "待审批",
  question: "待回答",
  recovery_blocked: "待恢复核对",
};

export function WebSessionOverview({ host }: { host: ReturnType<typeof useHost> }) {
  const { sessionOverview, sessionOverviewState: state, connection } = host;
  const currentHost = Boolean(state.hostId && state.hostId === connection.profile?.hostId);
  const rows = currentHost ? state.rows : [];
  const stale = rows.length > 0 && (!host.online || state.status === "stale" || state.status === "error");
  const canRead = currentHost && host.online && !connection.pairingRequired
    && state.status !== "stale" && state.status !== "unsupported" && state.status !== "error";
  const openSession = (sessionId: string) => {
    if (state.hostId && host.isCurrentHost(state.hostId, connection.transportGeneration)) {
      void host.selectSession(sessionId);
    }
  };
  return <section className="session-overview" aria-label="会话总览">
    <div className="section-head">
      <h3>会话总览</h3>
      <button className="ghost" disabled={!host.online || !currentHost || state.status === "loading" || state.status === "unsupported"}
        onClick={() => void sessionOverview.refresh()}>刷新会话</button>
    </div>
    {stale && <p className="muted" role="status">{host.online ? "上次同步的会话状态" : "离线 · 上次同步的会话状态"}</p>}
    {state.error && currentHost && <p className="error" role="alert">{state.error}</p>}
    {state.attentionIncomplete && currentHost && !stale && <p className="muted" role="status">待办摘要尚未完整同步</p>}
    {state.status === "loading" && rows.length === 0 && <p className="muted" role="status">正在读取会话…</p>}
    {state.status === "ready" && currentHost && rows.length === 0 && <p className="muted">暂无活跃会话</p>}
    {!host.online && rows.length === 0 && <p className="muted" role="status">连接 Host 后可查看会话</p>}
    {rows.length > 0 && <ul className="session-overview-list">
      {rows.map((row) => {
        const selected = row.sessionId === host.selectedSessionId;
        const recoveryNeeded = (row.residency === "blocked" || row.activityState === "outcome_unknown")
          && !row.attention.includes("recovery_blocked");
        return <li key={row.sessionId} data-session-id={row.sessionId}>
          <button className={selected ? "primary" : "ghost"} aria-current={selected ? "true" : undefined}
            disabled={!canRead} onClick={() => openSession(row.sessionId)}>{row.title || "未命名会话"}</button>
          <small>{row.workspaceLabel}</small>
          <span className="session-overview-state">
            {activityLabels[row.activityState]}
            {row.attention.map((kind) => <strong key={kind}>{attentionLabels[kind]}</strong>)}
            {recoveryNeeded && <strong>待恢复核对</strong>}
          </span>
        </li>;
      })}
    </ul>}
    {currentHost && state.nextSessionId && <button className="ghost" disabled={!canRead || state.status === "loading"}
      onClick={() => void sessionOverview.loadMore()}>读取更多会话</button>}
  </section>;
}
