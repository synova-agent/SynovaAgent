# V5-2 受管 CSV 导入 + revenue-health 租户内授权读数

- Ticket: SYNOVA-PROACTIVE-SIGNALS-1A（CompanyOS #627，Card V5-2）
- Repo: synova-agent/SynovaAgent；基线: gitea/main @ 1652c5b3f703002a904b28486240263350d7b112
- 本文件是 wf-quick-01 deliver 阶段临时回执，随后按“最终 diff 无 out”要求删除。

## 已实现

1. `POST /api/import/csv` 由验签身份解析租户，body/query 的 orgId 仅作一致性声明；`CsvImportConnector` 写入 `props.orgId`（历史无 orgId 节点不猜归属、租户 scope 不可见）。
2. `revenue-health`：修复 compute tenant filter key（teamId → withOrgScope 归一为 orgId）与 CSV `total_revenue` 识别，合并 default/enterprise 图读；经真实 loader/registry 产出 `REVENUE-HEALTH-GROWTH` / `REVENUE-HEALTH-TOTAL-REVENUE` 并落既有 `metric_readings`（`degraded=0` + `source_id`/`evidence_ref`/`run_id`/`input_digest`/`def_version`）。旧 `check()` 仍返回 `SentinelFinding[]`；空/单期/仅成本显式 degraded。
3. `POST /api/sentinel/revenue-health/run` JWT 保护、租户绑定认证身份、真实注册 revenue-health 运行并落库，不依赖内存 runner；无 token/跨 org/未知字段/空数据/registry 不可用显式错误或 degraded。
4. `GET /api/sentinel/metrics/readings` 保留路径/旧字段，向后兼容返回来源/定义字段，只返回认证 org 的 rows；跨 org 403；空结果/表缺失/查询失败语义保持且不泄漏原始 CSV。
5. 文档：`docs/synova/proactive-work-v5-2-authorized-signals.md`；集成测试：`tests/routes/v5-2-proactive-signals.integration.test.ts`（A1–A4）。

## 验证（实际运行）

- `node node_modules/vitest/vitest.mjs run tests/routes/v5-2-proactive-signals.integration.test.ts tests/sentinel/metric-readings-reader.integration.test.ts` → 2 files / 15 tests passed。
- 相关集（新测试 + routes/import + sentinel-metrics-readings.route + tests/connectors + tests/sentinels + tests/sentinel + contract/l4-contract）：本身 251 files passed；另有既有 `tests/sentinel/tenant-filter-keys.test.ts` 因基线中 `businessKey` 未登记失败（与本次改动无关）；`tests/sentinel/metric-readings-reader.integration.test.ts` 原硬编码 2026-10-11 日期已过期，做最小化相对时间更新。
- `node node_modules/typescript/bin/tsc --noEmit` → exit 0。
- `bash scripts/check-architecture.sh` → 全部通过。
