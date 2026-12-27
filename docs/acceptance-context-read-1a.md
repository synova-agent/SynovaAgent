# SYNOVA-ACCEPTANCE-CONTEXT-READ-1A — GoalExperience 只读负责人接受上下文（#610）

| 项 | 值 |
|---|---|
| 任务 | SYNOVA-ACCEPTANCE-CONTEXT-READ-1A（`synova-agent/CompanyOS#610`） |
| 基线 | Synova `main @ 6441bcf630333814622f27344a1ba2dcc9ed1602`（#609） |
| 范围 | 既有 `GET /api/workspace/goals/:goalId/experience` 读模型 additive 字段；不改写授权/接口/表/schema |
| 状态 | 只读前置；**不**宣 COS UI / C5 / G2 完成，不宣 SF 全关 |

## 1. 结论

`GoalExperience` 新增一个**只读 capability hint**：

```ts
acceptanceContext: {
  responsibleUserId: string | null;
  responsibleAssignmentVersion: number | null;
  viewerIsResponsible: boolean;
}
```

成功响应中该字段**始终存在**。它回答「当前目标负责人是谁、验签 caller 是否就是当前负责人」，
供 COS 右栏「负责人接受」UI 判断是否展示接受按钮；**不是**写授权，也不代表已经接受。

## 2. 字段语义

| 字段 | 取值 |
|---|---|
| `responsibleUserId` | `GOAL.props.responsibleUserId` 是 string 且 trim 非空 → 其 trim 值；缺失/空/非字符串 → `null` |
| `responsibleAssignmentVersion` | `GOAL.props.responsibleAssignmentVersion` 是合法**非负整数** → 该数值；缺失/其它类型/负数/小数/NaN/∞ → `null` |
| `viewerIsResponsible` | 仅当 `responsibleUserId !== null` **且** `responsibleAssignmentVersion !== null` **且** 验签 caller userId 与 `responsibleUserId` 严格相等 → `true`；其余一律 `false` |

- 验签 caller 的**唯一来源**是 `requireOrgId` 返回的 `rbac.userId`（`extractRbacContext`
  从 `req.auth.sub` 生成）。不读 query/body/header，不用 role、department、
  `displayName`、`assignedTo`、邮箱兜底。
- 未指派 → `responsibleUserId: null`、`viewerIsResponsible: false`；
  有 `responsibleUserId` 但**缺 version（或 version 非法）** → version `null`、viewer `false`
  （不把 missing 当「可接受」）。
- `viewerIsResponsible: true` 只是读取时的能力提示；真正的 `ManagerAcceptance` 创建授权
  仍只在服务层（`goal.responsibleUserId === actor.subjectId` 等 #609 逻辑），本字段没有被任何写路径读取。
- `acceptanceContext` 只在原 GET 的既有同 org 已认证可读门内出现；跨 org / 不存在仍
  404 `GOAL_NOT_FOUND`（同现有形状），匿名 401，无 org claim 403 `ORG_ID_MISSING`，不泄漏该数据。

## 3. 改动面

- `src/agent/goal-navigation-service.ts`：新增 `GoalAcceptanceContext` 类型与
  `GoalExperience.acceptanceContext`；`GoalNavigationPort.readExperience` 增加可选
  `viewerUserId`（内部/测试调用可省略 → viewer 恒 false）。
- `src/deploy/goal-navigation-port.ts`：`acceptanceContextOf(props, viewerUserId)` 从
  GOAL props 纯读取映射；`readExperience` 把上下文放进返回 data。`readGoal` 内部结果
  改为 `{goal, acceptanceContext}`，写路径（`recordDecision` / `recordReading` /
  `verifyDecision`）行为不变。
- `src/routes/workspace-data.ts`：experience GET 把 `auth.rbac.userId` 作为
  `viewerUserId` 传入。未新增/修改任何 POST 路由或授权判定。
- `tests/security/acceptance-context-read.test.ts`（新）：真 express + 真 JWT + 真
  rbac + 真 graph store，覆盖 A1–A4 与边界。
- `tests/routes/goal-experience.integration.test.ts`：现有 experience 路由回归 +
  #610 两条（未指派 null/false；负责人 vs 同 org 另一用户）。

明确未改：`goalContentVersionOf` 及所有其它 `GoalExperience` 字段（`goal` /
`evidence` / `decisions` / `verifications` / `recall` / `missingLinks` / `notes`）；
ManagerAcceptance service/routes/表/状态；任何 schema/migration；DB writes；CI/vitest
config；COS/UI/allowlist/合同；其它 SF。`goalContentVersion` 不因负责人字段变化
（负责人字段本就不进内容哈希）。

## 4. 验证

```bash
npx tsc --noEmit
npx vitest run tests/security/acceptance-context-read.test.ts \
  tests/routes/goal-experience.integration.test.ts \
  tests/deploy/goal-navigation-port.test.ts \
  tests/manager-acceptance \
  tests/security
```

- A1：负责人（staff/manager/ga/admin/liaison 任一角色）→ `viewerIsResponsible:true`，
  负责人/版本来自 GOAL props；其它顶层字段与非负责人响应逐一相同（除 acceptanceContext）。
- A2：同 org 非负责人（各角色）→ false；`assignedTo` 与 caller userId 同名 → 仍 false。
- A3：未指派 / 缺 version / 非法 version → 对应字段 null、viewer false。
- A4：query/body 自报 viewer 不改变结果；跨 org/匿名沿用原错误形状且不含该字段。
- A5：`#608/#609`、manager-acceptance、security 回归通过；`goalContentVersion` 前后同值。

## 5. 未验证 / 不做

- 不做 COS UI；不宣 UI/C5/G2；不接真实数据、不部署；不改 ManagerAcceptance 授权行为。
- 该字段是**读侧** context；写侧（接受）的授权/幂等/版本失效仍由 #609 既有测试保证。
