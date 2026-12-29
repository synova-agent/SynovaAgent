/**
 * V5-2 真实主动工作切片：受管 CSV 导入（orgId 来自验签身份）→ revenue-health 租户内计算
 * → metric_readings 持久化 → 授权只读接口。
 *
 * 覆盖 A1–A4：
 *   A1 两租户真实 HTTP 导入、props.orgId 由认证身份决定、声明冲突 403、无 orgId 历史节点不猜归属
 *   A2 真实 SQLite/GraphStore + 真实 loader/registry/revenue-health，两期 CSV 产出已计算 metric
 *      （degraded=0 + R4 来源/定义字段），旧 check 返回数组兼容，空/单期/缺字段明确降级
 *   A3 真路由 GET /api/sentinel/metrics/readings 按认证 org 过滤、新字段兼容、跨 org 403、
 *      表缺失/查询失败/空结果显式语义、无原始 CSV 泄漏、重开 DB 仍可读
 *   A4 JWT 保护的 POST /api/sentinel/revenue-health/run：身份租户、真实运行落库、
 *      无 token/跨 org/未知字段/空数据/单期/registry 不可用稳定处理，不依赖内存 runner
 *
 * 仅使用隔离/合成数据 + 临时/内存 SQLite；不接真实客户/外网/模型。
 */
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';
import { metricReadingsMigration } from '../../src/store/migrations/002-metric-readings';
import { jwtAuthMiddleware, signJwtToken } from '../../src/middleware/auth';
import sentinelRoutes from '../../src/routes/sentinel';
import importRoutes, { setGraphBridge } from '../../src/routes/import';
import { CsvImportConnector } from '../../src/connectors/csv-import';
import { withOrgScope } from '../../src/sentinel/org-scope';
import { clearSentinelCache, registerLoadedSentinels } from '../../src/sentinel/sentinel-loader';
import { destroySentinelRegistry, getSentinelRegistry } from '../../src/sentinel/registry';
import { createMetricSink } from '../../src/sentinel/metric-readings-writer';
import { revenueHealthSentinel } from '../../extensions/sentinels/revenue-health/aggregate';
import { getGlobalSentinelRunner } from '../../src/sentinel/runner';

process.env.JWT_SECRET = 'v5-2-proactive-signals-secret-0123456789';
process.env.DEV_MODE = 'false';

interface TestContext {
  db: Database.Database;
  store: SqliteGraphStore;
  server: Server;
  base: string;
  close: () => Promise<void>;
}

const contexts: TestContext[] = [];

function tokenFor(orgId: string, sub = `user-${orgId}`): string {
  const token = signJwtToken({ sub, role: 'admin', orgId });
  if (!token) throw new Error('JWT signing failed');
  return token;
}

async function startApp(db: Database.Database, store: SqliteGraphStore): Promise<TestContext> {
  setGraphBridge(store);
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(jwtAuthMiddleware);
  (app.locals as { orchestration?: unknown }).orchestration = { db };
  (app.locals as { graphStore?: unknown }).graphStore = store;
  app.use('/api/sentinel', sentinelRoutes);
  app.use(importRoutes);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('unexpected server address');
  const ctx: TestContext = {
    db,
    store,
    server,
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (db.open) db.close();
    },
  };
  contexts.push(ctx);
  return ctx;
}

function createDb(): { db: Database.Database; store: SqliteGraphStore } {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  metricReadingsMigration.up(db);
  return { db, store: new SqliteGraphStore(db) };
}

afterEach(async () => {
  while (contexts.length > 0) {
    const ctx = contexts.pop();
    if (ctx) await ctx.close().catch(() => undefined);
  }
});

interface HttpResult {
  status: number;
  json: Record<string, unknown>;
  text: string;
}

async function http(
  ctx: TestContext,
  method: 'GET' | 'POST',
  path: string,
  token?: string,
  body?: unknown,
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${ctx.base}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    json = {};
  }
  return { status: res.status, json, text };
}

const CSV_A_JAN = 'date,amount,category,description\n2026-01-15,100000,revenue,RAW_SECRET_SHOULD_NOT_LEAK_A1';
const CSV_A_FEB = 'date,amount,category,description\n2026-02-15,150000,revenue,RAW_SECRET_SHOULD_NOT_LEAK_A2';
const CSV_B_JAN = 'date,amount,category,description\n2026-01-15,400000,revenue,RAW_SECRET_SHOULD_NOT_LEAK_B1';
const CSV_B_FEB = 'date,amount,category,description\n2026-02-15,500000,revenue,RAW_SECRET_SHOULD_NOT_LEAK_B2';

async function importCsv(ctx: TestContext, orgId: string, content: string): Promise<HttpResult> {
  return http(ctx, 'POST', '/api/import/csv', tokenFor(orgId), { content });
}

async function triggerHealth(ctx: TestContext, orgId: string): Promise<HttpResult> {
  return http(ctx, 'POST', '/api/sentinel/revenue-health/run', tokenFor(orgId), {});
}

async function readings(ctx: TestContext, orgId: string, query = ''): Promise<HttpResult> {
  return http(ctx, 'GET', `/api/sentinel/metrics/readings${query}`, tokenFor(orgId));
}

beforeAll(() => {
  // 使用真实文件驱动注册链（不 mock loader/registry）；已注册则幂等跳过。
  // 显式清空缓存，避免受环境变量/前序测试影响。
  clearSentinelCache();
  destroySentinelRegistry();
});

describe('A1 受管 CSV 导入租户归属（真实 HTTP + 真实 SQLite/GraphStore）', () => {
  it('两租户导入：props.orgId 由认证身份决定；withOrgScope 只读自己；历史无 orgId 节点不可见', async () => {
    const { db, store } = createDb();
    const ctx = await startApp(db, store);

    const a = await importCsv(ctx, 'org-a', CSV_A_JAN);
    expect(a.status).toBe(200);
    expect(a.json.ok).toBe(true);
    expect(a.json.imported).toBe(1);
    expect(a.json.degraded).toBe(false);
    expect(a.json.warnings).toEqual(expect.any(Array));

    const b = await importCsv(ctx, 'org-b', CSV_B_JAN);
    expect(b.status).toBe(200);
    expect(b.json.imported).toBe(1);

    const rowsA = store.queryNodes('resource/money', { orgId: 'org-a' }, 'enterprise');
    const rowsB = store.queryNodes('resource/money', { orgId: 'org-b' }, 'enterprise');
    expect(rowsA).toHaveLength(1);
    expect(rowsB).toHaveLength(1);
    expect(rowsA[0].props.orgId).toBe('org-a');
    expect(rowsB[0].props.orgId).toBe('org-b');
    // 既有 CSV 字段/语义保持
    expect(rowsA[0].props.amount).toBe(100000);
    expect(rowsA[0].props.category).toBe('revenue');
    expect(rowsA[0].props.total_revenue).toBe(100000);
    expect(rowsA[0].props.source).toBe('csv-import');
    expect(typeof rowsA[0].props.date).toBe('string');
    expect(rowsA[0].props.description).toBe('RAW_SECRET_SHOULD_NOT_LEAK_A1');

    // 带租户 scope 读：各自只读自己
    const scopedA = withOrgScope(store, 'org-a').queryNodes('Financial', { teamId: 'org-a' }, 'enterprise');
    const scopedB = withOrgScope(store, 'org-b').queryNodes('Financial', { teamId: 'org-b' }, 'enterprise');
    expect(scopedA).toHaveLength(1);
    expect(scopedB).toHaveLength(1);
    expect(scopedA[0].props.orgId).toBe('org-a');
    expect(scopedB[0].props.orgId).toBe('org-b');

    // 历史无 orgId 节点：不猜归属、带 scope 不可见
    const legacy = store.createNode('resource/money', {
      date: '2025-01-01', amount: 999, category: 'revenue', total_revenue: 999, source: 'csv-import',
    }, 'enterprise');
    expect(legacy).toBeTruthy();
    const afterLegacyA = withOrgScope(store, 'org-a').queryNodes('Financial', { teamId: 'org-a' }, 'enterprise');
    expect(afterLegacyA.some((n) => n.id === legacy)).toBe(false);
    expect(afterLegacyA.every((n) => n.props.orgId === 'org-a')).toBe(true);

    // 重复导入：仍只写认证租户，不影响另一租户
    const repeatA = await importCsv(ctx, 'org-a', CSV_A_JAN);
    expect(repeatA.status).toBe(200);
    expect(repeatA.json.imported).toBe(1);
    const rowsA2 = store.queryNodes('resource/money', { orgId: 'org-a' }, 'enterprise');
    const rowsB2 = store.queryNodes('resource/money', { orgId: 'org-b' }, 'enterprise');
    expect(rowsA2).toHaveLength(2);
    expect(rowsB2).toHaveLength(1);
    expect(rowsB2[0].props.orgId).toBe('org-b');
  });

  it('body/query 自报 org 冲突被拒且无副作用；同 org 声明可接受；未知字段/缺 content/非法 CSV 语义保持', async () => {
    const { db, store } = createDb();
    const ctx = await startApp(db, store);

    const noToken = await http(ctx, 'POST', '/api/import/csv', undefined, { content: CSV_A_JAN });
    expect(noToken.status).toBe(401);

    const conflictBody = await http(ctx, 'POST', '/api/import/csv', tokenFor('org-a'), {
      content: CSV_A_JAN, orgId: 'org-b',
    });
    expect(conflictBody.status).toBe(403);
    expect(conflictBody.json.code).toBe('CROSS_ORG_DENIED');
    expect(store.queryNodes('resource/money', {}, 'enterprise')).toHaveLength(0);

    const conflictQuery = await http(ctx, 'POST', '/api/import/csv?orgId=org-b', tokenFor('org-a'), {
      content: CSV_A_JAN,
    });
    expect(conflictQuery.status).toBe(403);
    expect(store.queryNodes('resource/money', {}, 'enterprise')).toHaveLength(0);

    const sameOrg = await http(ctx, 'POST', '/api/import/csv', tokenFor('org-a'), {
      content: CSV_A_JAN, orgId: 'org-a',
    });
    expect(sameOrg.status).toBe(200);
    expect(sameOrg.json.imported).toBe(1);
    const rows = store.queryNodes('resource/money', {}, 'enterprise');
    expect(rows).toHaveLength(1);
    expect(rows[0].props.orgId).toBe('org-a');

    const unknownField = await http(ctx, 'POST', '/api/import/csv', tokenFor('org-a'), {
      content: CSV_A_JAN, foo: 'bar',
    });
    expect(unknownField.status).toBe(400);
    expect(unknownField.json.code).toBe('VALIDATION_ERROR');

    const missingContent = await http(ctx, 'POST', '/api/import/csv', tokenFor('org-a'), {});
    expect(missingContent.status).toBe(400);
    expect(missingContent.json.code).toBe('VALIDATION_ERROR');

    const badOrgShape = await http(ctx, 'POST', '/api/import/csv', tokenFor('org-a'), {
      content: CSV_A_JAN, orgId: 'x',
    });
    expect(badOrgShape.status).toBe(400);
    expect(badOrgShape.json.code).toBe('INVALID_ORG_ID');

    // 既有空/非法 CSV 的降级语义保持（路由仍 200 + degraded）
    const emptyWhitespace = await importCsv(ctx, 'org-a', '   ');
    expect(emptyWhitespace.status).toBe(200);
    expect(emptyWhitespace.json.imported).toBe(0);
    expect(emptyWhitespace.json.degraded).toBe(true);
    const badCsv = await importCsv(ctx, 'org-a', 'date,foo\n2026-01-01,1');
    expect(badCsv.status).toBe(200);
    expect(badCsv.json.imported).toBe(0);
    expect(badCsv.json.degraded).toBe(true);
    expect(Array.isArray(badCsv.json.warnings)).toBe(true);
  });
});

describe('A2 revenue-health 真实租户内计算与 metric_readings 持久化', () => {
  it('真实 SqliteGraphStore + loader/registry：两期 CSV 产出 degraded=0 指标，R4 字段齐全；旧 check 兼容', async () => {
    const { db, store } = createDb();
    metricReadingsMigration.up(db);
    const connector = new CsvImportConnector(
      { createNode: (type, props, graph) => store.createNode(type, props, graph) },
      'enterprise',
      'org-calc',
    );
    expect(connector.importData(CSV_A_JAN).imported).toBe(1);
    expect(connector.importData(CSV_A_FEB).imported).toBe(1);

    // 另一租户数据：不得被 org-calc 看到
    const connectorOther = new CsvImportConnector(
      { createNode: (type, props, graph) => store.createNode(type, props, graph) },
      'enterprise',
      'org-other',
    );
    expect(connectorOther.importData('date,amount,category\n2026-01-15,7,revenue\n2026-02-15,9,revenue\n').imported).toBe(2);

    const loaded = await registerLoadedSentinels();
    expect(loaded.errors).toEqual([]);
    const sentinel = getSentinelRegistry().get('sentinel-revenue-health');
    expect(sentinel).toBeTruthy();

    const sink = createMetricSink(db);
    const result = await sentinel!.check({ db: store, teamId: 'org-calc', metricSink: sink, now: new Date() });
    expect(result.ok).toBe(true);
    expect(result.degraded).not.toBe(true);
    expect((result.metrics ?? []).map((m) => m.metricId)).toEqual(
      expect.arrayContaining(['REVENUE-HEALTH-GROWTH', 'REVENUE-HEALTH-TOTAL-REVENUE']),
    );

    const rows = db.prepare(
      `SELECT org_id, metric_id, value, unit, source_type, source_id, evidence_ref, degraded,
              run_id, input_digest, def_version, observed_at
       FROM metric_readings WHERE org_id = ? ORDER BY metric_id`,
    ).all('org-calc') as Array<{
      org_id: string; metric_id: string; value: number; unit: string | null; source_type: string;
      source_id: string | null; evidence_ref: string | null; degraded: number;
      run_id: string | null; input_digest: string | null; def_version: string | null; observed_at: string;
    }>;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((r) => r.org_id === 'org-calc')).toBe(true);
    expect(rows.some((r) => r.degraded === 0)).toBe(true);
    for (const row of rows) {
      expect(row.source_type).toBe('compute');
      expect(row.source_id).toBe('sentinel-revenue-health');
      expect(row.evidence_ref).toBeTruthy();
      expect(row.run_id).toBeTruthy();
      expect(row.input_digest).toBeTruthy();
      expect(row.def_version).toBe('revenue-health@2.0.0');
      expect(row.observed_at).toBeTruthy();
    }
    const growth = rows.find((r) => r.metric_id === 'REVENUE-HEALTH-GROWTH');
    expect(growth?.value).toBeCloseTo(0.5, 6);
    expect(rows.find((r) => r.metric_id === 'REVENUE-HEALTH-TOTAL-REVENUE')?.value).toBe(150000);
    // 没有为另一租户写出任何行
    const otherRows = db.prepare('SELECT COUNT(*) AS n FROM metric_readings WHERE org_id = ?').get('org-other') as { n: number };
    expect(otherRows.n).toBe(0);

    // 旧 check 仍返回 SentinelFinding[]（经 scoped store 读取自身 CSV 数据）
    const legacyFindings = await revenueHealthSentinel.check(
      withOrgScope(store, 'org-calc'),
      'org-calc',
    );
    expect(Array.isArray(legacyFindings)).toBe(true);

    // 再跑另一租户：只落另一租户、数值来自自己的数据
    const otherResult = await sentinel!.check({ db: store, teamId: 'org-other', metricSink: sink, now: new Date() });
    expect(otherResult.ok).toBe(true);
    const otherMetricRows = db.prepare(
      'SELECT org_id, metric_id, value, degraded FROM metric_readings WHERE org_id = ? ORDER BY metric_id',
    ).all('org-other') as Array<{ org_id: string; metric_id: string; value: number; degraded: number }>;
    expect(otherMetricRows.length).toBeGreaterThanOrEqual(2);
    expect(otherMetricRows.every((r) => r.org_id === 'org-other')).toBe(true);
    expect(otherMetricRows.every((r) => r.degraded === 0)).toBe(true);
    expect(otherMetricRows.find((r) => r.metric_id === 'REVENUE-HEALTH-TOTAL-REVENUE')?.value).toBe(9);
    expect(otherMetricRows.find((r) => r.metric_id === 'REVENUE-HEALTH-GROWTH')?.value).toBeCloseTo(0.2857, 4);
  });

  it('空数据/单期/仅有成本字段：显式 degraded，不写假 0 指标', async () => {
    const { db, store } = createDb();
    await registerLoadedSentinels();
    const sentinel = getSentinelRegistry().get('sentinel-revenue-health')!;
    const sink = createMetricSink(db);

    // 空数据
    const empty = await sentinel.check({ db: store, teamId: 'org-empty', metricSink: sink, now: new Date() });
    expect(empty.degraded).toBe(true);
    expect(empty.metrics ?? []).toHaveLength(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings WHERE org_id = ?').get('org-empty') as { n: number }).n).toBe(0);

    // 单期
    const single = new CsvImportConnector(
      { createNode: (type, props, graph) => store.createNode(type, props, graph) },
      'enterprise',
      'org-single',
    );
    single.importData('date,amount,category\n2026-01-15,1234,revenue\n');
    const one = await sentinel.check({ db: store, teamId: 'org-single', metricSink: sink, now: new Date() });
    expect(one.degraded).toBe(true);
    expect(one.metrics ?? []).toHaveLength(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings WHERE org_id = ?').get('org-single') as { n: number }).n).toBe(0);

    // 仅有成本字段（缺收入）
    const costOnly = new CsvImportConnector(
      { createNode: (type, props, graph) => store.createNode(type, props, graph) },
      'enterprise',
      'org-cost',
    );
    costOnly.importData('date,amount,category\n2026-01-15,300,cogs\n2026-02-15,400,cogs\n');
    const noRevenue = await sentinel.check({ db: store, teamId: 'org-cost', metricSink: sink, now: new Date() });
    expect(noRevenue.degraded).toBe(true);
    expect(noRevenue.metrics ?? []).toHaveLength(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings WHERE org_id = ?').get('org-cost') as { n: number }).n).toBe(0);
  });

  it('既有 financialType=revenue + amount 形态仍可计算（旧数据兼容，需带期间）', async () => {
    const { db, store } = createDb();
    await registerLoadedSentinels();
    store.createNode('Financial', { orgId: 'org-legacy', financialType: 'revenue', amount: 1000, period: '2026-01' });
    store.createNode('Financial', { orgId: 'org-legacy', financialType: 'revenue', amount: 2000, period: '2026-02' });
    const sentinel = getSentinelRegistry().get('sentinel-revenue-health')!;
    const result = await sentinel.check({
      db: store, teamId: 'org-legacy', metricSink: createMetricSink(db), now: new Date(),
    });
    expect(result.ok).toBe(true);
    expect(result.degraded).not.toBe(true);
    expect((result.metrics ?? []).some((m) => m.metricId === 'REVENUE-HEALTH-TOTAL-REVENUE' && m.value === 2000)).toBe(true);
    expect((result.metrics ?? []).some((m) => m.metricId === 'REVENUE-HEALTH-GROWTH' && m.value === 1)).toBe(true);
  });

  it('旧数据缺 period/date → 显式 degraded，不产出指标（v2 不猜期间）', async () => {
    const { db, store } = createDb();
    await registerLoadedSentinels();
    store.createNode('Financial', { orgId: 'org-noperiod', financialType: 'revenue', amount: 1000 });
    store.createNode('Financial', { orgId: 'org-noperiod', financialType: 'revenue', amount: 2000 });
    const sentinel = getSentinelRegistry().get('sentinel-revenue-health')!;
    const result = await sentinel.check({
      db: store, teamId: 'org-noperiod', metricSink: createMetricSink(db), now: new Date(),
    });
    expect(result.degraded).toBe(true);
    expect(result.metrics ?? []).toHaveLength(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings WHERE org_id = ?').get('org-noperiod') as { n: number }).n).toBe(0);
  });
});

describe('A3 授权只读接口（真实路由 + 认证 org 过滤 + 兼容扩展字段）', () => {
  it('org A/B 只看到自己的 rows；包含来源/定义字段且旧字段保留；跨 org 403；原始 CSV 不泄漏', async () => {
    const { db, store } = createDb();
    const ctx = await startApp(db, store);
    expect((await importCsv(ctx, 'org-a', CSV_A_JAN)).json.imported).toBe(1);
    expect((await importCsv(ctx, 'org-a', CSV_A_FEB)).json.imported).toBe(1);
    expect((await importCsv(ctx, 'org-b', CSV_B_JAN)).json.imported).toBe(1);
    expect((await importCsv(ctx, 'org-b', CSV_B_FEB)).json.imported).toBe(1);

    const runA = await triggerHealth(ctx, 'org-a');
    expect(runA.status).toBe(200);
    expect(runA.json.ok).toBe(true);
    const runB = await triggerHealth(ctx, 'org-b');
    expect(runB.status).toBe(200);
    expect(runB.json.ok).toBe(true);

    const readA = await readings(ctx, 'org-a', '?days=1');
    expect(readA.status).toBe(200);
    expect(readA.json.ok).toBe(true);
    expect(readA.json.count).toBe(2);
    const rowsA = readA.json.rows as Array<Record<string, unknown>>;
    expect(rowsA.length).toBe(2);
    for (const row of rowsA) {
      expect(row.org_id).toBe('org-a');
      // 旧字段保留
      for (const field of ['org_id', 'metric_id', 'entity_id', 'observed_at', 'value', 'unit', 'source_type', 'is_estimated', 'confidence', 'degraded']) {
        expect(row).toHaveProperty(field);
      }
      // 新增来源/定义字段
      expect(row.source_id).toBe('sentinel-revenue-health');
      expect(typeof row.evidence_ref).toBe('string');
      expect(typeof row.run_id).toBe('string');
      expect(typeof row.input_digest).toBe('string');
      expect(row.def_version).toBe('revenue-health@2.0.0');
      expect(row.degraded).toBe(0);
    }
    expect(rowsA.find((r) => r.metric_id === 'REVENUE-HEALTH-GROWTH')?.value).toBeCloseTo(0.5, 6);
    // 不泄漏原始 CSV / description / Secret
    expect(readA.text).not.toContain('RAW_SECRET_SHOULD_NOT_LEAK');
    expect(readA.text).not.toContain('description');
    expect(readA.text).not.toContain('100000');
    expect(readA.text).not.toContain(process.env.JWT_SECRET ?? '');

    const readB = await readings(ctx, 'org-b', '?days=1');
    expect(readB.json.ok).toBe(true);
    const rowsB = readB.json.rows as Array<Record<string, unknown>>;
    expect(rowsB.length).toBe(2);
    expect(rowsB.every((r) => r.org_id === 'org-b')).toBe(true);
    expect(rowsB.find((r) => r.metric_id === 'REVENUE-HEALTH-GROWTH')?.value).toBeCloseTo(0.25, 6);

    // 跨 org 声明拒绝
    const cross = await http(ctx, 'GET', '/api/sentinel/metrics/readings?orgId=org-b&days=1', tokenFor('org-a'));
    expect(cross.status).toBe(403);
    expect(cross.json.code).toBe('CROSS_ORG_DENIED');
    expect(cross.text).not.toContain('REVENUE-HEALTH');

    const badShape = await readings(ctx, 'org-a', '?orgId=bad%20value!');
    expect(badShape.status).toBe(400);
    expect(badShape.json.code).toBe('INVALID_ORG_ID');

    // 空结果：合法业务态，不冒充健康结论
    const emptyOrg = await readings(ctx, 'org-empty', '?days=1');
    expect(emptyOrg.status).toBe(200);
    expect(emptyOrg.json.ok).toBe(true);
    expect(emptyOrg.json.count).toBe(0);
    expect(emptyOrg.json.rows).toEqual([]);
    expect(emptyOrg.json).not.toHaveProperty('healthy');
    expect(emptyOrg.json).not.toHaveProperty('status');
  });

  it('表缺失/查询失败显式语义（不静默空数组）', async () => {
    const missingDb = new Database(':memory:');
    const otherStore = new SqliteGraphStore(new Database(':memory:'));
    const ctxMissing = await startApp(missingDb, otherStore);
    const missing = await readings(ctxMissing, 'org-a', '?days=1');
    expect(missing.status).toBe(200);
    expect(missing.json.ok).toBe(false);
    expect(missing.json.degraded).toBe(true);
    expect(String((missing.json.errors as string[])[0])).toContain('TABLE_MISSING');

    const failingDb = new Database(':memory:');
    const ctxFailing = await startApp(failingDb, new SqliteGraphStore(failingDb));
    failingDb.close();
    const failed = await readings(ctxFailing, 'org-a', '?days=1');
    expect(failed.status).toBe(200);
    expect(failed.json.ok).toBe(false);
    expect(failed.json.degraded).toBe(true);
    expect(String((failed.json.errors as string[])[0])).toContain('QUERY_FAILED');
  });

  it('重启持久化：关闭并重新打开 SQLite 后仍可读回，字段完整', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synova-v5-2-'));
    const dbPath = join(dir, 'synova.db');
    try {
      const db1 = new Database(dbPath);
      db1.pragma('foreign_keys = ON');
      metricReadingsMigration.up(db1);
      const store1 = new SqliteGraphStore(db1);
      const ctx1 = await startApp(db1, store1);
      expect((await importCsv(ctx1, 'org-restart', CSV_A_JAN)).json.imported).toBe(1);
      expect((await importCsv(ctx1, 'org-restart', CSV_A_FEB)).json.imported).toBe(1);
      const run = await triggerHealth(ctx1, 'org-restart');
      expect(run.json.ok).toBe(true);
      await new Promise<void>((resolve) => ctx1.server.close(() => resolve()));
      if (db1.open) db1.close();
      const idx = contexts.indexOf(ctx1);
      if (idx >= 0) contexts.splice(idx, 1);

      const db2 = new Database(dbPath);
      db2.pragma('foreign_keys = ON');
      const store2 = new SqliteGraphStore(db2);
      const ctx2 = await startApp(db2, store2);
      const read = await readings(ctx2, 'org-restart', '?days=1');
      expect(read.status).toBe(200);
      expect(read.json.ok).toBe(true);
      expect(read.json.count).toBe(2);
      const rows = read.json.rows as Array<Record<string, unknown>>;
      expect(rows.every((r) => r.org_id === 'org-restart')).toBe(true);
      expect(rows.every((r) => r.degraded === 0 && typeof r.run_id === 'string' && typeof r.input_digest === 'string')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A4 租户内计算触发入口（JWT + 身份租户 + 真实运行落库）', () => {
  it('无 token/无效 token 401；跨 org 声明 403 且无副作用；未知字段/查询参数 400', async () => {
    const { db, store } = createDb();
    const ctx = await startApp(db, store);
    expect((await importCsv(ctx, 'org-a', CSV_A_JAN)).json.imported).toBe(1);
    expect((await importCsv(ctx, 'org-a', CSV_A_FEB)).json.imported).toBe(1);

    const noToken = await http(ctx, 'POST', '/api/sentinel/revenue-health/run', undefined, {});
    expect(noToken.status).toBe(401);

    const badToken = await http(ctx, 'POST', '/api/sentinel/revenue-health/run', 'not.a.validtoken', {});
    expect(badToken.status).toBe(401);

    const conflict = await http(ctx, 'POST', '/api/sentinel/revenue-health/run', tokenFor('org-a'), { orgId: 'org-b' });
    expect(conflict.status).toBe(403);
    expect(conflict.json.code).toBe('CROSS_ORG_DENIED');
    const conflictQuery = await http(ctx, 'POST', '/api/sentinel/revenue-health/run?orgId=org-b', tokenFor('org-a'), {});
    expect(conflictQuery.status).toBe(403);

    const unknownField = await http(ctx, 'POST', '/api/sentinel/revenue-health/run', tokenFor('org-a'), { tenant: 'org-b' });
    expect(unknownField.status).toBe(400);
    expect(unknownField.json.code).toBe('VALIDATION_ERROR');

    const unknownQuery = await http(ctx, 'POST', '/api/sentinel/revenue-health/run?foo=bar', tokenFor('org-a'), {});
    expect(unknownQuery.status).toBe(400);
    expect(unknownQuery.json.code).toBe('VALIDATION_ERROR');

    const badBodyOrg = await http(ctx, 'POST', '/api/sentinel/revenue-health/run', tokenFor('org-a'), { orgId: 123 });
    expect(badBodyOrg.status).toBe(400);
    expect(badBodyOrg.json.code).toBe('INVALID_ORG_ID');

    // 以上拒绝均不得写入任何 metric（含跨租户）
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings').get() as { n: number }).n).toBe(0);
  });

  it('空数据/单期显式 degraded；两期后真实注册 revenue-health 运行并落库，不依赖内存 runner；跨租户无副作用', async () => {
    const { db, store } = createDb();
    const ctx = await startApp(db, store);
    expect(getGlobalSentinelRunner()).toBeNull();

    // 空数据
    const empty = await triggerHealth(ctx, 'org-a');
    expect(empty.status).toBe(200);
    expect(empty.json.ok).toBe(false);
    expect(empty.json.degraded).toBe(true);
    expect(empty.json.code).toBe('NO_REVENUE_DATA');
    expect(empty.json.metricsWritten).toBe(0);
    expect(empty.json.metrics).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings').get() as { n: number }).n).toBe(0);

    // 一期数据
    expect((await importCsv(ctx, 'org-a', CSV_A_JAN)).json.imported).toBe(1);
    const single = await triggerHealth(ctx, 'org-a');
    expect(single.status).toBe(200);
    expect(single.json.ok).toBe(false);
    expect(single.json.degraded).toBe(true);
    expect(single.json.code).toBe('INSUFFICIENT_REVENUE_PERIODS');
    expect(single.json.metricsWritten).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings').get() as { n: number }).n).toBe(0);

    // 二期数据（token 属于 org-a，body 无租户字段）
    expect((await importCsv(ctx, 'org-a', CSV_A_FEB)).json.imported).toBe(1);
    const run = await http(ctx, 'POST', '/api/sentinel/revenue-health/run', tokenFor('org-a'), {});
    expect(run.status).toBe(200);
    expect(run.json.ok).toBe(true);
    expect(run.json.degraded).toBe(false);
    expect(run.json.orgId).toBe('org-a');
    expect(run.json.sentinelId).toBe('sentinel-revenue-health');
    expect(run.json.executed).toBe(true);
    expect(run.json.metricsWritten).toBe(2);
    expect(Array.isArray(run.json.metrics)).toBe(true);
    expect(run.text).not.toContain('RAW_SECRET_SHOULD_NOT_LEAK');
    expect(run.text).not.toContain(process.env.JWT_SECRET ?? '');
    expect(getGlobalSentinelRunner()).toBeNull();

    const rows = db.prepare(
      'SELECT org_id, metric_id, value, degraded, source_id, evidence_ref, run_id, input_digest, def_version FROM metric_readings ORDER BY metric_id',
    ).all() as Array<{
      org_id: string; metric_id: string; value: number; degraded: number; source_id: string | null;
      evidence_ref: string | null; run_id: string | null; input_digest: string | null; def_version: string | null;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.org_id === 'org-a')).toBe(true);
    expect(rows.every((r) => r.degraded === 0)).toBe(true);
    expect(rows.every((r) => r.source_id === 'sentinel-revenue-health' && r.evidence_ref && r.run_id && r.input_digest && r.def_version === 'revenue-health@2.0.0')).toBe(true);

    // 另一租户未被触发/写入
    expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings WHERE org_id = ?').get('org-b') as { n: number }).n).toBe(0);
    const readB = await readings(ctx, 'org-b', '?days=1');
    expect(readB.json.count).toBe(0);
  });

  it('registry 不可用时显式 503 degraded（不静默假成功）；恢复后重新走真实 loader 可用', async () => {
    const { db, store } = createDb();
    const ctx = await startApp(db, store);
    expect((await importCsv(ctx, 'org-a', CSV_A_JAN)).json.imported).toBe(1);
    expect((await importCsv(ctx, 'org-a', CSV_A_FEB)).json.imported).toBe(1);

    const emptyFixtureRoot = mkdtempSync(join(tmpdir(), 'synova-v5-2-no-sentinels-'));
    mkdirSync(join(emptyFixtureRoot, 'sentinels'), { recursive: true });
    const originalFixtureDir = process.env.SENTINELS_FIXTURE_DIR;
    destroySentinelRegistry();
    clearSentinelCache();
    process.env.SENTINELS_FIXTURE_DIR = join(emptyFixtureRoot, 'sentinels');
    try {
      const unavailable = await triggerHealth(ctx, 'org-a');
      expect(unavailable.status).toBe(503);
      expect(unavailable.json.ok).toBe(false);
      expect(unavailable.json.degraded).toBe(true);
      expect(unavailable.json.code).toBe('SENTINEL_REGISTRY_UNAVAILABLE');
      expect((db.prepare('SELECT COUNT(*) AS n FROM metric_readings').get() as { n: number }).n).toBe(0);
    } finally {
      if (originalFixtureDir === undefined) delete process.env.SENTINELS_FIXTURE_DIR;
      else process.env.SENTINELS_FIXTURE_DIR = originalFixtureDir;
      rmSync(emptyFixtureRoot, { recursive: true, force: true });
      destroySentinelRegistry();
      clearSentinelCache();
      await registerLoadedSentinels();
    }
    const recovered = await triggerHealth(ctx, 'org-a');
    expect(recovered.status).toBe(200);
    expect(recovered.json.ok).toBe(true);
    expect(recovered.json.metricsWritten).toBe(2);
  });
});
