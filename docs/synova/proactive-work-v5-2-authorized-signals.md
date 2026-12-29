# V5-2 受管 CSV 导入 + revenue-health 租户内授权读数（隔离/合成数据）

> 卡号：SYNOVA-PROACTIVE-SIGNALS-1A（#627）｜ 范围：Synova 合同 v2 V5-2
> 状态口径：仅交付隔离/合成数据下的 Synova 服务端能力与测试；**不**表示真实客户接入、生产部署、A+ 已放行或 G2/C5/G3/G4 完成。

## 1. 受管 CSV 导入的租户绑定

`POST /api/import/csv`（JWT 保护）：

- 租户唯一来源 = 验签身份 `req.auth.orgId`；按既有 `resolveRequestOrgId` 语义（身份优先、实例配置兜底）。
- 请求 body/query 中的 `orgId` **只作一致性声明**：与身份不一致 ⇒ `403 CROSS_ORG_DENIED`；不会作为写入租户。
- body 仅接受 `content`（必填字符串）与 `orgId`（可选声明）；未知字段 / 缺 content ⇒ `400 VALIDATION_ERROR`，非法 orgId 形态 ⇒ `400 INVALID_ORG_ID`。
- 既有空 CSV / 非法表头的降级响应（200 + `degraded: true` + warnings）与既有字段（`date/amount/category/description/source/importedAt`、category 拆分 `total_revenue`/`total_cost`）保持。
- `CsvImportConnector` 新增可选第 3 参 `orgId`：提供时每个 `resource/money` 节点写入 `props.orgId`（默认图分区 `enterprise` 保持）。旧构造签名（不传 orgId）保持兼容。
- 历史/未带 `orgId` 的节点：不迁移、不猜测归属；带 `withOrgScope(store, orgId)` 读取时自然不可见。

## 2. revenue-health 租户内真实计算

修复内容（`extensions/sentinels/revenue-health/computes/compute-revenue-growth.ts`、`aggregate.ts`）：

1. 租户过滤键从错误动态键 `{ [teamId]: teamId }` 改为 `{ teamId }`；经 loader 的 `withOrgScope` 统一归一为 `{ orgId }`（租户唯一真源）。
2. 收入节点识别同时兼容既有 `financialType === 'revenue'` 与 CSV 导入写入的 `total_revenue != null`（含显式 0）；成本-only 数据不会被误认为收入。
3. 读取收入节点时合并 `default` 与 CSV 连接器默认的 `enterprise` 图并按节点 id 去重，避免真实 CSV 路径图分区不一致导致空读。
4. 保持 `revenueHealthSentinel.check()` 旧契约：仍返回 `SentinelFinding[]`。新增 `checkWithMetrics()` 供 loader 调用（返回 `{ findings, metrics, degraded, warnings }`），loader 仅在哨兵声明该方法时优先使用，其他哨兵行为不变。
5. v2.0.0 口径修正（#635）：按期间（优先 `props.date`，缺省用合法 `props.period`）归并收入，同期间多行求和，期间升序取最新两期 `[上期, 本期]`；`收入增长率 = (本期合计 − 上期合计) / 上期合计`（round4），`收入合计 = 本期合计`；仅一期、上期 ≤ 0、缺期间/非法期间、金额无效/空数据均显式 degraded 且不产出 metrics；显式 0 为合法数值（上期为 0 时增长率不可定义，不写假 0）。

指标产出（仅真实两期收入数据且 compute 未降级时）：

| `metric_id` | 值 | 说明 |
|---|---|---|
| `REVENUE-HEALTH-GROWTH` | `computeRevenueGrowth.value`（ratio） | 收入增长率 `(本期合计 − 上期合计) / 上期合计` |
| `REVENUE-HEALTH-TOTAL-REVENUE` | `totalRevenue`（currency） | 本期收入合计（不是两期相加） |

持久化到既有 `metric_readings`（不改表结构、不新增 migration）：

- `org_id` = 认证租户；`source_type='compute'`；`source_id='sentinel-revenue-health'`；
- `evidence_ref='sentinel:revenue-health:<metric>:<inputDigest>'`；`input_digest` 为输入节点 id + 期间 + 数值（确定性排序）的 sha256 前 16 位；
- `run_id` 由 loader 生成；`def_version='revenue-health@2.0.0'`（`<哨兵名>@<manifest 版本>`；旧历史行不回写/不混用）；
- `observed_at` 为本次计算时间（即计算的 computedAt）；`degraded=0`（R4 三列齐全）。
- 空数据 / 单期 / 仅成本（缺收入）/ compute 降级：**不写假 0 指标**，显式 `degraded: true` 并带 warnings。

## 3. 租户内计算触发入口

`POST /api/sentinel/revenue-health/run`（JWT 保护；POST 不在 GET 白名单）：

- 租户来自已验签身份（`resolveRequestOrgId`）；body/query 的 `orgId` 只作一致性声明，冲突 ⇒ `403 CROSS_ORG_DENIED`。
- 仅允许 body/query 字段 `orgId`；未知字段 / 非对象 body ⇒ `400 VALIDATION_ERROR`，非法 orgId 形态 ⇒ `400 INVALID_ORG_ID`；无/无效 token ⇒ `401`。
- 运行方式：直接取真实注册表中的 `sentinel-revenue-health`（未加载时经真实 `loadSentinels` + `registerLoadedSentinels` 初始化），以真实 GraphStore + `withOrgScope` + `metricSink` 执行，**不依赖**全局内存 `SentinelRunner` 的旧结果。
- 成功：`200 { ok: true, degraded: false, orgId, sentinelId, executed: true, metrics, metricsWritten, findingsCount, checkedAt }`。
- 数据不足/空/单期：`200 { ok: false, degraded: true, code: 'NO_REVENUE_DATA' | 'INSUFFICIENT_REVENUE_PERIODS' | 'NO_REVENUE_METRICS', metricsWritten: 0, ... }`。
- db/GraphStore/registry 不可用或执行失败：`503 { ok: false, degraded: true, code: 'SENTINEL_RUN_DB_NOT_WIRED' | 'SENTINEL_REGISTRY_UNAVAILABLE' | 'SENTINEL_RUN_GRAPH_UNAVAILABLE' | 'SENTINEL_RUN_FAILED' }`。
- 响应仅含指标元信息/计数，不返回原始 CSV 行、description 或 Secret。

## 4. 授权只读接口（保留既有路径）

`GET /api/sentinel/metrics/readings`（既有 S-R6 路径与 query：`orgId`、`days`、`limit`，及 `metricId`/`includeRound`/`view`）：

- 仅返回认证 org 的 rows（`resolveRequestOrgId`；跨 org 声明 `403 CROSS_ORG_DENIED`；`orgId` 形态非法 `400 INVALID_ORG_ID`）。
- 每行保留旧字段：`org_id`、`metric_id`、`entity_id`、`observed_at`、`value`、`unit`、`source_type`、`is_estimated`、`confidence`、`degraded`。
- 向后兼容新增来源/定义字段：`source_id`、`evidence_ref`、`run_id`、`input_digest`、`def_version`（即既有表内列）。
- 映射口径：`observed_at` = 计算时间（computedAt）；`source_id`/`evidence_ref` = 来源引用；`def_version` = 定义/口径版本。
- 不返回原始 CSV 行、description、原始明细、Secret/token。
- 空结果：`200 { ok: true, count: 0, rows: [] }` 是"还没落过行"的合法业务态，**不是健康结论**；表缺失/查询失败：`200 { ok: false, degraded: true, count: 0, rows: [], errors: [...] }`（`TABLE_MISSING` / `QUERY_FAILED`）；db 未注入：`503 METRIC_READINGS_DB_NOT_WIRED`。
- 重启后从同一 SQLite 重新打开仍可读回（持久化于 SQLite，不依赖内存）。

## 5. 边界与未做

- 不改 A+ allowlist/合同/版本 pin；S-R6 在 A+ 仍为 degraded，升级由 COS V5-4 另批。
- 不改 COS 仓库/客户版 CompanyOS/运行中的治理 CompanyOS；不改 `metric_readings` schema、无新 migration、无新依赖。
- 不接真实客户/企业数据、不调用真实模型/外网、不部署；测试仅使用隔离/合成 CSV 与临时/内存 SQLite。
- 不把本实现表述为完整真实切片完成或生产接入。

## 6. 测试入口与合成数据

新增集成测试：`tests/routes/v5-2-proactive-signals.integration.test.ts`

- 使用 Node 内置 `http`/`fetch` + 真 Express 路由栈 + 真 `SqliteGraphStore` + 真 `metric_readings` 迁移 + 真 `jwtAuthMiddleware`/`signJwtToken` + 真 loader/registry。
- 覆盖 A1（两租户导入、声明冲突、历史无 orgId、重复导入、既有字段/错误语义）、A2（两期 CSV 计算、R4 字段、旧 `check` 兼容、空/单期/仅成本降级）、A3（两租户读回/字段/403/空/表缺失/查询失败/无泄漏/重开 DB）、A4（JWT/跨 org/未知字段/空数据/单期/真实注册落库/不依赖内存 runner/registry 不可用）。
- 合成 CSV 示例：`date,amount,category,description` + `revenue`/`cogs` 行。

运行（本工作树）：

```bash
node node_modules/vitest/vitest.mjs run tests/routes/v5-2-proactive-signals.integration.test.ts
node node_modules/typescript/bin/tsc --noEmit
```
