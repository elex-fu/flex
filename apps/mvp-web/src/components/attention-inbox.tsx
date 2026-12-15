import { useCallback, useEffect, useRef, useState } from "react";
import { ClientError } from "@flyx/client-core";
import type { AttentionSummary } from "@flyx/mvp-protocol";
import type { useHost } from "../use-host.js";
import { actionableAttention, webAttentionClient } from "../web-attention.js";

type InboxEntry = { item: AttentionSummary; after: number };
type InboxState = {
  status: "idle" | "loading" | "ready" | "error";
  entries: InboxEntry[];
  nextAfter?: number;
  error?: string;
};
const kindLabel: Record<AttentionSummary["kind"], string> = {
  approval: "待审批", question: "待回答", recovery_blocked: "恢复核对", completion: "已完成",
};

export function AttentionInbox({ host, hostId }: { host: ReturnType<typeof useHost>; hostId: string }) {
  const { client, online, isCurrentHost, openAttention, typedInteractionsAvailable } = host;
  const generation = host.connection.transportGeneration;
  const [state, setState] = useState<InboxState>({ status: "idle", entries: [] });
  const operation = useRef(0);
  const busy = useRef(false);
  const expanded = useRef(false);
  const read = useCallback(async (after = 0) => {
    if (!online || busy.current || !isCurrentHost(hostId, generation)) return;
    const request = ++operation.current;
    const current = () => request === operation.current && isCurrentHost(hostId, generation);
    busy.current = true;
    expanded.current = after > 0;
    setState((previous) => ({ ...previous, status: "loading" }));
    try {
      const clientAttention = webAttentionClient(client, hostId);
      let cursor = after, hasMore = false;
      let entries: InboxEntry[] = [];
      // A page of completions or obsolete requests should not hide the next actionable page.
      for (let pageNumber = 0; pageNumber < 3; pageNumber++) {
        const page = await clientAttention.listActionable({ after: cursor, limit: 50, includeAcknowledged: true });
        if (!current()) return;
        if (page.hasMore && page.nextAfter <= cursor) throw new Error("ATTENTION_CURSOR_INVALID");
        const pageAfter = cursor;
        cursor = page.nextAfter;
        hasMore = page.hasMore;
        entries = page.items.filter((item) => actionableAttention(item) && (typedInteractionsAvailable || item.kind === "recovery_blocked"))
          .map((item) => ({ item, after: pageAfter }));
        if (entries.length || !hasMore) break;
      }
      setState((previous) => ({ status: "ready", entries: after ? [...previous.entries, ...entries] : entries, ...(hasMore ? { nextAfter: cursor } : {}) }));
    } catch (cause) {
      if (current()) setState((previous) => ({ ...previous, status: "error", error: cause instanceof ClientError && ["FORBIDDEN", "SCOPE_REQUIRED"].includes(cause.code)
        ? "当前设备没有读取 Host 待办的权限。" : "读取 Host 待办失败，请重试。" }));
    } finally {
      if (request === operation.current) busy.current = false;
    }
  }, [client, generation, hostId, isCurrentHost, online, typedInteractionsAvailable]);

  useEffect(() => {
    const refresh = () => { if (!expanded.current && document.visibilityState !== "hidden") void read(); };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => {
      operation.current++;
      busy.current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [read]);
  const interactionRevision = host.interactionState.value?.sourceRevision;
  useEffect(() => { if (interactionRevision !== undefined && !expanded.current) void read(); }, [interactionRevision, read]);

  const visible = online ? state.entries.filter(({ item }) => actionableAttention(item)) : [];
  const opening = host.attentionFocus?.status === "opening";
  return <section className="card attention-inbox" aria-label="Host 待办">
    <div className="section-head"><h2>Host 待办</h2><button className="ghost" disabled={!online || state.status === "loading"} onClick={() => void read()}>刷新待办</button></div>
    {!online && <p className="muted">连接此 Host 后查看待办。</p>}
    {online && state.status === "loading" && <p className="muted" role="status">正在读取待办…</p>}
    {online && state.status === "error" && <p className="error" role="alert">{state.error}</p>}
    {online && state.status === "ready" && visible.length === 0 && <p className="muted">{state.nextAfter === undefined ? "当前没有待处理请求。" : "这一页没有待处理请求。"}</p>}
    {visible.length > 0 && <ul className="attention-list">
      {visible.map(({ item, after }) => <li key={item.attentionId}>
        <div><strong>{kindLabel[item.kind]}</strong><small>{host.sessionOverviewState.rows.find((row) => row.sessionId === item.sessionId)?.title || item.sessionId}</small></div>
        <button className="ghost" disabled={opening || state.status === "error"} onClick={() => void openAttention(item, after)}>{item.kind === "recovery_blocked" ? "打开恢复核对" : "打开请求"}</button>
      </li>)}
    </ul>}
    {online && state.nextAfter !== undefined && <button className="ghost" disabled={state.status === "loading"} onClick={() => void read(state.nextAfter)}>更多待办</button>}
  </section>;
}
