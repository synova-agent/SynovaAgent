/**
 * tests/security/sf06-jwt-revocation.test.ts — SF-06 (#607)
 *   默认 JWT TTL 7 天 → 8 小时；撤销 jti 从仅内存 Set → SQLite jwt_revocations（迁移 010 / schema 10）。
 *
 * 覆盖 DEV DOC V5 §7 A1–A6：
 *   A1 默认 TTL 8h；JWT_EXPIRY 正整数显式覆盖（动态解 payload）。
 *   A2 migration 010 / SCHEMA_VERSION 10；表/PK/索引；009 仍=9；空库、v9 升级、幂等、SCHEMA_TOO_NEW。
 *   A3 revokeToken 写入 jti/expires_at/revoked_at；verify → Token revoked；同用户新 jti 有效。
 *   A4 同一 DB 文件关闭重开 + 全新 auth 模块（内存 Set 为空）仍 Token revoked；无 DB 内存旧路径不崩。
 *   A5 过期记录不阻止；purgeExpired 只删过期；表无 token 原文；参数化（注入串不命中）；不碰其它表。
 *   A6 DB 读/写异常：typed code + log.error（非静默），verify 返回 401 结构（不 500），不静默成功。
 *
 * 真 SQLite（better-sqlite3）+ 真 JWT 签名；不 mock 被测管线。
 * 夹具逐例保存/恢复 env；临时文件目录 mkdtemp + 清理。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';

const logCapture = vi.hoisted(() => {
  const calls: Array<{ level: string; meta?: { code?: string; phase?: string; degraded?: boolean }; msg?: unknown }> = [];
  return { calls };
});

vi.mock('@synova/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@synova/logger')>();
  const record = (level: string) => (meta?: { code?: string; phase?: string; degraded?: boolean }, msg?: unknown) => {
    logCapture.calls.push({ level, meta, msg });
  };
  return {
    ...actual,
    createLogger: () => ({
      info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug'),
    }),
  };
});

import { reconcileSchema, SCHEMA_VERSION, SchemaMigrationError } from '../../src/store/schema-migration';
import { jwtRevocationsMigration } from '../../src/store/migrations/010-jwt-revocations';
import { managerAcceptanceMigration } from '../../src/store/migrations/009-manager-acceptance';
import { thresholdValuesMigration } from '../../src/store/migrations/008-threshold-values';
import { JwtRevocationStore, JwtRevocationStoreError } from '../../src/services/jwt-revocation-store';
import { systemClock } from '../../src/services/clock';
import {
  signJwtToken,
  verifyJwtToken,
  revokeToken,
  isTokenRevoked,
  clearRevokedTokens,
  setJwtRevocationStoreForTests,
  jwtAuthMiddleware,
  type JwtPayload,
} from '../../src/middleware/auth';

// ════════════════════════════════════════════════════════════════
// 夹具
// ════════════════════════════════════════════════════════════════

const TEST_SECRET = 'sf06-jwt-revocation-test-secret-0123456789';

const ORIGINAL_ENV = {
  JWT_SECRET: process.env['JWT_SECRET'],
  JWT_EXPIRY: process.env['JWT_EXPIRY'],
  DEV_MODE: process.env['DEV_MODE'],
};

const openedDbs: Database.Database[] = [];
const tempDirs: string[] = [];

function memoryDb(): Database.Database {
  const db = new Database(':memory:');
  openedDbs.push(db);
  reconcileSchema(db);
  return db;
}

function tempDbPath(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'synova-sf06-'));
  tempDirs.push(dir);
  return { dir, file: join(dir, 'synova.db') };
}

function decodePayload(token: string): JwtPayload {
  const part = token.split('.')[1];
  if (!part) throw new Error('token 缺 payload 段');
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as JwtPayload;
}

/** 用测试secret 直接签一个任意 exp 的 token（用于过期边界；不改被测签发逻辑）。 */
function signWithExp(payload: { sub: string; role: string; orgId: string; iat: number; exp: number; jti: string }): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', TEST_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

interface FakeRes {
  statusCode?: number;
  body?: unknown;
  status(code: number): FakeRes;
  json(body: unknown): FakeRes;
}

function mockRes(): FakeRes {
  const res: FakeRes = {
    status(code: number) { res.statusCode = code; return res; },
    json(body: unknown) { res.body = body; return res; },
  };
  return res;
}

function codes(level?: string): string[] {
  return logCapture.calls
    .filter(c => level === undefined || c.level === level)
    .map(c => c.meta?.code)
    .filter((c): c is string => typeof c === 'string');
}

function maxSchemaVersion(db: Database.Database): number {
  const row = db.prepare(
    "SELECT MAX(version) AS v FROM schema_version WHERE typeof(version) = 'integer'",
  ).get() as { v: number };
  return row.v;
}

beforeEach(() => {
  process.env['JWT_SECRET'] = TEST_SECRET;
  process.env['DEV_MODE'] = 'false';
  delete process.env['JWT_EXPIRY'];
  setJwtRevocationStoreForTests(null);
  clearRevokedTokens();
  logCapture.calls.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  setJwtRevocationStoreForTests(undefined);
  for (const db of openedDbs.splice(0)) {
    try { db.close(); } catch { /* 已在用例内关闭 */ }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ════════════════════════════════════════════════════════════════
// A1 — 默认 TTL 8h；JWT_EXPIRY 正整数仍显式覆盖
// ════════════════════════════════════════════════════════════════

describe('A1 — 默认 JWT TTL 8h，JWT_EXPIRY 显式覆盖', () => {
  it('无 JWT_EXPIRY：新 token 的 exp − iat = 28800（8 小时）', () => {
    delete process.env['JWT_EXPIRY'];
    const token = signJwtToken({ sub: 'ttl-user', role: 'ga', orgId: 'org-ttl' });
    expect(token).toBeTruthy();
    const payload = decodePayload(token as string);
    expect(payload.exp - payload.iat).toBe(28800);
  });

  it('JWT_EXPIRY=120：exp − iat = 120（显式覆盖仍生效）', () => {
    process.env['JWT_EXPIRY'] = '120';
    const token = signJwtToken({ sub: 'ttl-user', role: 'ga', orgId: 'org-ttl' });
    expect(token).toBeTruthy();
    const payload = decodePayload(token as string);
    expect(payload.exp - payload.iat).toBe(120);
  });

  it.each(['0', '-1', 'abc'])('非法/非正 JWT_EXPIRY=%s ⇒ 回落默认 28800', (raw) => {
    process.env['JWT_EXPIRY'] = raw;
    const token = signJwtToken({ sub: 'ttl-user', role: 'ga', orgId: 'org-ttl' });
    expect(token).toBeTruthy();
    const payload = decodePayload(token as string);
    expect(payload.exp - payload.iat).toBe(28800);
  });

  it('JWT 格式/claim 契约不变：三段、HS256、sub/role/orgId/iat/exp/jti 齐', () => {
    const token = signJwtToken({ sub: 'shape-user', role: 'manager', orgId: 'org-shape' });
    expect(token).toBeTruthy();
    const parts = (token as string).split('.');
    expect(parts).toHaveLength(3);
    expect(JSON.parse(Buffer.from(parts[0] as string, 'base64url').toString('utf8'))).toEqual({ alg: 'HS256', typ: 'JWT' });
    const payload = decodePayload(token as string);
    expect(payload.sub).toBe('shape-user');
    expect(payload.role).toBe('manager');
    expect(payload.orgId).toBe('org-shape');
    expect(typeof payload.iat).toBe('number');
    expect(typeof payload.exp).toBe('number');
    expect(typeof payload.jti).toBe('string');
    expect(payload.jti.length).toBeGreaterThan(0);
  });
});

// ════════════════════════════════════════════════════════════════
// A2 — migration 010 / SCHEMA_VERSION 10
// ════════════════════════════════════════════════════════════════

describe('A2 — migration 010 jwt_revocations / SCHEMA_VERSION 10', () => {
  it('元数据：jwtRevocationsMigration.version=10、name=jwt-revocations；SCHEMA_VERSION=10', () => {
    expect(jwtRevocationsMigration.version).toBe(10);
    expect(jwtRevocationsMigration.name).toBe('jwt-revocations');
    expect(SCHEMA_VERSION).toBe(10);
  });

  it('既有迁移元数据不动：009 仍=9（manager-acceptance）、008 仍=8', () => {
    expect(managerAcceptanceMigration.version).toBe(9);
    expect(managerAcceptanceMigration.name).toBe('manager-acceptance');
    expect(thresholdValuesMigration.version).toBe(8);
  });

  it('空库 reconcile → v10；jwt_revocations 表 3 列、jti 主键、expires_at 索引', () => {
    const db = memoryDb();
    expect(maxSchemaVersion(db)).toBe(10);

    const cols = db.pragma('table_info(jwt_revocations)') as Array<{
      name: string; type: string; notnull: number; pk: number;
    }>;
    expect(cols.map(c => c.name)).toEqual(['jti', 'expires_at', 'revoked_at']);
    expect(cols.filter(c => c.pk === 1).map(c => c.name)).toEqual(['jti']);
    expect(cols.find(c => c.name === 'jti')?.type).toBe('TEXT');
    expect(cols.find(c => c.name === 'expires_at')?.type).toBe('INTEGER');
    expect(cols.find(c => c.name === 'expires_at')?.notnull).toBe(1);
    expect(cols.find(c => c.name === 'revoked_at')?.type).toBe('TEXT');
    expect(cols.find(c => c.name === 'revoked_at')?.notnull).toBe(1);

    const indexes = db.pragma('index_list(jwt_revocations)') as Array<{ name: string; unique: number }>;
    expect(indexes.map(i => i.name)).toContain('ix_jwt_revocations_expires_at');
    const idxCols = db.pragma('index_info(ix_jwt_revocations_expires_at)') as Array<{ name: string }>;
    expect(idxCols.map(c => c.name)).toEqual(['expires_at']);
  });

  it('v9 旧库升级：缺 jwt_revocations 且 schema_version=9 → reconcile 后到 10 并补表', () => {
    const db = memoryDb();
    db.exec('DROP INDEX IF EXISTS ix_jwt_revocations_expires_at');
    db.exec('DROP TABLE jwt_revocations');
    db.prepare('DELETE FROM schema_version WHERE version = 10').run();
    expect(maxSchemaVersion(db)).toBe(9);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'jwt_revocations'").get()).toEqual({ n: 0 });

    reconcileSchema(db);

    expect(maxSchemaVersion(db)).toBe(10);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'jwt_revocations'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ix_jwt_revocations_expires_at'").get()).toEqual({ n: 1 });
  });

  it('幂等：重复 reconcile / 重复 up 不抛，行保留，schema_version 不重复追加', () => {
    const db = memoryDb();
    const store = new JwtRevocationStore(db);
    store.revoke('jti-idem', 2_000_000_000, '2026-12-27T00:00:00.000Z');
    const versionRows = (db.prepare('SELECT COUNT(*) AS n FROM schema_version').get() as { n: number }).n;

    expect(() => reconcileSchema(db)).not.toThrow();
    expect(() => jwtRevocationsMigration.up(db)).not.toThrow();
    expect(maxSchemaVersion(db)).toBe(10);
    expect((db.prepare('SELECT COUNT(*) AS n FROM schema_version').get() as { n: number }).n).toBe(versionRows);
    expect((db.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(1);
  });

  it('SCHEMA_TOO_NEW 仍生效：schema_version=11 的库被拒（typed code）', () => {
    const db = memoryDb();
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(11);
    try {
      reconcileSchema(db);
      throw new Error('expected SCHEMA_TOO_NEW');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(SchemaMigrationError);
      if (err instanceof SchemaMigrationError) expect(err.code).toBe('SCHEMA_TOO_NEW');
    }
  });
});

// ════════════════════════════════════════════════════════════════
// A3 — revokeToken 写入 DB；当前验证 Token revoked；同用户新 token 有效
// ════════════════════════════════════════════════════════════════

describe('A3 — revokeToken 持久化写入 + 当前验证', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = memoryDb();
    setJwtRevocationStoreForTests(new JwtRevocationStore(db));
    clearRevokedTokens();
  });

  it('revoke 后再 verify → Token revoked；DB 行含 jti / expires_at / revoked_at', () => {
    const token = signJwtToken({ sub: 'revoke-user', role: 'admin', orgId: 'org-revoke' });
    expect(token).toBeTruthy();
    const payload = decodePayload(token as string);

    const before = verifyJwtToken(token as string);
    expect(before.payload).toBeTruthy();

    expect(revokeToken(token as string)).toBe(true);

    const row = db.prepare(
      'SELECT jti, expires_at, revoked_at FROM jwt_revocations WHERE jti = ?',
    ).get(payload.jti) as { jti: string; expires_at: number; revoked_at: string } | undefined;
    expect(row).toBeTruthy();
    expect(row?.jti).toBe(payload.jti);
    expect(row?.expires_at).toBe(payload.exp);
    expect(typeof row?.revoked_at).toBe('string');
    expect(Number.isNaN(Date.parse(row?.revoked_at as string))).toBe(false);

    expect(isTokenRevoked(payload.jti)).toBe(true);
    expect(verifyJwtToken(token as string)).toEqual({ payload: null, error: 'Token revoked' });
  });

  it('同用户新 token（新 jti）仍有效；未撤销 token 不受影响', () => {
    const token1 = signJwtToken({ sub: 'same-user', role: 'admin', orgId: 'org-revoke' });
    expect(token1).toBeTruthy();
    expect(revokeToken(token1 as string)).toBe(true);

    const token2 = signJwtToken({ sub: 'same-user', role: 'admin', orgId: 'org-revoke' });
    expect(token2).toBeTruthy();
    expect(decodePayload(token2 as string).jti).not.toBe(decodePayload(token1 as string).jti);
    expect(verifyJwtToken(token2 as string).payload).toBeTruthy();
    expect(isTokenRevoked(decodePayload(token2 as string).jti)).toBe(false);
  });

  it('撤销无效 token → false 且不写 DB', () => {
    expect(revokeToken('not-a-jwt')).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(0);
  });

  it('clearRevokedTokens 同时清内存与 jwt_revocations（撤销后 token 重新有效）', () => {
    const token = signJwtToken({ sub: 'clear-user', role: 'admin', orgId: 'org-revoke' });
    expect(token).toBeTruthy();
    expect(revokeToken(token as string)).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(1);

    clearRevokedTokens();

    expect((db.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(0);
    expect(verifyJwtToken(token as string).payload).toBeTruthy();
    expect(isTokenRevoked(decodePayload(token as string).jti)).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════
// A4 — 重启/新连接仍撤销；无 DB 的旧内存路径不崩
// ════════════════════════════════════════════════════════════════

describe('A4 — 跨连接/跨模块重启仍撤销；无 DB 内存兼容', () => {
  it('同一 DB 文件关闭重开 + 全新 auth 模块实例（内存 Set 为空）→ 仍 Token revoked', async () => {
    const { file } = tempDbPath();
    const db1 = new Database(file);
    openedDbs.push(db1);
    reconcileSchema(db1);
    setJwtRevocationStoreForTests(new JwtRevocationStore(db1));

    const token = signJwtToken({ sub: 'restart-user', role: 'admin', orgId: 'org-restart' });
    expect(token).toBeTruthy();
    const payload = decodePayload(token as string);
    expect(revokeToken(token as string)).toBe(true);
    db1.close();

    // “重启”：同文件新连接 + vi.resetModules 得到全新 auth 模块（revokedTokens 空 Set）
    vi.resetModules();
    const freshAuth = await import('../../src/middleware/auth');
    const { JwtRevocationStore: FreshStore } = await import('../../src/services/jwt-revocation-store');
    const db2 = new Database(file);
    openedDbs.push(db2);
    expect((db2.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(1);

    const freshStore = new FreshStore(db2);
    expect(freshStore.isRevoked(payload.jti, Math.floor(Date.now() / 1000))).toBe(true);

    freshAuth.setJwtRevocationStoreForTests(freshStore);
    const result = freshAuth.verifyJwtToken(token as string);
    expect(result.payload).toBeNull();
    expect(result.error).toBe('Token revoked');
    expect(freshAuth.isTokenRevoked(payload.jti)).toBe(true);
  });

  it('未 init DB 的默认解析：内存旧路径仍可用 + 首次 log.warn（非静默）', () => {
    setJwtRevocationStoreForTests(undefined);
    clearRevokedTokens();

    const token = signJwtToken({ sub: 'memory-user', role: 'ga', orgId: 'org-memory' });
    expect(token).toBeTruthy();
    expect(revokeToken(token as string)).toBe(true);
    expect(verifyJwtToken(token as string)).toEqual({ payload: null, error: 'Token revoked' });

    expect(codes('warn')).toContain('JWT_REVOCATION_DB_UNAVAILABLE');
    const newToken = signJwtToken({ sub: 'memory-user', role: 'ga', orgId: 'org-memory' });
    expect(newToken).toBeTruthy();
    expect(verifyJwtToken(newToken as string).payload).toBeTruthy();
  });

  it('强制仅内存（注入 null）的旧路径不崩：撤销后 Token revoked', () => {
    setJwtRevocationStoreForTests(null);
    clearRevokedTokens();
    const token = signJwtToken({ sub: 'null-store-user', role: 'ga', orgId: 'org-memory' });
    expect(token).toBeTruthy();
    expect(revokeToken(token as string)).toBe(true);
    expect(verifyJwtToken(token as string)).toEqual({ payload: null, error: 'Token revoked' });
  });
});

// ════════════════════════════════════════════════════════════════
// A5 — 过期 / 清理 / 安全
// ════════════════════════════════════════════════════════════════

describe('A5 — 过期、清理、安全（无 token 原文 / 参数化 / 不碰其它表）', () => {
  let db: Database.Database;
  let store: JwtRevocationStore;

  beforeEach(() => {
    db = memoryDb();
    store = new JwtRevocationStore(db);
    setJwtRevocationStoreForTests(store);
    clearRevokedTokens();
  });

  it('过期撤销记录不阻止；purgeExpired 只删过期、保留未过期', () => {
    const now = 1_800_000_000;
    store.revoke('jti-expired', now - 1, new Date((now - 1) * 1000).toISOString());
    store.revoke('jti-live', now + 3600, new Date(now * 1000).toISOString());

    expect(store.isRevoked('jti-expired', now)).toBe(false);
    expect(store.isRevoked('jti-live', now)).toBe(true);

    expect(store.purgeExpired(now)).toBe(1);
    expect(store.isRevoked('jti-live', now)).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(1);
    expect((db.prepare('SELECT jti FROM jwt_revocations').get() as { jti: string }).jti).toBe('jti-live');
  });

  it('过期 token 不靠撤销也拒绝（Token expired）；过期记录不再误命中', () => {
    const now = Math.floor(Date.now() / 1000);
    const expiredToken = signWithExp({
      sub: 'expired-user', role: 'ga', orgId: 'org-exp',
      iat: now - 7200, exp: now - 3600, jti: `expired-${now}`,
    });
    expect(verifyJwtToken(expiredToken)).toEqual({ payload: null, error: 'Token expired' });

    // 就算有同 jti 的过期撤销记录，isRevoked(now) 也应为 false（过期记录不阻止）
    store.revoke(`expired-${now}`, now - 3600, new Date((now - 3600) * 1000).toISOString());
    expect(isTokenRevoked(`expired-${now}`)).toBe(false);
    expect(verifyJwtToken(expiredToken).error).toBe('Token expired');
  });

  it('表里无 token 原文/签名：只有 jti/expires_at/revoked_at 三列', () => {
    const token = signJwtToken({ sub: 'secret-leak-user', role: 'admin', orgId: 'org-leak' });
    expect(token).toBeTruthy();
    expect(revokeToken(token as string)).toBe(true);

    const columns = (db.prepare("SELECT name FROM pragma_table_info('jwt_revocations')").all() as Array<{ name: string }>)
      .map(c => c.name);
    expect(columns).toEqual(['jti', 'expires_at', 'revoked_at']);

    const rows = db.prepare('SELECT * FROM jwt_revocations').all();
    const raw = JSON.stringify(rows);
    expect(raw).not.toContain(token as string);
    // 签名段/完整 token 不落库；只允许 jti（UUID）
    const signature = (token as string).split('.')[2] as string;
    expect(raw).not.toContain(signature);
    expect(decodePayload(token as string).jti).toContain((rows[0] as { jti: string }).jti);
  });

  it('SQL 参数化：jti 里的引号/OR 1=1 注入串不命中真实撤销行', () => {
    const token = signJwtToken({ sub: 'inj-user', role: 'admin', orgId: 'org-inj' });
    expect(token).toBeTruthy();
    expect(revokeToken(token as string)).toBe(true);

    expect(store.isRevoked("' OR '1'='1", Math.floor(Date.now() / 1000))).toBe(false);
    expect(store.isRevoked("x'; DELETE FROM jwt_revocations; --", Math.floor(Date.now() / 1000))).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(1);
    expect(verifyJwtToken(token as string).error).toBe('Token revoked');
  });

  it('clear / purge 不碰其它表：canary 表与行保持不变', () => {
    db.exec('CREATE TABLE sf06_canary (id TEXT PRIMARY KEY, note TEXT NOT NULL)');
    db.prepare("INSERT INTO sf06_canary (id, note) VALUES ('c1', 'untouched')").run();
    store.revoke('jti-expired-2', 1, '1970-01-01T00:00:00.000Z');
    store.revoke('jti-live-2', 4_000_000_000, '2026-12-27T00:00:00.000Z');

    store.purgeExpired(1_800_000_000);
    store.clear();

    expect(db.prepare('SELECT id, note FROM sf06_canary').all()).toEqual([{ id: 'c1', note: 'untouched' }]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM jwt_revocations').get() as { n: number }).n).toBe(0);
  });

  it('同一 jti 重复 revoke 幂等：单行、原 revoked_at 保留', () => {
    store.revoke('jti-dup', 2_000_000_000, '2026-12-27T00:00:00.000Z');
    store.revoke('jti-dup', 2_000_000_000, '2026-12-27T01:00:00.000Z');
    const rows = db.prepare('SELECT jti, revoked_at FROM jwt_revocations').all() as Array<{ jti: string; revoked_at: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revoked_at).toBe('2026-12-27T00:00:00.000Z');
  });

  it('固定 clock（systemClock）：revoked_at 取 nowIso，isRevoked 的 now 秒边界可判', () => {
    const fixedSec = 1_800_000_000;
    vi.spyOn(systemClock, 'now').mockReturnValue(fixedSec * 1000);
    vi.spyOn(systemClock, 'nowIso').mockReturnValue('2027-01-15T08:00:00.000Z');

    const token = signWithExp({
      sub: 'clock-user', role: 'admin', orgId: 'org-clock',
      iat: fixedSec, exp: fixedSec + 60, jti: 'jti-clock-boundary',
    });
    expect(revokeToken(token)).toBe(true);

    const row = db.prepare(
      'SELECT expires_at, revoked_at FROM jwt_revocations WHERE jti = ?',
    ).get('jti-clock-boundary') as { expires_at: number; revoked_at: string } | undefined;
    expect(row?.expires_at).toBe(fixedSec + 60);
    expect(row?.revoked_at).toBe('2027-01-15T08:00:00.000Z');

    // auth 的 isTokenRevoked 用 systemClock.now() 取秒：有效期内命中，过期边界后放行
    expect(isTokenRevoked('jti-clock-boundary')).toBe(true);
    expect(store.isRevoked('jti-clock-boundary', fixedSec + 60)).toBe(true);
    expect(store.isRevoked('jti-clock-boundary', fixedSec + 61)).toBe(false);

    // 仅 DB 有记录（内存 Set 无此 jti）：auth 的 DB 查询按 systemClock.now() 的秒边界判
    store.revoke('jti-clock-db-only', fixedSec + 60, '2027-01-15T08:00:00.000Z');
    expect(isTokenRevoked('jti-clock-db-only')).toBe(true);
    vi.spyOn(systemClock, 'now').mockReturnValue((fixedSec + 61) * 1000);
    expect(isTokenRevoked('jti-clock-db-only')).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════
// A6 — DB 异常：typed code + log（非静默）+ fail-closed 401（不 500）
// ════════════════════════════════════════════════════════════════

describe('A6 — DB 异常非静默、typed code、fail-closed 401（不 500）', () => {
  it('DB 读异常：isTokenRevoked 抛 typed code 并 log.error；verify → Token revocation check failed', () => {
    const db = memoryDb();
    setJwtRevocationStoreForTests(new JwtRevocationStore(db));
    clearRevokedTokens();
    const token = signJwtToken({ sub: 'db-error-user', role: 'ga', orgId: 'org-db' });
    expect(token).toBeTruthy();
    db.exec('DROP TABLE jwt_revocations');

    expect(() => isTokenRevoked(decodePayload(token as string).jti)).toThrow(JwtRevocationStoreError);

    const result = verifyJwtToken(token as string);
    expect(result.payload).toBeNull();
    expect(result.error).toBe('Token revocation check failed');
    expect(codes('error')).toContain('JWT_REVOCATION_READ_FAILED');
  });

  it('DB 读异常 → jwtAuthMiddleware 401（既有 UNAUTHORIZED 结构），不是 500/崩溃', async () => {
    const db = memoryDb();
    setJwtRevocationStoreForTests(new JwtRevocationStore(db));
    clearRevokedTokens();
    const token = signJwtToken({ sub: 'db-error-user', role: 'ga', orgId: 'org-db' });
    expect(token).toBeTruthy();
    db.exec('DROP TABLE jwt_revocations');

    const req = { path: '/api/workspaces', headers: { authorization: `Bearer ${token}` } };
    const res = mockRes();
    let nextCalled = false;
    await jwtAuthMiddleware(
      req as unknown as Request,
      res as unknown as Response,
      () => { nextCalled = true; },
    );

    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({
      ok: false,
      code: 'UNAUTHORIZED',
      message: 'Token revocation check failed',
    });
    expect(codes('error')).toContain('JWT_REVOCATION_READ_FAILED');
    expect(codes('error')).not.toContain('AUTH_ERROR');
  });

  it('DB 写异常：revokeToken 抛 typed error + log.error；不误记内存成功', () => {
    const db = memoryDb();
    setJwtRevocationStoreForTests(new JwtRevocationStore(db));
    clearRevokedTokens();
    const token = signJwtToken({ sub: 'write-fail-user', role: 'admin', orgId: 'org-db' });
    expect(token).toBeTruthy();
    // 读路径正常（SELECT 可用），只阻断写：模拟真实 SQLite 写失败
    db.exec(
      "CREATE TRIGGER sf06_block_insert BEFORE INSERT ON jwt_revocations "
      + "BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;",
    );

    let thrown: unknown;
    try {
      revokeToken(token as string);
    } catch (err: unknown) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(JwtRevocationStoreError);
    if (thrown instanceof JwtRevocationStoreError) {
      expect(thrown.code).toBe('JWT_REVOCATION_WRITE_FAILED');
      expect(thrown.phase).toBe('revoke');
      expect(thrown.retryable).toBe(false);
    }
    expect(codes('error')).toContain('JWT_REVOCATION_WRITE_FAILED');

    // fail-loud 后内存也没有记成成功：该 token 仍有效（可重试撤销）
    expect(verifyJwtToken(token as string).payload).toBeTruthy();
    db.exec('DROP TRIGGER sf06_block_insert');
    expect(verifyJwtToken(token as string).payload).toBeTruthy();
    expect(revokeToken(token as string)).toBe(true);
    expect(verifyJwtToken(token as string)).toEqual({ payload: null, error: 'Token revoked' });
  });

  it('revoke 已持久化后清理失败：仍返回 true，但 log.warn degraded（不静默）', () => {
    const db = memoryDb();
    const store = new JwtRevocationStore(db);
    setJwtRevocationStoreForTests(store);
    clearRevokedTokens();
    const token = signJwtToken({ sub: 'purge-fail-user', role: 'admin', orgId: 'org-db' });
    expect(token).toBeTruthy();
    vi.spyOn(store, 'purgeExpired').mockImplementation(() => {
      throw new JwtRevocationStoreError('JWT_REVOCATION_PURGE_FAILED', 'purgeExpired', 'injected purge failure');
    });

    expect(revokeToken(token as string)).toBe(true);
    expect(verifyJwtToken(token as string)).toEqual({ payload: null, error: 'Token revoked' });
    expect(codes('warn')).toContain('JWT_REVOCATION_PURGE_FAILED');
    expect(logCapture.calls.some(c => c.meta?.code === 'JWT_REVOCATION_PURGE_FAILED' && c.meta?.degraded === true)).toBe(true);
  });
});
