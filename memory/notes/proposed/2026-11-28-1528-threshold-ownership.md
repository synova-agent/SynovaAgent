# 决策: #1528 阈值定义、默认先验与客户生效值分层（权威文档同步）

状态: proposed
日期: 2026-11-28

## 现状

阈值归属长期"四说并存"：①本体层规范 v2.11 §11.3（院方镜像）裁"阈值＝②档、物理载体三层（manifest／industries／customer-config L2）、只经 `resolveThresholds`、须回显 `source`、④d 不放阈值"；②#1520 DEV DOC 记的创始人 2026-11-26 裁定把客户目标归④、引擎 `thresholdSource='customer_target'`；③宪章 v8.8 只有"②只负责结构／参数值归④"原则，未写阈值归谁；④代码现状 `resolveThresholds`＝manifest＋memStore（D577）、不读 industries/L2、无 `source` 回显，`middle-evolution-engine` 运行期还回写 `extensions/**/thresholds.json`，`customer-config/` 在 HEAD 不存在。#1520 §11.2 B1/B2 与首片 DEV DOC U12 均登记为待裁，阻塞对应票的方向与验收口径。

## 决定

按创始人 2026-11-28 正式裁定落八条：①阈值定义/比较方向/适用指标/报警·增强语义/默认先验归③哨兵内容；②阈值变更治理仍按②档提案制，**②档是治理档位、不是②本体层**，不得把阈值定义搬进本体结构；③客户在特定期间实际生效的阈值数值归④，来源至少分 `customer_target/customer_measured/calibrated/manual_approved` 四类且不得互相冒充，**实测值本身不是阈值**；④`manifest`/行业/专业内容包承载默认阈值，客户配置文件只作覆写提案或导入输入、批准后经③写④，运行时不把 L2 客户文件当与④平行的权威真源；⑤运行时顺序＝有效客户值→专业/行业默认→基线默认，客户记录过期/冲突/字段不全/来源不明必须显式报告，禁静默回退、禁默认值冒充客户生效值；⑥运行时输出至少含 value/unit/sourceType/sourceId/适用期间/版本/当前状态/实际选中来源，未采用客户值须说明原因；⑦报警与增强阈值同归属/写入/版本/来源规则，每循环至少一个增强阈值或等价正向观测机制，单哨兵不适用显式 `enhanceApplicable:false`，不得把循环级正向覆盖变成每个哨兵硬造 enhance；⑧禁止运行期直接回写 `extensions/**/thresholds.json`，后续改受控提案或经③写④。

文档落点：宪章 v8.9 新增 §4.3.2；总体施工规格 v1.7 新增 §3.1.1＋阶段 3 验收项＋§13 院方镜像待同步清单；#1520 DEV DOC v2.1 把 B1/B2 改"已裁"并落 `sourceType` 词表/每对象 `threshold` 输出/`enhanceApplicable:false`；首片 DEV DOC v1.6 解除 U12 且声明"仍阈值零变更、不授权改实现"；DOCS-REGISTRY 与 claim 同步。本轮只改文档，不写代码、不改运行时读取路径、不新增门禁、不自行合并。

## 依据

- 创始人 2026-11-28 正式裁定（本会话原始指令，9 条；由 #1528 Issue 钉存）。
- 冲突原始出处：`docs/specs/ontology/本体层规范-v2.11.md:494-510`；`docs/synova/coordination/编码指令-ingest-v0-V3-哨兵阈值评估-20261125.md:379-380`；`src/sentinel/sentinel-loader.ts:126-180`；`src/loops/middle-evolution-engine.ts:88-96,493-588`。
- 权威顺序：创始人最新裁定 ＞ 当前确认方案 ＞ 宪章与本体规范 ＞ 历史方案/过程材料；代码现状只判"现在是什么"，不反推"应该是什么"。

## 生效时点

本 Note 随 #1528 文档 PR 留痕；PR 复核并合并后才成为 main 上的文档事实。本体层规范 v2.11 为院方镜像，**产品仓不改**，三条冲突登记在规格 v1.7 §13 待院方同步；镜像未同步前以本次裁定与宪章 v8.9 为准。运行时实现（resolveThresholds 四层输入、客户值入④、止回写内容文件）不在本票，另立实现票，验收要求见规格 v1.7 §3.1.1。
