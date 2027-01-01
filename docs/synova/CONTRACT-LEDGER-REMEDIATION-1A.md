# SYNOVA-CONTRACT-LEDGER-REMEDIATION-1A — 清过期契约登记与两条 known-red 转正

- 工单：CompanyOS #685 ／ Synova 产品仓 Issue #931
- 基线：`synova-agent/SynovaAgent` Gitea `main @ 3e0723128eb915bb909ca5e79acd44862f88be91`
- 日期：2027-01-01
- 边界：只改此修复切片写集；不改契约文本/映射/门禁/CI/runtime baseline/依赖/合同/A+；不部署、不接真实客户数据或模型。

## 1. 问题与根因

1. `tests/contract/known-divergences.yaml` 与 `tests/contract/known-red.yaml` 的登记项 `expiry: 2026-12-31` 在 2027-01-01 已过期，`loadKnownDivergences()` / `loadKnownRed()` 抛 `REGISTRY_LEDGER_EXPIRED`，导致任何 PR 的必需门 `core-gates / core (pull_request_target)` 在 contract/meta 阶段失败（含 runtime baseline PR #1574；本片不触碰该 PR 的任何文件）。
2. `SqliteStorageBackend` 存在两项真实契约违约：
   - `updatedAt`：原实现 `set()` 与建表默认使用 `datetime('now')`，返回 `YYYY-MM-DD HH:MM:SS`（空格、无 `T`/毫秒/`Z`），不符合 ISO 8601 UTC；`MemoryStorageBackend` 使用 `toISOString()`。
   - `keyPrefix`：原实现 `key LIKE ?` 拼接 `<prefix>%`，`_`/`%` 被当作通配符，不满足字面前缀语义；`MemoryStorageBackend` 使用 `startsWith`。
3. 两条 known-red：
   - `tests/golden-scenarios/gss-common.test.ts` 的 `targetNodeType` 断言为旧值 `'Financial'`，而权威映射 `extensions/ontology/field-mappings/erp-standard.json:4` 的输出为 `'outcome/financial'`。
   - `tests/l3/graphbridge-wiring.test.ts` 在基线上实测已绿（3 tests passed），登记过期未删。

## 2. 实际改动

| 文件 | 改动 |
|---|---|
| `src/store/storage-backend.ts` | ① 建表默认与 `set()` 写入均改为 `strftime('%Y-%m-%dT%H:%M:%fZ','now')`（ISO 8601 UTC 毫秒+Z；不新增 `Date` 直取，满足时钟注入计数棘轮）。② 初始化 `initSchema()` 对旧格式行 `YYYY-MM-DD HH:MM:SS` 做幂等迁移（改 `T`、补 `.000Z`）；`query()` 读取与 `ORDER BY` 也使用同一归一表达式，覆盖初始化后出现的旧行且保证按实际更新时间降序。③ `keyPrefix` 改为参数化字面比较 `substr(key, 1, length(?)) = ?`，不再使用未转义 `LIKE`；`namespace`/`limit`/排序/返回形状不变。 |
| `tests/contract/storage-backend.conformance.test.ts` | 保留现有 conformance 断言不变；新增 3 个测试覆盖：legacy 旧格式初始化迁移＋读取归一＋排序、新写入 ISO、DDL 默认 ISO、`_`/`%` 字面匹配、Memory 对等、namespace/limit、注入形状前缀不影响表。 |
| `tests/golden-scenarios/gss-common.test.ts:67` | 仅将 `targetNodeType` 期望对齐权威映射：`'Financial'` → `'outcome/financial'`；未改映射或其他断言。 |
| `tests/contract/known-divergences.yaml` | 保留 `schema_version: 1` / `meta`（`as_of` 更新为基线 `gitea/local-main@3e0723128`，`ruling`、`interface` 不变）；`divergences: []`。删除登记行 `updatedAt-iso`、`keyPrefix-literal`。 |
| `tests/contract/known-red.yaml` | 保留 `schema_version: 1` / `meta`（`as_of` 更新为基线，`ruling`、`policy` 不变）；`entries: []`。删除登记行 `tests/golden-scenarios/gss-common.test.ts`、`tests/l3/graphbridge-wiring.test.ts`。 |
| `tests/contract/conformance/meta.test.ts` | 两清单结构测试改为断言空列表（`divergences: []` / `entries: []`），保留 schema/meta 断言；在空列表断言之后保留原逐条校验循环（owner/expiry/ruling/evidence、case/implementation 存在、evidence 点名实现文件、known-red 路径存在）作为未来新增登记的守护；保留并补充缺文件、坏 YAML、坏 `schema_version`、非法字段（空 `owner`）、非法日期、已过期（两份清单）负例的判别力；保留 `CORE_ZERO_ASSERTIONS` 运行时零断言判据的适用性（所有用例均有断言）。未修改 `registry.ts`/loader。 |
| `tests/l3/graphbridge-wiring.test.ts` | 实测已绿，未修改（不在必需修改之列）。 |
| `docs/synova/CONTRACT-LEDGER-REMEDIATION-1A.md`、`out/synova-contract-ledger-remediation-1a/**` | 本说明、原始测试/构建/核心门证据与六字段回执。 |

未修改：`tests/contract/conformance/registry.ts`、其他 `tests/contract/**`、`.gitea/**`、`scripts/ci/**`、其他 `src/**`、`extensions/**`、`packages/**`、runtime/sidecar/基线文件、其他既有 docs、`out/result.md`、根 package/lockfile/依赖、CI、合同/A+、部署/真实 DB/凭据。

## 3. 验证证据（原始输出位于 `out/synova-contract-ledger-remediation-1a/evidence/`）

### 3.1 修复前（基线 `3e0723128` 工作树，2027-01-01）

`node_modules/.bin/vitest run tests/contract/storage-backend.conformance.test.ts tests/contract/conformance/meta.test.ts tests/golden-scenarios/gss-common.test.ts tests/l3/graphbridge-wiring.test.ts`
→ `Test Files 3 failed | 1 passed (4)` / `Tests 6 failed | 24 passed (30)`：
- conformance：两实现用例在读取过期清册时 `REGISTRY_LEDGER_EXPIRED` 失败；
- `gss-common.test.ts`：`expected 'outcome/financial' to be 'Financial'`；
- meta：两份清册首条 `expiry: 2026-12-31` 已过期；
- `graphbridge-wiring.test.ts`：通过（3 tests）。

详见 `evidence/before-targeted-tests.log`。

### 3.2 修复后（目标测试，2027-01-01）

同一命令另加 `tests/contract/time-injection.test.ts`（5 个测试文件）：
→ `Test Files 5 passed (5)` / `Tests 43 passed (43)`；输出包含：
- `CONFORMANCE_SUITE: MemoryStorageBackend cases=9 failing=0 knownViolations=0 registered=0`
- `CONFORMANCE_SUITE: SqliteStorageBackend cases=9 failing=0 knownViolations=0 registered=0`
- `DISCRIMINATION: broken-backend ⇒ red 2/9: delete, namespace`
- `tests/l3/graphbridge-wiring.test.ts (3 tests) 17ms`

详见 `evidence/after-targeted-tests.log`。

### 3.3 构建

`npm run build`
→ 退出码 0；`[build-backend] dist/backend.mjs OK (6.9M)`。

详见 `evidence/build.log`。

### 3.4 本地核心门

`bash scripts/ci/core-tests.sh --event manual`（按脚本环境要求：`CI=1`、`GITHUB_EVENT_NAME=workflow_dispatch`、`CORE_HEAD_SHA=c22f6e357dba4cea94d148c0ffa1665966b1cf03`、`RUNNER_TEMP`、`SYNO_GATE_DEGRADED_LOG`）
→ 退出码 0；`CORE-CONTRACT-COUNTS total=95 passed=95 skipped=0 failed=0 suites=44`、`CORE-USER-VISIBLE-COUNTS total=24 passed=24 skipped=0 failed=0 suites=20`、`CORE-TESTS RESULT rc=0 contract_passed=95 user_visible_passed=24 affected=skipped affected_passed=0 reason=manual-no-base`。
原始输出记录于 `out/synova-contract-ledger-remediation-1a/evidence/core-tests-manual.log` 及 `RECEIPT.md`。

### 3.5 PR exact-head 门

Synova PR 的 `core-gates / core (pull_request_target)` 在 exact head 上运行。2027-01-01 PR #1575 exact head `1d4b05661` 的 run 6660 在「事件映射与安装前受信预检」步骤失败：`CORE-TRUSTED-INPUT-CHANGED`（exit 2）——本片必需写集包含 `tests/contract/**`，按门禁裁定 §5.3 属于受信核心输入变更；CTO 确认走受控核心变更审查/合并路径并在合并后验证 main 门禁，本片不修改门禁/CI。

## 4. 回滚

revert 本片提交即可恢复 `SqliteStorageBackend` 旧行为、清册/meta/golden 测试旧版本与文档/证据；无数据库 schema 迁移/真实 DB/部署回滚（legacy 行的迁移为幂等原地归一，回滚仅回代码，不删数据）。
