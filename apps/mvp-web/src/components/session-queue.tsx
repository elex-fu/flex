import { useEffect, useState } from "react";
import type { TurnQueueItem } from "@flyx/mvp-protocol";
import type { useHost } from "../use-host.js";
import { queueMoveAnchor } from "../web-turn-queue.js";

const stateLabel: Record<TurnQueueItem["state"], string> = {
  queued: "等待执行", started: "Host 已受理", cancelled: "已取消", blocked: "需要处理",
};
const VISIBLE_QUEUE_REFRESH_MS = 5_000;

export function SessionQueue({ host }: { host: ReturnType<typeof useHost> }) {
  const { loadQueue, queueState, queueWriting, ready, selectedSessionId } = host;
  const [edit, setEdit] = useState<{ queueId: string; itemRevision: number; prompt: string }>();
  const hostId = host.connection.profile?.hostId;
  const target = hostId && selectedSessionId ? { hostId, sessionId: selectedSessionId, transportGeneration: host.connection.transportGeneration } : undefined;
  const queue = queueState.value?.sessionId === selectedSessionId ? queueState.value : undefined;
  const canWrite = Boolean(target) && ready && queueState.status === "ready" && !queueWriting && host.deviceScopes.includes("session:write");
  const canChange = canWrite && host.snapshot?.session.status !== "archived";
  useEffect(() => {
    if (!ready) return;
    const refresh = () => { if (document.visibilityState !== "hidden") void loadQueue(); };
    const timer = window.setInterval(refresh, VISIBLE_QUEUE_REFRESH_MS);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadQueue, ready, selectedSessionId]);
  return <section className="card session-queue" aria-label="会话队列">
    <div className="section-head">
      <h2>会话队列</h2>
      <div className="section-actions">
        {queue?.paused && <button disabled={!canChange || host.queueControlsAvailable && !queue.pauseVersion}
          onClick={() => { if (target) void host.resumeQueue(target, queue.pauseVersion); }}>恢复队列</button>}
        <button className="ghost" disabled={!host.online || queueState.status === "loading"} onClick={() => void loadQueue()}>刷新队列</button>
      </div>
    </div>
    {queue?.paused && <p role="status">队列已暂停。</p>}
    {queueWriting && <p className="muted" role="status">正在等待 Host 确认…</p>}
    {host.queueError && <p className="error" role="alert">{host.queueError}</p>}
    {queueState.status === "loading" && !queue && <p className="muted" role="status">正在读取会话队列…</p>}
    {queueState.error && <p className="error" role="alert">会话队列读取失败。{queueState.error}</p>}
    {queueState.status === "ready" && queue?.items.length === 0 && <p className="muted">队列为空。</p>}
    {queue && queue.items.length > 0 && <ul className="attention-list">
      {queue.items.map((item) => {
        const editing = edit?.queueId === item.queueId ? edit : undefined;
        const editable = host.queueControlsAvailable && item.state === "queued" && item.itemRevision !== undefined;
        const matchesRevision = editable && item.itemRevision === editing?.itemRevision;
        const up = editable ? queueMoveAnchor(queue.items, item.queueId, "up") : undefined;
        const down = editable ? queueMoveAnchor(queue.items, item.queueId, "down") : undefined;
        const originalTurn = item.turnId;
        const move = (beforeQueueId: string | null | undefined) => {
          if (target && queue.queueVersion && beforeQueueId !== undefined) void host.moveQueueItem(target, item.queueId, beforeQueueId, queue.queueVersion);
        };
        return <li key={item.queueId} data-queue-id={item.queueId}>
          <div>
            <strong>{stateLabel[item.state]}</strong>
            <small><time dateTime={item.queuedAt}>{new Date(item.queuedAt).toLocaleString()}</time> · <code title={item.queueId}>{item.queueId.slice(0, 8)}</code></small>
            {item.promptExcerpt && <small className="task-excerpt">{item.promptExcerpt}</small>}
            {item.reasonCode && <small>{item.reasonCode}</small>}
            {originalTurn && <small>原轮次 <code>{originalTurn}</code></small>}
            {editing && <form className="queue-edit" onSubmit={(event) => {
              event.preventDefault();
              if (!target || !canChange || !matchesRevision || !editing.prompt.trim()) return;
              void host.editQueueItem(target, item.queueId, editing.itemRevision, editing.prompt).then((result) => {
                if (result) setEdit((current) => current === editing ? undefined : current);
              });
            }}>
              <label className="field-label">新的排队指令<textarea value={editing.prompt} maxLength={16 * 1024} disabled={queueWriting}
                onChange={(event) => setEdit({ ...editing, prompt: event.target.value })}/></label>
              {!editable ? <small>此任务当前不可编辑。</small> : !matchesRevision && <small>队列项已更新。请核对当前内容，再继续编辑。</small>}
              <div className="section-actions">
                {editable && !matchesRevision && <button type="button" className="ghost" disabled={!canChange}
                  onClick={() => { if (item.itemRevision !== undefined) setEdit({ ...editing, itemRevision: item.itemRevision }); }}>核对新版本</button>}
                <button type="submit" disabled={!canChange || !matchesRevision || !editing.prompt.trim()}>保存排队指令</button>
                <button type="button" className="ghost" disabled={queueWriting} onClick={() => setEdit(undefined)}>取消编辑</button>
              </div>
            </form>}
          </div>
          <div className="section-actions queue-actions">
            {editable && !editing && <button className="ghost" disabled={!canChange} onClick={() => {
              if (item.itemRevision !== undefined) setEdit({ queueId: item.queueId, itemRevision: item.itemRevision, prompt: "" });
            }}>编辑排队</button>}
            {editable && <>
              <button className="ghost" disabled={!canChange || !queue.queueVersion || up === undefined} onClick={() => move(up)}>上移</button>
              <button className="ghost" disabled={!canChange || !queue.queueVersion || down === undefined} onClick={() => move(down)}>下移</button>
            </>}
            {(item.state === "queued" || item.state === "blocked") && <button className="ghost" disabled={!canWrite}
              onClick={() => { if (target) void host.cancelQueueItem(target, item.queueId); }}>取消排队</button>}
            {originalTurn && <button className="ghost" onClick={() => host.focusTimelineTurn(item.sessionId, originalTurn)}>查看原轮次</button>}
          </div>
        </li>;
      })}
    </ul>}
  </section>;
}
