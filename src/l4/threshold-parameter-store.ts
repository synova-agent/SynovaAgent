import type Database from 'better-sqlite3';
import { createLogger } from '@synova/logger';

const log = createLogger('l4/threshold-parameter-store');

export const THRESHOLD_SOURCE_TYPES = [
  'customer_target',
  'customer_measured',
  'calibrated',
  'manual_approved',
] as const;

export type ThresholdSourceType = (typeof THRESHOLD_SOURCE_TYPES)[number];
export type ThresholdRecordKind = 'proposal' | 'effective' | 'revoked';

export interface ThresholdRecord {
  id: number;
  org_id: string;
  sentinel_id: string;
  metric_key: string;
  period: string;
  warning: number;
  critical: number;
  enhance: number | null;
  unit: string | null;
  source_type: ThresholdSourceType;
  source_id: string;
  def_version: string;
  record_kind: ThresholdRecordKind;
  proposal_id: number | null;
  supersedes_id: number | null;
  idempotency_key: string;
  payload_hash: string;
  reason: string | null;
  actor_id: string;
  created_at: string;
}

export type NewThresholdRecord = Omit<ThresholdRecord, 'id'>;

export type ThresholdParameterStoreErrorCode = 'VALIDATION' | 'READ_FAILED' | 'WRITE_FAILED';

export class ThresholdParameterStoreError extends Error {
  readonly code: ThresholdParameterStoreErrorCode;
  readonly phase: 'validate' | 'read' | 'write';
  readonly retryable: boolean;
  readonly field: 'orgId' | 'sentinelId' | undefined;
  readonly causeCode: string | undefined;

  constructor(
    code: ThresholdParameterStoreErrorCode,
    message: string,
    options: { phase: 'validate' | 'read' | 'write'; retryable: boolean; field?: 'orgId' | 'sentinelId'; causeCode?: string },
  ) {
    super(message);
    this.name = 'ThresholdParameterStoreError';
    this.code = code;
    this.phase = options.phase;
    this.retryable = options.retryable;
    this.field = options.field;
    this.causeCode = options.causeCode;
  }
}

const SELECT_SQL = `SELECT
  id, org_id, sentinel_id, metric_key, period, warning, critical, enhance, unit,
  source_type, source_id, def_version, record_kind, proposal_id, supersedes_id,
  idempotency_key, payload_hash, reason, actor_id, created_at
FROM threshold_values
WHERE org_id = @orgId AND sentinel_id = @sentinelId
ORDER BY id`;

/**
 * @input 已迁移至 v8 的 Database，以及非空 orgId/sentinelId。
 * @output 该租户、该哨兵的 proposal/effective/revoked 全量行；合法零行返回 []。
 * @degraded 无；读取失败不得伪装成零行。
 * @authority 只读④，不选择生效行、不应用基线。
 * @not-here 不写④、不解析阈值、不读其他租户。
 * @error 非法键抛 VALIDATION；表缺失或查询失败抛 READ_FAILED。
 */
export function listThresholdRecords(
  db: Database.Database,
  orgId: string,
  sentinelId: string,
): ThresholdRecord[] {
  if (typeof orgId !== 'string' || orgId.length === 0) {
    throw new ThresholdParameterStoreError('VALIDATION', 'orgId 必须是非空字符串', {
      phase: 'validate', retryable: false, field: 'orgId',
    });
  }
  if (typeof sentinelId !== 'string' || sentinelId.length === 0) {
    throw new ThresholdParameterStoreError('VALIDATION', 'sentinelId 必须是非空字符串', {
      phase: 'validate', retryable: false, field: 'sentinelId',
    });
  }

  try {
    return db.prepare(SELECT_SQL).all({ orgId, sentinelId }) as ThresholdRecord[];
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    log.error({ err: message, orgId, sentinelId, degraded: true }, '④ 阈值记录读取失败');
    throw new ThresholdParameterStoreError('READ_FAILED', `threshold_values 读取失败: ${message}`, {
      phase: 'read', retryable: true,
    });
  }
}


const INSERT_SQL = `INSERT INTO threshold_values (
  org_id, sentinel_id, metric_key, period, warning, critical, enhance, unit,
  source_type, source_id, def_version, record_kind, proposal_id, supersedes_id,
  idempotency_key, payload_hash, reason, actor_id, created_at
) VALUES (
  @org_id, @sentinel_id, @metric_key, @period, @warning, @critical, @enhance, @unit,
  @source_type, @source_id, @def_version, @record_kind, @proposal_id, @supersedes_id,
  @idempotency_key, @payload_hash, @reason, @actor_id, @created_at
)`;

/**
 * @input 已迁移至 v8 的 Database 与不包含 id 的完整④行。
 * @output 新追加行的自增 id。
 * @degraded 无；唯一约束、CHECK 或存储故障均上抛，不伪造写入成功。
 * @authority 仅提供追加原语；proposal/approve/revoke 业务判定归③ writer。
 * @not-here 不更新、不删除、不计算有效集合、不生成幂等键或哈希。
 * @error 写入失败抛 WRITE_FAILED，并保留底层错误消息供归因。
 */
export function insertRecord(db: Database.Database, record: NewThresholdRecord): number {
  try {
    return Number(db.prepare(INSERT_SQL).run(record).lastInsertRowid);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const causeCode = error !== null && typeof error === 'object'
      && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    log.error({
      err: message,
      orgId: record.org_id,
      sentinelId: record.sentinel_id,
      causeCode,
      degraded: true,
    }, '④ 阈值记录追加失败');
    throw new ThresholdParameterStoreError('WRITE_FAILED', `threshold_values 写入失败: ${message}`, {
      phase: 'write', retryable: true, causeCode,
    });
  }
}

function readRows(
  db: Database.Database,
  sql: string,
  params: Record<string, string | number>,
  context: { orgId: string; sentinelId?: string },
): ThresholdRecord[] {
  try {
    return db.prepare(sql).all(params) as ThresholdRecord[];
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    log.error({ err: message, ...context, degraded: true }, '④ 阈值记录读取失败');
    throw new ThresholdParameterStoreError('READ_FAILED', `threshold_values 读取失败: ${message}`, {
      phase: 'read', retryable: true,
    });
  }
}

const EFFECTIVE_SQL = `SELECT
  id, org_id, sentinel_id, metric_key, period, warning, critical, enhance, unit,
  source_type, source_id, def_version, record_kind, proposal_id, supersedes_id,
  idempotency_key, payload_hash, reason, actor_id, created_at
FROM threshold_values AS candidate
WHERE candidate.org_id = @orgId
  AND candidate.sentinel_id = @sentinelId
  AND candidate.record_kind = 'effective'
  AND NOT EXISTS (
    SELECT 1 FROM threshold_values AS successor
    WHERE successor.org_id = candidate.org_id
      AND successor.record_kind IN ('effective', 'revoked')
      AND successor.supersedes_id = candidate.id
  )
ORDER BY candidate.id`;

/**
 * @input 已迁移至 v8 的 Database，以及非空 orgId/sentinelId。
 * @output 未被后续 effective/revoked 指回的 effective 行；零行是合法空集合。
 * @degraded 无；读取失败上抛，不以空数组伪装有效集合为空。
 * @authority 只执行§5.1有效集合规则，不选择期间、不校验行字段、不应用基线。
 * @not-here 不处理 proposal 审批、撤回或冲突裁决。
 * @error 表缺失或查询失败抛 READ_FAILED。
 */
export function listEffective(
  db: Database.Database,
  orgId: string,
  sentinelId: string,
): ThresholdRecord[] {
  return readRows(db, EFFECTIVE_SQL, { orgId, sentinelId }, { orgId, sentinelId });
}

const RECORD_BY_ID_SQL = `SELECT
  id, org_id, sentinel_id, metric_key, period, warning, critical, enhance, unit,
  source_type, source_id, def_version, record_kind, proposal_id, supersedes_id,
  idempotency_key, payload_hash, reason, actor_id, created_at
FROM threshold_values
WHERE org_id = @orgId AND id = @id`;

/** 严格按租户与主键读取；跨租户与不存在同样返回 undefined。 */
export function getThresholdRecord(
  db: Database.Database,
  orgId: string,
  id: number,
): ThresholdRecord | undefined {
  return readRows(db, RECORD_BY_ID_SQL, { orgId, id }, { orgId })[0];
}

const RECORD_BY_IDEMPOTENCY_SQL = `SELECT
  id, org_id, sentinel_id, metric_key, period, warning, critical, enhance, unit,
  source_type, source_id, def_version, record_kind, proposal_id, supersedes_id,
  idempotency_key, payload_hash, reason, actor_id, created_at
FROM threshold_values
WHERE org_id = @orgId AND idempotency_key = @idempotencyKey`;

/** 严格按租户与客户端幂等键读取，供写入前及唯一约束冲突后复核。 */
export function getThresholdRecordByIdempotencyKey(
  db: Database.Database,
  orgId: string,
  idempotencyKey: string,
): ThresholdRecord | undefined {
  return readRows(db, RECORD_BY_IDEMPOTENCY_SQL, { orgId, idempotencyKey }, { orgId })[0];
}

const PROPOSALS_SQL = `SELECT
  id, org_id, sentinel_id, metric_key, period, warning, critical, enhance, unit,
  source_type, source_id, def_version, record_kind, proposal_id, supersedes_id,
  idempotency_key, payload_hash, reason, actor_id, created_at
FROM threshold_values
WHERE org_id = @orgId AND record_kind = 'proposal'
ORDER BY id`;

/** 严格读取本租户 proposal 历史；不剔除已批准提案，不返回其他记录类型。 */
export function listThresholdProposals(
  db: Database.Database,
  orgId: string,
): ThresholdRecord[] {
  return readRows(db, PROPOSALS_SQL, { orgId }, { orgId });
}
