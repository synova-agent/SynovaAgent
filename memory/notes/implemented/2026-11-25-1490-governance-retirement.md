# 2026-11-25 · #1490 控制塔第三批：旧治理体系总退役

## 现状（施工前，gitea/main @ c89a8224）

- 旧治理面仍在：`task-state/**`、`.claude/claims/**`、`.claude/task-briefs/**`、`docs/synova/reviews/**`、`docs/synova/acceptance/**`；claim/task-brief/D# 认领、写锁、会话台账、任务板/CTO 健康板/周巡检、文件式 verdict/验收矩阵、回执三信号/写集重叠对账。
- 旧门禁元体系：`.gitea/workflows/local-gates.yml`、GATE-INVENTORY/GATE-RETIREMENT-INVENTORY、check-merge-conditions、sealed-tests、ct-test-gate/simulate-ci、控制塔日志/信号、gate integrity/FACE-TOTAL/QUARANTINE 等基线。
- 控制塔仍有 probe-* 与 probe-ladder；旧施工辅助器（synova-commit、synova-submit、pre-dispatch-check、external-auditor、contract-archiver、verdict-baseline）仍服务旧流程。
- 工程质量权威应只保留 Gitea core-gates；GitHub 只保留产品集成测试；任务编号只认 Gitea Issue；复核结论只写 PR 评论；不再要求 claim/task-brief/review JSON/验收矩阵。

## 决定

- 保留：core-gates.yml/core-tests.sh 及其配对反例；Secrets、冲突、类型、构建、受保护文件；真实产品契约/用户可见行为测试；架构边界与部署/备份/恢复；worktree 隔离；`scripts/audit/**`；四态 Note、Issue 任务卡、PR 六字段回执与独立复核。
- 退役：旧协作/任务管理目录与工具、旧门禁聚合面与台账、全部 probe-* 与 probe-ladder、只服务旧流程的施工辅助器；旧 claims/task-briefs/task-state/reviews/acceptance/旧看板先归档到 `synova-process-archive` 并核对文件集合与 SHA-256，再删主仓。
- 现行 hooks/pre-commit/pre-push/commit-msg 改为最小检查；不再要求 claim/task-brief/D#/local-gates/GATE-INVENTORY；无 claim 的合法 Issue＋四态 Note 提交可真实通过。
- 本任务自身不新增 claim、task-brief、review JSON 或验收矩阵。

## 依据

- Issue #1490 任务书；创始人/CTO 裁定：只留 Gitea core-gates 工程质量权威、GitHub 产品集成、Issue＋PR 回执＋独立复核、少量高价值本地检查、产品回归、部署/备份/恢复/worktree 隔离。
- 上一批 #1479 已合并到 `c89a8224`；本批以此为新基线。
- 历史文档保持原样；现行入口不得继续要求已退役机制。

## 生效时点

- 合并本 PR 后生效；回退 = 单 PR revert。代码/测试/workflow 由 Git 历史归档；过程资产由 process-archive 承接。
