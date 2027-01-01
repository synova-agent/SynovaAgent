# 六字段回执 · SYNOVA-CONTRACT-LEDGER-REMEDIATION-1A

## 1. 实际改动
- `src/store/storage-backend.ts`：SQLite `updatedAt` ISO 8601 UTC（DDL 默认与 `set()` 均用 SQLite `strftime('%Y-%m-%dT%H:%M:%fZ','now')`、legacy `YYYY-MM-DD HH:MM:SS` 初始化迁移 + 读取/排序归一；不新增 `Date` 直取）；`keyPrefix` 改参数化 `substr(key,1,length(?)) = ?` 字面匹配。
- `tests/contract/storage-backend.conformance.test.ts`：新增 legacy/排序/DDL 默认/字面前缀/对等/注入形状测试（不删原断言）。
- `tests/golden-scenarios/gss-common.test.ts:67`：`targetNodeType` 期望对齐权威映射 `outcome/financial`。
- `tests/contract/known-divergences.yaml` / `tests/contract/known-red.yaml`：保留 schema/meta，列表清空（共删除 4 条登记行）。
- `tests/contract/conformance/meta.test.ts`：空清册断言 + 保留/补充缺文件/坏 YAML/坏 schema/非法字段/过期负例；`registry.ts` 与 loader 未改。
- `docs/synova/CONTRACT-LEDGER-REMEDIATION-1A.md`、`out/synova-contract-ledger-remediation-1a/**`：说明与证据。
- `tests/l3/graphbridge-wiring.test.ts` 实测已绿，未修改。

## 2. A 表原始输出（摘要，全文见 evidence/）
（待本地核心门完成后补全）

## 3. 与 DEV DOC 偏差
- 未修改 `tests/l3/graphbridge-wiring.test.ts`（实测已绿，符合“仅实测需要时修改”）。
- 其余按 DEV DOC V5/Issue #685 范围执行；仅 §4 写集；未延期 expiry、未改映射/registry/门禁/CI/依赖/runtime baseline。

## 4. 未验证项
- runtime baseline PR #1574 未触碰、未验证（本片仅恢复清册/契约修复）。
- exact-head `core-gates / core` 以 PR 上 Gitea CI 结果为准（见 PR）。
- 不宣称多用户/任务工作流/生产/G2–G4/真实客户数据/部署。

## 5. 需 CTO 裁定
- 无（未遇到需要改契约/映射/registry/门禁/CI 的停点）。

## 6. 回滚
- 回滚本片提交即可恢复旧行为/旧测试/旧清册；无 DB 迁移或部署回滚（legacy 行为幂等原地归一，不删数据）。
