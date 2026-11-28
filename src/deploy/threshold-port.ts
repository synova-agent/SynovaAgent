import type Database from 'better-sqlite3';
import { systemClock, type Clock } from '../services/clock';
import { createLogger } from '@synova/logger';
import {
  createProposal,
  approveProposal,
  revokeEffective,
  ThresholdWriteError,
} from '../sentinel/threshold-parameter-writer';
import {
  listThresholdProposals,
  listThresholdRecords,
  ThresholdParameterStoreError,
} from '../l4/threshold-parameter-store';
import { resolveThresholdResolution } from '../sentinel/threshold-resolver';
import { loadSentinels } from '../sentinel/sentinel-loader';
import {
  createThresholdService,
  setThresholdPort,
  type PortResult,
  type ThresholdPort,
  type ThresholdProposalView,
  type ThresholdWritePort,
} from '../agent/threshold-service';
import type { ThresholdResolution } from '../sentinel/types';
import { setThresholdResolver } from '../sentinel/threshold-port-bridge';

const log = createLogger('deploy/threshold-port');

function failure(error: unknown): { ok: false; status: number; code: string; message: string } {
  if (error instanceof ThresholdWriteError) {
    return { ok: false, status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof ThresholdParameterStoreError) {
    return {
      ok: false,
      status: 503,
      code: 'THRESHOLD_STORE_UNAVAILABLE',
      message: error.message,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  log.error({ err: message, degraded: true }, '阈值端口未预期失败');
  return { ok: false, status: 503, code: 'THRESHOLD_STORE_UNAVAILABLE', message };
}

function unavailableResolution(
  input: { orgId: string; sentinelId: string; period: string },
): ThresholdResolution {
  return {
    orgId: input.orgId,
    sentinelId: input.sentinelId,
    period: input.period,
    resolved: [],
    enhanceApplicable: 'unset',
    degraded: true,
    errors: ['STORE_UNAVAILABLE'],
  };
}

function proposalView(record: ReturnType<typeof listThresholdProposals>[number]): ThresholdProposalView {
  return {
    id: record.id,
    orgId: record.org_id,
    sentinelId: record.sentinel_id,
    metricKey: record.metric_key,
    period: record.period,
    warning: record.warning,
    critical: record.critical,
    enhance: record.enhance,
    unit: record.unit,
    sourceType: record.source_type,
    sourceId: record.source_id,
    defVersion: record.def_version,
    recordKind: 'proposal',
    reason: record.reason,
    actorId: record.actor_id,
    createdAt: record.created_at,
  };
}

/**
 * @input 组合根持有的真 SQLite 与可注入时钟/客户配置根。
 * @output 完整 L2 ThresholdPort；所有运行时依赖闭包在 deploy 层。
 * @degraded ④读取失败返回503并携带 STORE_UNAVAILABLE resolution，不回退基线。
 * @authority ③writer 是唯一写入口；resolver 只做纯解析；L2 service 只编排导入。
 * @not-here 不在路由写 SQL、不在 agent 持 DB、不做行业键映射。
 * @error writer 错误保留其 HTTP 语义；存储/未知错误统一为可诊断503。
 */
export function createThresholdPort(
  db: Database.Database,
  options: { clock?: Clock; customerConfigRoot?: string } = {},
): ThresholdPort {
  const clock = options.clock ?? systemClock;
  const writePort: ThresholdWritePort = {
    async createProposal(input) {
      try {
        return { ok: true, value: createProposal(db, input, clock) };
      } catch (error: unknown) {
        return failure(error);
      }
    },
    async approveProposal(input) {
      try {
        return {
          ok: true,
          value: approveProposal(db, {
            ...input,
            idempotencyKey: input.idempotencyKey || `approve:${input.proposalId}`,
          }, clock),
        };
      } catch (error: unknown) {
        return failure(error);
      }
    },
    async revokeEffective(input) {
      try {
        return {
          ok: true,
          value: revokeEffective(db, {
            ...input,
            idempotencyKey: input.idempotencyKey || `revoke:${input.effectiveId}`,
          }, clock),
        };
      } catch (error: unknown) {
        return failure(error);
      }
    },
    async resolve(input): Promise<PortResult<ThresholdResolution>> {
      if (typeof input.period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.period)) {
        return { ok: false, status: 400, code: 'THRESHOLD_PERIOD_REQUIRED', message: 'period 必须为 YYYY-MM' };
      }
      const found = loadSentinels().sentinels.find(item => item.manifest.name === input.sentinelId);
      if (!found) {
        return { ok: false, status: 404, code: 'THRESHOLD_NOT_FOUND', message: 'sentinel 不存在' };
      }
      try {
        const customerRecords = listThresholdRecords(db, input.orgId, input.sentinelId);
        return {
          ok: true,
          value: resolveThresholdResolution({
            orgId: input.orgId,
            sentinelId: input.sentinelId,
            period: input.period,
            manifestThresholds: found.manifest.thresholds,
            manifestVersion: found.manifest.version,
            enhanceApplicable: found.manifest.enhanceApplicable,
            customerRecords,
          }),
        };
      } catch (error: unknown) {
        return { ...failure(error), value: unavailableResolution(input) };
      }
    },
    async listProposals(input) {
      try {
        return { ok: true, value: listThresholdProposals(db, input.orgId).map(proposalView) };
      } catch (error: unknown) {
        return failure(error);
      }
    },
  };
  return createThresholdService(writePort, { customerConfigRoot: options.customerConfigRoot });
}

export function registerThresholdPort(
  db: Database.Database,
  options: { clock?: Clock; customerConfigRoot?: string } = {},
): ThresholdPort {
  const port = createThresholdPort(db, options);
  setThresholdPort(port);
  setThresholdResolver(port);
  return port;
}
