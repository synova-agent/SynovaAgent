/**
 * store/schema-migration.ts — Schema 版本化迁移 (Phase 3.2)
 *
 * 提供 reconcileSchema 函数，统一管理 SQLite 数据库 schema 变更。
 * 迁移文件命名: src/store/migrations/00N-*.ts
 *
 * 铁律 24: 降级路径有 log.warn
 * 铁律 38: 纯类型安全
 */
import type Database from 'better-sqlite3';
import { createLogger } from '@synova/logger';
import { graphNodesPropsMigration } from './migrations/001-graph-nodes-props';
import { metricReadingsMigration } from './migrations/002-metric-readings';
import { orgsMigration } from './migrations/003-orgs';
import { graphTriplesRebuildMigration } from './migrations/004-graph-triples-rebuild';
import { enterpriseScanMigration } from './migrations/006-enterprise-scan';
import { metricObservationsMigration } from './migrations/007-metric-observations';
import { thresholdValuesMigration } from './migrations/008-threshold-values';
import { managerAcceptanceMigration } from './migrations/009-manager-acceptance';
import { jwtRevocationsMigration } from './migrations/010-jwt-revocations';

const log = createLogger('store/schema-migration');

// ═══ 常量 ═══

/** 当前 schema 版本。每次新增迁移文件时递增。 */
export const SCHEMA_VERSION = 10;

// ═══ Migration 定义 ═══

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

/**
 * 已注册的迁移列表。
 * 按版本号顺序执行。
 */
const migrations: Migration[] = [
  // D355: 旧库 graph_nodes 以 props_json 存储属性 → 补 props 列并回填（K3 P0-3）
  graphNodesPropsMigration,
  // #1053（2-1a）: 承重件 W1 —— 测量值时序表 metric_readings（17 列 + 3 索引）
  metricReadingsMigration,
  // #1371: 租户注册表 orgs（cron org 维度的唯一真源；CTO 2026-10-08 裁）
  orgsMigration,
  // #1455 (B2, P1): 旧库 graph_triples 表形状漂移 —— `id INTEGER PRIMARY KEY AUTOINCREMENT`
  // 且只有 props_json ⇒ 读面 `no such column: props`、写面 `datatype mismatch`（实测）。
  // 只补列属半修（SQLite 改不了列类型/PK）⇒ 整表重建到 canonical（TEXT PK + props）。
  // 🔴 本迁移的 DDL 属 schema 面 ⇒ **落地前须 CTO 逐字批**（见交付件 DDL 待批清单）。
  graphTriplesRebuildMigration,
  enterpriseScanMigration,
  // #1431（阶段 2 · T1）: 指标观测严格表 metric_observations（四键 + period，旧表零改动）
  metricObservationsMigration,
  thresholdValuesMigration,
  // #596: ManagerAcceptance 独立对象存储（仅新表/索引/immutability trigger，不改既有表）
  managerAcceptanceMigration,
  // #607 / SF-06: JWT 撤销 jti 持久化表 jwt_revocations（重启/新连接后已撤销 token 不复活）
  jwtRevocationsMigration,
];

// ═══ 版本门禁类型（#964 Q-8，裁 395） ═══

/** v1 = 隐式基线（初始 schema 由各 store 的 initSchema 建立，无独立迁移文件） */
const MIGRATION_BASELINE_VERSION = 1;

/** schema 版本门禁 typed error 码（铁律 32：可分类、可归因） */
export type SchemaMigrationErrorCode =
  | 'SCHEMA_TOO_NEW'
  | 'MIGRATION_CHAIN_GAP'
  | 'MIGRATION_DUPLICATE_VERSION';

/** schema 版本门禁 typed error —— 版本/链违约一律抛错（不是静默跳过） */
export class SchemaMigrationError extends Error {
  readonly code: SchemaMigrationErrorCode;
  readonly phase: 'chain' | 'reconcile';
  readonly retryable = false;

  constructor(code: SchemaMigrationErrorCode, phase: 'chain' | 'reconcile', message: string) {
    super(message);
    this.name = 'SchemaMigrationError';
    this.code = code;
    this.phase = phase;
  }
}

/**
 * 迁移链完整性断言（**相邻 +1、无重复、首条 = v1 基线+1、末条 = 当前版本**）。
 *
 * 为什么在模块加载时跑：DSH session-format `chain.ts` 的做法是"非相邻即抛"——
 * 迁移链一旦缺环/重复，`pending` 过滤会**跨过缺环直接执行后续迁移**（在旧 schema 上叠新 DDL
 * = 静默数据损坏）。这里把校验前移到 import 期 ⇒ 构建/启动即红，不等运行时。
 *
 * @input  list — 迁移注册表（须按版本升序）；schemaVersion — 本构建的当前版本
 * @output 无（通过即返回）
 * @throws SchemaMigrationError —— `MIGRATION_CHAIN_GAP`（缺环/越界/末条≠当前版本）／
 *         `MIGRATION_DUPLICATE_VERSION`（同版本出现两次）
 */
export function assertMigrationChain(list: readonly Migration[], schemaVersion: number): void {
  if (list.length === 0) {
    if (schemaVersion <= MIGRATION_BASELINE_VERSION) return;
    throw new SchemaMigrationError(
      'MIGRATION_CHAIN_GAP',
      'chain',
      `schemaVersion=${schemaVersion} 但迁移注册表为空（v1 基线之后必须有迁移文件）`,
    );
  }
  let expected = MIGRATION_BASELINE_VERSION + 1;
  for (const migration of list) {
    if (migration.version === expected - 1) {
      throw new SchemaMigrationError(
        'MIGRATION_DUPLICATE_VERSION',
        'chain',
        `迁移版本重复：v${migration.version}（${migration.name}）—— 链必须严格 +1 递增`,
      );
    }
    if (migration.version !== expected) {
      throw new SchemaMigrationError(
        'MIGRATION_CHAIN_GAP',
        'chain',
        `迁移链缺环/乱序：期望 v${expected}，实得 v${migration.version}（${migration.name}）`,
      );
    }
    expected += 1;
  }
  if (expected - 1 !== schemaVersion) {
    throw new SchemaMigrationError(
      'MIGRATION_CHAIN_GAP',
      'chain',
      `迁移链末条 v${expected - 1} ≠ SCHEMA_VERSION ${schemaVersion} —— 版本与迁移文件不同步`,
    );
  }
}

// 模块加载即校验生产链（构建/启动 fail-fast；不等到某个库上才发现缺环）
assertMigrationChain(migrations, SCHEMA_VERSION);

// ═══ reconcileSchema ═══

/**
 * 协调 schema 版本。
 * 1. 创建 schema_version 表（如果不存在）
 * 2. 读取当前版本
 * 3. 顺序执行所有缺少的迁移
 * 4. 更新版本号
 *
 * 幂等：重复调用安全。
 */
export function reconcileSchema(db: Database.Database): void {
  // 创建 schema_version 表
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // 读取当前版本（#1366）：
  //   ① **取 MAX 而非 `ORDER BY updated_at DESC LIMIT 1`** —— 后者在**同秒并列**（SQLite 无确定序）时
  //      会取到**旧**行 ⇒ `currentVersion < SCHEMA_VERSION` ⇒ 最后一条迁移被**重复执行**
  //      （实测：新库插入 2/3 两行同秒 ⇒ reader 返回 2；二次 reconcile ⇒ schema_version 追加一行）。
  //   ② **只认数值行**：同表还存**字符串 tag**（`'d93b_actor_role'` / `'d551_target_type'` /
  //      `'k6_confirm_decision'` / `'d551_memory_type'`，由 feedback-collector / agent-memory-store 写入；
  //      列声明 `INTEGER NOT NULL` 在 SQLite 无强制 ⇒ 实际存为 TEXT）⇒ 旧写法 `as { version: number }`
  //      是**单方面断言**：字符串混入后 `currentVersion >= SCHEMA_VERSION` 退化为 NaN 比较（恒 false）
  //      ⇒ 走"无待执行迁移 ⇒ 只插版本号"分支 ⇒ 每次启动都追加一行（实测已复现）。
  //   ③ 第二层防御：JS 侧数值守卫（非数值 ⇒ 视为 0），与 SQL 侧 `typeof(version)='integer'` 双保险。
  //
  // 🔴 **写入侧不动（两侧一起定后的结论，不是遗漏）**：
  //   · `MAX(数值)` 对"多行 / 同秒并列"天然免疫 ⇒ **写侧无需改动**即可修正上述两处；
  //   · 保留"逐迁移一行"（`:75` 初始化路径 + `:84` 每迁移一行）⇒ **保留可审计历史**（哪次跑过哪些迁移）；
  //   · 反向验证（本卡反例 M3）：**只改写侧**（例如"循环结束后只插一次最终版本"）在**既有库**上
  //     （已含同秒多行 `[2,3]`）**仍会读旧行** ⇒ 证明读侧才是必要修复；
  //   · 且"只插最终版本"**不能**解决字符串 tag 面（更晚写入的 tag 仍会是"最新行"）⇒ 读侧守卫必要。
  const row = db.prepare(
    "SELECT MAX(version) AS maxVersion FROM schema_version WHERE typeof(version) = 'integer'",
  ).get() as { maxVersion: number | null } | undefined;
  const currentVersion = typeof row?.maxVersion === 'number' ? row.maxVersion : 0;

  if (currentVersion > SCHEMA_VERSION) {
    // #964 Q-8: 库比构建新 ⇒ **拒**（DSH session-format `chain.ts:79-87` 同口径）。
    // 旧实现的 `>=` 会把"回滚部署后旧构建跑新 schema"静默放行 ⇒ 撞新列/新约束才爆。
    throw new SchemaMigrationError(
      'SCHEMA_TOO_NEW',
      'reconcile',
      `库 schema 版本 ${currentVersion} 高于本构建 ${SCHEMA_VERSION} —— 拒绝运行（回滚部署会误读新列/新约束）`,
    );
  }

  if (currentVersion === SCHEMA_VERSION) {
    log.debug({ currentVersion, schemaVersion: SCHEMA_VERSION }, 'Schema 已是最新');
    return;
  }

  // 按版本顺序执行迁移
  const pending = migrations.filter(m => m.version > currentVersion && m.version <= SCHEMA_VERSION);
  if (pending.length === 0) {
    if (migrations.length === 0) {
      // 无迁移文件的构建（历史形态）⇒ 仅初始化版本号（保持旧语义）
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
      log.info({ schemaVersion: SCHEMA_VERSION }, 'Schema 版本已初始化（无迁移文件）');
      return;
    }
    // #964 Q-8: 链已由 assertMigrationChain 校验 ⇒ 此处只可能是"版本落后但无可执行迁移"的非法态
    //（如 SCHEMA_VERSION 被 bump 而迁移文件未同步）—— 禁止盲插版本号（会把未执行迁移记账为已执行）
    throw new SchemaMigrationError(
      'MIGRATION_CHAIN_GAP',
      'reconcile',
      `currentVersion=${currentVersion} < SCHEMA_VERSION=${SCHEMA_VERSION} 但无可执行迁移 —— 拒绝盲插版本号`,
    );
  }

  for (const migration of pending) {
    try {
      log.info({ version: migration.version, name: migration.name }, `执行迁移 ${migration.version}: ${migration.name}`);
      migration.up(db);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migration.version);
      log.info({ version: migration.version }, `迁移 ${migration.version} 完成`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error({ err: msg, version: migration.version }, `迁移 ${migration.version} 失败`);
      throw err; // 迁移失败必须阻止启动
    }
  }
}
