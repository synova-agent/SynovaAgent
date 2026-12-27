/**
 * 迁移 010 — JWT 撤销持久化（SYNOVA-SF06-JWT-REVOCATION-PERSIST-1A / #607）。
 *
 * 只新建一张表 + 一个 expires_at 索引；不改任何既有表/数据。
 *
 *   jwt_revocations : 已撤销 JWT 的 jti 及其过期时间（撤销跨重启/新连接仍生效）
 *
 * 表里只存 jti / expires_at / revoked_at；**不存 token 原文、不存密钥**。
 * 撤销记录由 src/services/jwt-revocation-store.ts 写入/查询/清理。
 * 幂等: CREATE ... IF NOT EXISTS，fresh DB 与 v9 旧库均可重复执行。
 * 不提供 down migration；回滚用迁移前 .backup（本票不碰 live DB）。
 *
 * @input v9 或更早的 SQLite 数据库（reconcileSchema 调用）
 * @output 新表 jwt_revocations + 索引 ix_jwt_revocations_expires_at 就绪；schema_version 由 reconcileSchema 记 10
 * @degraded 无；DDL 失败直接上抛，由 reconcileSchema 阻断启动
 * @authority Synova JWT 撤销清单的持久真源（与内存 Set 快速路径并存）
 * @not-here 不改既有表/数据；不存 token 原文/密钥；不做 JWT 验签/签发（src/middleware/auth.ts）
 * @error 任一 DDL 失败 → 抛错（不静默）
 */
import type Database from 'better-sqlite3';
import type { Migration } from '../schema-migration';

const JWT_REVOCATIONS_DDL = `
CREATE TABLE IF NOT EXISTS jwt_revocations (
  jti        TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  revoked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_jwt_revocations_expires_at
  ON jwt_revocations (expires_at);
`;

export const jwtRevocationsMigration: Migration = {
  version: 10,
  name: 'jwt-revocations',
  up: (db: Database.Database): void => {
    db.transaction((): void => {
      db.exec(JWT_REVOCATIONS_DDL);
    })();
  },
};
