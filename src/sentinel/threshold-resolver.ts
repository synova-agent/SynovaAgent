import {
  THRESHOLD_SOURCE_TYPES,
  type ThresholdRecord,
} from '../l4/threshold-parameter-store';
import type {
  ResolvedThreshold,
  ThresholdResolution,
  ThresholdResolutionReason,
} from './types';

export interface ResolveThresholdInput {
  orgId: string;
  sentinelId: string;
  period: string;
  manifestThresholds: Record<string, { warning: number; critical: number; enhance?: number }>;
  manifestVersion: string;
  declaredIndustry?: string;
  declaredProfession?: string;
  customerRecords: ThresholdRecord[];
  enhanceApplicable?: boolean;
}

function isValidEffective(record: ThresholdRecord): boolean {
  return typeof record.period === 'string'
    && record.period.length > 0
    && Number.isFinite(record.warning)
    && Number.isFinite(record.critical)
    && (record.enhance === null || Number.isFinite(record.enhance))
    && (record.unit === null || typeof record.unit === 'string')
    && typeof record.source_id === 'string'
    && record.source_id.length > 0
    && typeof record.def_version === 'string'
    && record.def_version.length > 0
    && THRESHOLD_SOURCE_TYPES.includes(record.source_type);
}

function baseline(
  input: ResolveThresholdInput,
  metricKey: string,
  state: 'missing' | 'invalid',
  reason: ThresholdResolutionReason,
): ResolvedThreshold {
  const manifest = input.manifestThresholds[metricKey]!;
  return {
    metricKey,
    warning: manifest.warning,
    critical: manifest.critical,
    enhance: manifest.enhance ?? null,
    unit: null,
    sourceType: null,
    sourceId: `manifest:${input.sentinelId}`,
    period: null,
    defVersion: input.manifestVersion,
    state,
    selectedSource: null,
    reason,
  };
}

function resolveMetric(
  input: ResolveThresholdInput,
  metricKey: string,
  activeEffective: ThresholdRecord[],
): ResolvedThreshold {
  const current = activeEffective.filter(record =>
    record.metric_key === metricKey && record.period === input.period,
  );

  if (current.length >= 2) {
    return baseline(input, metricKey, 'invalid', 'THRESHOLD_CONFLICT');
  }
  if (current.length === 1) {
    const selected = current[0]!;
    if (!isValidEffective(selected)) {
      return baseline(input, metricKey, 'invalid', 'THRESHOLD_ROW_INVALID');
    }
    return {
      metricKey,
      warning: selected.warning,
      critical: selected.critical,
      enhance: selected.enhance,
      unit: selected.unit,
      sourceType: selected.source_type,
      sourceId: selected.source_id,
      period: selected.period,
      defVersion: selected.def_version,
      state: 'effective',
      selectedSource: selected.source_type,
    };
  }
  if (input.period.length === 0) {
    return baseline(input, metricKey, 'missing', 'LEGACY_NO_PERIOD');
  }
  if (input.declaredIndustry !== undefined || input.declaredProfession !== undefined) {
    return baseline(input, metricKey, 'missing', 'CONTENT_LAYER_UNSUPPORTED');
  }
  const hasEarlier = activeEffective.some(record =>
    record.metric_key === metricKey
    && record.period < input.period
    && isValidEffective(record),
  );
  return baseline(
    input,
    metricKey,
    'missing',
    hasEarlier ? 'CUSTOMER_VALUE_STALE' : 'NO_CUSTOMER_VALUE',
  );
}

/**
 * @input manifest 基线、显式 period、内容层声明和调用方注入的④全量记录。
 * @output 每个 manifest metric 的 effective/missing/invalid 解析结果及整体 degraded。
 * @degraded 冲突或非法行令对应项 invalid 且整体 degraded=true；不选择任意损坏行。
 * @authority 当期未取代 effective 优先；其他情况只使用 manifest 基线，selectedSource=null。
 * @not-here 不读文件/DB/时钟，不做行业键映射，不查询或写入④。
 * @error 纯函数不外抛存储错误；STORE_UNAVAILABLE 由调用方在读取失败后显式生成。
 */
export function resolveThresholdResolution(input: ResolveThresholdInput): ThresholdResolution {
  const scoped = input.customerRecords.filter(record =>
    record.org_id === input.orgId && record.sentinel_id === input.sentinelId,
  );
  const supersededIds = new Set(
    scoped
      .filter(record =>
        (record.record_kind === 'effective' || record.record_kind === 'revoked')
        && record.supersedes_id !== null,
      )
      .map(record => record.supersedes_id!),
  );
  const activeEffective = scoped.filter(record =>
    record.record_kind === 'effective' && !supersededIds.has(record.id),
  );
  const resolved = Object.keys(input.manifestThresholds).map(metricKey =>
    resolveMetric(input, metricKey, activeEffective),
  );
  const hasManifestEnhance = Object.values(input.manifestThresholds)
    .some(threshold => threshold.enhance !== undefined);

  return {
    orgId: input.orgId,
    sentinelId: input.sentinelId,
    period: input.period,
    resolved,
    enhanceApplicable: input.enhanceApplicable === false
      ? 'no'
      : hasManifestEnhance ? 'yes' : 'unset',
    degraded: resolved.some(item => item.state === 'invalid'),
    errors: [],
  };
}
