import { describe, expect, it } from 'vitest';
import { resolveThresholdResolution, type ResolveThresholdInput } from '../../src/sentinel/threshold-resolver';
import type { ThresholdRecord } from '../../src/l4/threshold-parameter-store';
import { resolveThresholds } from '../../src/sentinel/sentinel-loader';

const MANIFEST_THRESHOLDS = {
  cash_runway_months: { warning: 3, critical: 1 },
} as const;

function record(overrides: Partial<ThresholdRecord> = {}): ThresholdRecord {
  return {
    id: 1,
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

function input(overrides: Partial<ResolveThresholdInput> = {}): ResolveThresholdInput {
  return {
    orgId: 'org-a',
    sentinelId: 'cash-runway',
    period: '2026-11',
    manifestThresholds: MANIFEST_THRESHOLDS,
    manifestVersion: 'manifest-v2',
    customerRecords: [],
    ...overrides,
  };
}

function onlyMetric(resolution: ReturnType<typeof resolveThresholdResolution>) {
  expect(resolution.resolved).toHaveLength(1);
  return resolution.resolved[0]!;
}

describe('#1530 T1 纯解析判定表', () => {
  it('A1：无客户值时使用基线，但不把基线冒充客户来源', () => {
    const resolution = resolveThresholdResolution(input());
    expect(onlyMetric(resolution)).toEqual({
      metricKey: 'cash_runway_months',
      warning: 3,
      critical: 1,
      enhance: null,
      unit: null,
      sourceType: null,
      sourceId: 'manifest:cash-runway',
      period: null,
      defVersion: 'manifest-v2',
      state: 'missing',
      selectedSource: null,
      reason: 'NO_CUSTOMER_VALUE',
    });
    expect(resolution.orgId).toBe('org-a');
    expect(resolution.sentinelId).toBe('cash-runway');
    expect(resolution.period).toBe('2026-11');
    expect(resolution.degraded).toBe(false);
    expect(resolution.errors).toEqual([]);
  });

  it('A2：声明 industry/profession 时仍用基线并显式报告不支持内容层', () => {
    const industry = resolveThresholdResolution(input({ declaredIndustry: 'retail-ecommerce' }));
    expect(onlyMetric(industry)).toMatchObject({
      warning: 3,
      critical: 1,
      sourceType: null,
      sourceId: 'manifest:cash-runway',
      state: 'missing',
      selectedSource: null,
      reason: 'CONTENT_LAYER_UNSUPPORTED',
    });
    const profession = resolveThresholdResolution(input({ declaredProfession: 'finance' }));
    expect(onlyMetric(profession).reason).toBe('CONTENT_LAYER_UNSUPPORTED');
  });

  it('A3：proposal 不生效；对应 effective 恰一条时逐字采用④来源与值', () => {
    const proposal = record({ id: 9, record_kind: 'proposal', proposal_id: null, warning: 99, critical: 88 });
    const effective = record({ id: 10, proposal_id: 9 });
    const resolution = resolveThresholdResolution(input({ customerRecords: [proposal, effective] }));
    expect(onlyMetric(resolution)).toEqual({
      metricKey: 'cash_runway_months',
      warning: 6,
      critical: 2,
      enhance: null,
      unit: 'month',
      sourceType: 'customer_target',
      sourceId: 'target-1|cash-runway|2026-11',
      period: '2026-11',
      defVersion: 'target-v3',
      state: 'effective',
      selectedSource: 'customer_target',
    });
    expect(resolution.degraded).toBe(false);
  });

  it('A4：只有旧期间有效值时报告 stale，旧值不得成为本期生效值', () => {
    const old = record({ period: '2026-10', source_id: 'target-1|cash-runway|2026-10' });
    const resolution = resolveThresholdResolution(input({ customerRecords: [old] }));
    expect(onlyMetric(resolution)).toMatchObject({
      warning: 3,
      critical: 1,
      sourceType: null,
      sourceId: 'manifest:cash-runway',
      period: null,
      defVersion: 'manifest-v2',
      state: 'missing',
      selectedSource: null,
      reason: 'CUSTOMER_VALUE_STALE',
    });
  });

  it('B1：同期间两条未取代 effective 必须冲突，不得自选第一条', () => {
    const first = record({ id: 1, warning: 6, critical: 2 });
    const second = record({ id: 2, warning: 9, critical: 4, proposal_id: 11, idempotency_key: 'approve:11' });
    const resolution = resolveThresholdResolution(input({ customerRecords: [first, second] }));
    expect(onlyMetric(resolution)).toMatchObject({
      warning: 3,
      critical: 1,
      sourceType: null,
      sourceId: 'manifest:cash-runway',
      state: 'invalid',
      selectedSource: null,
      reason: 'THRESHOLD_CONFLICT',
    });
    expect(resolution.degraded).toBe(true);
  });

  it('有效集合排除被 effective/revoked 指回取代的行', () => {
    const old = record({ id: 1, warning: 99, critical: 88 });
    const current = record({ id: 2, supersedes_id: 1, proposal_id: 11, warning: 6, critical: 2 });
    const revoked = record({ id: 3, record_kind: 'revoked', supersedes_id: 2, proposal_id: null });
    expect(onlyMetric(resolveThresholdResolution(input({ customerRecords: [old, current] }))).state).toBe('effective');
    expect(onlyMetric(resolveThresholdResolution(input({ customerRecords: [old, current, revoked] }))).reason)
      .toBe('NO_CUSTOMER_VALUE');
  });

  it('B2：NaN 行判为 THRESHOLD_ROW_INVALID 并降级', () => {
    const resolution = resolveThresholdResolution(input({ customerRecords: [record({ warning: Number.NaN })] }));
    expect(onlyMetric(resolution)).toMatchObject({
      sourceType: null,
      selectedSource: null,
      state: 'invalid',
      reason: 'THRESHOLD_ROW_INVALID',
    });
    expect(resolution.degraded).toBe(true);
  });

  it('B2：空 period 行判为 THRESHOLD_ROW_INVALID，不得当旧签名缺 period', () => {
    const resolution = resolveThresholdResolution(input({ period: '', customerRecords: [record({ period: '' })] }));
    expect(onlyMetric(resolution)).toMatchObject({ state: 'invalid', reason: 'THRESHOLD_ROW_INVALID' });
    expect(resolution.degraded).toBe(true);
  });

  it('enhanceApplicable：显式 false=no，有 enhance=yes，否则 unset', () => {
    const withEnhance = { cash_runway_months: { warning: 3, critical: 1, enhance: 12 } };
    expect(resolveThresholdResolution(input({ enhanceApplicable: false, manifestThresholds: withEnhance })).enhanceApplicable).toBe('no');
    expect(resolveThresholdResolution(input({ manifestThresholds: withEnhance })).enhanceApplicable).toBe('yes');
    expect(resolveThresholdResolution(input()).enhanceApplicable).toBe('unset');
  });

  it('D1/T1：旧签名委托纯解析器，缺 period 标 LEGACY_NO_PERIOD 且旧 thresholds 不变', async () => {
    const result = await resolveThresholds('customer-demand-shift', 'org-a', {
      memoryStore: { recall: () => null },
    });
    expect(result.thresholds.churn_rate).toEqual({ warning: 0.1, critical: 0.2 });
    expect(result.resolution.period).toBe('');
    expect(result.resolution.resolved.length).toBeGreaterThan(0);
    expect(result.resolution.resolved.every(item => item.reason === 'LEGACY_NO_PERIOD')).toBe(true);
    expect(result.resolution.degraded).toBe(false);
  });
});
