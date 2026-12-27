# SYNOVA-ACCEPTANCE-CONTEXT-READ-1A — wf-quick-01 deliver receipt

- Ticket: `4f23b559f4d741fa082f90dad9c51b6e`
- Gitea Issue: `synova-agent/CompanyOS#610`
- Baseline: Synova `main @ 6441bcf630333814622f27344a1ba2dcc9ed1602` (#609)
- Branch: `companyos/4f23b559f4d741fa082f90dad9c51b6e`
- Candidate implementation commit: `0cc46056f18cc1061fdb00a70c0c123bdfec681b`

## Result

`GET /api/workspace/goals/:goalId/experience` 的 `GoalExperience` 响应 additive 增
`acceptanceContext: { responsibleUserId, responsibleAssignmentVersion, viewerIsResponsible }`。

- `responsibleUserId`：GOAL props 中 string trim 非空值；否则 null
- `responsibleAssignmentVersion`：合法非负整数；否则 null
- `viewerIsResponsible`：仅当验签 caller（`req.auth.sub` / `req.rbac.userId`）等于
  `responsibleUserId` 且负责人版本合法时 true；未指派/缺版本 false
- 不改 ManagerAcceptance 授权/写路由/表/schema/goalContentVersion；不读 query/body 自报；
  不按 role/department/displayName/assignedTo 兜底

## Changed (8 files, write set)

- `src/agent/goal-navigation-service.ts`
- `src/deploy/goal-navigation-port.ts`
- `src/routes/workspace-data.ts`
- `tests/routes/goal-experience.integration.test.ts`
- `tests/security/acceptance-context-read.test.ts` (new)
- `tests/manager-acceptance/manager-acceptance.integration.test.ts` (仅 line 433-435 exact-shape
  期望键加 acceptanceContext；CTO 批准停点，trigger `471433f48e0c34f1237939d34e9d953c`)
- `README.md`
- `docs/acceptance-context-read-1a.md` (new)

## Verification

- `./node_modules/.bin/tsc --noEmit` → exit 0
- `./node_modules/.bin/vitest run tests/security tests/contract tests/manager-acceptance
  tests/routes/goal-experience.integration.test.ts tests/deploy/goal-navigation-port.test.ts`
  → 48 files passed; 832 passed, 4 skipped
- `bash scripts/check-architecture.sh` → 通过
- `git diff --check` → clean
- 备注：`tests/routes` 的 3 个 enterprise-scan 测试文件在基线 6441bcf 同样 37 failed
  （与本次改动无关的既有失败）

本文件是 wf-quick-01 临时 deliver receipt，下一 commit 删除；final diff 无 out/。
只读前置：不宣 COS UI / C5 / G2 完成。
