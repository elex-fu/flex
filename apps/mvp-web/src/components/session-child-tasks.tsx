import { useEffect, useRef, useState } from "react";
import type { ChildTaskSummary, WorkspaceSummaryV2 } from "@flyx/mvp-protocol";
import { pendingSessionCommand } from "../command-review.js";
import type { ChildTaskFocus, useHost } from "../use-host.js";

const stateLabel: Record<ChildTaskSummary["state"], string> = {
  queued: "等待执行", blocked: "需要处理", running: "执行中", waiting_approval: "等待审批",
  outcome_unknown: "原执行待核对", completed: "已完成", failed: "失败", cancelled: "已取消",
};
const VISIBLE_CHILD_REFRESH_MS = 5_000;

export function SessionChildTasks({ host, focus, workspaces, parentWorkspaceId }: {
  host: ReturnType<typeof useHost>; focus: ChildTaskFocus; workspaces: WorkspaceSummaryV2[]; parentWorkspaceId?: string | undefined;
}) {
  const [prompt, setPrompt] = useState(""), [workspaceId, setWorkspaceId] = useState("");
  const sectionRef = useRef<HTMLElement>(null);
  const { loadChildTasks, childTaskState, ready } = host;
  const view = childTaskState.value;
  const children = view?.sessionId === focus.sessionId && view.parentTurnId === focus.parentTurnId ? view.children : undefined;
  const pending = pendingSessionCommand(host.pendingCommands, "session.createChildTask", focus);
  const parent = workspaces.find((workspace) => workspace.workspaceId === parentWorkspaceId);
  const otherWorkspaces = parent ? workspaces.filter((workspace) => workspace.repositoryId === parent.repositoryId
    && workspace.workspaceId !== parentWorkspaceId && workspace.state === "active") : [];
  const workspaceCurrent = !workspaceId || otherWorkspaces.some((workspace) => workspace.workspaceId === workspaceId);
  const canWrite = ready && childTaskState.status === "ready" && host.deviceScopes.includes("session:write")
    && host.snapshot?.session.status !== "archived" && !host.childTaskWriting && !pending && workspaceCurrent;

  useEffect(() => {
    sectionRef.current?.focus({ preventScroll: true });
    sectionRef.current?.scrollIntoView({ block: "start" });
  }, []);
  useEffect(() => {
    if (!ready) return;
    const refresh = () => { if (document.visibilityState !== "hidden") void loadChildTasks(); };
    refresh();
    const timer = window.setInterval(refresh, VISIBLE_CHILD_REFRESH_MS);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadChildTasks, ready, host.connection.transportGeneration, host.replicaState?.replicaGeneration]);

  return <section ref={sectionRef} tabIndex={-1} className="card session-child-tasks" aria-label="子任务">
    <div className="section-head">
      <h2>子任务</h2>
      <div className="section-actions">
        <button className="ghost" disabled={!ready || childTaskState.status === "loading"} onClick={() => void loadChildTasks()}>刷新子任务</button>
        <button className="ghost" onClick={host.closeChildTasks}>关闭子任务</button>
      </div>
    </div>
    <p>父轮次 <code>{focus.parentTurnId}</code></p>
    {children && (!ready || childTaskState.status === "error") && <p className="muted" role="status">显示上次核对的子任务。</p>}
    {childTaskState.status === "loading" && !children && <p className="muted" role="status">正在读取子任务…</p>}
    {childTaskState.error && <p className="error" role="alert">子任务读取失败。{childTaskState.error}</p>}
    {childTaskState.status === "ready" && children?.length === 0 && <p className="muted">此轮次还没有子任务。</p>}
    {children && children.length > 0 && <ul className="attention-list">
      {children.map((child) => <li key={child.sessionId} data-child-session-id={child.sessionId}>
        <div>
          <strong>{stateLabel[child.state]}</strong>
          <small>{workspaces.find((workspace) => workspace.workspaceId === child.workspaceId)?.label ?? child.workspaceId}</small>
          {child.turnId && <small>原子轮次 <code>{child.turnId}</code></small>}
          {child.reasonCode && <small>{child.reasonCode}</small>}
          {child.resultExcerpt && <p className="task-excerpt">{child.resultExcerpt}</p>}
        </div>
        <button className="ghost" disabled={!ready} onClick={() => void host.selectSession(child.sessionId, child.turnId)}>打开子会话</button>
      </li>)}
    </ul>}
    {host.deviceScopes.includes("session:write") && host.snapshot?.session.status !== "archived" && <form className="core-group" onSubmit={(event) => {
      event.preventDefault();
      if (!canWrite || !prompt.trim()) return;
      void host.createChildTask(focus, prompt, workspaceId || undefined).then((result) => {
        if (result) setPrompt((current) => current === prompt ? "" : current);
      });
    }}>
      {(otherWorkspaces.length > 0 || workspaceId) && <label className="field-label">子任务工作区<select value={workspaceId} disabled={!ready || host.childTaskWriting}
        onChange={(event) => setWorkspaceId(event.target.value)}>
        <option value="">父任务工作区</option>
        {!workspaceCurrent && <option value={workspaceId} disabled>上次选择的工作区已不可用</option>}
        {otherWorkspaces.map((workspace) => <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.label}</option>)}
      </select></label>}
      <label className="field-label">子任务指令<textarea value={prompt} maxLength={16 * 1024} disabled={host.childTaskWriting}
        onChange={(event) => setPrompt(event.target.value)}/></label>
      <button type="submit" disabled={!canWrite || !prompt.trim()}>创建子任务</button>
    </form>}
    {host.childTaskWriting && <p className="muted" role="status">正在等待 Host 确认…</p>}
    {host.childTaskError ? <p className="error" role="alert">{host.childTaskError}</p>
      : pending && <p role="status">请在命令回执核对中确认原子任务命令。</p>}
  </section>;
}
