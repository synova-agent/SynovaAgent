# SYNOVA-RESPONSIBLE-ACCEPTANCE-AUTH-1A — ManagerAcceptance 负责人接受授权与永久失效（#609）

| 项 | 值 |
|---|---|
| 任务 | SYNOVA-RESPONSIBLE-ACCEPTANCE-AUTH-1A（`synova-agent/CompanyOS#609`） |
| 规格 | #600「负责人接受」语义；创始人 2026-12-27 选定 `Goal.responsibleUserId` |
| 基线 | Synova `main @ c19d8228e95c7fc723daf361f7879e54c1d46098`（#608） |
| 范围 | 仅 Synova 后端负责人接受授权；不改 UI/COS/allowlist/合同/schema/migration/CI |
| 状态 | 后端授权已切换；**不**宣 G2/C5 完成，不宣 SF 全关 |

## 1. 结论

把 `ManagerAcceptance` 的**创建授权**从旧 `role==='manager'` + 同部门，改为**只认该 Goal
当前 `responsibleUserId`**（`goal.responsibleUserId === 验签 actor.subjectId`，且该
subject 是权威 UserStore 里 active、同 org 的真人）。

新增 `Goal.responsibleAssignmentVersion?: number`：每次**实际**改负责人 +1（同值不再指派
不变；缺省=0）。接受把当时的负责人版本存进 `accepted_by_json` 内部字段；`status` 派生同时
校验 `goalContentVersion`、当前负责人、负责人版本。负责人变更后旧接受永久 `outdated`，
包括 A→B→A 改回原负责人也不得复活；缺负责人版本的 legacy 记录不再 `active`。

`list` / `get` 的读取门放开为**同 org active 已认证用户**（无 manager/部门/负责人门）；
跨 org 仍 404 不泄漏。旧对象名 `ManagerAcceptance`、表名、三条 API 路径、固定声明、
状态枚举（active/superseded/outdated）不变；公开 `acceptedBy` 仍只有
`type/subjectId/displayName/role` 四字段。

## 2. 授权矩阵（创建）

| 调用者 | 结果 |
|---|---|
| 当前 `Goal.responsibleUserId`（任意合法 UserStore 角色：admin/manager/ga/staff/liaison） | 201 → active（内容版本匹配、无 active 时） |
| 同部门 manager 但非负责人 | 403 `ROLE_NOT_ALLOWED`，不写 |
| admin 非负责人 / ga / staff / liaison 非负责人 | 403 `ROLE_NOT_ALLOWED`，不写 |
| 未指派（`responsibleUserId` 缺失） | 403 `ROLE_NOT_ALLOWED`，不写 |
| displayName 与负责人同名 / displayName === assignedTo / assignedTo === 某 userId | 403 `ROLE_NOT_ALLOWED`，不写 |
| 负责人被停用（非 active）/ 未知 subject | 403 `HUMAN_ACTOR_REQUIRED`，不写 |
| token org 与 UserStore org 不符 | 403 `ORG_NOT_ALLOWED`，不写 |
| 跨 org goal / 不存在的 goal | 404 `GOAL_NOT_FOUND` |

- **没有**任何 role / department / displayName / assignedTo / 客户端自报兜底。
- `acceptedBy.role` 仍是服务端从 UserStore 填的展示字段，**不是授权门**；负责人自己
  是 staff / ga / 等也照常可接受。
- 拒绝一律不写 acceptance / idempotency / 审计。

## 3. 负责人版本与失效

`Goal.responsibleAssignmentVersion?: number`（`src/growth/goal-types.ts`）：

- 可缺省，缺省视为 0；必须是非负整数（非法 → 500 `GOAL_SHAPE_INVALID`）。
- `setGoalResponsibleUserId` 只在 `previous !== responsibleUserId` 时 +1，并和
  `responsibleUserId` / `lastModifiedAt` 写在同一 `updateNode` 里；同值再指派不改版本。
- 不进 `goalContentVersionOf`（负责人变更不是内容版本变化）；`assignedTo` 仍只做显示。

`deriveStatus` 的优先级（`src/services/manager-acceptance/service.ts`）：

1. `supersededIds.has(acceptanceId)` → `superseded`（优先于 outdated）
2. `row.goal_content_version !== 当前 goalContentVersion` → `outdated`
3. `goal.responsibleUserId === null` 或 `acceptedBy.subjectId !== goal.responsibleUserId` → `outdated`
4. 记录里的 `responsibleAssignmentVersion` 缺失/非法 或 `!== goal.responsibleAssignmentVersion` → `outdated`
5. 否则 `active`

- 接受时把当时的 `goal.responsibleAssignmentVersion` 写入 `accepted_by_json` 内部字段；
  读回时剥离成公开四字段 `acceptedBy`（响应中不出现 `responsibleAssignmentVersion`）。
- A→B→A（版本 1→2→3）：旧 A 的 subject 匹配但版本 1≠3 → 仍 `outdated`，**不得复活**；
  A 必须新建接受才可 `active`。任一时点最多一条 active。
- legacy 记录（#596 时代，`accepted_by_json` 无负责人版本）→ 版本缺失 → `outdated`，不自动 active。
- 内容版本变更仍 `outdated`（旧行为保持）。

## 4. 读取门

- `GET /api/workspace/goals/:goalId/acceptances`（list）：先 `authorizeActor`（active 同 org
  真人），再按 goalId / org 严格读 goal；同 org active 已认证用户可以读（**不再要求**
  manager、部门或负责人关系）。跨 org goal → 404 `GOAL_NOT_FOUND`。
- `GET /api/workspace/acceptances/:acceptanceId`（get）：acceptance 行先按 `org_id` 过滤
  → 跨 org/未知 404 `ACCEPTANCE_NOT_FOUND`；再读 goal 确认同 org → 同 org active 用户可读，
  无 manager/部门/负责人门。
- 非 active 同 org 用户 → 403 `HUMAN_ACTOR_REQUIRED`；未认证 → 401。
- 响应字段形状与旧接口一致（含 `acceptedBy` 四字段）。

## 5. 幂等 / supersede / 不可变

- 同 key 同 body 重放：返回同 `acceptanceId`、`Idempotent-Replayed: true`、不新增；
  **返回的 status 按当前 goal / 负责人版本重新 derive**（例如内容变更后重放得到 `outdated`）。
- 同 key 不同 body → 409 `IDEMPOTENCY_CONFLICT`（旧行为保持）。
- 换负责人后复用旧 key（同 body 也算）：若已有 idempotency 行的 acceptance 的
  `acceptedBy.subjectId !== actor.subjectId` 或存储的负责人版本 `!== 当前版本` →
  409 `IDEMPOTENCY_CONFLICT`，**不写、不返回旧接受、不泄漏其 id**。
- supersede / 单 active 语义保持：有 active 未带指针 → 409 `ALREADY_ACCEPTED`；指针须指向
  本 goal 的 acceptance；有 active 时指针必须指向 active；无 active 时可带旧 outdated
  做合法 supersedes。旧接受（outdated）被 supersede 后按优先序显示 `superseded`。
- 表 `manager_acceptances` / `manager_acceptance_idempotency` 的 append-only trigger 未改；
  无 schema / migration 变更（继续借用 `accepted_by_json` 内部字段）。

## 6. 文件

| 文件 | 改动 |
|---|---|
| `src/growth/goal-types.ts` | 新增 `responsibleAssignmentVersion?: number`；更新 `responsibleUserId` 注释 |
| `src/growth/goal-store.ts` | `setGoalResponsibleUserId` 实际改负责人时 +1（同值不变） |
| `src/routes/workspace-data.ts` | 只更新注释（负责人是接受授权；版本不进内容哈希）；响应形状未改 |
| `src/services/manager-acceptance/service.ts` | 授权换负责人、读门放开、deriveStatus 加负责人/版本、幂等跨负责人保护、公开 acceptedBy 剥离内部字段 |
| `src/services/manager-acceptance/types.ts` | 文档注释更新（负责人接受 / acceptedBy 四字段） |
| `tests/manager-acceptance/manager-acceptance.integration.test.ts` | 成功路径先指派负责人；原 A1–A13、幂等/并发/内容版本断言保持；读取同 org 放开 |
| `tests/manager-acceptance/harness.ts` | 未改（复用既有 harness） |
| `tests/routes/goal-responsible-id.test.ts` | #608 测试补 `responsibleAssignmentVersion`：同值不增、改人 +1、其它字段/assignedTo/contentVersion 不变 |
| `tests/manager-acceptance/responsible-acceptance-auth.test.ts`（新） | #609 负责人授权/永久失效/读取/幂等矩阵（15 tests） |
| `README.md`、`docs/goal-responsible-user-id.md` | 更新「旧 manager 授权现行」的过时说明 |
| 本文件 | #609 实现说明 |

未改：DB schema / migration、UI、COS、allowlist、合同、CI、vitest config、其它 SF/JWT/RBAC、
`goalContentVersionOf` 的哈希字段、旧 #590/#592/#600 历史文档。

## 7. 验证（本机 Node 22.23.2，基线 c19d8228）

| 命令 | 结果 |
|---|---|
| `./node_modules/.bin/vitest run tests/manager-acceptance tests/routes/goal-responsible-id.test.ts tests/routes/goal-experience.integration.test.ts tests/routes/workspace-data.test.ts tests/routes/workspace-goal-creation.integration.test.ts` | 8 files / 135 passed |
| `./node_modules/.bin/vitest run tests/security tests/contract` | 41 files / 715 passed, 4 skipped |
| `./node_modules/.bin/tsc --noEmit` | exit 0 |
| `npm run build` | exit 0（`dist/backend.mjs OK (6.9M)`） |
| `bash scripts/check-architecture.sh` | exit 0 |
| `bash scripts/check-secrets.sh` | exit 0 |
| `git diff --check` | exit 0 |
| `bash scripts/check-security.sh` | exit 1，2 项**基线已有**违规（`src/cycles/overflow-compute.ts` new Function、既有 http 明文 URL 日志）；在 pristine c19d8228 worktree 复现同一输出，非本票引入 |

## 8. 未做 / 限制

- 仅 Synova 后端授权：**未改** COS 右栏 UI、未跑 C5、未改 A+ allowlist/合同、未接真实数据、
  未部署。
- 不宣 G2/C5/G3/G4 完成，也不宣 SF-01–08 全关闭。
- 负责人变更失效不删除/不改写历史接受（append-only 仍由 trigger 保护）；旧记录可读。
- 负责人 clear / 改派 API 的响应形状未改；`responsibleAssignmentVersion` 存在 GOAL props
  里，只经 `GET .../responsible`（读回 responsibleUserId）或 graph 读回时可见，无新端点。
