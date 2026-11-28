import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSentinelCache, registerLoadedSentinels } from '../../src/sentinel/sentinel-loader';
import { destroySentinelRegistry, getSentinelRegistry } from '../../src/sentinel/registry';
import type { ThresholdPort } from '../../src/agent/threshold-service';
import { setThresholdResolver } from '../../src/sentinel/threshold-port-bridge';
import { AuditService } from '../../src/services/audit-service';
import { reconcileSchema } from '../../src/store/schema-migration';
import type { ThresholdResolution } from '../../src/sentinel/types';

const ORG = 'org-a';
const PERIOD = '2026-11';
const SENTINEL = 'threshold-fixture';

function resolution(overrides: Partial<ThresholdResolution> = {}): ThresholdResolution {
  return {
    orgId: ORG,
    sentinelId: SENTINEL,
    period: PERIOD,
    resolved: [{
      metricKey: 'cash_runway_months',
      warning: 6,
      critical: 2,
      enhance: null,
      unit: 'month',
      sourceType: null,
      sourceId: `manifest:${SENTINEL}`,
      period: null,
      defVersion: 'fixture-v1',
      state: 'invalid',
      selectedSource: null,
      reason: 'THRESHOLD_CONFLICT',
    }],
    enhanceApplicable: 'unset',
    degraded: true,
    errors: [],
    ...overrides,
  };
}

function portWithResolve(resolve: ThresholdPort['resolve']): ThresholdPort {
  const unused = () => Promise.reject(new Error('本用例不得调用该端口方法'));
  return {
    createProposal: unused,
    approveProposal: unused,
    revokeEffective: unused,
    resolve,
    listProposals: unused,
    importCustomerFile: unused,
  };
}

describe('#1530 D3 wrapper fail-closed（真实 loader/registry/audit）', () => {
  let fixtureRoot = '';
  let db: Database.Database;
  const savedFixtureDir = process.env.SENTINELS_FIXTURE_DIR;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'synova-1530-sentinel-'));
    mkdirSync(join(fixtureRoot, SENTINEL));
    writeFileSync(join(fixtureRoot, SENTINEL, 'manifest.json'), JSON.stringify({
      name: SENTINEL,
      version: 'fixture-v1',
      type: 'sentinel',
      displayName: SENTINEL,
      description: 'fail-closed fixture',
      schedule: '0 0 * * *',
      expert: 'fundamental-efficiency',
      priority: 'P1',
      computes: [],
      thresholds: { cash_runway_months: { warning: 12, critical: 6 } },
      aggregation: 'worst_first',
      context: { requiredDataSources: [], dataAccess: { allowedDimensions: [], sensitiveAccess: 'none' } },
      entryPoint: './aggregate.mjs',
      exportKey: 'default',
    }));
    writeFileSync(join(fixtureRoot, SENTINEL, 'aggregate.mjs'), `
      export default {
        check(_store, teamId, _traversal, thresholds) {
          globalThis.__thresholdCheckCalls = (globalThis.__thresholdCheckCalls ?? 0) + 1;
          globalThis.__thresholdInput = { teamId, thresholds };
          return [];
        }
      };
    `);
    process.env.SENTINELS_FIXTURE_DIR = fixtureRoot;
    clearSentinelCache();
    destroySentinelRegistry();
    setThresholdResolver(null);
    db = new Database(':memory:');
    reconcileSchema(db);
    AuditService.init(db);
    (globalThis as { __thresholdCheckCalls?: number }).__thresholdCheckCalls = 0;
  });

  afterEach(() => {
    setThresholdResolver(null);
    AuditService.resetInstance();
    destroySentinelRegistry();
    clearSentinelCache();
    db.close();
    rmSync(fixtureRoot, { recursive: true, force: true });
    if (savedFixtureDir === undefined) delete process.env.SENTINELS_FIXTURE_DIR;
    else process.env.SENTINELS_FIXTURE_DIR = savedFixtureDir;
    delete (globalThis as { __thresholdCheckCalls?: number }).__thresholdCheckCalls;
    delete (globalThis as { __thresholdInput?: unknown }).__thresholdInput;
  });

  async function runFixture() {
    const loaded = await registerLoadedSentinels();
    expect(loaded).toEqual({ registered: 1, errors: [] });
    const sentinel = getSentinelRegistry().get(`sentinel-${SENTINEL}`);
    if (!sentinel) throw new Error('fixture 哨兵未注册');
    const context = {
      db: { queryNodes: () => [] },
      now: new Date('2026-11-29T00:00:00.000Z'),
      teamId: ORG,
      period: PERIOD,
    };
    const result = await sentinel.check(context);
    return { result, context };
  }

  it('period 正常路径：effective resolution 注入 context 并作为 aggregate 第4参', async () => {
    const expected = resolution({
      degraded: false,
      resolved: [{
        metricKey: 'cash_runway_months',
        warning: 6,
        critical: 2,
        enhance: null,
        unit: 'month',
        sourceType: 'manual_approved',
        sourceId: 'manual-1',
        period: PERIOD,
        defVersion: 'fixture-v1',
        state: 'effective',
        selectedSource: 'manual_approved',
      }],
    });
    setThresholdResolver(portWithResolve(async () => ({ ok: true, value: expected })));
    const { result, context } = await runFixture();

    expect((globalThis as { __thresholdCheckCalls?: number }).__thresholdCheckCalls).toBe(1);
    expect((globalThis as { __thresholdInput?: unknown }).__thresholdInput).toEqual({
      teamId: ORG,
      thresholds: { cash_runway_months: { warning: 6, critical: 2 } },
    });
    expect((context as { thresholdResolution?: ThresholdResolution }).thresholdResolution).toEqual(expected);
    expect(result.degraded).not.toBe(true);
    expect(AuditService.query(ORG, { action: 'threshold.unresolved' })).toHaveLength(0);
  });

  it('resolver 桥未注册时显式 PORT_UNAVAILABLE，降级、审计且不调 check', async () => {
    const { result, context } = await runFixture();

    expect((globalThis as { __thresholdCheckCalls?: number }).__thresholdCheckCalls).toBe(0);
    expect(result).toMatchObject({ findings: [], degraded: true, error: 'THRESHOLD_UNRESOLVED' });
    expect((context as { thresholdResolution?: ThresholdResolution }).thresholdResolution).toMatchObject({
      degraded: true,
      errors: ['PORT_UNAVAILABLE'],
      resolved: [],
    });
    expect(AuditService.query(ORG, { action: 'threshold.unresolved', actorId: 'system:threshold-wrapper' })).toHaveLength(1);
  });

  it('D3a：THRESHOLD_CONFLICT 时不调 check、无 Finding，并以 system:threshold-wrapper 审计', async () => {
    const expected = resolution();
    setThresholdResolver(portWithResolve(async () => ({ ok: true, value: expected })));
    const { result, context } = await runFixture();

    expect((globalThis as { __thresholdCheckCalls?: number }).__thresholdCheckCalls).toBe(0);
    expect(result).toMatchObject({
      sentinelId: `sentinel-${SENTINEL}`,
      ok: true,
      findings: [],
      degraded: true,
      error: 'THRESHOLD_UNRESOLVED',
    });
    expect((context as { thresholdResolution?: ThresholdResolution }).thresholdResolution).toEqual(expected);
    const audits = AuditService.query(ORG, { action: 'threshold.unresolved', actorId: 'system:threshold-wrapper' });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorRole: 'system', targetId: `sentinel-${SENTINEL}` });
  });

  it('D3b：STORE_UNAVAILABLE 时同样 fail-closed，不回退 manifest、不调 check', async () => {
    const unavailable = resolution({ resolved: [], errors: ['STORE_UNAVAILABLE'] });
    setThresholdResolver(portWithResolve(async () => ({
      ok: false,
      status: 503,
      code: 'THRESHOLD_STORE_UNAVAILABLE',
      message: 'fixture store unavailable',
      value: unavailable,
    })));
    const { result, context } = await runFixture();

    expect((globalThis as { __thresholdCheckCalls?: number }).__thresholdCheckCalls).toBe(0);
    expect(result).toMatchObject({ findings: [], degraded: true, error: 'THRESHOLD_UNRESOLVED' });
    expect((context as { thresholdResolution?: ThresholdResolution }).thresholdResolution).toEqual(unavailable);
    expect(AuditService.query(ORG, { action: 'threshold.unresolved' })).toHaveLength(1);
  });
});
