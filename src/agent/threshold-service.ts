import { existsSync, readFileSync } from 'fs';
import { resolve, sep } from 'path';
import { createLogger } from '@synova/logger';
import { loadSentinels } from '../sentinel/sentinel-loader';
import type { ThresholdResolution } from '../sentinel/types';
import type { Actor, ProposalInput } from '../sentinel/threshold-parameter-writer';

const log = createLogger('agent/threshold-service');

export type { Actor, ProposalInput } from '../sentinel/threshold-parameter-writer';

export type PortResult<T> = {
  ok: true;
  value: T;
} | {
  ok: false;
  status: number;
  code: string;
  message: string;
  value?: T;
};

export interface ThresholdProposalView {
  id: number;
  orgId: string;
  sentinelId: string;
  metricKey: string;
  period: string;
  warning: number;
  critical: number;
  enhance: number | null;
  unit: string | null;
  sourceType: string;
  sourceId: string;
  defVersion: string;
  recordKind: 'proposal';
  reason: string | null;
  actorId: string;
  createdAt: string;
}

export interface ThresholdPort {
  createProposal(input: ProposalInput & { actor: Actor; idempotencyKey: string }): Promise<PortResult<{ proposalId: number; idempotent: boolean }>>;
  approveProposal(input: { orgId: string; proposalId: number; actor: Actor; idempotencyKey: string }): Promise<PortResult<{ effectiveId: number; idempotent: boolean }>>;
  revokeEffective(input: { orgId: string; effectiveId: number; actor: Actor; reason: string; idempotencyKey: string }): Promise<PortResult<{ revokedId: number; idempotent: boolean }>>;
  resolve(input: { orgId: string; sentinelId: string; period: string }): Promise<PortResult<ThresholdResolution>>;
  listProposals(input: { orgId: string }): Promise<PortResult<ThresholdProposalView[]>>;
  importCustomerFile(input: { orgId: string; actor: Actor }): Promise<PortResult<{ created: number; skipped: number; errors: string[] }>>;
}

export type ThresholdWritePort = Omit<ThresholdPort, 'importCustomerFile'>;

let registeredPort: ThresholdPort | null = null;

export function setThresholdPort(port: ThresholdPort | null): void {
  registeredPort = port;
}

export function getThresholdPort(): ThresholdPort | null {
  return registeredPort;
}

export interface EvolutionThresholdProposalInput {
  orgId: string;
  sentinelId: string;
  metricKey?: string;
  period: string;
  warning: number;
  critical: number;
  sourceType: 'manual_approved';
  sourceId: string;
  reason: string;
  actor: Actor;
  idempotencyKey: string;
}

export interface EvolutionThresholdProposalPort {
  createProposal(
    input: EvolutionThresholdProposalInput,
  ): Promise<PortResult<{ proposalId: number; idempotent: boolean }>>;
  resolve: ThresholdPort['resolve'];
  listProposals: ThresholdPort['listProposals'];
}

/**
 * @input 已注册的 T2 阈值端口与演化动作中的阈值提案字段。
 * @output 带哨兵定义补全的演化专用端口；未注册时返回 null。
 * @degraded 定义或指标不存在时返回 404，不写存储。
 * @authority 仅适配并调用既有 T2 端口，不持 DB、不新增写入口。
 * @not-here 不批准提案、不写内容文件、不处理 HTTP/RBAC。
 * @error 哨兵加载异常经 Promise 拒绝交由调用方显式记录。
 */
export function getEvolutionThresholdPort(): EvolutionThresholdProposalPort | null {
  const port = getThresholdPort();
  if (!port) return null;
  return {
    async createProposal(input) {
      const sentinelId = input.sentinelId.replace(/^sentinel-/, '');
      const found = loadSentinels().sentinels.find(item => item.manifest.name === sentinelId);
      if (!found) {
        return {
          ok: false,
          status: 404,
          code: 'THRESHOLD_DEFINITION_NOT_FOUND',
          message: `哨兵阈值定义不存在: ${sentinelId}`,
        };
      }
      const metricKeys = Object.keys(found.manifest.thresholds);
      const explicitMetricKey = input.metricKey;
      if (typeof explicitMetricKey === 'string' && explicitMetricKey.trim().length > 0
        && !metricKeys.includes(explicitMetricKey)) {
        return {
          ok: false,
          status: 404,
          code: 'THRESHOLD_METRIC_NOT_FOUND',
          message: `哨兵 ${sentinelId} 不存在阈值指标: ${explicitMetricKey}`,
        };
      }
      if ((typeof explicitMetricKey !== 'string' || explicitMetricKey.trim().length === 0) && metricKeys.length > 1) {
        return {
          ok: false,
          status: 400,
          code: 'THRESHOLD_METRIC_AMBIGUOUS',
          message: `哨兵 ${sentinelId} 有多个阈值指标，必须显式指定 metricKey`,
        };
      }
      const metricKey = typeof explicitMetricKey === 'string' && explicitMetricKey.trim().length > 0
        ? explicitMetricKey
        : metricKeys[0];
      if (!metricKey) {
        return {
          ok: false,
          status: 404,
          code: 'THRESHOLD_METRIC_NOT_FOUND',
          message: `哨兵阈值指标不存在: ${sentinelId}`,
        };
      }
      return port.createProposal({
        ...input,
        sentinelId,
        metricKey,
        defVersion: found.manifest.version,
      });
    },
    resolve(input) {
      return port.resolve({ ...input, sentinelId: input.sentinelId.replace(/^sentinel-/, '') });
    },
    listProposals(input) {
      return port.listProposals(input);
    },
  };
}

interface CustomerThresholdPair {
  warning: number;
  critical: number;
  enhance?: number;
  unit?: string;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function pairValue(value: unknown): CustomerThresholdPair | null {
  const pair = objectValue(value);
  if (!pair || typeof pair.warning !== 'number' || !Number.isFinite(pair.warning)
    || typeof pair.critical !== 'number' || !Number.isFinite(pair.critical)) return null;
  if (pair.enhance !== undefined
    && (typeof pair.enhance !== 'number' || !Number.isFinite(pair.enhance))) return null;
  if (pair.unit !== undefined && typeof pair.unit !== 'string') return null;
  return {
    warning: pair.warning,
    critical: pair.critical,
    ...(pair.enhance !== undefined ? { enhance: pair.enhance } : {}),
    ...(pair.unit !== undefined ? { unit: pair.unit } : {}),
  };
}

/**
 * @input 组合根注入的④读写/解析端口，以及可选客户配置根。
 * @output 完整 ThresholdPort；新增能力仅是 L2 客户文件到 proposal 的编排。
 * @degraded 文件不存在/非法或单 key 失败显式进入 errors/skipped，不伪造已导入。
 * @authority L2 不持 SQLite/L4 运行时；每次写入仍经③ writer 端口。
 * @not-here 不批准提案、不解析行业键、不直接读④、不实现第二写入口。
 * @error 文件路径越界、JSON/形状非法均返回 CUSTOMER_FILE_INVALID。
 */
export function createThresholdService(
  port: ThresholdWritePort,
  options: { customerConfigRoot?: string } = {},
): ThresholdPort {
  return {
    ...port,
    async importCustomerFile(input) {
      const summary = { created: 0, skipped: 0, errors: [] as string[] };
      const root = resolve(options.customerConfigRoot ?? resolve(process.cwd(), 'customer-config'));
      const filePath = resolve(root, input.orgId, 'thresholds.json');
      if (!filePath.startsWith(`${root}${sep}`)) {
        summary.errors.push('CUSTOMER_FILE_INVALID');
        return { ok: true, value: summary };
      }
      if (!existsSync(filePath)) {
        summary.errors.push('CUSTOMER_FILE_ABSENT');
        return { ok: true, value: summary };
      }

      let document: Record<string, unknown>;
      try {
        const parsed = objectValue(JSON.parse(readFileSync(filePath, 'utf-8')) as unknown);
        if (!parsed) throw new Error('根节点不是对象');
        document = parsed;
      } catch (error: unknown) {
        log.warn({
          err: error instanceof Error ? error.message : String(error),
          orgId: input.orgId,
          degraded: true,
        }, '客户阈值文件读取失败');
        summary.errors.push('CUSTOMER_FILE_INVALID');
        return { ok: true, value: summary };
      }

      const sentinelId = document.sentinelId;
      const period = document.period;
      const defVersion = document.defVersion;
      const thresholds = objectValue(document.thresholds);
      if (typeof sentinelId !== 'string' || typeof period !== 'string'
        || typeof defVersion !== 'string' || !thresholds) {
        summary.errors.push('CUSTOMER_FILE_INVALID');
        return { ok: true, value: summary };
      }

      for (const [metricKey, rawPair] of Object.entries(thresholds)) {
        const pair = pairValue(rawPair);
        if (!pair) {
          summary.skipped += 1;
          summary.errors.push(`CUSTOMER_FILE_INVALID:${metricKey}`);
          continue;
        }
        const result = await port.createProposal({
          orgId: input.orgId,
          sentinelId,
          metricKey,
          period,
          warning: pair.warning,
          critical: pair.critical,
          ...(pair.enhance !== undefined ? { enhance: pair.enhance } : {}),
          ...(pair.unit !== undefined ? { unit: pair.unit } : {}),
          sourceType: 'manual_approved',
          sourceId: `customer-config:${filePath}`,
          defVersion,
          reason: 'customer-config import',
          actor: input.actor,
          idempotencyKey: `import:${input.orgId}:${sentinelId}:${period}:${metricKey}`,
        });
        if (!result.ok) {
          summary.skipped += 1;
          summary.errors.push(`${result.code}:${metricKey}`);
        } else if (result.value.idempotent) {
          summary.skipped += 1;
        } else {
          summary.created += 1;
        }
      }
      return { ok: true, value: summary };
    },
  };
}
