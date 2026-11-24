# 2026-11-25 · #1490 控制塔第三批（收窄版）：认领/任务系统与旧看板工具

## 范围（CTO 2026-11-25 收窄）

本批只处理：旧工程看板、认领制，以及**逐项证实**只服务这些机制的入口、测试和状态文件。
不得批量按目录删除；每个对象先有路径级证据；旧机制之外的候选（gate 元体系、probe、双仓同步、doc-system、checks、hooks、gate-exemptions、受保护文件检查、GATE-STANDARD 等）**不在本批**。

## 已证实的专属对象（可删除）

- 认领/任务工具：`alloc-task-id.sh`、`claim_store.py`、`verify-claims-table.sh`、`session_registry.py`、`write_lock.py`、`attach.py`、`self-health.py`、`synova-commit`、`synova-submit.sh`、`probe-line-signals.ts`。
- 旧看板/巡检工具：`daily-cto-board.sh`、`gen-task-board.py`、`gen-cto-health.py`、`weekly-recon.sh`、`weekly-recon-launchd.sh`。
- 认领入口：`scripts/workflow/task-start.sh`、`scope-check.sh`、`resolve-commit-brief.sh`、`check-dev-doc-write-set.sh`。
- 对应独属测试（tests/control-tower 下按工具名逐项列出）。
- 现行 hooks/pre-commit/pre-push/commit-msg 中认领/claim/task-brief 的强制检查；Secrets/冲突/类型/架构/四态 Note 检查保留。

## 暂不删除（有非专属消费者，需另行处理）

- `.claude/claims/**`：`founder-truth.py`（座舱产品链）、`product-lines/redeem-progress.py`、`check-verifiable-done.sh`、`merge_writeset_gate.py`、`verify-parallel.sh`（local-gates/GitHub）仍读取。
- `.claude/task-briefs/**`：`generate-dashboard.py`（`src/routes/cockpit.ts` 产品座舱）读取；`gen-task-board` 等旧工具已删除后仍需评估。
- `task-state/**`：`verify-parallel.sh`、`weekly-selfcheck.sh`（备份健康）、`gen-cto-health`、`product-lines/redeem-progress.py`、`.github/ci-criteria.txt` 读取。
- 旧看板产物本身：`DASHBOARD-CN.md`（`product-lines/aggregate-todos.py`）、`CTO-HEALTH.md`（`weekly-selfcheck.sh` 写入/读取）；`generate-dashboard.py`/`views/**`/`founder-truth.py` 是客户座舱链路，不能动。
- `docs/synova/reviews/**`、`docs/synova/acceptance/**`、gate 元体系、probe、双仓同步、`scripts/doc-system/**`、`scripts/checks/**`、`scripts/hooks/**`、`gate-exemptions/**`、`check-gate-protection.sh`、`check-notes-lifecycle.sh`、`d331-bypass-gate.sh`、`bypass-ledger.sh`、`mirror-sync-push.sh`、`check-dual-repo-sync.sh`、`report-mirror-pushes.sh`、`.gitea/workflows/dual-repo-sync.yml`、`docs/authority/GATE-STANDARD.md`：本批不动。

## 归档

`synova-process-archive` 分支 `docs/1490-governance-archive`（head `a293640d`）已独立 fresh-clone 验证：1324 文件 / 5,761,388 B / 0 mismatch；MANIFEST sha256 `06f0502e…`。主仓本批删除只发生在此归档核验之后。

## 保留验证

Secrets、冲突、类型、四态 Note、受保护文件、双仓同步、契约测试、用户可见行为测试必须在删改后仍可执行；本任务不新增 claim、task-brief、review JSON 或验收矩阵。
