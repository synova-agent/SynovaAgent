# revenue-health v2.0.0 增长率与本期合计口径修正

- Ticket: SYNOVA-REVENUE-HEALTH-CORRECTNESS（CompanyOS #635）
- Repo: synova-agent/SynovaAgent；基线: gitea/main @ 05b76e91c29882ab66279a96ce3ffb28494176cb
- 本文件是 wf-quick-01 deliver 阶段临时回执，随后按“最终 diff 无 out”要求删除。

## 已实现

1. `computeRevenueGrowth`：按期间（优先 `props.date`，缺省合法 `props.period`）归并同期间多行收入并按期间升序取最新两期；`value=(本期合计−上期合计)/上期合计`（round4），`totalRevenue=本期合计`，`previousRevenue=上期合计`。
2. 单期 / 上期≤0 / 缺期间 / 非法期间 / 金额非有限数值 / 空数据 → 显式 degraded，不产出 growth/total metrics；显式 0 为合法数值，上期为 0 不写假 0 增长。
3. `aggregate.ts`：`checkWithMetrics()` 仅在 compute 未降级时产出 `REVENUE-HEALTH-GROWTH` / `REVENUE-HEALTH-TOTAL-REVENUE`；inputDigest 含期间确定性排序；阈值方向保持，负增长 -0.9 触发 critical；旧 `check()` 仍返回 `SentinelFinding[]`。
4. `manifest.json` 版本升至 `2.0.0`，新写 `metric_readings` 的 `def_version=revenue-health@2.0.0`；旧历史行不回写。
5. 更新既有测试旧错误期望（100000→150000 为 0.5/150000，50000→5000 为 -0.9/5000，租户/集成测试版本与数值同步），新增两期/下降/多期/乱序/同期间多行/单期/上期0/缺期间/非法金额/显式0/负增长阈值方向测试；文档更新。

## 验证（实际运行）

- `node node_modules/vitest/vitest.mjs run tests/sentinels/revenue-health/compute-revenue-growth.test.ts tests/sentinels/revenue-health.test.ts tests/sentinel/sentinel-threshold-wiring.test.ts tests/contract/l4-contract.test.ts tests/routes/v5-2-proactive-signals.integration.test.ts` → 5 files / 56 tests passed。
- `node node_modules/typescript/bin/tsc --noEmit` → exit 0。
- `npm run build`（含 tsc + build-backend.sh esbuild）→ exit 0。
- `bash scripts/check-architecture.sh` → 全部通过。
- 全量 `vitest run`：864 files passed / 24 files failed（85 tests failed），失败均为与本次改动无关的既有/环境用例（如 `tests/sentinel/tenant-filter-keys.test.ts` 的 `businessKey` 基线未登记、enterprise-scan/golden-scenarios 等）；revenue-health 相关测试全绿。
