# Goal.responsibleUserId — 稳定负责人 userId 与管理员指派入口（#608）

| 项 | 值 |
|---|---|
| 任务 | SYNOVA-GOAL-RESPONSIBLE-ID-1A（`synova-agent/CompanyOS#608`） |
| 基线 | Synova `main @ a5def11d775b4767d4aa7200ac254658cc885ad9`（#606） |
| 目标 | 给 Goal 增加可选稳定 `responsibleUserId`（认证 userId/sub），仅组织管理员可显式指派/改派，同 org 已认证用户可读回 |
| 范围 | 字段、goal-store helper、管理员 PUT + 同 org GET、审计、测试与文档；**不改**旧 ManagerAcceptance 授权/表/路由 |

## 背景与创始人决定

2026-12-27 创始人在 DSH 的 `ask_user_question` 中选择「新增 Goal.responsibleUserId」作为负责人
身份来源（记录：`.research/acceptance/workledger-2026-12-15/cos-responsible-acceptance-contract-1a/FOUNDER-DECISION-20261227-responsibleUserId.md`）：
保存验签用户稳定 `sub/userId`，仅组织管理员可明确指派/变更，旧 `Goal.assignedTo` 继续只做显示。

此前 `Goal.assignedTo` 只是可选显示字符串（如「张三」「王负责人」），不能作为授权身份。
#608 当时 `ManagerAcceptance` 仍按 `record.role==='manager'` 且
`department===goal.ownerDeptId` 授权；**#609 已把它切换为只认当前
`Goal.responsibleUserId`**，并新增 `responsibleAssignmentVersion`（见
`docs/responsible-acceptance-implementation-1a.md`）。

## 字段

`src/growth/goal-types.ts` 的 `Goal` 新增可选字段：

```ts
responsibleUserId?: string;
```

- 值是权威 `UserStore` 的 `userId`（与验签 JWT 的 `sub` 同源），不是 `displayName`/email/`assignedTo`。
- 缺省（`undefined`）视为未指派；API 读回统一返回 `null`。
- `assignedTo` 语义不变：仅显示，不参与任何身份/授权判定。
- 本票不通过提案/普通创建自动赋值：`responsibleUserId` 只能经下方管理员 API 写入。
- 新字段**不进入** `goalContentVersionOf`（该哈希内容字段不变）。
- #609 新增 `responsibleAssignmentVersion?: number`：每次实际改负责人 +1（同值不变；缺省=0），
  随 ManagerAcceptance 保存在 `accepted_by_json` 内部字段，使旧接受在负责人变更后永久 `outdated`。

## API 契约

两个端点都挂在本文件既有 `/api/workspace/*` 路由上，必须经过既有
`jwtAuthMiddleware → rateLimit → rbacMiddleware` 链。身份/租户只取验签 `req.auth`/`req.rbac`，
**从不读 body/query/header 的自报身份**；`orgId` 取 `extractAuthFromRequest(req).orgId`，
缺失或空白 ⇒ 403 `ORG_ID_MISSING`（既有 `requireOrgId` 守卫）。

### PUT `/api/workspace/goals/:goalId/responsible`（仅同 org admin）

- 先过 `requireOrgId`（已认证 + org），再要求 `req.rbac.authenticated === true` 且
  `req.rbac.role === 'admin'`；manager/ga/staff/liaison/匿名 ⇒ 403 `RBAC_DENIED`，不写。
- 请求体只能有恰好一个字段：`{"responsibleUserId": "<string>"}`。
  - 非对象/数组/缺字段/未知字段/非字符串/空或全空白/超过 128 字符 ⇒ 400 `VALIDATION_ERROR`。
  - 值 trim 后作为候选 `userId`；不做 displayName/email 解析。
- Goal 必须存在且 `goal.orgId === auth.orgId`；不存在或跨 org 一律 404 `GOAL_NOT_FOUND`
  （同码同形，不泄漏存在性）。
- 目标用户必须由权威 `new UserStore(graphStore).getById(candidate)` 查到：
  - 查不到，或用户的 `orgId !== auth.orgId` ⇒ 404 `USER_NOT_FOUND`（同码同形）；
  - `status !== 'active'` ⇒ 400 `USER_INACTIVE`；
  - 以上任一拒绝均**不写** Goal、不写审计。
- 成功：把 `responsibleUserId` 写入该 GOAL 节点 props（走 `resolveEntityNode` →
  `updateNode`，保留所有其它字段；`assignedTo`/status/目标内容/既有 acceptances 原样；
  `lastModifiedAt` 可更新），并写审计。
  - 响应：200 `{ok:true, data:{goalId, responsibleUserId}}`；同一端点可改派另一合法用户。
  - 审计：`AuditService` 通道，`actorId = auth.rbac.userId`（admin sub）、`actorRole = 'admin'`、
    `action = 'goal.responsibleUserId.set'`、`targetType = 'GOAL'`、`targetId = goalId`，
    `oldValue`/`newValue` 仅 `JSON.stringify({responsibleUserId: <old|null/new>})`，不写 key。
  - 审计写入 fire-and-forget，失败 `log.warn`（与既有 goal-store 审计契约一致）。
- 写失败/`setGoalResponsibleUserId` 抛错 ⇒ 500 `{ok:false, error, degraded:true}`（不静默成功）；
  图存储未注入 ⇒ 503 `GRAPH_UNAVAILABLE` + `degraded:true`。

### GET `/api/workspace/goals/:goalId/responsible`（同 org 已认证可读）

- 只要求已认证 + org（不需要 admin）；匿名 ⇒ 401（JWT 层），无 org ⇒ 403 `ORG_ID_MISSING`。
- 目标不存在或跨 org ⇒ 404 `GOAL_NOT_FOUND`。
- 成功：200 `{ok:true, data:{goalId, responsibleUserId: <userId|null>}}`；未指派为 `null`。
- 不回显 displayName，不扩展 UI / GoalExperience。

## 错误码与形状

所有失败响应均为既有错误形状 `{ok:false, code, error}`（503/500 另带 `degraded:true`）：

| 场景 | HTTP | code |
|---|---|---|
| 非 admin 角色 / 匿名（路由 RBAC 面） | 403 / 401 | `RBAC_DENIED`（匿名由 JWT 层 401） |
| 已验签但 token 无 org | 403 | `ORG_ID_MISSING` |
| 请求体形状非法 | 400 | `VALIDATION_ERROR` |
| Goal 不存在 / 跨 org | 404 | `GOAL_NOT_FOUND` |
| 目标用户不存在 / 异 org | 404 | `USER_NOT_FOUND` |
| 目标用户非 active | 400 | `USER_INACTIVE` |
| 图存储未注入 | 503 | `GRAPH_UNAVAILABLE` |

## 实现位置

- `src/growth/goal-types.ts`：`Goal.responsibleUserId?: string` 及注释。
- `src/growth/goal-store.ts`：`getGoalResponsibleUserId()`（读回，未指派/缺失 → null）、
  `setGoalResponsibleUserId()`（`resolveEntityNode` → `updateNode`；返回旧值；不存在抛错；
  写失败 `log.error` 后抛错；不改 `goalContentVersionOf` 纳入的字段）。
- `src/routes/workspace-data.ts`：`PUT`/`GET /api/workspace/goals/:goalId/responsible`；
  admin-only 读取 `req.rbac.role`（在 `requireOrgId` 的 `authenticated===true` 之后），
  UserStore 校验，审计；复用既有 `denyRbac`/`readGraphStore`/`workspaceAuditStore`。
- `tests/routes/goal-responsible-id.test.ts`：真实 express + JWT + RBAC + SqliteGraphStore + UserStore
  + AuditService 的 A1–A5 行为测试（+ #609 的 responsibleAssignmentVersion 断言）。

## 边界与未做（如实）

- #608 当时未改 ManagerAcceptance 授权（同部门 manager）；**#609 已切换**为只认当前
  `responsibleUserId`，并新增 `responsibleAssignmentVersion` 永久失效 —— 旧 manager/
  department gate 已移除（`docs/responsible-acceptance-implementation-1a.md`）。
- 未改 `goalContentVersionOf`（`responsibleUserId` / `responsibleAssignmentVersion`
  不在其哈希字段里）、未改其它 SF/JWT/RBAC/DB/COS/合同/CI/vitest config。
- 不接真实客户数据、不部署生产、不改 UI。
- `responsibleUserId` 只有管理员 API 可写；缺省 = 未指派 → 任何人不可接受。
- 未做 clear（空/缺失 400）；负责人变更失效由 #609 的版本字段承担。
