import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { jwtAuthMiddleware, signJwtToken } from '../../src/middleware/auth';
import { rbacMiddleware } from '../../src/middleware/rbac';
import thresholdRoutes from '../../src/routes/thresholds';
import { createThresholdPort } from '../../src/deploy/threshold-port';
import { setThresholdPort } from '../../src/agent/threshold-service';
import { setThresholdResolver } from '../../src/sentinel/threshold-port-bridge';
import { reconcileSchema } from '../../src/store/schema-migration';
import { insertRecord } from '../../src/l4/threshold-parameter-store';
import { resolveThresholds } from '../../src/sentinel/sentinel-loader';
import { closeEngineContext } from '../../src/init/engine-context';
import { SentinelRunner } from '../../src/sentinel/runner';
import type { CronScheduler } from '../../src/cron/scheduler';
import type { ThresholdResolution } from '../../src/sentinel/types';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const SECRET = 'synova-1530-threshold-secret-0123456789';
const SENTINEL = 'cash-runway';
const METRIC = 'cash_runway_months';

interface ResponseBody { status: number; body: Record<string, unknown> }

function proposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sentinelId: SENTINEL,
    metricKey: METRIC,
    period: '2026-11',
    warning: 6,
    critical: 2,
    unit: 'month',
    sourceType: 'customer_target',
    sourceId: `object-1|${METRIC}|2026-11`,
    defVersion: 'target-v3',
    reason: 'customer target adopted',
    ...overrides,
  };
}

function token(role = 'admin', orgId = ORG, sub = `${role}-${orgId}`): string {
  const signed = signJwtToken({ sub, role, orgId });
  if (!signed) throw new Error('JWT 签发失败');
  return signed;
}

function numberField(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== 'number') throw new Error(`响应缺少数值字段 ${field}`);
  return value;
}

function resolutionOf(body: Record<string, unknown>): ThresholdResolution {
  const value = body.resolution;
  if (!value || typeof value !== 'object') throw new Error('响应缺少 resolution');
  return value as ThresholdResolution;
}

describe('#1530 T2 真 SQLite + 真 JWT/RBAC + 真路由', () => {
  let db: Database.Database;
  let server: Server;
  let baseUrl = '';
  let customerRoot = '';
  const savedSecret = process.env.JWT_SECRET;
  const savedDevMode = process.env.DEV_MODE;

  beforeEach(async () => {
    process.env.JWT_SECRET = SECRET;
    process.env.DEV_MODE = 'false';
    customerRoot = mkdtempSync(join(tmpdir(), 'synova-1530-customer-'));
    db = new Database(':memory:');
    reconcileSchema(db);
    setThresholdPort(createThresholdPort(db, {
      clock: { now: () => 1_795_881_600_000, nowIso: () => '2026-11-29T00:00:00.000Z' },
      customerConfigRoot: customerRoot,
    }));
    const app = express();
    app.use(express.json());
    app.use(jwtAuthMiddleware);
    app.use(rbacMiddleware);
    app.use('/api/sentinel', thresholdRoutes);
    server = await new Promise<Server>(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试服务器未返回端口');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    setThresholdPort(null);
    setThresholdResolver(null);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(customerRoot, { recursive: true, force: true });
    if (savedSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = savedSecret;
    if (savedDevMode === undefined) delete process.env.DEV_MODE;
    else process.env.DEV_MODE = savedDevMode;
  });

  async function request(
    method: string,
    path: string,
    options: { token?: string; body?: unknown; idempotencyKey?: string } = {},
  ): Promise<ResponseBody> {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(options.token === undefined ? {} : { Authorization: `Bearer ${options.token}` }),
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.idempotencyKey === undefined ? {} : { 'Idempotency-Key': options.idempotencyKey }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  async function createProposal(
    key: string,
    overrides: Record<string, unknown> = {},
    orgToken = token(),
  ): Promise<ResponseBody> {
    return request('POST', '/api/sentinel/thresholds/proposals', {
      token: orgToken, body: proposal(overrides), idempotencyKey: key,
    });
  }

  async function approve(id: number, key: string, orgToken = token()): Promise<ResponseBody> {
    return request('POST', `/api/sentinel/thresholds/proposals/${id}/approve`, {
      token: orgToken, body: {}, idempotencyKey: key,
    });
  }

  async function resolved(period = '2026-11', orgToken = token()): Promise<ResponseBody> {
    return request('GET', `/api/sentinel/thresholds/resolved?sentinelId=${SENTINEL}&period=${period}`, { token: orgToken });
  }

  it('A5/A5b/A6：同期间修订 supersede、新期间独立、撤回保留历史并回到 missing', async () => {
    const firstProposal = numberField((await createProposal('a5-p1')).body, 'proposalId');
    const firstEffective = numberField((await approve(firstProposal, 'a5-e1')).body, 'effectiveId');
    const secondProposal = numberField((await createProposal('a5-p2', { warning: 7 })).body, 'proposalId');
    const second = await approve(secondProposal, 'a5-e2');
    const secondEffective = numberField(second.body, 'effectiveId');
    const secondRow = db.prepare('SELECT supersedes_id FROM threshold_values WHERE id = ?').get(secondEffective) as { supersedes_id: number | null };
    expect(secondRow.supersedes_id).toBe(firstEffective);
    expect(resolutionOf((await resolved()).body).resolved[0]).toMatchObject({ state: 'effective', warning: 7, selectedSource: 'customer_target' });

    const nextProposal = numberField((await createProposal('a5b-p1', { period: '2026-12', sourceId: `object-1|${METRIC}|2026-12` })).body, 'proposalId');
    const nextEffective = numberField((await approve(nextProposal, 'a5b-e1')).body, 'effectiveId');
    const nextRow = db.prepare('SELECT supersedes_id FROM threshold_values WHERE id = ?').get(nextEffective) as { supersedes_id: number | null };
    expect(nextRow.supersedes_id).toBeNull();

    const revoked = await request('POST', `/api/sentinel/thresholds/${secondEffective}/revoke`, {
      token: token(), body: { reason: 'manual withdrawal' }, idempotencyKey: 'a6-r1',
    });
    expect(revoked.status).toBe(200);
    expect(numberField(revoked.body, 'revokedId')).toBeGreaterThan(0);
    expect(resolutionOf((await resolved()).body).resolved[0]).toMatchObject({ state: 'missing', selectedSource: null, sourceType: null });
    expect(db.prepare('SELECT record_kind FROM threshold_values WHERE id = ?').get(secondEffective)).toEqual({ record_kind: 'effective' });
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 7 });
  });

  it('A8/B8：同键同载荷幂等，同键异载荷 409 且零新增；重复批准/撤回亦幂等', async () => {
    const created = await createProposal('a8-p1');
    const id = numberField(created.body, 'proposalId');
    const repeated = await createProposal('a8-p1');
    expect(repeated.body).toMatchObject({ proposalId: id, idempotent: true });
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 1 });

    const conflict = await createProposal('a8-p1', { warning: 99 });
    expect(conflict).toMatchObject({ status: 409, body: { ok: false, code: 'IDEMPOTENCY_CONFLICT' } });
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 1 });

    const effective = numberField((await approve(id, 'a8-e1')).body, 'effectiveId');
    expect((await approve(id, 'a8-e1')).body).toMatchObject({ effectiveId: effective, idempotent: true });
    expect((await approve(id, 'a8-e2-different-key')).body).toMatchObject({ effectiveId: effective, idempotent: true });
    const firstRevoke = await request('POST', `/api/sentinel/thresholds/${effective}/revoke`, { token: token(), body: { reason: 'r' }, idempotencyKey: 'a8-r1' });
    const revokedId = numberField(firstRevoke.body, 'revokedId');
    const secondRevoke = await request('POST', `/api/sentinel/thresholds/${effective}/revoke`, { token: token(), body: { reason: 'r' }, idempotencyKey: 'a8-r2' });
    expect(secondRevoke.body).toMatchObject({ revokedId, idempotent: true });
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 3 });
  });

  it('不同幂等键的竞争批准均返回 200 和同一 effective，且只有一行生效记录', async () => {
    const id = numberField((await createProposal('race-p1')).body, 'proposalId');
    const [first, second] = await Promise.all([
      approve(id, 'race-e1'),
      approve(id, 'race-e2'),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const effectiveId = numberField(first.body, 'effectiveId');
    expect(numberField(second.body, 'effectiveId')).toBe(effectiveId);
    expect([first.body.idempotent, second.body.idempotent].filter(value => value === true)).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM threshold_values WHERE record_kind = 'effective' AND proposal_id = ?").get(id))
      .toEqual({ count: 1 });
  });

  it('A7：L2 客户文件逐 key 只生成 proposal，非法 key 跳过且不生成永不生效的提案', async () => {
    mkdirSync(join(customerRoot, ORG), { recursive: true });
    writeFileSync(join(customerRoot, ORG, 'thresholds.json'), JSON.stringify({
      sentinelId: SENTINEL,
      period: '2026-11',
      defVersion: 'customer-file-v1',
      thresholds: {
        [METRIC]: { warning: 8, critical: 3, unit: 'month' },
        overdue_receivables_ratio: { warning: 0.2, critical: 0.4 },
      },
    }));
    const imported = await request('POST', '/api/sentinel/thresholds/import-customer-file', {
      token: token(), body: {}, idempotencyKey: 'a7-import',
    });
    expect(imported).toMatchObject({
      status: 200,
      body: {
        ok: true,
        created: 1,
        skipped: 1,
        errors: ['THRESHOLD_METRIC_NOT_FOUND:overdue_receivables_ratio'],
      },
    });
    const list = await request('GET', '/api/sentinel/thresholds/proposals', { token: token('ga') });
    expect(list.status).toBe(200);
    expect(list.body.proposals).toHaveLength(1);
    expect(resolutionOf((await resolved()).body).resolved.every(item => item.state === 'missing')).toBe(true);
  });

  it('A9：runner 旧 L3WriteAPI 只写 proposal，批准后才生效且 getThreshold 消费 resolution', async () => {
    const runner = new SentinelRunner({} as CronScheduler, db);
    const api = runner.getL0API();
    await api.updateThreshold(ORG, SENTINEL, { warning: 9, critical: 3 });
    const row = db.prepare("SELECT id, period, record_kind, reason FROM threshold_values WHERE actor_id = 'system:runner'").get() as { id: number; period: string; record_kind: string; reason: string };
    expect(row.record_kind).toBe('proposal');
    expect(row.reason).toContain('periodSource=clock');
    expect(row.reason).toMatch(/adjustedAt=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(resolutionOf((await resolved(row.period)).body).resolved[0].state).toBe('missing');
    expect(numberField((await approve(row.id, 'a9-e1')).body, 'effectiveId')).toBeGreaterThan(0);
    expect(resolutionOf((await resolved(row.period)).body).resolved[0]).toMatchObject({ warning: 9, critical: 3, state: 'effective' });
    expect(await api.getThreshold(ORG, SENTINEL)).toEqual({ warning: 9, critical: 3 });
  });

  it('runner 显式 period 优先于时钟，提案 reason 标注 explicit', async () => {
    const runner = new SentinelRunner({} as CronScheduler, db);
    const api = runner.getL0API();
    await api.updateThreshold(ORG, SENTINEL, { warning: 10, critical: 4 }, '2026-12');
    const row = db.prepare("SELECT id, period, reason FROM threshold_values WHERE actor_id = 'system:runner'").get() as { id: number; period: string; reason: string };

    expect(row.period).toBe('2026-12');
    expect(row.reason).toContain('periodSource=explicit');
    await approve(row.id, 'explicit-period-e1');
    expect(await api.getThreshold(ORG, SENTINEL, '2026-12')).toEqual({ warning: 10, critical: 4 });
  });

  it('不存在的 sentinel/metric 返回 404 定义错误且零写入', async () => {
    const missingSentinel = await createProposal('missing-sentinel', { sentinelId: 'not-a-sentinel' });
    const missingMetric = await createProposal('missing-metric', { metricKey: 'not_a_metric' });

    expect(missingSentinel).toMatchObject({ status: 404, body: { code: 'THRESHOLD_DEFINITION_NOT_FOUND' } });
    expect(missingMetric).toMatchObject({ status: 404, body: { code: 'THRESHOLD_METRIC_NOT_FOUND' } });
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 0 });
  });

  it('port 校验结果原样透传，未预期异常才返回 503 THRESHOLD_INTERNAL_ERROR', async () => {
    const port = createThresholdPort(db);
    setThresholdPort({
      ...port,
      createProposal: async () => ({ ok: false, status: 400, code: 'THRESHOLD_VALUE_INVALID', message: 'invalid fixture' }),
    });
    expect(await createProposal('route-validation')).toMatchObject({
      status: 400,
      body: { code: 'THRESHOLD_VALUE_INVALID', error: 'invalid fixture' },
    });

    setThresholdPort({
      ...port,
      createProposal: async () => { throw new Error('unexpected fixture'); },
    });
    expect(await createProposal('route-unexpected')).toMatchObject({
      status: 503,
      body: { code: 'THRESHOLD_INTERNAL_ERROR', error: 'unexpected fixture', degraded: true },
    });
  });

  it('B4/D3b：④读取失败返回 503 STORE_UNAVAILABLE，绝不回退默认', async () => {
    db.exec('DROP TABLE threshold_values');
    const response = await resolved();
    expect(response).toMatchObject({ status: 503, body: { ok: false, code: 'THRESHOLD_STORE_UNAVAILABLE' } });
    expect(resolutionOf(response.body)).toMatchObject({ degraded: true, errors: ['STORE_UNAVAILABLE'], resolved: [] });
  });

  it('B5：空或非法 period 在建提案与解析入口均为 400', async () => {
    expect((await createProposal('b5-empty', { period: '' })).status).toBe(400);
    expect((await createProposal('b5-shape', { period: '2026-1' })).body.code).toBe('THRESHOLD_PERIOD_REQUIRED');
    expect((await request('GET', `/api/sentinel/thresholds/resolved?sentinelId=${SENTINEL}&period=2026-13`, { token: token() })).status).toBe(400);
  });

  it('B6：批准非 proposal 返回 409 THRESHOLD_NOT_PROPOSAL 且零写入', async () => {
    const id = numberField((await createProposal('b6-p1')).body, 'proposalId');
    const effective = numberField((await approve(id, 'b6-e1')).body, 'effectiveId');
    const before = db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get();
    const response = await approve(effective, 'b6-e2');
    expect(response).toMatchObject({ status: 409, body: { code: 'THRESHOLD_NOT_PROPOSAL' } });
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual(before);
  });

  it('B7/C5：跨租户撤回/批准均 404，目标行不变', async () => {
    const otherToken = token('admin', OTHER_ORG, 'admin-b');
    const id = numberField((await createProposal('cross-p1', {}, otherToken)).body, 'proposalId');
    const effective = numberField((await approve(id, 'cross-e1', otherToken)).body, 'effectiveId');
    expect((await approve(id, 'cross-a-e1')).status).toBe(404);
    const revoked = await request('POST', `/api/sentinel/thresholds/${effective}/revoke`, {
      token: token(), body: { reason: 'cross tenant' }, idempotencyKey: 'cross-a-r1',
    });
    expect(revoked).toMatchObject({ status: 404, body: { code: 'THRESHOLD_NOT_FOUND' } });
    expect(db.prepare('SELECT record_kind FROM threshold_values WHERE id = ?').get(effective)).toEqual({ record_kind: 'effective' });
    expect(resolutionOf((await resolved('2026-11', otherToken)).body).resolved[0].state).toBe('effective');
  });

  it('C1/C2/C3：无 Bearer 401、无 orgId 403、staff/ga 写 403 且 ga 可读', async () => {
    expect((await request('GET', `/api/sentinel/thresholds/resolved?sentinelId=${SENTINEL}&period=2026-11`)).body.code).toBe('UNAUTHORIZED');
    expect((await resolved('2026-11', token('admin', '', 'no-org'))).body.code).toBe('ORG_ID_MISSING');
    for (const role of ['staff', 'ga']) {
      const response = await createProposal(`c3-${role}`, {}, token(role));
      expect(response).toMatchObject({ status: 403, body: { code: 'RBAC_DENIED' } });
    }
    const gaRead = await resolved('2026-11', token('ga'));
    expect(gaRead.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS count FROM threshold_values').get()).toEqual({ count: 0 });
  });

  it('C4/C6：orgId 查询参数被忽略，已认证读返回 token 租户与 resolution', async () => {
    const response = await request('GET', `/api/sentinel/thresholds/resolved?sentinelId=${SENTINEL}&period=2026-11&orgId=${OTHER_ORG}`, { token: token('ga') });
    expect(response.status).toBe(200);
    expect(response.body.orgId).toBe(ORG);
    expect(resolutionOf(response.body).orgId).toBe(ORG);
  });

  it('D1：旧调用无 period 返回 LEGACY_NO_PERIOD，④表缺失也不查④', async () => {
    db.exec('DROP TABLE threshold_values');
    const legacy = await resolveThresholds(SENTINEL, ORG, { memoryStore: { recall: () => null } });
    expect(legacy.resolution.resolved.length).toBeGreaterThan(0);
    expect(legacy.resolution.resolved.every(item => item.reason === 'LEGACY_NO_PERIOD')).toBe(true);
    expect(legacy.thresholds[METRIC]).toBeTruthy();
  });

  it('D2：端口未注册返回 503 THRESHOLD_PORT_NOT_WIRED', async () => {
    setThresholdPort(null);
    const response = await resolved();
    expect(response).toMatchObject({ status: 503, body: { ok: false, code: 'THRESHOLD_PORT_NOT_WIRED' } });
  });

  it('D3a：人为直插两条当期 effective，/resolved 返回 invalid + degraded + THRESHOLD_CONFLICT', async () => {
    for (const suffix of ['1', '2']) {
      insertRecord(db, {
        org_id: ORG,
        sentinel_id: SENTINEL,
        metric_key: METRIC,
        period: '2026-11',
        warning: Number(suffix) + 5,
        critical: 2,
        enhance: null,
        unit: 'month',
        source_type: 'manual_approved',
        source_id: `manual-${suffix}`,
        def_version: 'v1',
        record_kind: 'effective',
        proposal_id: 900 + Number(suffix),
        supersedes_id: null,
        idempotency_key: `d3-${suffix}`,
        payload_hash: `hash-${suffix}`,
        reason: null,
        actor_id: 'fixture',
        created_at: '2026-11-29T00:00:00.000Z',
      });
    }
    const resolution = resolutionOf((await resolved()).body);
    expect(resolution.degraded).toBe(true);
    expect(resolution.resolved[0]).toMatchObject({ state: 'invalid', reason: 'THRESHOLD_CONFLICT', selectedSource: null });
  });
});


describe('#1530 T2 createServer 生产组合根冒烟', () => {
  it('bootstrap 注册端口后，真实 HTTP 完成提案→批准→解析；匿名仍 401', async () => {
    const keys = ['DEV_MODE', 'JWT_SECRET', 'CREDENTIAL_MASTER_KEY', 'SYNOVA_ORG_ID', 'SYNOVA_DB_PATH', 'SYNOVA_DATA_DIR', 'PORT', 'SYNOVA_SKIP_MCP'] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of keys) saved.set(key, process.env[key]);
    const dataRoot = mkdtempSync(join(tmpdir(), 'synova-1530-server-'));
    let server: Server | undefined;
    try {
      process.env.DEV_MODE = 'false';
      process.env.JWT_SECRET = SECRET;
      process.env.CREDENTIAL_MASTER_KEY = 'synova-1530-master-key-0123456789abcdef0123456789abcdef';
      process.env.SYNOVA_ORG_ID = ORG;
      process.env.SYNOVA_DB_PATH = ':memory:';
      process.env.SYNOVA_DATA_DIR = dataRoot;
      process.env.PORT = '0';
      process.env.SYNOVA_SKIP_MCP = '1';
      const { createServer } = await import('../../src/server');
      server = await createServer();
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('生产服务器未返回端口');
      const base = `http://127.0.0.1:${address.port}`;
      const resolvedPath = `/api/sentinel/thresholds/resolved?sentinelId=${SENTINEL}&period=2026-11`;
      expect(await (await fetch(`${base}${resolvedPath}`)).json()).toMatchObject({ code: 'UNAUTHORIZED' });

      const created = await fetch(`${base}/api/sentinel/thresholds/proposals`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'production-p1' },
        body: JSON.stringify(proposal()),
      });
      const createdBody = await created.json() as Record<string, unknown>;
      expect(created.status).toBe(200);
      const proposalId = numberField(createdBody, 'proposalId');
      const approved = await fetch(`${base}/api/sentinel/thresholds/proposals/${proposalId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'production-e1' },
        body: '{}',
      });
      expect(approved.status).toBe(200);
      const resolved = await fetch(`${base}${resolvedPath}`, { headers: { Authorization: `Bearer ${token()}` } });
      expect(resolved.status).toBe(200);
      expect(resolutionOf(await resolved.json() as Record<string, unknown>).resolved[0]).toMatchObject({
        state: 'effective', warning: 6, critical: 2, selectedSource: 'customer_target',
      });
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
      closeEngineContext();
      setThresholdPort(null);
      setThresholdResolver(null);
      for (const key of keys) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }, 90_000);
});
