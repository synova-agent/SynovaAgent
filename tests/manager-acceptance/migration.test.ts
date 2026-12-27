/**
 * 迁移 009 ManagerAcceptance — fresh DB / v8→v10 / 幂等 / 不可变 trigger。
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { reconcileSchema, SCHEMA_VERSION } from '../../src/store/schema-migration';
import { managerAcceptanceMigration } from '../../src/store/migrations/009-manager-acceptance';

const dbs: Database.Database[] = [];
afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close();
});

function fresh(): Database.Database {
  const db = new Database(':memory:');
  dbs.push(db);
  reconcileSchema(db);
  return db;
}

function tableNames(db: Database.Database): string[] {
  return (db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all() as Array<{ name: string }>).map(row => row.name);
}

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(row => row.name);
}

describe('009 manager-acceptance migration', () => {
  it('元数据 version=9, name=manager-acceptance；SCHEMA_VERSION=10', () => {
    expect(managerAcceptanceMigration.version).toBe(9);
    expect(managerAcceptanceMigration.name).toBe('manager-acceptance');
    expect(SCHEMA_VERSION).toBe(10);
  });

  it('fresh DB：新表/索引/trigger 就绪，完整性 ok，重复 reconcile 幂等', () => {
    const db = fresh();
    expect(tableNames(db)).toEqual(expect.arrayContaining([
      'manager_acceptances',
      'manager_acceptance_idempotency',
    ]));
    expect(columnsOf(db, 'manager_acceptances')).toEqual([
      'acceptance_id', 'org_id', 'goal_id', 'goal_content_version',
      'accepted_by_json', 'accepted_at', 'declaration', 'scope_json',
      'supersedes_acceptance_id', 'created_at', 'source',
    ]);
    expect(columnsOf(db, 'manager_acceptance_idempotency')).toEqual([
      'org_id', 'goal_id', 'idempotency_key', 'body_hash', 'acceptance_id', 'created_at',
    ]);
    const triggers = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
    ).all() as Array<{ name: string }>).map(row => row.name);
    expect(triggers).toEqual(expect.arrayContaining([
      'manager_acceptances_no_update',
      'manager_acceptances_no_delete',
    ]));
    const version = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number };
    expect(version.v).toBe(10);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);

    expect(() => reconcileSchema(db)).not.toThrow();
    expect((db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(10);
  });

  it('v8 → v10：旧库在不改既有表数据的前提下补齐 009/010 新对象；again reconcile 幂等', () => {
    const db = fresh();
    // 模拟 v8 旧库：删掉 v9/v10 新增物 + 版本 9/10 行；既有表/数据不动
    db.exec('DROP TRIGGER manager_acceptances_no_update');
    db.exec('DROP TRIGGER manager_acceptances_no_delete');
    db.exec('DROP TABLE manager_acceptance_idempotency');
    db.exec('DROP TABLE manager_acceptances');
    db.exec('DROP INDEX IF EXISTS ix_jwt_revocations_expires_at');
    db.exec('DROP TABLE jwt_revocations');
    db.prepare('DELETE FROM schema_version WHERE version IN (9, 10)').run();
    expect((db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(8);

    const existingSql = "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '%manager_acceptance%' "
      + "AND name NOT LIKE '%jwt_revocations%' ORDER BY name";
    const beforeExisting = JSON.stringify(db.prepare(existingSql).all());
    reconcileSchema(db);
    const afterExisting = JSON.stringify(db.prepare(existingSql).all());
    expect(afterExisting).toBe(beforeExisting);
    expect(tableNames(db)).toEqual(expect.arrayContaining([
      'manager_acceptances', 'manager_acceptance_idempotency', 'jwt_revocations',
    ]));
    expect((db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(10);
  });

  it('只追加不可变：UPDATE / DELETE 被 trigger 拒绝，原行仍在', () => {
    const db = fresh();
    db.prepare(`INSERT INTO manager_acceptances
      (acceptance_id, org_id, goal_id, goal_content_version, accepted_by_json, accepted_at,
       declaration, scope_json, supersedes_acceptance_id, created_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'synova')`).run(
      'mac_' + 'a'.repeat(32), 'org-a', 'goal-a', 'gcv_' + '0'.repeat(64),
      JSON.stringify({ type: 'human', subjectId: 'u1', displayName: 'x', role: 'manager' }),
      '2026-12-20T00:00:00.000Z', 'd', JSON.stringify({ kind: 'goal_content', goalContentVersion: 'gcv_' + '0'.repeat(64) }),
      '2026-12-20T00:00:00.000Z',
    );
    expect(() => db.prepare('UPDATE manager_acceptances SET goal_content_version = ? WHERE acceptance_id = ?')
      .run('gcv_' + '1'.repeat(64), 'mac_' + 'a'.repeat(32))).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM manager_acceptances WHERE acceptance_id = ?')
      .run('mac_' + 'a'.repeat(32))).toThrow(/append-only/);
    const count = db.prepare('SELECT COUNT(*) AS n FROM manager_acceptances').get() as { n: number };
    expect(count.n).toBe(1);
  });
});
