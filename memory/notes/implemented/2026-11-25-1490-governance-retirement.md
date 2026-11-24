# 2026-11-25 · #1490 控制塔第三批（收窄版）：认领/任务系统与旧看板工具

## 范围（CTO 2026-11-25 收窄）

本批只处理：旧工程看板、认领制，以及**逐项证实**只服务这些机制的入口、测试和状态文件。
不得批量按目录删除；每个对象先有路径级证据；旧机制之外的候选（gate 元体系、probe、双仓同步、doc-system、checks、hooks、gate-exemptions、受保护文件检查、GATE-STANDARD 等）**不在本批**。

## 已证实的专属对象（可删除）

- 认领/任务工具：`alloc-task-id.sh`、`claim_store.py`、`verify-claims-table.sh`、`session_registry.py`、`write_lock.py`、`attach.py`、`self-health.py`、`synova-commit`、`synova-submit.sh`、`probe-line-signals.ts`。
- 旧看板/巡检工具：`daily-cto-board.sh`、`gen-task-board.py`、`gen-cto-health.py`、`weekly-recon.sh`、`weekly-recon-launchd.sh`。
- 认领入口：`scripts/workflow/task-start.sh`、`scope-check.sh`、`resolve-commit-brief.sh`、`check-dev-doc-write-set.sh`。
- 已删除的直连专属测试/工具：最终 diff **66 件删除**；以下 3 个测试仍引用已删 `generate-task-brief.py`，**列为待处理（未接入 CI）**：`tests/control-tower/generate-task-brief.test.sh:28`、`tests/control-tower/brief-template-decision.test.sh:22`、`tests/control-tower/notes-four-state.test.sh:21`。
- 现行 hooks/pre-commit/pre-push/commit-msg 中认领/claim/task-brief 的强制检查；Secrets/冲突/类型/架构/四态 Note 检查保留。

## 暂不删除（有非专属消费者，需另行处理）

- `.claude/claims/**`：`founder-truth.py`（座舱产品链）、`product-lines/redeem-progress.py`、`check-verifiable-done.sh`（待按真实职责处理）仍读取；`merge_writeset_gate.py`/`verify-parallel.sh` 已在本 PR 删除，不再列为消费者。
- `.claude/task-briefs/**`：`generate-dashboard.py`（`src/routes/cockpit.ts` 产品座舱）读取；`gen-task-board` 等旧工具已删除后仍需评估。
- `task-state/**`：`weekly-selfcheck.sh`（备份健康）、`product-lines/redeem-progress.py`、`.github/ci-criteria.txt` 读取（`verify-parallel.sh`/`gen-cto-health.py` 已删）。
- 旧看板产物本身：`DASHBOARD-CN.md`（`product-lines/aggregate-todos.py`）、`CTO-HEALTH.md`（`weekly-selfcheck.sh` 写入/读取）；`generate-dashboard.py`/`views/**`/`founder-truth.py` 是客户座舱链路，不能动。
- `docs/synova/reviews/**`、`docs/synova/acceptance/**`、gate 元体系、probe、双仓同步、`scripts/doc-system/**`、`scripts/checks/**`、`scripts/hooks/**`、`gate-exemptions/**`、`check-gate-protection.sh`、`check-notes-lifecycle.sh`、`d331-bypass-gate.sh`、`bypass-ledger.sh`、`mirror-sync-push.sh`、`check-dual-repo-sync.sh`、`report-mirror-pushes.sh`、`.gitea/workflows/dual-repo-sync.yml`、`docs/authority/GATE-STANDARD.md`：本批不动。

## 归档

`synova-process-archive` 分支 `docs/1490-governance-archive`（head `a293640d`）已独立 fresh-clone 验证：1324 文件 / 5,761,388 B / 0 mismatch；MANIFEST sha256 `06f0502e…`。主仓本批删除只发生在此归档核验之后。

## 未收口/待处理（审计 2026-11-25 退回项）

- **P1 package.json：38 `workflow:start` 仍指向已删 `task-start.sh`**。该断链在 core-gates 视野外；`package.json` 是受信输入，本 PR 已恢复原样（23263b4），后续 **Issue #1497** 处置；豁免件同步登记。
- **P1 3 个测试仍引用已删 `generate-task-brief.py`**：`generate-task-brief.test.sh:28`、`brief-template-decision.test.sh:22`、`notes-four-state.test.sh:21`，列为待处理，未接入 CI。
- `scripts/check-verifiable-done.sh:31`、`scripts/check-plan-integrity.sh:19` 仍调用已删 resolver（`2>/dev/null || true`），按 CTO 指示留后续按真实职责处理，不在当前必需路径。
- 通用 workflow（checkpoint/loop/sop/decide-next/hook-block-write）仍含已删 task-start 的提示/存在性检查；`docs/authority/GATE-INVENTORY.yaml`、CI 顶部注释仍有旧入口名；均未收口。
- **授权留痕**：逐条收窄授权目前只在会话指令中，Issue #1490/PR #1491 无 CTO 书面范围裁定；本 PR 不声明最终完成态，待 CTO 在 PR 评论补书面裁定。

## 规模（中间批次，merge-base `c89a8224`）

- 代码基线 `f66b780`：**91 files changed, +275 / −25,320，净 −25,045 行**（`--no-renames`）。
- 控制塔/tests 净减少：见 PR 回执逐项实测；**不以移动当删除**。
- 归档：`synova-process-archive` 分支 `docs/1490-governance-archive`，head `a293640d9464e95e4d01a08a1cb3e55acc36f347`；独立 fresh-clone 复核 **1324 files / 5,761,388 B / 0 mismatch**，MANIFEST sha256 `06f0502e22bbc0fd5971a31eb53a3121936f8a7b01e0cab5575f498ce827c389`。

## 保留验证

Secrets、冲突、类型、四态 Note、受保护文件、双仓同步、契约测试、用户可见行为测试必须在删改后仍可执行；本任务不新增 claim、task-brief、review JSON 或验收矩阵。
