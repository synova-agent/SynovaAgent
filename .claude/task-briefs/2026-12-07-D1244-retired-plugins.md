# Task Brief: D1244 退役插件清理（SynovaAgent tracked dashboards）

> 生成: 2026-12-07 | 任务: D1244 | 认领: external-coding-session
> 参考: DEV DOC V5.1 SYNOVA-RETIRED-PLUGINS-CLEANUP-DEV-DOC-2026-12-07.md

#CRITERIA: A

## Q0: 定位 — 项目拼图 + 文件审计
### a) 项目拼图
SynovaAgent 仓库 dsh/plugins/ 下的退役插件 `@synova/dsh-dashboards`（0.1.0）；非 Synova 产品代码。
### b) 文件审计
- `git ls-tree gitea/main -- dsh/plugins/synova-dashboards` = 12 tracked 文件（README/cordis.patch/lib×4/package.json/scripts×2/test×3）。
- 产品零耦合：`src/**`、`scripts/**`、`docs/synova/presets/**`、`task-board-adapter`、根 `package.json`、`vitest.config.ts` 均无引用。
- stale 引用（`docs/synova/product-lines/product-progress.json:137`、`scripts/product-lines/calc-progress.py`）按卡保留不改。
### c) 决策
复用 D# 链声明（非 claim）：task-state/D1244.json 的 write_set 列全 12 条；声明件在 GOV_PREFIX_RE 豁免前缀，不计 12 文件预算。

## Q1: 调研 — 业界最佳实践 / Anthropic 决策链 / memory 历史教训
卡 V5.1 F1–F7 已复核：基线 fetch 后 main tip、先声明后提交、12 文件预算、禁批量清 .synova-wt-*、备份在 worktree 外、禁动 ~/.dsh、A5 不写 PID。本次逐条遵循。

## Q2: 范围 — 正确的最简方案
做什么：
- dsh/plugins/synova-dashboards/README.md
- dsh/plugins/synova-dashboards/cordis.patch.yml
- dsh/plugins/synova-dashboards/lib/client.js
- dsh/plugins/synova-dashboards/lib/collect.js
- dsh/plugins/synova-dashboards/lib/index.js
- dsh/plugins/synova-dashboards/lib/ledger.js
- dsh/plugins/synova-dashboards/package.json
- dsh/plugins/synova-dashboards/scripts/install-dashboards.sh
- dsh/plugins/synova-dashboards/scripts/restart-dsh-web.sh
- dsh/plugins/synova-dashboards/test/client-panel.test.js
- dsh/plugins/synova-dashboards/test/host-route.test.js
- dsh/plugins/synova-dashboards/test/ledger.test.js
不做什么：
- 不改 src/ 下任何产品代码
- 不改 scripts/ 下任何产品代码（含 stale 引用 calc-progress.py）
- 不改 docs/synova/ 下任何产品文档（含 stale 引用 product-progress.json）
- 不改 dsh/plugins/task-board-adapter/ 与其他插件/presets
- 不动 ~/.dsh、CompanyOS repo/app/profile/state/live
- 不批量删除 .synova-wt-* 下 134 份插件副本

## Q3: 验收 — 入口 → 交互 → 结果
入口：从 gitea/main tip 427a04bf4 建的干净 worktree；声明件先行。
处理：删除 12 tracked 文件；ignored 本地目录（pr-pulse、d1060 插件子目录）走 worktree 外备份+删除，不进 PR。
结果：Gitea PR diff = 12 删除 + 2 声明件（豁免）；core-gates/core 绿；src/scripts/docs/synova zero diff；未 merge/deploy。

## 架构层:
L1（dsh 插件治理 / 控制塔写集门禁）

## Done 标准
- [ ] verify: git diff --name-only gitea/main...HEAD 只含 12 删除 + 2 声明件
- [ ] verify: python3 scripts/control-tower/merge_writeset_gate.py 对账 pass
- [ ] verify: Gitea core-gates / core success
- [ ] verify: CompanyOS 3191 LISTEN + desktop profile bundles 不含四插件
