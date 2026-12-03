import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import type { Clock } from '../services/clock';
import {
  THRESHOLD_SOURCE_TYPES,
  getThresholdRecord,
  getThresholdRecordByIdempotencyKey,
  insertRecord,
  listEffective,
  listThresholdRecords,
  ThresholdParameterStoreError,
  type ThresholdRecord,
  type ThresholdSourceType,
} from '../l4/threshold-parameter-store';
import { loadSentinels } from './sentinel-loader';

export interface Actor {
  id: string;
  role: string;
}

export interface ProposalInput {
  orgId: string;
  sentinelId: string;
  metricKey: string;
  period: string;
  warning: number;
  critical: number;
  enhance?: number;
  unit?: string;
  sourceType: ThresholdSourceType;
  sourceId: string;
  defVersion: string;
  reason?: string;
}

export type ThresholdWriteErrorCode =
  | 'THRESHOLD_NOT_FOUND'
  | 'THRESHOLD_DEFINITION_NOT_FOUND'
  | 'THRESHOLD_METRIC_NOT_FOUND'
  | 'THRESHOLD_NOT_PROPOSAL'
  | 'THRESHOLD_SOURCE_INVALID'
  | 'THRESHOLD_VALUE_INVALID'
  | 'THRESHOLD_PERIOD_REQUIRED'
  | 'IDEMPOTENCY_CONFLICT';

export class ThresholdWriteError extends Error {
  readonly code: ThresholdWriteErrorCode;
  readonly status: number;
  readonly phase: 'validate' | 'write';
  readonly retryable: false = false;

  constructor(code: ThresholdWriteErrorCode, status: number, message: string) {
    super(message);
    this.name = 'ThresholdWriteError';
    this.code = code;
    this.status = status;
    this.phase = status < 500 ? 'validate' : 'write';
  }
}

function invalid(message: string): never {
  throw new ThresholdWriteError('THRESHOLD_VALUE_INVALID', 400, message);
}

function validateCommon(orgId: string, actor: Actor, idempotencyKey: string): void {
  if (typeof orgId !== 'string' || orgId.trim().length === 0) invalid('orgId 必填');
  if (!actor || typeof actor.id !== 'string' || actor.id.trim().length === 0) invalid('actor.id 必填');
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    invalid('idempotencyKey 必填');
  }
}

function validatePeriod(period: string): void {
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new ThresholdWriteError('THRESHOLD_PERIOD_REQUIRED', 400, 'period 必须为 YYYY-MM');
  }
}

function validateProposal(input: ProposalInput & { actor: Actor; idempotencyKey: string }): void {
  validateCommon(input.orgId, input.actor, input.idempotencyKey);
  if (typeof input.sentinelId !== 'string' || input.sentinelId.trim().length === 0) invalid('sentinelId 必填');
  if (typeof input.metricKey !== 'string' || input.metricKey.trim().length === 0) invalid('metricKey 必填');
  validatePeriod(input.period);
  if (!Number.isFinite(input.warning) || !Number.isFinite(input.critical)) invalid('warning/critical 必须为有限数值');
  if (input.enhance !== undefined && !Number.isFinite(input.enhance)) invalid('enhance 必须为有限数值');
  if (input.unit !== undefined && typeof input.unit !== 'string') invalid('unit 必须为字符串');
  if (!THRESHOLD_SOURCE_TYPES.includes(input.sourceType)
    || typeof input.sourceId !== 'string' || input.sourceId.trim().length === 0) {
    throw new ThresholdWriteError('THRESHOLD_SOURCE_INVALID', 400, 'sourceType/sourceId 非法');
  }
  if (typeof input.defVersion !== 'string' || input.defVersion.trim().length === 0) invalid('defVersion 必填');
  if (input.reason !== undefined && typeof input.reason !== 'string') invalid('reason 必须为字符串');
}

function validateDefinition(input: ProposalInput): void {
  const found = loadSentinels().sentinels.find(item => item.manifest.name === input.sentinelId);
  if (!found) {
    throw new ThresholdWriteError('THRESHOLD_DEFINITION_NOT_FOUND', 404, 'sentinel 阈值定义不存在');
  }
  if (!Object.prototype.hasOwnProperty.call(found.manifest.thresholds, input.metricKey)) {
    throw new ThresholdWriteError('THRESHOLD_METRIC_NOT_FOUND', 404, 'metricKey 不在该 sentinel 的 thresholds 内');
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function proposalHash(input: ProposalInput): string {
  const normalized: Record<string, string | number> = {
    sentinelId: input.sentinelId,
    metricKey: input.metricKey,
    period: input.period,
    warning: input.warning,
    critical: input.critical,
  };
  if (input.enhance !== undefined) normalized.enhance = input.enhance;
  if (input.unit !== undefined) normalized.unit = input.unit;
  normalized.sourceType = input.sourceType;
  normalized.sourceId = input.sourceId;
  normalized.defVersion = input.defVersion;
  if (input.reason !== undefined) normalized.reason = input.reason;
  return sha256(JSON.stringify(normalized));
}

function sameIdempotent(
  existing: ThresholdRecord | undefined,
  payloadHash: string,
  kind: ThresholdRecord['record_kind'],
): ThresholdRecord | undefined {
  if (!existing) return undefined;
  if (existing.payload_hash !== payloadHash || existing.record_kind !== kind) {
    throw new ThresholdWriteError('IDEMPOTENCY_CONFLICT', 409, '同一幂等键对应不同载荷');
  }
  return existing;
}

function requeryAfterWriteFailure(
  db: Database.Database,
  orgId: string,
  idempotencyKey: string,
  payloadHash: string,
  kind: ThresholdRecord['record_kind'],
  error: unknown,
): ThresholdRecord {
  if (!(error instanceof ThresholdParameterStoreError) || error.code !== 'WRITE_FAILED') throw error;
  const existing = sameIdempotent(
    getThresholdRecordByIdempotencyKey(db, orgId, idempotencyKey),
    payloadHash,
    kind,
  );
  if (!existing) throw error;
  return existing;
}

/**
 * @input 完整客户阈值提案、操作者、客户端幂等键和注入时钟。
 * @output 新 proposalId；同键同载荷返回既有 ID 且 idempotent=true。
 * @degraded 无；存储失败上抛，唯一约束冲突后按键复核，不伪造成功。
 * @authority ③唯一④写入口的提案分支；只追加 proposal，不直接生效。
 * @not-here 不做 HTTP/RBAC、不批准、不执行哨兵代码、不写其他存储。
 * @error 非法输入抛400；定义或指标不存在抛404；同键异载荷抛409；存储错误保持严格失败。
 */
export function createProposal(
  db: Database.Database,
  input: ProposalInput & { actor: Actor; idempotencyKey: string },
  clock: Clock,
): { proposalId: number; idempotent: boolean } {
  validateProposal(input);
  validateDefinition(input);
  const payloadHash = proposalHash(input);
  const existing = sameIdempotent(
    getThresholdRecordByIdempotencyKey(db, input.orgId, input.idempotencyKey),
    payloadHash,
    'proposal',
  );
  if (existing) return { proposalId: existing.id, idempotent: true };

  const record = {
    org_id: input.orgId,
    sentinel_id: input.sentinelId,
    metric_key: input.metricKey,
    period: input.period,
    warning: input.warning,
    critical: input.critical,
    enhance: input.enhance ?? null,
    unit: input.unit ?? null,
    source_type: input.sourceType,
    source_id: input.sourceId,
    def_version: input.defVersion,
    record_kind: 'proposal' as const,
    proposal_id: null,
    supersedes_id: null,
    idempotency_key: input.idempotencyKey,
    payload_hash: payloadHash,
    reason: input.reason ?? null,
    actor_id: input.actor.id,
    created_at: clock.nowIso(),
  };
  try {
    return { proposalId: insertRecord(db, record), idempotent: false };
  } catch (error: unknown) {
    const concurrent = requeryAfterWriteFailure(
      db, input.orgId, input.idempotencyKey, payloadHash, 'proposal', error,
    );
    return { proposalId: concurrent.id, idempotent: true };
  }
}

/**
 * @input 本租户 proposalId、批准人、幂等键和注入时钟。
 * @output 新 effectiveId；同 proposal 重复批准返回既有 ID。
 * @degraded 无；同四键旧 effective 由新行 supersede，冲突不留并行有效行。
 * @authority 仅 proposal 可批准；生效值完全继承提案，批准人不改写阈值。
 * @not-here 不处理撤回、不解析期间、不做 HTTP 权限判定。
 * @error 跨租户/不存在抛404；非 proposal 抛409；同键异载荷抛409。
 */
export function approveProposal(
  db: Database.Database,
  input: { orgId: string; proposalId: number; actor: Actor; idempotencyKey: string },
  clock: Clock,
): { effectiveId: number; idempotent: boolean } {
  validateCommon(input.orgId, input.actor, input.idempotencyKey);
  if (!Number.isInteger(input.proposalId) || input.proposalId <= 0) invalid('proposalId 非法');
  const payloadHash = sha256(JSON.stringify({ proposalId: input.proposalId }));
  const idempotent = sameIdempotent(
    getThresholdRecordByIdempotencyKey(db, input.orgId, input.idempotencyKey),
    payloadHash,
    'effective',
  );
  if (idempotent) return { effectiveId: idempotent.id, idempotent: true };

  const proposal = getThresholdRecord(db, input.orgId, input.proposalId);
  if (!proposal) throw new ThresholdWriteError('THRESHOLD_NOT_FOUND', 404, 'proposal 不存在');
  if (proposal.record_kind !== 'proposal') {
    throw new ThresholdWriteError('THRESHOLD_NOT_PROPOSAL', 409, '目标不是 proposal');
  }
  const current = listEffective(db, input.orgId, proposal.sentinel_id).find(record =>
    record.metric_key === proposal.metric_key && record.period === proposal.period,
  );
  const record = {
    org_id: proposal.org_id,
    sentinel_id: proposal.sentinel_id,
    metric_key: proposal.metric_key,
    period: proposal.period,
    warning: proposal.warning,
    critical: proposal.critical,
    enhance: proposal.enhance,
    unit: proposal.unit,
    source_type: proposal.source_type,
    source_id: proposal.source_id,
    def_version: proposal.def_version,
    record_kind: 'effective' as const,
    proposal_id: proposal.id,
    supersedes_id: current?.id ?? null,
    idempotency_key: input.idempotencyKey,
    payload_hash: payloadHash,
    reason: proposal.reason,
    actor_id: input.actor.id,
    created_at: clock.nowIso(),
  };
  try {
    return { effectiveId: insertRecord(db, record), idempotent: false };
  } catch (error: unknown) {
    if (!(error instanceof ThresholdParameterStoreError) || error.code !== 'WRITE_FAILED'
      || error.causeCode !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
    const concurrent = sameIdempotent(
      getThresholdRecordByIdempotencyKey(db, input.orgId, input.idempotencyKey),
      payloadHash,
      'effective',
    );
    if (concurrent) return { effectiveId: concurrent.id, idempotent: true };
    const approved = listThresholdRecords(db, input.orgId, proposal.sentinel_id).find(record =>
      record.record_kind === 'effective' && record.proposal_id === proposal.id,
    );
    if (!approved) throw error;
    return { effectiveId: approved.id, idempotent: true };
  }
}

/**
 * @input 本租户 effectiveId、撤回人、原因、幂等键和注入时钟。
 * @output 新 revokedId；重复撤回返回既有撤回行且零新增。
 * @degraded 无；只追加 revoked 指回目标，历史 effective 保留但退出有效集合。
 * @authority 仅当前有效 effective 可撤回；跨租户读取与不存在同形。
 * @not-here 不恢复被取代旧值、不删除历史、不做角色校验。
 * @error 跨租户/不存在/非有效行抛404；同键异载荷抛409。
 */
export function revokeEffective(
  db: Database.Database,
  input: { orgId: string; effectiveId: number; actor: Actor; reason: string; idempotencyKey: string },
  clock: Clock,
): { revokedId: number; idempotent: boolean } {
  validateCommon(input.orgId, input.actor, input.idempotencyKey);
  if (!Number.isInteger(input.effectiveId) || input.effectiveId <= 0) invalid('effectiveId 非法');
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0) invalid('reason 必填');
  const payloadHash = sha256(JSON.stringify({ effectiveId: input.effectiveId, reason: input.reason }));
  const idempotent = sameIdempotent(
    getThresholdRecordByIdempotencyKey(db, input.orgId, input.idempotencyKey),
    payloadHash,
    'revoked',
  );
  if (idempotent) return { revokedId: idempotent.id, idempotent: true };

  const target = getThresholdRecord(db, input.orgId, input.effectiveId);
  if (!target) throw new ThresholdWriteError('THRESHOLD_NOT_FOUND', 404, 'effective 不存在');
  const records = listThresholdRecords(db, input.orgId, target.sentinel_id);
  const alreadyRevoked = records.find(record =>
    record.record_kind === 'revoked' && record.supersedes_id === target.id,
  );
  if (alreadyRevoked) return { revokedId: alreadyRevoked.id, idempotent: true };
  const active = listEffective(db, input.orgId, target.sentinel_id)
    .find(record => record.id === target.id);
  if (!active) throw new ThresholdWriteError('THRESHOLD_NOT_FOUND', 404, '目标不是当前有效行');

  const record = {
    org_id: target.org_id,
    sentinel_id: target.sentinel_id,
    metric_key: target.metric_key,
    period: target.period,
    warning: target.warning,
    critical: target.critical,
    enhance: target.enhance,
    unit: target.unit,
    source_type: target.source_type,
    source_id: target.source_id,
    def_version: target.def_version,
    record_kind: 'revoked' as const,
    proposal_id: null,
    supersedes_id: target.id,
    idempotency_key: input.idempotencyKey,
    payload_hash: payloadHash,
    reason: input.reason,
    actor_id: input.actor.id,
    created_at: clock.nowIso(),
  };
  try {
    return { revokedId: insertRecord(db, record), idempotent: false };
  } catch (error: unknown) {
    const concurrent = requeryAfterWriteFailure(
      db, input.orgId, input.idempotencyKey, payloadHash, 'revoked', error,
    );
    return { revokedId: concurrent.id, idempotent: true };
  }
}
