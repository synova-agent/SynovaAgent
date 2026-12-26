# SYNOVA-M1-MANAGER-ACCEPTANCE-1A — ManagerAcceptance 与权威 goalContentVersion V1

| 项 | 值 |
|---|---|
| Gitea Issue | `synova-agent/CompanyOS#596` |
| 合同依据 | `#590` COS-M1-MANAGER-ACCEPTANCE-CONTRACT-1A（S1–S10 OWNER_APPROVED）/ `#592` owner signoff |
| 基线 | `synova-agent/SynovaAgent` `main @ 5c9cb1914c732f4fb6a69b010e5f13b4f82cca40` |
| 范围 | 仅 Synova 侧、隔离/合成数据；未接 COS、未改 A+ allowlist/合同 pin、未部署 |
| 状态 | 实现 + 本地隔离证据；**不是** M1 生产可用/G2/C5/G3/G4 或 SF-01–08 声明 |

## 1. 交付摘要

- 新增 Synova 权威、独立正式对象 **`ManagerAcceptance`**（不是第 5 个 `GoalDecisionKind`、不是经营结果回验、不是客户版 CompanyOS 交付验收、不是 DSH 会话、不是 `c5_commitment_refs`）。
- 新增 Synova 权威 **`goalContentVersion` V1**（`gcv_<64 hex>`，由权威 GOAL 内容 canonical JSON 的 SHA-256 计算），`GET .../experience` 的 `data.goal.goalContentVersion` 可读。
- 新增三条 create-only 路由（JWT → 全局限流 → RBAC 之后挂载）：
  - `POST /api/workspace/goals/:goalId/acceptances`
  - `GET  /api/workspace/goals/:goalId/acceptances`
  - `GET  /api/workspace/acceptances/:acceptanceId`
- 新 migration `009-manager-acceptance`（v9）；既有表/数据零改动。
- 新增 E1–E12/A1–A13 真实 HTTP + 真 JWT + 真 SQLite + 真 UserStore 测试。
- `Goal.status` / `reviewAt`（Synova Goal 没有该字段，保持不存在）/ `GoalDecision` / `GoalDecisionKind` 4 值 / `GoalExperience` 既有形状 / `c5_commitment_refs` 均未改。

## 2. 写集与文件

新增（§4 允许）：

| 文件 | 作用 |
|---|---|
| `src/services/manager-acceptance/goal-content-version.ts` | 权威 goalContentVersion V1 纯函数 + canonical JSON |
| `src/services/manager-acceptance/types.ts` | ManagerAcceptance 类型 / `M1_DECLARATION_V1` / 错误码 |
| `src/services/manager-acceptance/service.ts` | 授权、校验、派生状态、幂等并发事务、审计 |
| `src/services/manager-acceptance/index.ts` | barrel |
| `src/routes/manager-acceptance.ts` | 三路由工厂 + 最窄 JSON 错误映射 |
| `src/store/migrations/009-manager-acceptance.ts` | 新表/索引/immutable trigger |
| `tests/manager-acceptance/**` | harness + 33 个新测试（integration / version / migration） |
| `docs/manager-acceptance-m1-implementation-1a.md` | 本文件 |

最小修改（§4 允许）：

| 文件 | 修改 |
|---|---|
| `src/server.ts` | import 新路由；`express.json` 后挂最窄 JSON 语法错误映射；RBAC 之后挂新路由（`db` + `graphStore` + 服务端钟） |
| `src/store/schema-migration.ts` | 注册 migration 009，`SCHEMA_VERSION` 8→9 |
| `src/agent/goal-navigation-service.ts` | `ExperienceGoal` 新增 `goalContentVersion: string` |
| `src/deploy/goal-navigation-port.ts` | `readGoal` 计算并校验 `goalContentVersion` 后随 `experience.goal` 返回 |
| `tests/store/schema-migration.test.ts` 等 4 个指定测试 | `SCHEMA_VERSION` 8→9 的硬编码期望同步 |

**必须说明的 1 个偏差（需 CTO 裁定）**：§4 列出的版本同步测试清单漏了
`tests/l4/threshold-parameter-store.test.ts`——它也有两处硬编码 `SCHEMA_VERSION=8`
（及迁移后 `MAX(version)=8`）期望；`SCHEMA_VERSION` bump 到 9 后不改必红。
本票只把该文件的 8→9 数字期望（及一行测试标题）做了最小同步，**未删任何断言**。
这属于 §4 清单遗漏的相邻版本计数同步，超出逐字清单但未扩展产品语义。

## 3. 权威 goalContentVersion V1

实现：`src/services/manager-acceptance/goal-content-version.ts`。

- `goalContentVersionOf(props)` = `'gcv_' + sha256(canonicalGoalContentJson(content)).hex`。
- canonical JSON：对象 key 递归字典序、数组保序、`undefined` 丢弃（稳定跨请求/重启）。
- 纳入字段：`title`、`description`、`priority`、`ownerDeptId`、`assignedTo`、`deadline`、
  `metrics`、`successCriteria`、`dependsOn`、`conflictsWith`、`plannedDurationDays`。
- 归一：字符串缺省 `''`；`assignedTo` 空串/缺省 → `null`；数组缺省 `[]`；
  `plannedDurationDays` 缺省/非有限 → `null`。
- **不纳入**：`status`（即使生命周期变化）、`createdAt`、`lastModifiedAt`、`goalId`、
  `orgId`、`proposalId`、`reDiagnosisCount` 等元数据。
- 不读 COS 指纹、不读请求体自报版本。`gcv_` 不是 `sha256-…`。
- `GoalNavigationPort.readExperience` 在原有 `readGoal` 成功后计算版本；不是 `gcv_…`
  时走既有 `GOAL_SHAPE_INVALID` 失败路径；原有 `GOAL_NOT_FOUND` 等语义不变。
- `ExperienceGoal` 仅新增 `goalContentVersion: string`；`GoalExperience` 未新增
  `acceptances` 数组，decisions / readings / verifications / missingLinks 形状不变。

## 4. API 合同

### 4.1 POST /api/workspace/goals/:goalId/acceptances

Headers：`Authorization: Bearer <token>` · `Idempotency-Key: <16–128 chars [A-Za-z0-9._~-]>` · JSON。

Allowed body（仅 4 个字段；其余 —— 包括服务端自报字段 —— 422 `VALIDATION_ERROR`）：

```json
{
  "goalContentVersion": "gcv_<64hex>",
  "declaration": "本人已阅读并接受此经营目标及其当前内容版本与范围。",
  "scope": { "kind": "goal_content", "goalContentVersion": "gcv_<64hex>" },
  "supersedesAcceptanceId": "mac_<...> (可选)"
}
```

成功：`201 {ok:true, data:<ManagerAcceptance>}`。重放同 key + 同规范化 body：
同 201 / 同 acceptanceId / `Idempotent-Replayed: true`（首次无此 header）。

响应 data 字段（仅这些）：`acceptanceId`（`mac_<32hex>`，服务端，永不复用）、
`orgId`、`goalId`、`goalContentVersion`、`acceptedBy`（`{type:'human',subjectId,
displayName,role}` 服务端填）、`acceptedAt`（UTC ISO-8601，服务端钟）、`declaration`、
`scope`、`status`（读回派生）、`createdAt`、`source:'synova'`，如有
`supersedesAcceptanceId`。不返回 token / `idempotencyKey` / 内部 DB 字段。

### 4.2 GET /api/workspace/goals/:goalId/acceptances

`200 {ok:true,data:[<ManagerAcceptance>,…]}`，**最新在前**（`accepted_at DESC, rowid DESC`
稳定消歧），含全部历史并派生 `outdated` / `superseded`。

### 4.3 GET /api/workspace/acceptances/:acceptanceId

`200 {ok:true,data:<ManagerAcceptance>}`。不存在 / 跨 org / 无权 → `404 ACCEPTANCE_NOT_FOUND`
（同码同形，不泄露存在性）。v1 无 PUT / PATCH / DELETE / 撤销 / 删除 / 别名路由。

## 5. 授权真源与顺序

`actor` 只来自验签后的 `req.auth`（`sub`/`orgId`）+ `req.rbac.authenticated`；
**绝不**读 body / query / header 的身份或 role。

1. `req.rbac.authenticated === true` 且 `req.auth.sub` / `orgId` 非空 → 否则 `401 UNAUTHORIZED`。
2. `UserStore.getById(sub)`（`graph='enterprise'` 的 `USER` 节点）必须存在且 `status === 'active'`
   → 否则 `403 HUMAN_ACTOR_REQUIRED`（覆盖未知 subject / Agent / 模型）。
3. `record.orgId === token orgId` → 否则 `403 ORG_NOT_ALLOWED`。
4. POST：`record.role === 'manager'` → 否则 `403 ROLE_NOT_ALLOWED`（admin / ga / staff / liaison 无旁路）。
5. 校验（见 §7）。
6. 查询权威 GOAL：`queryNodesStrict('GOAL', {goalId}, 'growth')`；不存在 / 跨 org → `404 GOAL_NOT_FOUND`。
7. 同部门：`record.department` 非空且 **逐字等于** `goal.ownerDeptId` → 否则 `403 ROLE_NOT_ALLOWED`。
8. 版本 / 幂等 / 状态 → 409；写 → 5xx。

GET by id 的 4/7 步在对象读取后统一映射 `404 ACCEPTANCE_NOT_FOUND`（不泄露存在性）；
GET list 使用 4/7 的 `403 ROLE_NOT_ALLOWED` + 跨 org `404 GOAL_NOT_FOUND`。

`acceptedBy` = `{type:'human', subjectId:req.auth.sub, displayName:record.displayName ||
record.email || record.userId, role:record.role}`。**JWT role claim 不是授权真源**：
测试证明 JWT role=staff 但 UserStore manager 放行；JWT role=manager 但 UserStore staff 拒绝。

## 6. 状态派生、不可变、supersede

**不存 status，每次读回派生**：

1. 存在同 org/同 goal 的更新记录以 `supersedesAcceptanceId` 指向它 → `superseded`（优先）；
2. 否则记录 `goalContentVersion !== 当前 GOAL 权威版本` → `outdated`；
3. 否则 → `active`。

写事务内（SQLite `BEGIN IMMEDIATE`）：
- 同 org/goal 已有 active：新 POST 未带 `supersedesAcceptanceId` → `409 ALREADY_ACCEPTED`；
  带指针但目标不是当前 active → `409 SUPERSEDES_INVALID`。
- 无 active：可直接按当前版本新建（旧 outdated 保留）；带
  `supersedesAcceptanceId` 指向同 org/同 goal 的既有记录（含旧 outdated）合法。
- 新建成功后旧 active 读回 `superseded`，两条均可读；同 goal 永不出现 >1 条 active。
- 指针不存在 / 跨目标 / 跨 org → `409 SUPERSEDES_INVALID`，零写。
- 只 INSERT：无 UPDATE/DELETE 代码路径；两张新表都有 BEFORE UPDATE/DELETE trigger
  `RAISE(ABORT,'… is append-only')`（测试验证直改/直删被拒且原行仍在）。
- v1 不启用 revokedAt / revokeReason / auditEventId。

## 7. 校验与错误表

400：`INVALID_JSON`（express.json 语法非法）· `INVALID_BODY`（body 非对象/数组；也映射
express strict 的合法非对象 JSON）· `IDEMPOTENCY_KEY_REQUIRED`（缺/长度不在 16–128/字符集不符）。
401：`UNAUTHORIZED`。
403：`ORG_NOT_ALLOWED` · `ROLE_NOT_ALLOWED` · `HUMAN_ACTOR_REQUIRED`。
404：`GOAL_NOT_FOUND` · `ACCEPTANCE_NOT_FOUND`。
409：`VERSION_CONFLICT` · `IDEMPOTENCY_CONFLICT` · `ALREADY_ACCEPTED` · `SUPERSEDES_INVALID`。
422：`VALIDATION_ERROR`（未知字段/服务端自报字段）· `GOAL_VERSION_REQUIRED` ·
`DECLARATION_REQUIRED` · `DECLARATION_MISMATCH` · `SCOPE_INVALID`。
429：`RATE_LIMITED`（**复用**既有 `src/middleware/rate-limit.ts` 全局固定窗口；它的既有响应
体用 `message` 字段而不是 `error`，本票未改全局限流行为）。
5xx：`ACCEPTANCE_WRITE_FAILED`（事务异常回滚；固定通用文本，不回显 SQL/token）；
另有内部 `GOAL_SHAPE_INVALID`(500) / `GRAPH_UNAVAILABLE`(503) / `ACCEPTANCE_READ_FAILED`(500)。

校验顺序：认证/角色 401/403 → Idempotency-Key 400 → body/scope/declaration 400/422 →
GOAL 404 → 同部门 403 → 409 版本/幂等/状态 → 写 5xx。

声明：必须**逐字**等于 `M1_DECLARATION_V1`；缺失/空白 → `DECLARATION_REQUIRED`；
非逐字（含多一个空格）→ `DECLARATION_MISMATCH`；不 trim、不归一，存原句。
`scope` 必须恰为 `{kind:'goal_content', goalContentVersion:<顶层同值>}`（多/少/不符 → `SCOPE_INVALID`）。
`goalContentVersion` 缺/非 string/空白 → `GOAL_VERSION_REQUIRED`；存在但 ≠ 当前权威 → `VERSION_CONFLICT`。

`error` 恒为 string；响应 `{ok:false, code, error, errors?}`。未知字段受 `VALIDATION_ERROR`。

## 8. 幂等与并发

- 幂等作用域 `(org_id, goal_id, idempotency_key)`，主键在 `manager_acceptance_idempotency`；
  持久化 `body_hash`（规范化 body 的 SHA-256）与 `acceptance_id`。
- 规范化 body = `{goalContentVersion, declaration, scope, supersedesAcceptanceId?}` 的 canonical JSON
  （key 顺序无关）。同 hash → 201 原 acceptanceId + `Idempotent-Replayed:true`，不新增
  acceptance / idempotency / audit。异 hash → 409 `IDEMPOTENCY_CONFLICT`，零新增、不泄原对象。
- 重放读回按**当前**派生 status（与 GET 同源）；`createdAt`/`acceptedAt` 用首次存储值。
- 检查顺序按已签 §7：body 结构/声明/scope 先校验（无 key 时 422），有既有 key 后合法
  结构但内容不同 → 409 IDEMPOTENCY_CONFLICT；幂等判断在版本冲突之前（内容变后同 key 同
  body 仍重放 201）。
- 并发：所有检查 + INSERT 在一个 `better-sqlite3` `db.transaction(...).immediate()` 内。
  同 key 并发 → 只一条 acceptance/idempotency/audit，两响应 201 同 acceptanceId（一真一重放）；
  不同 key 抢 active → 一 201、一 409 ALREADY_ACCEPTED；SQLite 唯一约束 + `ux_manager_acceptances_supersedes`
  再做一层约束。
- 写入失败（任何 SQL/异常）→ 事务回滚（acceptance、idempotency、audit 都无半条）→
  500 `ACCEPTANCE_WRITE_FAILED`。写失败后用同 key 重试可成功（因为无残留幂等行）。

## 9. 审计

首次成功创建后（事务提交后）向既有 `audit_log`（`AuditStore` / `AuditService.getStore()`，
同一表同一账本，不新建第二审计表）追加一条：

- `action='ManagerAcceptanceCreated'`
- `target_type='ManagerAcceptance'`，`target_id=acceptanceId`
- `actor_id=acceptedBy.subjectId`，`actor_role=acceptedBy.role`
- `new_value=JSON.stringify({acceptanceId, goalId, acceptedBy, acceptedAt, requestId})`，
  其中 `requestId = Idempotency-Key`
- 重放 / 409 / 422 / 失败：**零**追加。
- 审计写入沿用 AuditStore 既有 catch+log.warn 降级（主 acceptance 记录为权威；不产生半条）。
  `AuditService.getStore()` 未初始化时回退构造同库 `AuditStore(db)`（同一 `audit_log` 表）。

## 10. 迁移

`009-manager-acceptance`（version 9，name `manager-acceptance`）：仅 `CREATE TABLE/INDEX/TRIGGER IF NOT EXISTS`。

- `manager_acceptances`（acceptance_id PK, org_id, goal_id, goal_content_version,
  accepted_by_json, accepted_at, declaration, scope_json, supersedes_acceptance_id,
  created_at, source CHECK source='synova'）
  + `ix_manager_acceptances_org_goal(org_id,goal_id,accepted_at DESC)`
  + `ix_manager_acceptances_org_goal_version`
  + `ux_manager_acceptances_supersedes(org_id,goal_id,supersedes_acceptance_id) WHERE NOT NULL`
- `manager_acceptance_idempotency`（PK `(org_id,goal_id,idempotency_key)`；body_hash,
  acceptance_id, created_at）+ acceptance 索引
- 四支不可变 trigger（两表 UPDATE/DELETE → ABORT）
- `SCHEMA_VERSION` = 9，迁移链 assert 通过；fresh DB 与 v8 旧库 `reconcileSchema` 均可到 9；
  重复 reconcile 幂等；不提供 down migration（回滚用迁移前 `.backup`）。
- 既有表零 ALTER/DROP/INSERT；测试对比了非 manager 表 `sqlite_master` 前后逐字相同。

## 11. 测试命令与证据

```bash
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/vitest run tests/manager-acceptance
./node_modules/.bin/vitest run tests/goal-ui/goal-experience.test.ts \
  tests/deploy/goal-navigation-port.test.ts tests/routes/goal-experience.integration.test.ts \
  tests/store/schema-migration.test.ts tests/store/metric-observations-migration.test.ts \
  tests/store/metric-readings-schema.test.ts tests/store/migrations/003-orgs.test.ts \
  tests/l4/threshold-parameter-store.test.ts
git diff --check
bash scripts/check-architecture.sh
bash scripts/check-as-any.sh
```

结果（本机 Node 22.23.2 / better-sqlite3 ABI 127，隔离 `:memory:` 测试库）：
- 新 suite `tests/manager-acceptance`：3 files / 33 tests 全 pass。
- 受影响既有测试：8 files / 108 tests 全 pass（其中版本期望已同步 9）。
- `tsc --noEmit` exit 0；架构边界、as-any 门禁通过。
- exact head 的 CI 结果在 PR 中记录（不虚称 COS 4/4）。

## 12. E1–E12 / A1–A14 对应

| 验收 | 测试（`tests/manager-acceptance/manager-acceptance.integration.test.ts` 等） |
|---|---|
| E1/A1 | `A1: POST 当前…` + `A1 反例…`（201、字段、无 token/key、Goal/Decision 不变、审计 1 条） |
| E2/A2 | `A2: 读回…`、`A2 反例…`、`A2/v1 没有 PUT/PATCH/DELETE…` |
| E3/A3 | `重放 → 原 201…`（key 序不同的同 body 也重放；计数不变） |
| E4/A4 | `409 IDEMPOTENCY_CONFLICT…` |
| E5/A5 | 4 个 `E5/A5` 用例（401、HUMAN_ACTOR_REQUIRED、ROLE_NOT_ALLOWED、ORG_NOT_ALLOWED、跨 org 404、自报 422、UserStore 真源） |
| E6/A6 | `过期/不存在 goalContentVersion → 409 VERSION_CONFLICT…` |
| E7/A7 | `真实内容变更后版本必变…` |
| E8/A8 | `接受前后 goal.status/reviewAt 原文同…` + `GoalDecisionKind 仍恰好 4 值` |
| E9/A9 | `Synova 无 c5_commitment_refs 表…` |
| E10/A10 | `已有 active 未带指针…` |
| E11/A11 | 2 个 `E11/A11` 用例（422/400 每个码 + 零写） |
| E12/A12 | 4 个 `E12/A12` 用例（同 key 并发、不同 key 抢 active、写失败回滚、429） |
| A13 | `goal-content-version.test.ts` 5 tests + `A13 — experience…`（重启稳定/字段必变/非 sha256） |
| A14 | PR 的写集、tsc、tests、diff --check、exact-head CI 记录；流程走 gate |

## 13. 已知限制 / 诚实声明

- **仅隔离/合成测试**：未部署、未接真实 IAM/G3/ACL、未改 live DB、未接 COS、未改 allowlist/合同 pin。
  不声称为 M1 生产可用、SF-01–08 关闭、G2/C3/G4/C5 完成。
- **Synova baseline 没有 `c5_commitment_refs`**（全仓 grep 0 命中）：E9 证明本票未建任何
  c5/commitment 表、无 c5 表名、`refId` 无法 GET 成 acceptance；COS 侧旧引用不在本仓可读。
- **429 响应体**来自既有全局限流中间件：`{ok:false,code:'RATE_LIMITED',message:string}`
  （不是本票的 error 字符串）；契约要求复用全局限流，本票不改其全局语义。
- **`reviewAt`** 不是 Synova Goal 的字段（Goal 定义 28 字段中无它）；E8 断言其仍不存在、
  Goal 节点 props 原文不变。不改 `reviewAt` 的要求以"不存在 → 不接受写入"落实。
- **幂等保留期**：v1 永久保留幂等行（≥24h 推荐下界），未实现过期清理（只增不删，符合 append-only）。
  重放返回按当前状态派生的 data（若已被 superseded/outdated，status 随之派生）。
- **序列化并发**：事务用同一个 better-sqlite3 connection 的 `IMMEDIATE` 事务；单进程部署下
  以 SQLite 写锁串行化。跨进程多写者未在本票验证（当前部署为单进程）。
- **非范围**：没有第 4 路由 / GoalDecision 写入 / c5 migration / UI / COS 接线。
- 写集外的一个相邻测试同步（见 §2 偏差）需 CTO 确认。

## 14. 回滚

- 合并前：关/改 PR 保留证据。
- 合并后：新 CompanyOS Ticket + 新 Worker 走 revert/前向修复；不手改 DB/Ticket/Decision/KV/state；
  无自动 down migration；不 DROP 表冒充回滚（用迁移前 `.backup`）。
