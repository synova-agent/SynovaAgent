import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { reconcileSchema, SCHEMA_VERSION } from '../../src/store/schema-migration';
import { thresholdValuesMigration } from '../../src/store/migrations/008-threshold-values';
import {
  listThresholdRecords,
  ThresholdParameterStoreError,
  type ThresholdRecord,
} from '../../src/l4/threshold-parameter-store';

const EXPECTED_COLUMNS = [
  'id', 'org_id', 'sentinel_id', 'metric_key', 'period', 'warning', 'critical',
  'enhance', 'unit', 'source_type', 'source_id', 'def_version', 'record_kind',
  'proposal_id', 'supersedes_id', 'idempotency_key', 'payload_hash', 'reason',
  'actor_id', 'created_at',
] as const;

type InsertRecord = Omit<ThresholdRecord, 'id' | 'source_type' | 'record_kind'> & {
  source_type: string;
  record_kind: string;
};

function insertRecord(overrides: Partial<InsertRecord> = {}): InsertRecord {
  return {
    org_id: 'org-a',
    sentinel_id: 'cash-runway',
    metric_key: 'cash_runway_months',
    period: '2026-11',
    warning: 6,
    critical: 2,
    enhance: null,
    unit: 'month',
    source_type: 'customer_target',
    source_id: 'target-1|cash-runway|2026-11',
    def_version: 'target-v3',
    record_kind: 'effective',
    proposal_id: 10,
    supersedes_id: null,
    idempotency_key: 'approve:10',
    payload_hash: 'hash-1',
    reason: null,
    actor_id: 'admin-a',
    created_at: '2026-11-28T00:00:00.000Z',
    ...overrides,
  };
}

function insert(db: Database.Database, overrides: Partial<InsertRecord> = {}): number {
  const row = insertRecord(overrides);
  const result = db.prepare(`INSERT INTO threshold_values (
    org_id, sentinel_id, metric_key, period, warning, critical, enhance, unit,
    source_type, source_id, def_version, record_kind, proposal_id, supersedes_id,
    idempotency_key, payload_hash, reason, actor_id, created_at
  ) VALUES (
    @org_id, @sentinel_id, @metric_key, @period, @warning, @critical, @enhance, @unit,
    @source_type, @source_id, @def_version, @record_kind, @proposal_id, @supersedes_id,
    @idempotency_key, @payload_hash, @reason, @actor_id, @created_at
  )`).run(row);
  return Number(result.lastInsertRowid);
}

function captureError(fn: () => unknown): ThresholdParameterStoreError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ThresholdParameterStoreError);
  return caught as ThresholdParameterStoreError;
}

describe('#1530 T1 migration 008 与④严格读', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (
      version INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    db.prepare('INSERT INTO schema_version (version) VALUES (7)').run();
    reconcileSchema(db);
  });

  afterEach(() => {
    db.close();
  });

  it('迁移注册到 version 8，DDL 列顺序与 §5.1 一致且可幂等启动', () => {
    expect(thresholdValuesMigration.version).toBe(8);
    expect(thresholdValuesMigration.name).toBe('threshold-values');
    expect(SCHEMA_VERSION).toBe(10);
    const columns = db.pragma('table_info(threshold_values)') as Array<{ name: string }>;
    expect(columns.map(column => column.name)).toEqual([...EXPECTED_COLUMNS]);
    expect(() => reconcileSchema(db)).not.toThrow();
    const version = db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as { version: number };
    expect(version.version).toBe(10);
  });

  it('§5.1 四个索引及 effective→proposal CHECK 全部落地', () => {
    const indexes = db.pragma('index_list(threshold_values)') as Array<{ name: string; unique: number }>;
    expect(indexes.map(index => index.name).sort()).toEqual([
      'ix_threshold_values_kind',
      'ix_threshold_values_lookup',
      'ux_threshold_effective_proposal',
      'ux_threshold_values_idem',
    ]);
    expect(indexes.filter(index => index.unique === 1).map(index => index.name).sort()).toEqual([
      'ux_threshold_effective_proposal',
      'ux_threshold_values_idem',
    ]);
    expect(() => insert(db, { proposal_id: null })).toThrow(/CHECK constraint failed/i);
  });

  it('B3：DB CHECK 拒绝词表外 sourceType，不依赖上层校验', () => {
    expect(() => insert(db, { source_type: 'manifest' })).toThrow(/CHECK constraint failed/i);
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 0 });
  });

  it('严格读返回本 org/sentinel 的 proposal/effective/revoked 全量，零行与跨租户不混淆', () => {
    const proposalId = insert(db, { record_kind: 'proposal', proposal_id: null, idempotency_key: 'proposal:1' });
    const effectiveId = insert(db, { idempotency_key: 'approve:1' });
    const revokedId = insert(db, {
      record_kind: 'revoked', proposal_id: null, supersedes_id: effectiveId, idempotency_key: 'revoke:1',
    });
    insert(db, { org_id: 'org-b', proposal_id: 11, idempotency_key: 'approve:10' });
    insert(db, { sentinel_id: 'other-sentinel', proposal_id: 12, idempotency_key: 'approve:other' });

    const rows = listThresholdRecords(db, 'org-a', 'cash-runway');
    expect(rows.map(row => row.id)).toEqual([proposalId, effectiveId, revokedId]);
    expect(rows.map(row => row.record_kind)).toEqual(['proposal', 'effective', 'revoked']);
    expect(rows[1]).toMatchObject({
      org_id: 'org-a',
      sentinel_id: 'cash-runway',
      metric_key: 'cash_runway_months',
      source_type: 'customer_target',
      source_id: 'target-1|cash-runway|2026-11',
      def_version: 'target-v3',
    });
    expect(listThresholdRecords(db, 'org-c', 'cash-runway')).toEqual([]);
  });

  it('B4：④表缺失时抛 READ_FAILED，绝不返回空数组冒充无客户值', () => {
    const bare = new Database(':memory:');
    try {
      const error = captureError(() => listThresholdRecords(bare, 'org-a', 'cash-runway'));
      expect(error.code).toBe('READ_FAILED');
      expect(error.phase).toBe('read');
      expect(error.retryable).toBe(true);
    } finally {
      bare.close();
    }
  });

  it('严格读校验空 orgId/sentinelId，失败可归因', () => {
    const error = captureError(() => listThresholdRecords(db, '', 'cash-runway'));
    expect(error.code).toBe('VALIDATION');
    expect(error.phase).toBe('validate');
    expect(error.retryable).toBe(false);
    expect(error.field).toBe('orgId');
  });

  it('全新库执行完整迁移链后可启动到 v10，threshold_values 为空且完整性正常', () => {
    const fresh = new Database(':memory:');
    try {
      reconcileSchema(fresh);
      expect(SCHEMA_VERSION).toBe(10);
      expect(fresh.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 0 });
      expect(fresh.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      fresh.close();
    }
  });

  it('迁移失败时 reconcileSchema 上抛且不登记 version 8', () => {
    const broken = new Database(':memory:');
    try {
      broken.exec(`CREATE TABLE schema_version (
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      broken.prepare('INSERT INTO schema_version (version) VALUES (7)').run();
      broken.exec('CREATE TABLE threshold_values (id INTEGER PRIMARY KEY)');
      expect(() => reconcileSchema(broken)).toThrow();
      const version = broken.prepare('SELECT MAX(version) AS version FROM schema_version').get() as { version: number };
      expect(version.version).toBe(7);
    } finally {
      broken.close();
    }
  });
});
