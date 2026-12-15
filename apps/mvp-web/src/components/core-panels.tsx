import { useEffect, useMemo, useState } from "react";
import { checkpointReferences, type CoreControls, type CoreControlState } from "@flyx/client-core";
import type { CheckpointFileContent, CheckpointRevertOperation } from "@flyx/mvp-protocol";
import type { useHost } from "../use-host.js";
import { useCoreControls } from "../use-core-controls.js";
import { SessionChildTasks } from "./session-child-tasks.js";
import { isRecord } from "../timeline.js";
import { WebSessionOverview } from "./session-overview.js";

function content(value: CheckpointFileContent): string {
  if (value.kind === "text") return value.text;
  if (value.kind === "absent") return "文件不存在";
  if (value.kind === "unsupported") return `无法读取：${value.reason}`;
  return `${value.binary ? "二进制内容" : "大文件内容"} · ${value.contentRef.bytes} bytes（内容引用）`;
}
const revertStages: Record<CheckpointRevertOperation["stage"], string> = {
  validated: "已核对回退范围",
  safety_captured: "已保存安全检查点",
  workspace_restored: "已恢复工作区和暂存区",
  provider_rewound: "Provider 会话已回退",
  projection_committed: "已提交回退后的会话视图",
  partial_failure: "部分步骤需要核对",
};
const revertStatuses: Record<CheckpointRevertOperation["status"], string> = {
  queued: "排队中",
  running: "进行中",
  blocked: "已阻塞",
  completed: "已完成",
  rolled_back: "已恢复至安全检查点",
};
export function CorePanels({ host }: { host: ReturnType<typeof useHost> }) {
  const { controls, state } = useCoreControls(host);
  return <CorePanelsView key={`${host.connection.profile?.hostId}:${host.selectedSessionId ?? ""}`} host={host} controls={controls} state={state} />;
}
export function CorePanelsView({ host, controls, state }: { host: ReturnType<typeof useHost>; controls: CoreControls; state: CoreControlState }) {
  const [workspaceId, setWorkspaceId] = useState(""), [providerId, setProviderId] = useState(""), [title, setTitle] = useState("");
  const [rename, setRename] = useState(""), [unknownAcknowledged, setUnknownAcknowledged] = useState(false);
  const [checkpointId, setCheckpointId] = useState(""), [layer, setLayer] = useState<"workspace" | "index">("workspace"), [confirmRevert, setConfirmRevert] = useState(false);
  const [repositoryId, setRepositoryId] = useState(""), [ref, setRef] = useState("HEAD");
  const [confirmWorktreeResume, setConfirmWorktreeResume] = useState(false);
  const selected = state.snapshot?.session;
  const online = host.online, synced = online && host.connection.sync === "synced", busy = Boolean(state.busy), writable = synced && !busy && host.deviceScopes.includes("session:write");
  const references = useMemo(() => checkpointReferences(host.items, host.selectedSessionId ?? ""), [host.items, host.selectedSessionId]);
  const turns = useMemo(() => references.filter((checkpoint) => checkpoint.phase === "after" && checkpoint.turnId && checkpoint.attemptId), [references]);
  const turn = turns.find((checkpoint) => checkpoint.checkpointId === checkpointId) ?? turns.at(-1);
  const currentReadiness = state.readiness?.workspaceId === workspaceId && state.readiness.providerInstanceId === providerId ? state.readiness : undefined;
  const recovery = state.recovery;
  const evidenceCurrent = recovery && Date.parse(recovery.expiresAt) > Date.now();
  const revert = state.revert;
  const revertEvidence = state.revertEvidence;
  const revertEvidenceCurrent = revertEvidence && Date.parse(revertEvidence.expiresAt) > Date.now();
  const repositories = [...new Map(state.workspaces.map((workspace) => [workspace.repositoryId, workspace])).values()];
  const sessionCommands = host.pendingCommands.filter((command) => isRecord(command.payload) && command.payload.sessionId === host.selectedSessionId);
  useEffect(() => { setRename(selected?.title ?? ""); }, [selected?.sessionId, selected?.revision]);
  useEffect(() => { setUnknownAcknowledged(false); }, [recovery?.evidenceId]);
  useEffect(() => { setConfirmRevert(false); }, [state.preview?.planId, revertEvidence?.evidenceId, host.selectedSessionId]);
  useEffect(() => { setConfirmWorktreeResume(false); }, [state.worktreeOperation?.inspection?.evidenceId, host.selectedSessionId]);
  useEffect(() => {
    setWorkspaceId((old) => state.workspaces.some((workspace) => workspace.workspaceId === old) ? old : selected?.workspaceId ?? state.workspaces[0]?.workspaceId ?? "");
    setProviderId((old) => state.providers.some((provider) => provider.providerInstanceId === old) ? old : selected?.providerInstanceId ?? state.providers[0]?.providerInstanceId ?? "");
    setRepositoryId((old) => state.workspaces.some((workspace) => workspace.repositoryId === old) ? old : state.workspaces[0]?.repositoryId ?? "");
  }, [state.workspaces, state.providers, selected?.workspaceId, selected?.providerInstanceId]);
  const selectCreated = async (operation: Promise<{ sessionId: string } | undefined>) => { const session = await operation; if (session) await host.selectSession(session.sessionId); };
  return <div className="core-panels">
    <section className="card" aria-label="会话与资源"><div className="section-head"><h2>会话与资源</h2><button className="ghost" disabled={!online || busy || !controls.supports("sessions")} onClick={() => void (state.includeArchived ? controls.refresh() : controls.refreshResources())}>刷新资源与状态</button></div>
      {host.connection.profile && host.sessionOverviewState.status !== "unsupported" && <WebSessionOverview host={host} />}
      {!controls.supports("sessions") ? online && <p>此 Host 未提供会话目录能力。请升级 Host 后管理会话与已登记资源。</p> : <>
        {!host.deviceScopes.includes("session:write") && <p className="muted">此设备只有读取权限。请在 Host 授予 session:write 后管理会话或执行恢复。</p>}
        <label className="field-label"><input type="checkbox" checked={state.includeArchived} disabled={!online || busy} onChange={(event) => void controls.refresh(event.target.checked)} />显示已归档会话</label>
        {state.includeArchived && <>
          <ul className="core-session-list">{state.sessions.filter((session) => session.status === "archived").map((session) => <li key={session.sessionId}>
            <button className={session.sessionId === host.selectedSessionId ? "primary" : "ghost"} disabled={!online || busy}
              onClick={() => void host.selectSession(session.sessionId)}>{session.title || "未命名会话"}</button>
            <small>{session.provider} · 已归档</small>
          </li>)}</ul>
          {state.nextSessionId && <button className="ghost" disabled={!online || busy} onClick={() => void controls.refresh(true, true)}>继续查找归档会话</button>}
        </>}
        {selected && <div className="core-group"><p>当前绑定：{state.workspaces.find((workspace) => workspace.workspaceId === selected.workspaceId)?.label ?? "已登记工作区"} · {selected.provider}。改用其他 Provider 时请新建会话。</p><label className="field-label">会话名称<input value={rename} maxLength={256} onChange={(event) => setRename(event.target.value)} /></label><div className="section-actions"><button className="ghost" disabled={!writable || rename === selected.title} onClick={() => void controls.changeSession("rename", rename)}>保存名称</button><button className="ghost" disabled={!writable || selected.activityState !== "idle"} onClick={() => void controls.changeSession(selected.status === "archived" ? "unarchive" : "archive")}>{selected.status === "archived" ? "取消归档" : "归档会话"}</button><button className="ghost" disabled={!writable || selected.activityState !== "idle" || selected.residency === "unloaded"} onClick={() => void controls.changeSession("closeRuntime")}>关闭运行时</button></div><p className="muted">关闭运行时后保留会话历史。进行中的任务需要先中止；归档不会中止任务。</p></div>}
        <form className="core-group" onSubmit={(event) => { event.preventDefault(); void selectCreated(controls.createSession(workspaceId, providerId, title.trim() || "Untitled session")); }}><h3>新建会话</h3>
          <label className="field-label">已登记工作区<select value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)}>{state.workspaces.map((workspace) => <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.label} · {workspace.kind} · {workspace.state}</option>)}</select></label>
          <label className="field-label">Provider<select value={providerId} onChange={(event) => setProviderId(event.target.value)}>{state.providers.map((provider) => <option key={provider.providerInstanceId} value={provider.providerInstanceId}>{provider.provider} · {provider.state} · {provider.verification.state}</option>)}</select></label>
          <label className="field-label">新会话名称<input value={title} maxLength={256} onChange={(event) => setTitle(event.target.value)} /></label>
          <p className="muted">选择资源和创建会话只登记绑定；发送任务时才启动 Provider。</p>
          <div className="section-actions"><button type="button" className="ghost" disabled={!online || busy || !workspaceId || !providerId} onClick={() => void controls.readiness(workspaceId, providerId)}>核对执行条件</button><button type="submit" disabled={!writable || !workspaceId || !providerId}>创建并选择会话</button></div>
          {currentReadiness && <p role="status">可读：{online ? "已连接" : "离线缓存"} · {synced ? "执行状态" : "上次核对的执行状态"}：{currentReadiness.hostState} · {currentReadiness.reasonCodes.length ? `待处理：${currentReadiness.reasonCodes.join("、")}。请在 Host 本地验证与激活资源。` : `能力：${currentReadiness.capabilities.join("、") || "尚无已验证执行能力"}`}{currentReadiness.validUntil ? ` · 验证有效期 ${new Date(currentReadiness.validUntil).toLocaleString()}` : ""}</p>}
        </form>
      </>}
    </section>
    {host.childTaskFocus && <SessionChildTasks key={host.childTaskFocus.parentTurnId} host={host} focus={host.childTaskFocus}
      workspaces={state.workspaces} parentWorkspaceId={selected?.workspaceId}/>}
    {host.selectedSessionId && <section id="session-recovery" tabIndex={-1} className="card" aria-label="恢复核对"><div className="section-head"><h2>恢复核对</h2><button className="ghost" disabled={!online || busy || !controls.supports("recovery") || !state.snapshot?.activeTurn} onClick={() => void controls.inspectRecovery()}>检查原执行</button></div>
      {!controls.supports("recovery") ? <p>此 Host 未提供恢复核对能力。请在电脑端核对原任务后升级 Host。</p> : <>
        <p>{synced ? "当前权威状态" : "上次核对状态（离线或同步中）"}：{selected?.activityState ?? "尚未读取"} · {selected?.residency ?? ""}</p>
        {!state.snapshot?.activeTurn && <p className="muted">当前快照没有待核对的原 Turn。</p>}
        {recovery && <div><p>进程：{recovery.processState}{recovery.processStopScope === "managed_process_group" ? "（受管进程组）" : ""} · 工作区：{recovery.workspaceState} · Provider：{recovery.nativeState}{recovery.nativeOutcome ? ` · 终态 ${recovery.nativeOutcome}` : ""}</p><p className="muted">证据采集于 {new Date(recovery.observedAt).toLocaleString()}，{evidenceCurrent ? "尚在有效期" : "已过期，请重新检查"}。</p>
          {recovery.nextSteps.includes("local_inspection") && <p className="error">Host 要求本地检查。请在电脑核对原进程和工作区；无法从远程推断任务已停止。</p>}
          {recovery.nextSteps.includes("acknowledge") && <label className="field-label"><input type="checkbox" checked={unknownAcknowledged} onChange={(event) => setUnknownAcknowledged(event.target.checked)} />我确认原执行结果仍未知；接受 Host 提供的未知结果确认操作。</label>}
          <div className="section-actions">{recovery.nextSteps.includes("inspect") && <button className="ghost" disabled={!online || busy} onClick={() => void controls.inspectRecovery({ sessionId: recovery.sessionId, turnId: recovery.turnId, ...(recovery.attemptId ? { attemptId: recovery.attemptId } : {}) })}>重新检查证据</button>}{recovery.nextSteps.includes("reconcile") && <button disabled={!writable || !evidenceCurrent} onClick={() => void controls.recover("reconcile", false, recovery.evidenceId)}>按此证据核对终态</button>}{recovery.nextSteps.includes("acknowledge") && <button className="danger" disabled={!writable || !evidenceCurrent || !unknownAcknowledged} onClick={() => void controls.recover("acknowledge", unknownAcknowledged, recovery.evidenceId)}>确认未知结果</button>}</div>
        </div>}
        {state.recoveryOperation && <p role="status">恢复操作：{state.recoveryOperation.state} · gate {state.recoveryOperation.gate}。已请求重新读取 Host 权威快照。</p>}
      </>}
    </section>}
    {host.selectedSessionId && <section className="card" aria-label="Turn 变更与回退"><h2>Turn 变更与回退</h2>
      {!controls.supports("diff") ? <p>此 Host 未提供检查点 Diff。现有 Workspace Diff 可查看当前未提交变更。</p> : <>
        <p className="muted">比较任务开始与结束时的文件状态，仅表示时间边界，不归因于单个工具。</p>
        {turns.length ? <><label className="field-label">任务边界<select value={turn?.checkpointId ?? ""} onChange={(event) => { setCheckpointId(event.target.value); setConfirmRevert(false); }}>{turns.map((checkpoint, index) => <option key={checkpoint.checkpointId} value={checkpoint.checkpointId}>任务 {index + 1} · {new Date(checkpoint.capturedAt).toLocaleString()} · {checkpoint.status}</option>)}</select></label><label className="field-label">文件层<select value={layer} onChange={(event) => setLayer(event.target.value as "workspace" | "index")}><option value="workspace">工作区</option><option value="index">暂存区</option></select></label><button className="ghost" disabled={!online || busy || !turn} onClick={() => { if (turn?.turnId && turn.attemptId) void controls.turnDiff(turn.turnId, turn.attemptId, layer); }}>查看所选任务 Diff</button></> : <p>当前 Timeline 窗口没有任务检查点。完成一个启用检查点的任务，或读取更早的 Timeline 后再查看。</p>}
        {state.diff && <div className="core-group"><p>{state.diff.status} · 开始 {state.diff.before.status} / 结束 {state.diff.after.status} · {state.diff.totalFiles} 个文件</p>{state.diff.unavailableReason && <p className="error">{state.diff.unavailableReason}</p>}{[...state.diff.warnings, ...state.diff.before.warnings, ...state.diff.after.warnings, ...state.diff.unsupported.map((item) => `${item.path ?? "文件"}: ${item.reason}`)].map((warning, index) => <p className="error" key={index}>{warning}</p>)}<ul className="file-list">{state.diff.files.map((file) => <li key={file.fileId}><button className="ghost" disabled={!online || busy || state.diff?.status !== "available"} onClick={() => void controls.readFile(file.fileId)}>{file.path} · {file.status}</button>{file.unsupported && <small>{file.unsupported}</small>}</li>)}</ul>{state.diff.nextCursor && <button className="ghost" disabled={!online || busy} onClick={() => { const before = state.diff?.before; if (before?.turnId && before.attemptId) void controls.turnDiff(before.turnId, before.attemptId, state.diff!.layer, true); }}>读取更多文件</button>}
          {state.file && <article><h3>{state.file.file.path}</h3>{(["patch", "before", "after"] as const).map((part) => <details key={part} open={part === "patch"}><summary>{({ patch: "文件 Diff", before: "之前", after: "之后" })[part]}</summary><pre>{state.fileContents?.[part] ?? content(state.file![part])}</pre>{state.file![part].kind === "contentRef" && state.fileContents?.[part] === undefined && <button className="ghost" disabled={!online || busy} onClick={() => void controls.readFileContent(part)}>读取并验证完整内容</button>}</details>)}</article>}
          <div className="section-actions"><button className="ghost" disabled={!online || busy || state.diff.before.status !== "complete"} onClick={() => void controls.previewRevert(state.diff!.before.checkpointId)}>预览回到任务之前</button><button className="ghost" disabled={!online || busy || state.diff.after.status !== "complete"} onClick={() => void controls.previewRevert(state.diff!.after.checkpointId)}>预览回到任务之后</button></div>
        </div>}
        {state.preview && <div className="core-group"><h3>回退预览</h3><p>{state.preview.supported ? "可支持的预览" : "当前不可完整回退"} · {state.preview.totalFiles} 个文件 · 到期 {new Date(state.preview.expiresAt).toLocaleString()}</p><ul className="file-list">{state.preview.files.map((file) => <li key={`${file.layer}:${file.fileId}`}>{file.layer} · {file.path} · {file.action}{file.reason ? ` · ${file.reason}` : ""}</li>)}</ul>{state.preview.unsupported.map((file, index) => <p className="error" key={index}>{file.path}：{file.reason}</p>)}{state.preview.nextCursor && <button className="ghost" disabled={!online || busy} onClick={() => void controls.morePreview()}>读取剩余预览</button>}{controls.supports("revert") ? <><label className="field-label"><input type="checkbox" checked={confirmRevert} onChange={(event) => setConfirmRevert(event.target.checked)} />已核对预览，确认回退文件、暂存区与 Provider 会话。</label><button className="danger" disabled={!writable || !state.preview.supported || !confirmRevert || Boolean(state.preview.nextCursor) || Date.parse(state.preview.expiresAt) <= Date.now()} onClick={() => void controls.executeRevert(confirmRevert, state.preview!.planId)}>执行完整回退</button></> : <p>Host 未提供完整回退能力。请在电脑端核对该 Provider 的回退支持。</p>}</div>}
        {sessionCommands.filter((command) => command.method.startsWith("checkpoint.") && isRecord(command.result) && typeof command.result.operationId === "string").map((command) => <button className="ghost" key={command.commandId} disabled={!online || busy} onClick={() => void controls.inspectRevert((command.result as { operationId: string }).operationId, false)}>核对回退操作进度 · {command.method}</button>)}
        {revert && <div className="core-group">
          <h3>回退操作进度</h3>
          <p role="status">{revertStatuses[revert.status]} · {revert.status === "blocked" && revert.stage !== "partial_failure" ? "最近确认阶段为" : ""}{revertStages[revert.stage]} · 已应用 {revert.appliedSteps}/{revert.totalSteps} 步{revert.errorCode ? ` · ${revert.errorCode}` : ""}</p>
          <p className="muted">范围：{revert.mode === "revert" ? "文件、暂存区与 Provider 会话" : "工作区与暂存区"}{revert.safetyCheckpointId ? " · 安全检查点已保存" : ""}</p>
          <div className="section-actions">
            <button className="ghost" disabled={!online || busy} onClick={() => void controls.inspectRevert(revert.operationId, false)}>重新读取进度</button>
            {revert.status === "blocked" && <button className="ghost" disabled={!writable} onClick={() => void controls.inspectRevert(revert.operationId)}>检查当前操作与安全点</button>}
          </div>
          {revertEvidence?.reason && <p>{revertEvidence.reason}</p>}
          {revertEvidence && <>
            <label className="field-label"><input type="checkbox" checked={confirmRevert} onChange={(event) => setConfirmRevert(event.target.checked)} />确认使用本次检查证据执行所选恢复操作。</label>
            <div className="section-actions">
              {revertEvidence.resumable && <button disabled={!writable || !revertEvidenceCurrent || !confirmRevert} onClick={() => void controls.recoverRevert("resumeVerified", confirmRevert, revertEvidence.evidenceId)}>继续已验证回退</button>}
              {revertEvidence.safetyRollbackAvailable && <button className="danger" disabled={!writable || !revertEvidenceCurrent || !confirmRevert} onClick={() => void controls.recoverRevert("rollbackToSafety", confirmRevert, revertEvidence.evidenceId)}>恢复安全检查点</button>}
            </div>
          </>}
        </div>}
      </>}
    </section>}
    {host.selectedSessionId && <section className="card" aria-label="隔离工作区"><div className="section-head"><h2>隔离工作区</h2><button className="ghost" disabled={!online || busy || !controls.supports("worktrees")} onClick={() => void controls.listWorktrees()}>刷新工作区</button></div>
      {!controls.supports("worktrees") ? <p>此 Host 未提供托管 Worktree。可在上方选择现有已登记工作区创建会话。</p> : <>
        <form onSubmit={(event) => { event.preventDefault(); void controls.createWorktree(repositoryId, ref); }}><label className="field-label">已登记仓库<select value={repositoryId} onChange={(event) => setRepositoryId(event.target.value)}>{repositories.map((workspace) => <option key={workspace.repositoryId} value={workspace.repositoryId}>{workspace.label}</option>)}</select></label><label className="field-label">仓库引用<input value={ref} onChange={(event) => setRef(event.target.value)} maxLength={256} placeholder="HEAD 或 refs/heads/main" /></label><p className="muted">创建使用托管目录与自动分支。工作区完成后，单独确认创建会话；发送任务时才启动 Provider。</p><button disabled={!writable || !repositoryId || !ref || selected?.activityState !== "idle"}>创建隔离工作区</button></form>
        {state.flows.map((flow) => <div className="core-group" key={flow.command.commandId}><h3>隔离工作区创建</h3><p>工作区回执：{flow.command.state}{flow.command.outcomeUnknown ? " · 结果未知" : ""}{flow.result ? ` · ${flow.result.operation.stage} / ${flow.result.operation.state}` : ""}</p><p>会话回执：{flow.sessionCommand ? `${flow.sessionCommand.state}${flow.sessionCommand.outcomeUnknown ? " · 结果未知" : ""}` : "尚未创建"}</p><div className="section-actions"><button className="ghost" disabled={!online || busy} onClick={() => void controls.checkWorktree(flow.command.commandId)}>核对原工作区操作</button>{flow.sessionCommand && <button className="ghost" disabled={!online || busy} onClick={() => void controls.reviewReceipt(flow.sessionCommandId)}>核对原会话回执</button>}<button disabled={!writable || !providerId || flow.result?.operation.state !== "completed" || flow.result.worktree.state !== "active"} onClick={() => void selectCreated(controls.continueWorktree(flow.command.commandId, providerId, title.trim() || "Isolated session"))}>{flow.sessionCommand ? "读取原会话并选择" : "使用上方 Provider 创建会话"}</button></div><small>两次操作分别保存回执。超时或刷新后只核对原命令，不创建第二份资源。</small></div>)}
        <ul className="core-session-list">{state.worktrees.map((worktree) => <li key={worktree.worktreeId}><span>{worktree.branchName ?? "独立工作区"} · {worktree.state}</span><button className="ghost" disabled={!writable || !["active", "archived"].includes(worktree.state)} onClick={() => void controls.changeWorktree(worktree.state === "archived" ? "restore" : "archive", worktree.worktreeId)}>{worktree.state === "archived" ? "恢复工作区" : "归档工作区"}</button></li>)}</ul>{state.nextWorktreeId && <button className="ghost" disabled={!online || busy} onClick={() => void controls.listWorktrees(true)}>读取更多工作区</button>}
        {sessionCommands.filter((command) => command.method.startsWith("worktree.") && isRecord(command.result) && isRecord(command.result.operation) && typeof command.result.operation.operationId === "string").map((command) => <button className="ghost" key={command.commandId} disabled={!online || busy} onClick={() => void controls.inspectWorktree((command.result as { operation: { operationId: string } }).operation.operationId)}>检查原工作区操作 · {command.method}</button>)}
        {state.worktreeOperation && <div className="core-group"><h3>工作区操作进度</h3><p role="status">{state.worktreeOperation.operation.state} · {state.worktreeOperation.operation.stage}{state.worktreeOperation.operation.errorCode ? ` · ${state.worktreeOperation.operation.errorCode}` : ""}</p><div className="section-actions"><button className="ghost" disabled={!online || busy} onClick={() => void controls.inspectWorktree(state.worktreeOperation!.operation.operationId)}>只读核对原操作</button>{["failed", "outcome_unknown"].includes(state.worktreeOperation.operation.state) && <button className="ghost" disabled={!writable} onClick={() => void controls.reconcileWorktree()}>采集原操作恢复证据</button>}</div>{state.worktreeOperation.inspection && <><p>原生产者{state.worktreeOperation.inspection.producerStopped ? "已停止" : "未证实停止"} · 观测 {state.worktreeOperation.inspection.observed}{state.worktreeOperation.inspection.errorCode ? ` · ${state.worktreeOperation.inspection.errorCode}` : ""}</p>{state.worktreeOperation.inspection.canResume && <><label className="field-label"><input type="checkbox" checked={confirmWorktreeResume} onChange={(event) => setConfirmWorktreeResume(event.target.checked)} />确认使用本次证据继续原工作区操作。</label><button className="danger" disabled={!writable || !confirmWorktreeResume || Date.parse(state.worktreeOperation.inspection.expiresAt) <= Date.now()} onClick={() => void controls.resumeWorktree(confirmWorktreeResume, state.worktreeOperation!.inspection!.evidenceId)}>继续原操作</button></>}</>}</div>}
      </>}
    </section>}
    {state.busy && <p role="status">正在核对 Host：{state.busy}</p>}{state.error && <p role="alert" className="error">{state.error}</p>}
  </div>;
}
