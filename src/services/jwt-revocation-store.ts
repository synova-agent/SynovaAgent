/**
 * services/jwt-revocation-store.ts — JWT 撤销 jti 的 SQLite 持久化（SF-06 / #607）
 *
 * 内存 `Set` 只是快速路径；本 store 是跨重启/跨连接的持久真源。
 * 表由迁移 010（`jwt_revocations`，SCHEMA_VERSION 10）建立；
 * 构造时注入 better-sqlite3 连接（便于“关闭/重开同一 DB 文件”的重启用例）。
 *
 * 契约:
 *   @input  db — better-sqlite3 `Database`（已跑 `reconcileSchema`）；jti / exp（Unix 秒）/ revokedAt（ISO 时间）；
 *           `now`（Unix 秒）**由调用方传入**（auth 侧用 systemClock）—— 本模块不直取系统时钟（time-injection 棘轮）
 *   @output isRevoked(jti, now) — true 当且仅当存在 jti 且 `expires_at >= now`（未过期的撤销仍生效）
 *           purgeExpired(now) — 只删 `expires_at < now` 的过期行，返回删除行数；未过期行永不被它删除
 *   @degraded 无静默降级：所有 SQL 异常包装为 `JwtRevocationStoreError`（带 code/phase/retryable）上抛，
 *             由调用方（auth.ts）记录日志并 fail-closed 或不完成撤销
 *   @authority Synova JWT 撤销清单的持久真源；唯一读写者是 `src/middleware/auth.ts`
 *   @not-here 不验签、不签发 JWT；不存 token 原文/密钥；不碰 `jwt_revocations` 以外的表
 *   @error `JWT_REVOCATION_READ_FAILED` / `JWT_REVOCATION_WRITE_FAILED` / `JWT_REVOCATION_PURGE_FAILED`
 *          / `JWT_REVOCATION_CLEAR_FAILED`（retryable=false；cause 保留底层错误）
 *
 * 安全：所有 SQL 只用 `?` 占位参数，无字符串拼接（jti 为外部可控值，不可拼进 SQL）。
 */
import type Database from 'better-sqlite3';

export type JwtRevocationStoreErrorCode =
  | 'JWT_REVOCATION_READ_FAILED'
  | 'JWT_REVOCATION_WRITE_FAILED'
  | 'JWT_REVOCATION_PURGE_FAILED'
  | 'JWT_REVOCATION_CLEAR_FAILED';

export type JwtRevocationStorePhase = 'isRevoked' | 'revoke' | 'purgeExpired' | 'clear';

/** 撤销存储的 typed error：调用方按 code/phase 归因，不得静默吞掉。 */
export class JwtRevocationStoreError extends Error {
  readonly code: JwtRevocationStoreErrorCode;
  readonly phase: JwtRevocationStorePhase;
  readonly retryable: boolean;

  constructor(
    code: JwtRevocationStoreErrorCode,
    phase: JwtRevocationStorePhase,
    message: string,
    options?: { cause?: unknown; retryable?: boolean },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'JwtRevocationStoreError';
    this.code = code;
    this.phase = phase;
    this.retryable = options?.retryable ?? false;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * JWT 撤销清单的 SQLite 存储（构造注入 db）。
 */
export class JwtRevocationStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * 写入一条撤销记录（幂等：同 jti 已存在则保持原行）。
   * 只落 jti / expires_at / revoked_at —— 不含 token 原文。
   */
  revoke(jti: string, exp: number, revokedAt: string): void {
    try {
      this.db.prepare(
        'INSERT INTO jwt_revocations (jti, expires_at, revoked_at) VALUES (?, ?, ?) '
        + 'ON CONFLICT(jti) DO NOTHING',
      ).run(jti, exp, revokedAt);
    } catch (err: unknown) {
      throw new JwtRevocationStoreError(
        'JWT_REVOCATION_WRITE_FAILED',
        'revoke',
        `JWT 撤销写入失败: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  /**
   * 该 jti 是否仍在撤销有效期内（`expires_at >= now`）。
   * 过期记录不阻止（与 verifyJwtToken 的 `exp < now` 过期判定同一时间边界）。
   * @param now Unix 秒，由调用方注入（auth 用 systemClock.now()）
   */
  isRevoked(jti: string, now: number): boolean {
    try {
      const row = this.db.prepare(
        'SELECT 1 AS hit FROM jwt_revocations WHERE jti = ? AND expires_at >= ? LIMIT 1',
      ).get(jti, now) as { hit: number } | undefined;
      return row !== undefined;
    } catch (err: unknown) {
      throw new JwtRevocationStoreError(
        'JWT_REVOCATION_READ_FAILED',
        'isRevoked',
        `JWT 撤销查询失败: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  /**
   * 只清 `expires_at < now` 的过期行（绝不删未过期撤销）。
   * @param now Unix 秒，由调用方注入（auth 用 systemClock.now()）
   * @returns 删除行数
   */
  purgeExpired(now: number): number {
    try {
      const info = this.db.prepare('DELETE FROM jwt_revocations WHERE expires_at < ?').run(now);
      return info.changes;
    } catch (err: unknown) {
      throw new JwtRevocationStoreError(
        'JWT_REVOCATION_PURGE_FAILED',
        'purgeExpired',
        `JWT 撤销过期清理失败: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  /** 清空整张 jwt_revocations 表（只此表；测试/重置用）。 */
  clear(): void {
    try {
      this.db.prepare('DELETE FROM jwt_revocations').run();
    } catch (err: unknown) {
      throw new JwtRevocationStoreError(
        'JWT_REVOCATION_CLEAR_FAILED',
        'clear',
        `JWT 撤销清单清空失败: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }
}
