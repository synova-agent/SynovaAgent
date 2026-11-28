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

export type ThresholdParameterStoreErrorCode = 'VALIDATION' | 'READ_FAILED';

export class ThresholdParameterStoreError extends Error {
  readonly code: ThresholdParameterStoreErrorCode;
  readonly phase: 'validate' | 'read';
  readonly retryable: boolean;
  readonly field: 'orgId' | 'sentinelId' | undefined;

  constructor(
    code: ThresholdParameterStoreErrorCode,
    message: string,
    options: { phase: 'validate' | 'read'; retryable: boolean; field?: 'orgId' | 'sentinelId' },
  ) {
    super(message);
    this.name = 'ThresholdParameterStoreError';
    this.code = code;
    this.phase = options.phase;
    this.retryable = options.retryable;
    this.field = options.field;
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
