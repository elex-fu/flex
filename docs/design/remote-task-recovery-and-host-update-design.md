# Flyx 远程任务、原执行恢复与 Host 更新技术方案

2026-11-25 · 复用优先修订

## 1. 交付目标

让一条已配置的 Autoloop 规则通过 Flyx 在受管 Worktree 上执行，Web 或手机处理原生审批。Host 被强杀后，仍能核对原 Turn、Worktree 和交付回执。能证明完成的操作按原记录结算，证据不足的操作保留原 ID 和阻塞原因。

同时改善日常使用中的三个入口：手机从已配对 Host 发任务和找审批，Web 与手机打开会话后准确同步，Web 回退面板清楚显示已做到哪一步。Host 更新能力交付到本地候选预检，由现有维护流程负责实际切换。

## 2. 复用审查

| 原方案的增量 | 当前已有基础 | 修订后 |
| --- | --- | --- |
| 新任务入口、待审批页和任务详情 | 手机已有建会话、任务编辑器、审批卡、Attention、命令回执核对及自动化「打开会话」。 | 在原入口串流程。优先改善从自动化轮次和 Attention 进入原会话后找到审批的操作。 |
| Router 按每次派工创建 Worktree | Router 已可绑定现有 Workspace。Worktree 创建和恢复已有受管服务，写 RPC 要求真实设备 lease。 | 验收前用现有 Worktree 操作创建一次，将其 Workspace 绑定给隔离规则。这样可以检验原 Worktree 的重启读回，且 Worker 无需扩大权限。 |
| 执行摘要 RPC、独立交付 ID 和统一任务状态 | `RouterHandoffs` 已有按 run/attempt 存储的 Session、Workspace、Turn、待交结果和 `deliveredAt`。自动化面板已有追踪和原会话跳转。 | 由现有原记录组合证据。首次验收覆盖同一 attempt，精确核对使用现有 handoff 查询。用户端先采用自动化面板、会话和已有命令详情。 |
| 增加 Thread 协议、持久缓存和游标规则 | `session.openView`、Timeline、`SessionReplica` 和 `TimelineReconciler` 已实现固定 watermark、回填和跨代隔离。 | 保留共享同步链，只修复跨端验收复现的问题。 |
| 回退进度 RPC、阶段数组和手机回退执行 | Web 已展示 `stage`、`status`、步骤数、错误和可用恢复动作。 | 在同一面板用现有字段解释进度及恢复范围。手机沿用已有会话、Diff 和执行恢复入口。 |
| 更新 launcher、更新记录和远程进度 | Host Operations 已有固定构建启动、Doctor、一致性 Backup、Validate 和防护性 Restore。 | 用现有入口组成一条本地预检流程，报告绑定确切候选和备份。 |

Paseo 提供的是短路径的远端操作和按原执行身份找回记录。T3 Code 提供的是订阅生命周期、检查点和候选隔离预检。Flyx 已有对应运行底座，本次优化集中在入口连通、结果表述和端到端证据。 [Paseo Agent 生命周期](../../../paseo/docs/agent-lifecycle.md) · [Paseo Hub](../../../paseo/docs/hub.md) · [T3 Code 连接与订阅](../../../t3code/docs/internals/09_connection-runtime.md) · [T3 Code Host 更新](../../../t3code/docs/internals/07_server-updates.md)

## 3. 第一条 Autoloop 恢复链

### 3.1 准备与执行

1. **固定候选。** 选择一个明确构建，用现有 Host 入口在隔离数据库启动，绑定一条 Router 规则、一个 Codex 实例和一个由设备事先创建的受管 Worktree。记下创建命令、Worktree operation ID 与 Workspace ID。规则的 cwd 和 Host 的绑定须指向同一个 checkout。用现有兼容证据激活执行。Worker capacity 使用现有配置设为 1。
2. **通过原入口派单。** 用现有 Autoloop 规则触发。Web 与手机从自动化面板打开原 Session。保留现有 handoff、稳定命令 ID 和 claim 语义。直接从手机发普通任务时，复用移动端现有 Workspace／Provider 选择、建会话和编辑器流程。
3. **用原卡片审批。** 沿用 `Interaction`、`interaction.respondApproval` 和 Outbox，按现有条件核对当前 Session、Turn、Interaction 版本、权限、时限和运行时。需要业务回答时用现有 Autoloop 卡片。设备同时操作时，原 Timeline 展示 Host 已交付的决定及确认状态，各设备用自己的原命令核对回执。设备重开后使用原命令的「核对结果」。过期或版本冲突时刷新当前会话的审批状态。
4. **核对候选。** 通过已有项目 Skill 和 `local-delivery.mjs` 运行可信的本地检查策略，并保留原 JSON 证据。证据已经包含 HEAD、候选内容、暂存区和策略摘要。验收核对证据文件的结束状态和摘要，绑定本轮 checkout 与原 Turn。模型文字及 Router 的 done 各自可以展示，候选检查是否通过由原检查证据说明。
5. **保存并交回。** Worker 沿用现有逻辑，在原 Turn、intent 和命令回执达到要求后把 `result` 写入 handoff。首次发送与重启后再发送使用同一已存结果。只有收到 Router 成功确认才写 `deliveredAt`。已有回执补正 Turn 仍按其原索引区分。检查证据用既有证据路径和指纹关联，首轮由验收记录核对。

[现有 Router 接入](autoloop-integration-plan.md) · [Worker](../../apps/mvp-host/src/automation/worker.ts) · [交付检查 Skill 说明](../examples/router-development/README.md) · [Issue #1 既有实测](../analysis/2026-11-19-github-issue-real-acceptance.md)

### 3.2 强杀后的三个原对象

| 对象 | 核对方式 |
| --- | --- |
| **原 Turn** | 用同一 `routerId / run / attempt` 读取 `RouterHandoffs.get`，以原 Session、Turn 和启动命令回执核对执行意图。同一会话可容纳多轮，验收记录明确指定原 attempt。未证实终态时沿用 Recovery 的 inspect/reconcile、停止证明和租约门。 |
| **原 Worktree** | 从 handoff 的 `workspaceId` 对回登记的 Worktree。以原创建者和 source Session，通过已有 `worktree.getOperation` 或 `worktree.getReceipt` 核对原操作 ID、原 checkout 和结果。 |
| **原交付回执** | 从原 handoff 读取已存 `result`，核对 Router 接收的原 body 与响应。ACK 丢失时使用原结果再交，依靠 Router 现有的幂等确认。Router 不可达时保留待交记录和原业务状态。 |

领取响应丢失使用原 claim。Host 重开先核对旧 handoff，原执行未知期间依赖既有 Worker 准入和 checkout 锁。Router 对不同内容返回冲突时，保留原结果与错误供对账。同一 run 的新 attempt 或同一 Session 的后续轮次均以各自原记录核对。

正式 Host 遇到退出进程遗留的 owner 时，使用本地 `owner reclaim` 复核原进程退出和执行日志，已结算后再走现有启动。原执行未结算或 owner 保留时，使用原 Session 与 Turn 进入 `recovery inspect`。Router 等待确认是独立的交付状态，可以从已存结果继续。 [Host 恢复运维](../host-operations.md#restart-an-exited-host)

Router 保存结果时，结束检查点仍可能写入中。`owner reclaim` 使用现有维护锁核对原 Turn 的终态回执、生产者停止证明和原 checkout 租约。证据齐全时，在原检查点记录上标记 `CAPTURE_INTERRUPTED` 并发布失败摘要，然后释放原租约和 Host owner。重启后继续补交已保存的同一结果。终态、停止或租约证据不足时，保留原记录和阻塞原因。 [离线恢复入口](../../apps/mvp-host/src/connectivity/recovery-cli.ts) · [检查点中断处置](../../apps/mvp-host/src/checkpoint/checkpoint-store.ts)

这是首轮恢复验证的范围。**预建 Worktree 的读回和 Worktree 创建途中崩溃是两个不同场景。** 已有 Worktree 回归负责验证受理后、派发前强杀。派发后证据缺失沿用 Worktree 的现有检查与恢复入口，保留 original operation。自动为每个 run 创建 Worktree 只有在实际需要并行隔离、固定工作区无法满足时再评估。

[Handoffs 持久对象](../../apps/mvp-host/src/automation/handoffs.ts) · [Worktree API](../../packages/mvp-protocol/src/worktree-api.ts) · [Autoloop 领取与回执协议](../../../agent-autoloop/docs/protocol.md) · [Worktree 既有验收](../analysis/2026-11-11-build-acceptance.md)

### 3.3 实测发现缺口后的修改上限

- **恢复缺口。** 在现有 Worker 的原命令、原 receipt 或 `result` 分支修补首个失败。若原 Worktree 无法从现有 Workspace 和 journal 唯一定位，只在现有 handoff 追加一个原 operation 引用，保留来源与权限。旧记录缺失引用时显示未能核实。
- **客户端缺口。** 先修正现有会话导航、卡片与回执状态。若用户实际无法从现有入口查看所属 attempt，优先考虑在现有自动化行上兼容投影一个原引用，并沿用现有 Router 所有权、Session ACL 和帧预算。历史 attempt 用实际证据或原工具诊断。手机规则触发超时走现有控制回执。当前上游触发没有幂等键，最近一条运行记录只能供人工比对。
- **交付证据缺口。** 若需从当前界面直达本地检查，优先在原交付结果上引用已有检查证据。脚本生成的 JSON 缺失、截断或仍是 running 时，结果待核对，由既有项目流程处理。自动化强制交付门留待确有项目要求时再接入现有策略。

## 4. 手机、Thread 和回退的局部优化

| 入口 | 实施检查 |
| --- | --- |
| **手机普通任务与审批** | 走 `NativeCorePanel`、原编辑器、`respondInteraction` 和 `reviewNativeReceipt`。优先验收建会话后编辑器可用、从原会话或 Attention 一步定位卡片、App 重开查询原回执。现有命令列表保留当前会话最近一条已结算的审批或回答，核对时刷新该会话。推送可达性用现有通道单独验证。 |
| **Thread 详情** | 用现有 `selectSession` 进入 `session.openView` 和 Timeline。同一连接上的晚到视图用 `timeline.unsubscribe` 释放相应订阅。检验快速切换、断线补齐和回退后的 epoch reset。列表沿用 Catalog 和 Attention，离线展示通过现有 replica 的 stale 状态。 |
| **回退进度** | Web 沿用 `checkpoint.getRevertOperation`、`checkpoint.inspectRevert` 和 `CoreControls`。手机可在已授权的 Session 读取原操作的阶段、阻塞原因和已应用步骤。恢复动作仍由原操作的检查证据与写入权限决定。 |

[移动端编辑器与审批](../../apps/mobile/App.tsx) · [已有命令核对](../../apps/mobile/src/runtime/receipt-review.ts) · [共享 Timeline](../../packages/client-core/src/timeline-reconciler.ts) · [已有 Web 回退面板](../../apps/mvp-web/src/components/core-panels.tsx)

### 同 Host 会话编排

Web 与手机使用同一会话队列。用户继续队列时携带当前暂停版本。编辑以队列项版本为条件，调序以当前队列顺序为条件。Host 在启动 Turn 的同一事务中再次核对队首、暂停和输入版本。原启动命令已有受理回执时，恢复先核对该回执及原 Turn。待确认的客户端命令沿用原回执查询。

支持精确中止的客户端提交当前显示的 `turnId`。Autoloop 停止任务时使用 handoff 关联的原 Turn 和原停止命令 ID。Host 在接受中止的事务里复核原 Turn。旧目标已结束时拒绝该请求，新一轮的执行及审批继续由其自身状态决定。

从父 Turn 创建子任务时，Host 在同一个事务中保存普通子 Session、子队列项、父子关联和创建回执。子任务继承 Provider，可使用父工作区或同仓库内已有的授权工作区。两个 Session 使用同一 checkout 时，子任务等待原工作区租约。父会话读取子任务的原队列和原启动回执，原执行结算后展示结果摘要和子会话入口。正文可沿原子会话打开。

[持久队列](../../apps/mvp-host/src/session/host-turn-queue.ts) · [父子任务协议](../../packages/mvp-protocol/src/child-task-api.ts)

### 会话目录订阅

桌面和手机先读取已授权的 `session.list`。订阅期间，Host 将同一批普通状态变化合并为最多 32 条 `SessionSummaryV2`，并在发出前复核租约和每条 Session 的读权限。客户端只更新已经显示的行，必要时按原 Session 读取 Attention。目录成员变更、帧超出限额、目录快照与增量重叠、连接换代时，沿用分页读取修复目录。可见目录维持定期核对，离线缓存标记为过期。进入任务时通过 `session.openView` 打开选中的原 Thread。

当前待办使用 `attention.list` 的 `actionableOnly` 筛选，Host 分页前跳过已结算、已过期和已替换的提醒，并复核原 Interaction 的状态及版本。打开旧推送或核对旧回执时使用原读取路径。

T3 Code 的 Shell 和 Thread 分流适合 Flyx 的长会话与多工作区界面。Paseo 的列表快照及过滤更新适合手机总览。Flyx 下一步可通过已有 Host 配对资料按 Host 聚合只读摘要，继续使用原连接所有者打开任务。跨 Host 派单需要确认目标 Host、原工作区授权和回执归属，当前优先验收同 Host 队列以及 Router 的原执行恢复。

[Host 目录订阅](../../apps/mvp-host/src/api/connection-gateway.ts) · [共享总览客户端](../../packages/client-core/src/session-overview.ts) · [Attention 读取](../host-attention.md)

### 对照能力与开发顺序

对照 T3 Code 的 `0e34fe98f2` 和 Paseo 的 `710851ccb`。T3 Code 的编排单元是 Environment 中的 Thread 和 Run。Paseo 的编排单元是已配对 Daemon 中的 Agent 和 Workspace。Flyx 的写入继续由目标 Host 管理，用 Session、Turn、Worktree 和命令回执关联运行。

| 维度 | T3 Code | Paseo | Flyx 的取舍 |
| --- | --- | --- | --- |
| 会话目录 | Shell 快照与变化流，独立管理同步状态 | 同一过滤范围的 Agent 快照及增删更新 | 当前 Host 按变化行更新，连接换代后分页核对。 |
| Thread 详情 | 订阅与缓存分别管理，按游标恢复 | Timeline 用 epoch 和序号补齐，按需读旧页 | 原 Session 通过 `session.openView` 打开，补测切换和回退后的游标一致性。 |
| 运行中控制 | 按 Run 指定 steer、restart、queue 等意图 | 按 Agent 和当前轮执行，取消由 Provider 证据收口 | 保留显式的继续当前轮和排下一轮。队列提升到当前轮需要目标 Turn 和原生能力同时成立。 |
| 子任务与工作区 | 子任务回传及跨 Environment 委派 | 子 Agent 可跟随父任务或脱离，保留其 Workspace | 同 Host 子任务绑定父 Turn、原队列和授权 Worktree，按原回执汇报结果。 |
| 多 Host | 每个 Environment 有独立连接和授权，Peer 转发到目标 | App 维护多个 Daemon 的运行状态 | 从配对资料按 Host 聚合只读当前任务，打开时选择原 Host。 |
| 手机接手 | 手机和桌面复用 Thread、审批、问题和 Provider 服务 | Expo 通知、设备可见性和冷启动路由 | 真机验收锁屏推送、双端先后审批、旧通知回原任务和原回执。 |
| 崩溃恢复 | 持久化续接意图，等激活后恢复满足条件的 Run | 持久化 Agent 身份、工作区和历史，按需恢复 Provider 会话 | Host 先检查原进程、检查点和 Router 回执，证据不足时呈现原任务阻塞阶段。 |
| Diff 与回退 | 检查点回退由服务端记录 | Workspace、工作树和 Timeline 位置用于会话操作 | 从同一 Revert 日志读分阶段结果，在手机补齐可执行阶段所需的证据和权限提示。 |
| Provider 就绪 | 按实例暴露能力及账号入口 | Daemon 统一适配和公布 Provider 可用性 | 复用 `provider.list`、现有验证和激活状态，展示具体阻塞与受影响工作区。 |
| Host 更新 | 稳定 Launcher 管理预检、试启动、提交及回旧版本 | 桌面管理 Daemon 运行和升级 | 当前可隔离演练备份及迁移。后续用现有维护所有权串联就绪、切换和重连后的候选确认。 |

先用同一构建完成两端接手和崩溃恢复的真机验收。下一步按 Host 汇总活跃任务并展示 Provider 就绪阻塞。跨 Host 写入等目标 Host 能确认授权资源、精确执行身份和结果归属后，再沿用 Router Worker 派单和交付通道。

## 5. Host 更新预检

1. **现有版本检查。** 取已有 Doctor 与执行 readiness 结果，确认 Host owner、是否有待审批／未知执行或未收尾的操作。运行中获取的摘要只作为观察，维护切换前使用现有 owner 和停止证据重新核对。
2. **固定候选与备份。** 记录已有 Host 构建的版本、摘要、运行时和目标平台，用既有 Host Backup 与 Validate 对原库取一致性快照并核对完整性。确认磁盘可同时容纳旧构建、候选和私有临时副本。
3. **隔离验证。** 在私有临时目录使用快照副本核对候选加载、协议与现有兼容证据。需要验证迁移时，调用候选的现有存储迁移路径，随后核对原 Session、Turn、Worktree 日志、命令回执和 Router handoff 的关键字段。Doctor 本身只读，Doctor 成功只证明该步。演练隔离生产数据库、身份、工作区和凭据，保持 Provider、Router claim、通知及 Relay 注册关闭。无法安全演练时，由预检结果标明该项待确认。
4. **用现有维护流程切换。** 预检结果记录候选 digest、备份 manifest、已通过项与阻塞原因。由运维复核后走现有固定构建启动和执行激活。发现候选不匹配、新构建不兼容、或状态已变化时重新核对。若实际需恢复数据库，遵循现有 Restore 与外部状态复核条款，核对 Git 和 Provider 事实再开放写入。

初版用运维步骤或小型脚本组合已有入口。恢复服务、诊断和兼容性仍分别由原有模块提供，预检只汇总已有证据与本次隔离检查。 [Host 运维与备份契约](../host-operations.md) · [固定构建启动](../../scripts/start-host.sh)

## 6. 实施及验收顺序

1. **先跑已有链。** 用一个固定候选、一个预建受管 Worktree、一个真实 Router、一个 Codex 和一部配对手机，经当前 Web 与手机入口各完成一轮。记录第一个真实阻塞，优先在对应现有入口修补。
2. **验证同一执行恢复。** 使用现有自动化 Host 重开及 ACK 丢失集成用例作基础。覆盖 Router 提交前、已提交但 Host 未收到确认两处强杀窗口，以及原 Turn 已结算、结束检查点仍在写入的情况。重开后核对原 Turn、原 Worktree operation、同一 body 和 Router 确认，同时核对原命令和派发计数。原执行仍未知或检查点证据不足时，验收原记录、停止证据与 Recovery 阻塞原因。
3. **在同一候选实测双端。** 一轮手机审批、一轮 Web 审批并让手机断网重开。两端核对原卡片、原命令、原 Session 和交付状态。两轮复用同一构建，各自从已核对的候选基线起跑。移动端构建或确定性环境通过单独登记。既有 Issue #1 和 Worktree 回归用来定位基线，其记录只覆盖各自测试场景。
4. **补同步、回退和更新预检。** 先用现有 E2E 和运维入口定位缺口，分别验收晚到订阅响应、回退部分失败的原操作读回，以及坏候选或迁移副本失败时当前 Host 仍可服务。

评审后首批以复用通过上述证据为完成条件。每轮自动创建 Worktree、专用任务对象或新读写 RPC、额外状态机、自动升级及远程切换，等实际链路出现明确缺口后单项评估。

[既有自动化恢复用例](../../apps/mvp-host/src/automation/automation.integration.test.ts) · [手机真机验收手册](../tailscale-real-device-runbook.md)
