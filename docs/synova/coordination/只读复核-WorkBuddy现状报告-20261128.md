<!-- 任务: "#1528"；本件为 #1528 文档 PR 交付的现状复核底稿。 -->

# 只读复核 · WorkBuddy《Synova 真实现状核查与落地路径》关键判断

> **复核对象**：`.worktrees/cognitive-map-20261128/.tmp-workbuddy-report-20261128.md`（下称"报告"，未入仓的临时件）
> **复核基线**：`gitea/main = a3d45b00d23519707c6a213d1ebabe940bf4942a`（2026-11-28 19:38，Merge PR #1527）
> **复核方式**：在独立 worktree `domain-slice1-result-review`（从 a3d45b00d 切出）逐条读实际代码与调用链；下文 `path:line` 一律指 `@a3d45b00d`
> **效力**：报告是核查底稿，**不是验收证据**；本件只给"报告判断在当前 HEAD 是否成立"和"分歧"，不重复报告全文
> **测试未运行（如实声明）**：本机 `node_modules` 未安装（主树仅 `.vite-temp`，`vitest` 只存在于 `packages/test-kit/node_modules`），`npm` 拉包被沙箱拒（EPERM）⇒ 本件全部结论取自**静态代码核查 + git 命令输出**，不含任何测试执行结果。凡涉及"运行时会怎样"的判断，一律标未核实。
> **Issue**：本次施工票尚未在 Gitea 开票（本机无 token，API 匿名读 401/不可达）；本件与配套 DEV DOC 先用 `DOC-1528-0x` 号段登记，开票后按实际 Issue 号回填。

---

## 0 · 一句话结论

**报告主干成立**（点有线无面、经验链断在"行动→结果→归因"、④c 无生产载体），但**有 6 处需要补正才能当施工依据**，其中 3 处会直接改变首片方案：

1. ④a 不是一张表，而是**两张**（旧 `metric_readings` / 新 `metric_observations`），语义与写入门控不同；
2. 决策台账的**节点类型白名单**只放行 3 类节点 ⇒ **GOAL 不能当决策锚点**（比报告说的"语义窄"更硬）；
3. "桌面端消费 ④a"指 `metric trends` 视图，**与目标无关**；目标读数面在**两个 UI 里都是 0 引用**。

---

## 1 · 七项关键判断逐条裁定

| # | 报告判断 | 裁定 | 关键证据 / 补正 |
|---|---|---|---|
| A1 | 目标创建、指标时序、决策写入三条调用链已闭合 | **部分成立**（3 条里 2 条需补正） | 见 §1.1 |
| A2 | 行动项缺 `goalId/decisionId/预期/观察期` | **成立，且比报告更重** | 见 §1.2 |
| A3 | ④c 结果回验没有生产载体 | **成立**（有死代码原型，不能当载体） | 见 §1.3 |
| A4 | `goal.metrics` 与 `metric_readings` 双份事实 | **成立，实际是三份** | 见 §1.4 |
| A5 | `currentNodeValues:{}` 时回落 `initialValue` | **成立** | 见 §1.5 |
| A6 | 目标→哨兵绑定与 goal-alignment 有真实断点 | **成立，且断点比报告多一层** | 见 §1.6 |
| A7 | "真实桌面入口"待确认 | **部分成立**：入口可定位，但两个 UI 的目标面都是空的 | 见 §1.7 |

### 1.1 A1 三条链

**(1) 目标创建：成立。** `POST /api/workspace/proposals`（`src/routes/workspace-data.ts:564`）→ 候选三选一 → `POST /proposals/:proposalId/select`（`:629`）→ `selectPath`/`confirmByGa`/`generateGoalFromProposal`（`:669-682`）→ `createGoal`（`src/growth/proposal-engine.ts:259`）→ `store.createNode('GOAL', …)`（`src/growth/goal-store.ts:169`）。读回只有部门级聚合 `GET /api/workspace/:deptId/goals`（`:327`）与工作台全量（`:301`），**没有目标详情端点**。

**(2) 指标时序：报告只写了一半，需补正。** 当前存在**两条 ④a 链**：

- **旧链** `metric_readings`（17 列，唯一键 `(org_id, metric_id, entity_id, observed_at)`，`src/store/migrations/002-metric-readings.ts:53-89`）：写 = 哨兵轮次级 `writeRoundReadings`（`src/sentinel/registry.ts:148` → `metric-readings-writer.ts:179`），cron per-org 写轮由 `runOrgWriteRound`（`src/sentinel/runner.ts:406-415`）驱动；读 = `GET /api/sentinel/metrics/readings`（`src/routes/sentinel.ts:135`）。
- **新链（报告漏了）** `metric_observations`（15 列，唯一键 `(org_id, object_id, metric_id, period)`，`value` 可空 = 缺失，`run_id/def_version` 必填，`src/store/migrations/007-metric-observations.ts:42-73`）：写 = `writeMetricObservation`（`src/sentinel/metric-observations-writer.ts:176`），**生产写入路径 = 诊断引擎** `runSentinelForTeam(teamId, store, {period, objectKey})`（`src/l3/synova-diagnosis-engine-impl.ts:274-293`）；读 = 四键单行 `getMetricObservation`（`src/sentinel/metric-observations-reader.ts:69`）。
- 两条链的**期间语义不同**：旧链 `observed_at` 取检查时刻，新链要求 `period` **只能来自资料/请求，禁 `now()` 派生**（`synova-diagnosis-engine-impl.ts:276-281`）。⇒ 首片若要做"按期间回验"，只能选新链。

**(3) 决策写入：链路成立，但"入口"与"锚点"都要改口径。**

- 唯一写入口仍是 `captureDecision`（`src/l4/decision-capture.ts:326`），唯一生产装配点是 `bootstrap.ts:173-180`（`createDecisionCapturePort`）。
- 报告说 HTTP 入口是 `POST /api/sentinel/alerts/:id/action`（`src/routes/sentinel.ts:398`，D18 卡片回复）。**真正写台账的用户动作是工单关闭**：`POST /api/sentinel/tickets/:id/transition` 且 `to === 'resolved'`（`:317-330`，注释明写"唯一允许写决策台账 ④ 的用户动作"）。读回只有 `GET /api/sentinel/tickets/:id/decisions`（`:272`），`nodeId` 取 `ticket.signalId`（`:297`）。
- 🔴 **比"语义窄"更硬的断点**：`captureDecision` 落账前先做节点存在性校验，**只查 3 类节点** `OUTCOME_RISK / ACTIVITY_GOVERNANCE / OUTCOME_FINANCIAL`（`src/l4/decision-capture.ts:341-347`）⇒ **GOAL 节点今天不可能作为决策锚点**，不是"没入口"，是"落账必拒"。

### 1.2 A2 行动项

**成立，且有两个载体都缺字段：**

- `src/routes/actions-api.ts:25-35`：`ActionItem` 只有 `id/workspaceId/title/description/status/priority/owner/createdAt/updatedAt`；存储 = 进程内 `Map`（`:37`，重启丢）+ `rememberMemory` 落 `agent_memory` 表（`persistAction` `:86-99`，`type:'enterprise_fact'`，**JSON blob，可恢复但无任何业务可查询字段**，且与 `enterprise_fact` 语义冲突）——注意：报告说它"不可持久"不准确，准确说法是"可恢复但不可按业务字段召回"。
- `src/growth/action-store.ts:70-97`：`Action`（16 字段）锚 `signalId`，写 `ACTION` 节点到 `${orgId}:growth`（`:57-59`），**同样无 goalId/decisionId/预期/观察窗口/reviewAt**（`src/growth/action-types.ts:44-69`）。

⇒ 两个载体都不满足"行动关联目标/决策/预期/窗口/复审日"；`actions-api` 另有"按目标/决定/期间召回"不可做的问题（无字段、无索引、无图引用）。

### 1.3 A3 ④c 结果回验

**成立：无表、无端点、无生产写入。** 迁移只有 6 个文件（001/002/003/004/006/007）且无任何 result/verification 表；全仓 `src/` 对 `actualResult|observationWindow|reviewAt|expectedValue|RESULT_VERIFICATION` 的命中仅 3 处且是扫描字段名（`src/connectors/enterprise-scan/scanner.ts:231-289`），与 ④c 无关。

**补正：存在死代码原型，不能复用。** `src/growth/goal-lifecycle.ts:221` `verifyEffect` 按"诊断关联 edge 参数 before/after ±10%"判 `improved/worsened/unchanged/unknown`（`:211-219`），`writeEffectReport` 落 KnowledgeStore；但该文件头自承 `@deprecated 未接线（#982）`、`updateGoalStatus` 全仓唯一调用者就是本文件（`:6-14`），且 `closeGoal` 缺值补零 `actual?.currentValue ?? 0`（`:155`）——**正是施工规格 §7.2 明令不得继承的行为**。⇒ 语义也不是"预期 vs 实际"，首片不得复用，只作反例。

### 1.4 A4 双份事实

**成立，实际是三份：**

1. `GOAL.props.metrics[].currentValue`（创建时写死；`PUT /api/workspace/goals/:goalId/target` 走 `updateGoalStatus(...,{metrics})` 原地覆盖，`src/routes/workspace-data.ts:438-446`）；
2. `metric_readings`（哨兵轮次）；
3. `metric_observations`（严格链）。

三者**无外键、无 `metricId` 桥**：`GoalMetric` 只有 `metricName/currentValue/targetValue/unit/computeContractId/baselinePeriod`（`src/growth/goal-types.ts:46-59`），**没有 `metricId`**。而读回面 `toActiveGoals` 直接把 `props.metrics[].currentValue` 当当前值投影出去（`src/routes/workspace-data.ts:233-249`）⇒ 若首片详情页照抄，就是用"创建时快照"冒充"当前证据"。

### 1.5 A5 `initialValue` 回落

**成立。** `src/agent/loop-handlers.ts:719` 传 `currentNodeValues: {}`；`src/cycles/overflow-compute.ts:162-164` 回落顺序 `currentNodeValues[id] ?? node.currentValue ?? node.initialValue ?? 0`。

**补正（口径）**：这条链只影响**溢出快照**（① 循环动力学），与目标/④a 读数面**不共用存储**；它证明"①传导不消费 edges 且会用初值冒充实测"，**不证明 ④a 缺失**。报告 D 段 P1-2 把它列进目标链的"最小缺口"，归因偏了。

### 1.6 A6 目标→哨兵绑定与 goal-alignment

**成立，且断点有两层：**

- **第一层（报告已说）**：`registerOnGoalActive`（`src/growth/goal-sentinel-lifecycle.ts:34`）只被 `goal-lifecycle.ts:110` 调用；而 `goal-lifecycle.ts` 全仓零 importer（`grep -rn "goal-lifecycle" src/` 仅注释命中）⇒ 目标激活后**不会**绑定哨兵。
- **第二层（报告未说）**：即使接上线，`registerGoalSentinel` 造的哨兵读的是 `goal.metrics[].currentValue`（`src/growth/goal-sentinel.ts:189-203`）⇒ **仍然读 ①-props 快照，不读 ④a**。绑定≠接证据。
- **goal-alignment**：`traceGoalToCompany`（`src/l4/goal-alignment.ts:355`）唯一消费点是 `BriefingGenerator.summarizeGoalAlignment`（`src/l3/briefing-generator.ts:191`），而简报只挂在 19:00 cron（`src/deploy/bootstrap.ts:1283-1297`），`gen.generate('default')` 写死 `'default'` 租户，结果 `log.info` + `log.debug` 预览（`:1289-1292`），**不落库、不推送、无 API**。目标分解边（GOAL→GOAL）本身也无生产写入方。

### 1.7 A7 真实桌面入口

**入口可定位，但"目标面"在两个 UI 里都是空的。**

- **打包交付（客户实际看到）**：`electron/main.cjs:130-131` → `process.resourcesPath/renderer/index.html`，即 `electron-renderer/` 的 React 产物。
- **开发**：优先 vite dev server `http://localhost:5173`（`:132-134`）；回退服务器登录页 `${SERVER_URL}/app/login.html`（`:142`）。
- **消费面实测（grep）**：
  - `electron-renderer/src` 调 `/api/sentinel/signals`（`components/LeftPanel.tsx:118`）、`/api/actions`（`:141`、`components/RightPanel.tsx:901`）、`/api/sentinel/metrics/readings?view=trends`（`lib/measurement-trends.ts:67`）、`/api/sentinel/reports|tickets`（`RightPanel.tsx:358-359`）；对 `/api/workspace/*` **只有 1 条注释**（`hooks/useWorkspaces.ts:19`「未来通过 /api/workspaces POST 实现」），**无任何 fetch**。
  - `app/js` 只有 `dashboard.js` 调 `/api/workspace/:deptId`（`:35`，据此渲染 goals 列表 `:148`）与 `/alerts/:id/dismiss`（`:211`）；**对 proposals / goals/:id/target / decisions 读回零引用**。
- ⇒ 报告"目标有 API、无产品入口"成立；但报告"桌面端确实消费 ④a（3 处）"应改写为"消费的是**指标趋势视图**，与目标/决定/回验无关联"。

---

## 2 · 报告未覆盖、但对首片有决定性影响的现状

| # | 事实 | 证据 |
|---|---|---|
| B1 | ④a 严格表 `metric_observations` 已在库（四键 + period + `value` 可空），写读器齐备，生产写入只走诊断路径，`period` 禁 `now()` 派生 | `src/store/migrations/007-metric-observations.ts:42-73`；`src/sentinel/metric-observations-writer.ts:176`；`src/l3/synova-diagnosis-engine-impl.ts:276-293` |
| B2 | 决策台账物理载体 = `graph_triples` 边（`DECISION_CONFIRMED/REJECTED/MODIFIED` ＋ `props.ledger` JSON），读回按 `nodeId`（边的 object）过滤、**无 orgId 过滤**，图名是唯一租户口径 | `src/l4/decision-capture.ts:429-437`；`src/l4/decision-ledger-readback.ts:57-96`；`src/adapters/sqlite-graph-store.ts:224-251` |
| B3 | 决策模块有**结构性单入口判据**：模块可调用导出只许 `captureDecision`；`'decision-ledger/v1'` 锚点只许出现在该文件 | `tests/l4/decision-capture-single-entry.test.ts:212-248` |
| B4 | `orgs` 表**没有生产写入方**（`src/` 内零 `INSERT INTO orgs`），而 cron per-org 写轮依赖它 ⇒ 未登记的客户不会落 ④a | `src/sentinel/org-registry.ts:30-33`；`src/sentinel/runner.ts:406-415` |
| B5 | `GoalMetric` 无 `metricId`；目标创建链（含 select body）无指标身份参数 | `src/growth/goal-types.ts:46-59`；`src/routes/workspace-data.ts:551-556,648-658` |
| B6 | 可复用的**真装配**验收夹具已存在：真 express + 真 JWT 签名/验签 + 真 rbac + 真 `SqliteGraphStore` + 真 `fetch` + 临时文件库 | `tests/routes/workspace-goal-creation.integration.test.ts:30-80` |
| B7 | 本机不能跑测试（依赖未装、npm 被沙箱拒） | 见件头声明 |

---

## 3 · 对首片方案的影响（CTO 裁定）

| # | 裁定 | 理由 |
|---|---|---|
| C1 | ④c 必须新增载体，但**不新增表**：用既有 append-only 图边承载（与 ④b 同物理载体），行带 `schema:'outcome-verification/v1'` | 迁移是唯一硬约束（不许第 8 张表）；④b 已有"图边存 ④ 行"的先例，不构成第二套账本 |
| C2 | 决策必须**扩字段**（`goalId/actions/expected/basis/reviewAt`）并把 `GOAL` 加进节点白名单；图名用 `'growth'`（与 GOAL 同图） | 否则决策永远挂不上目标（`decision-capture.ts:341-347` 会拒）；跨图读回会静默丢链 |
| C3 | 目标必须有 `metricId`（`GoalMetric` 增可选字段 + select body 透传）；缺则**显式缺链**，不得用 `metricName` 猜 | 三份事实无桥的根因就是没有稳定指标身份 |
| C4 | ④a 读数面走严格表 `metric_observations`（`period` 由人给，`value:null` = 缺失），旧表零改动 | 期间语义 + 缺失不补零；旧表 `observed_at` 取写入时刻，不可作回验依据 |
| C5 | **行动不新建实体**：首片"行动"= 决策行内 `actions[]`（每条有人负责），因为现有两个行动载体都没有业务引用字段、无法按目标/决定/期间召回 | 最少机制；避免为"行动"再造一套台账 |
| C6 | 首片**不做**：目标→哨兵绑定、goal-alignment 出口、目标分解边、经营面平台 | 闭环不依赖它们；强行接会引入"props 快照当证据"的假象。详情页只**显式标注**"哨兵未绑定/分解未接入" |
| C7 | **④b 的用户动作**：首片新增"目标处形成决定"，写入口仍是 `captureDecision`（⑤ 路由 → L2「③ 写入端口」→ 单一入口，与 K12-08 工单关闭路径同形）；`src/routes/sentinel.ts:324-325` 的"唯一用户动作"注释同步 | 创始人 2026-11-28 开工令要求"形成一个有人负责的决定 → 行动关联 goalId/decisionId/预期/窗口/reviewAt"；宪章 §4.4 硬规则（③ 唯一写 ④）不变，改的是"用户动作数量"而非"写入口" |

### 3.1 对报告 D 段优先级的处置

| 报告项 | 处置 | 说明 |
|---|---|---|
| P0-1 行动缺业务引用 | **改法变更** | 不扩 `actions-api`（无业务字段、无索引、存 JSON blob 且占用 `enterprise_fact` 语义），改由决策行承载；`actions-api` 登记为遗留旁路，UI 不得使用 |
| P0-2 无 ④c | **采纳**（C1） | 载体改为图边，不建表 |
| P0-3 目标对齐有算法无出口 | **降出首片** | `goal-alignment` 的证据来自 props 快照；先有目标详情只读模型，再做对齐出口 |
| P1-1 目标进展写 props、④a 无关联 | **改法变更** | 不做"写入时同追加 ④a"（会造成双写与静默）；改为**读面只认 ④a**，props 值不再作为证据展示 |
| P1-2 `currentNodeValues:{}` | **移出首片** | 属 ① 传导层（见 §1.5 补正），与首片闭环无因果关系 |
| P1-3 目标激活→哨兵绑定 | **推迟另票** | 即使接线仍读 props（§1.6 第二层断点），需先解决"哨兵读 ④a" |
| P2 循环 edges 无消费者 | **推迟另票** | ① 动力学，属阶段 2 之后 |

---

## 4 · 未核实项（不得当已核实使用）

1. `SentinelRunner` 在客户实机是否真跑（`lastRunAt` 非空、④a 行数增长）——无运行时证据。
2. `orgs` 表在生产环境由谁写入（代码内无写入方，推测建档流程或人工 SQL）。
3. 客户 `metric_readings` / `metric_observations` 实际行数与 `metric_id` 命名空间。
4. `electron-renderer` 打包产物是否与源码一致（本机未构建）。
5. **全部测试未运行**（环境限制，见件头）。
6. 报告 F1 中 `baselineGenerators` / `CycleRun` 快照真实写入频率——本轮未追。

---

## 5 · 与报告的其余分歧（不影响首片但需登记）

- 报告称"迁移仅 7 张表"：实际迁移文件 6 个（`001/002/003/004/006/007`，`005` 为空号），表数按 DDL 计为 `graph_nodes/graph_edges(或 graph_triples)/metric_readings/orgs/enterprise_scan_*/metric_observations`；"7 张"这个数字不是判据，后续引用请给枚举命令。
- 报告 E0 把入口写成"桌面端岗位页 → 目标详情侧栏（现有 `/app/dashboard` 为备选，TBD）"：按 §1.7，打包桌面端**没有目标面**，`/app/*` 是 dev 回退与浏览器面 ⇒ 入口必须先由 UI 线新建，不能"复用现有侧栏"。
- 报告 E3 第 5 条"用 diff 证明阈值/权重/循环关系零变更"方向正确，首片沿用。

---

> 本件只作施工依据之一。首片方案与验收见配套 `编码指令-首片目标结果回验闭环-20261128.md`。任何与本件冲突的后续声明，以当前代码与真实调用链为准，并回填本件。
