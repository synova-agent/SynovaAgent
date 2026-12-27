import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.JWT_SECRET = 'goal-experience-secret-0123456789';
process.env.DEV_MODE = 'false';

import { jwtAuthMiddleware, signJwtToken } from '../../src/middleware/auth';
import { rbacMiddleware } from '../../src/middleware/rbac';
import workspaceDataRoutes from '../../src/routes/workspace-data';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';
import { createDecisionCapturePort, createDecisionLedgerReaderPort } from '../../src/deploy/bootstrap';
import { createGoalNavigationPort, type GoalNavigationStore } from '../../src/deploy/goal-navigation-port';
import { setGoalNavigationPort } from '../../src/agent/goal-navigation-service';
import type { MutableClock } from '../../src/services/clock';

const ORG = 'org-slice1';
const OTHER_ORG = 'org-slice2';
const METRIC = 'hiring.headcount_ontime';
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
let nowMs = T0;
const clock: MutableClock = {
  now: () => nowMs,
  nowIso: () => new Date(nowMs).toISOString(),
  set: value => { nowMs = typeof value === 'number' ? value : Date.parse(value); },
  advance: ms => { nowMs += ms; },
};

interface HttpResult { status: number; body: Record<string, unknown> }
async function call(method: string, path: string, opts: { token?: string; body?: unknown; root?: string } = {}): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${opts.root ?? base}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const raw = await response.text();
  const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
  return { status: response.status, body };
}
function pick(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  return (value as Record<string, unknown>)[key];
}
function data(result: HttpResult): Record<string, unknown> {
  const value = pick(result.body, 'data');
  expect(value && typeof value === 'object').toBe(true);
  return value as Record<string, unknown>;
}
function str(value: unknown, key: string): string {
  const field = pick(value, key);
  return typeof field === 'string' ? field : '';
}
function list(value: unknown, key: string): Array<Record<string, unknown>> {
  const field = pick(value, key);
  expect(Array.isArray(field)).toBe(true);
  return field as Array<Record<string, unknown>>;
}
function count(sql: string): number {
  const row = db.prepare(sql).get() as { n: number };
  return row.n;
}
function token(orgId: string, userId: string): string {
  const value = signJwtToken({ sub: userId, role: 'ga', orgId });
  if (!value) throw new Error('测试 JWT 签发失败');
  return value;
}

let tmpDir = '';
let db: Database.Database;
let store: SqliteGraphStore;
let server: Server | undefined;
let depthServer: Server | undefined;
let base = '';
let depthBase = '';
let tokA = '';
let tokB = '';
let decisionCapture: ReturnType<typeof createDecisionCapturePort>;
let ledgerReader: ReturnType<typeof createDecisionLedgerReaderPort>;

function wire(customStore?: GoalNavigationStore, capture = decisionCapture): void {
  setGoalNavigationPort(createGoalNavigationPort({
    store: customStore ?? store,
    db,
    clock,
    decisionCapture: capture,
    ledgerReader,
  }));
}
function reset(): void {
  clock.set(T0);
  decisionCapture = createDecisionCapturePort(store, 'growth');
  ledgerReader = createDecisionLedgerReaderPort(store, 'growth');
  wire();
}
async function createGoal(title: string, metricId: string | null = METRIC, tok = tokA): Promise<string> {
  const created = await call('POST', '/api/workspace/proposals', {
    token: tok,
    body: { title, department: 'dept-hr', keyRisks: ['到岗不足'], confidence: 0.9 },
  });
  expect(created.status).toBe(201);
  const proposalId = str(data(created), 'proposalId');
  const selected = await call('POST', `/api/workspace/proposals/${proposalId}/select`, {
    token: tok,
    body: { pathIndex: 1, targetValue: 50, unit: '人', metricName: '到岗人数', metricId },
  });
  expect(selected.status).toBe(200);
  const goalId = str(data(selected), 'goalId');
  expect(goalId).not.toBe('');
  return goalId;
}
function reading(period: string, value: number | null, observedAt: string) {
  return { metricId: METRIC, period, value, unit: '人', observedAt, evidenceRef: `招聘台账 ${period}` };
}
function decision(reviewAt: string, target = 20, period = '2026-12', basis: number | null = 8, kind = 'adjust_action') {
  return {
    decisionKind: kind,
    actions: [{ text: '加投两个招聘渠道', owner: '王五', dueAt: null }],
    expected: { metricId: METRIC, period, comparator: 'gte', target, tolerance: 0 },
    ...(basis === null ? {} : { basis: { metricId: METRIC, period: '2026-09', value: basis } }),
    reviewAt,
    reason: '到岗人数低于目标，需要人工加投',
  };
}
async function createDecision(goalId: string, reviewAt = '2026-12-31T00:00:00.000Z', target = 20, period = '2026-12', basis: number | null = 8, tok = tokA, kind = 'adjust_action'): Promise<string> {
  const result = await call('POST', `/api/workspace/goals/${goalId}/decisions`, {
    token: tok, body: decision(reviewAt, target, period, basis, kind),
  });
  expect(result.status).toBe(201);
  return str(data(result), 'rowId');
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'goal-experience-'));
  db = new Database(join(tmpDir, 'slice.db'));
  store = new SqliteGraphStore(db);
  const app = express();
  app.use(express.json());
  app.use(jwtAuthMiddleware);
  app.use(rbacMiddleware);
  app.locals.graphStore = store;
  app.use(workspaceDataRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const depth = express();
  depth.use(express.json());
  depth.use(rbacMiddleware);
  depth.use(workspaceDataRoutes);
  depthServer = depth.listen(0);
  depthBase = `http://127.0.0.1:${(depthServer.address() as AddressInfo).port}`;
  tokA = token(ORG, 'u-slice-a');
  tokB = token(OTHER_ORG, 'u-slice-b');
}, 60_000);

afterAll(() => {
  server?.close();
  depthServer?.close();
  db.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('#1537 B13 端口未注册', () => {
  it('四个端点全部 503 NAVIGATION_PORT_NOT_WIRED', async () => {
    const results = await Promise.all([
      call('GET', '/api/workspace/goals/no-goal/experience', { token: tokA }),
      call('POST', '/api/workspace/goals/no-goal/decisions', { token: tokA, body: {} }),
      call('POST', '/api/workspace/goals/no-goal/readings', { token: tokA, body: {} }),
      call('POST', '/api/workspace/goals/no-goal/decisions/no-row/verification', { token: tokA, body: {} }),
    ]);
    for (const result of results) expect(result).toMatchObject({ status: 503, body: { ok: false, code: 'NAVIGATION_PORT_NOT_WIRED' } });
  });
});

describe('#1537 §7-A 两轮真实 HTTP 闭环', () => {
  let goalId = '';
  let d1 = '';
  let d2 = '';

  it('A1 创建带 metricId 的目标，E1 不采用 props.currentValue', async () => {
    reset();
    goalId = await createGoal('首片到岗目标');
    const result = await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA });
    expect(result.status).toBe(200);
    const model = data(result);
    expect(list(pick(model, 'goal'), 'metrics')[0]).toMatchObject({ metricId: METRIC, targetValue: 50, unit: '人' });
    expect(list(pick(model, 'evidence'), 'readings')).toEqual([]);
    expect(pick(pick(model, 'evidence'), 'latestByMetric')).toEqual({});
    expect(list(model, 'missingLinks').map(String)).toEqual(expect.arrayContaining([
      `reading:${METRIC}@any`, 'sentinel_binding_not_wired', 'goal_decomposition_not_wired',
    ]));
  });

  it('A2 登记基线读数 8，latestByMetric 来自④a', async () => {
    const result = await call('POST', `/api/workspace/goals/${goalId}/readings`, {
      token: tokA, body: reading('2026-09', 8, '2026-09-30T10:00:00.000Z'),
    });
    expect(result.status).toBe(201);
    expect(data(result)).toMatchObject({ written: true, duplicate: false });
    const model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    expect(pick(pick(pick(model, 'evidence'), 'latestByMetric'), METRIC)).toMatchObject({ period: '2026-09', value: 8 });
    expect(list(model, 'missingLinks').map(String)).not.toContain(`reading:${METRIC}@any`);
  });

  it('A3 D1 待回看，预期期间读数缺链可见', async () => {
    d1 = await createDecision(goalId);
    const model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    expect(list(model, 'decisions')[0]).toMatchObject({ rowId: d1, status: 'pending_review' });
    expect(list(model, 'missingLinks').map(String)).toContain(`reading:${METRIC}@2026-12`);
  });

  it('A4 未到 reviewAt 回验为 409，④c 零新增', async () => {
    const before = count("SELECT COUNT(*) AS n FROM graph_triples WHERE predicate = 'OUTCOME_VERIFIED'");
    const result = await call('POST', `/api/workspace/goals/${goalId}/decisions/${d1}/verification`, {
      token: tokA, body: { alternativeExplanations: ['尚未到期'] },
    });
    expect(result).toMatchObject({ status: 409, body: { ok: false, code: 'WINDOW_NOT_REACHED' } });
    expect(count("SELECT COUNT(*) AS n FROM graph_triples WHERE predicate = 'OUTCOME_VERIFIED'")).toBe(before);
  });

  it('A5 推进 31 天并登记 18，D1 overdue，期间缺链消失', async () => {
    clock.advance(31 * DAY);
    const result = await call('POST', `/api/workspace/goals/${goalId}/readings`, {
      token: tokA, body: reading('2026-12', 18, '2026-12-31T10:00:00.000Z'),
    });
    expect(result.status).toBe(201);
    const model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    expect(list(model, 'decisions')[0].status).toBe('overdue');
    expect(list(model, 'missingLinks').map(String)).not.toContain(`reading:${METRIC}@2026-12`);
  });

  it('A6 D1 deviation，delta=-2，非因果与缺口契约可见', async () => {
    const result = await call('POST', `/api/workspace/goals/${goalId}/decisions/${d1}/verification`, {
      token: tokA, body: { alternativeExplanations: ['本期跨春节，招聘周期拉长'] },
    });
    expect(result.status).toBe(201);
    const verification = pick(data(result), 'verification');
    expect(verification).toMatchObject({
      decisionRowId: d1, verdict: 'deviation', attribution: 'not_established', gaps: [],
      comparison: { delta: -2, deltaPct: -10 }, observed: { value: 18 },
    });
  });

  it('A7 D2 追加且 D1 与既有读数不被改写', async () => {
    const before = count('SELECT COUNT(*) AS n FROM metric_observations');
    d2 = await createDecision(goalId, '2027-03-31T00:00:00.000Z', 30, '2027-03', 18, tokA, 'adjust_target');
    expect(d2).not.toBe(d1);
    expect(count('SELECT COUNT(*) AS n FROM metric_observations')).toBe(before);
    const model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    expect(list(model, 'decisions').some(row => row.rowId === d1 && str(row, 'status') === 'verified')).toBe(true);
  });

  it('A8 D1 仅进入 negative 召回', async () => {
    const model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    const recall = pick(model, 'recall');
    expect(list(recall, 'negative').some(row => row.decisionRowId === d1)).toBe(true);
    expect(list(recall, 'positive')).toEqual([]);
    expect(list(recall, 'counterExamples')).toEqual([]);
  });

  it('A9 第二轮读数 30 与回验 hit 追加成功', async () => {
    clock.advance(100 * DAY);
    expect((await call('POST', `/api/workspace/goals/${goalId}/readings`, {
      token: tokA, body: reading('2027-03', 30, '2027-03-31T10:00:00.000Z'),
    })).status).toBe(201);
    const result = await call('POST', `/api/workspace/goals/${goalId}/decisions/${d2}/verification`, {
      token: tokA, body: { alternativeExplanations: ['渠道结构同时发生变化'] },
    });
    expect(result.status).toBe(201);
    expect(pick(data(result), 'verification')).toMatchObject({ decisionRowId: d2, verdict: 'hit' });
  });

  it('A10 两轮召回同时可见，D2 verified', async () => {
    const model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    const recall = pick(model, 'recall');
    expect(list(recall, 'positive').some(row => row.decisionRowId === d2)).toBe(true);
    expect(list(recall, 'negative').some(row => row.decisionRowId === d1)).toBe(true);
    expect(list(model, 'decisions').find(row => row.rowId === d2)?.status).toBe('verified');
  });
});

describe('#1537 §7-B 失败与边界', () => {
  beforeEach(reset);

  it('B1 无读数直接回验为 unknown+no_reading，④a 不新增且不补零', async () => {
    const goalId = await createGoal('B1');
    const rowId = await createDecision(goalId);
    clock.advance(31 * DAY);
    const before = count('SELECT COUNT(*) AS n FROM metric_observations');
    const result = await call('POST', `/api/workspace/goals/${goalId}/decisions/${rowId}/verification`, {
      token: tokA, body: { alternativeExplanations: ['无读数'] },
    });
    expect(result.status).toBe(201);
    expect(pick(data(result), 'verification')).toMatchObject({ verdict: 'unknown', gaps: ['no_reading'], observed: { value: null } });
    expect(count('SELECT COUNT(*) AS n FROM metric_observations')).toBe(before);
  });

  it('B2 显式 null 读数为 unknown+value_missing', async () => {
    const goalId = await createGoal('B2');
    const rowId = await createDecision(goalId);
    clock.advance(31 * DAY);
    expect((await call('POST', `/api/workspace/goals/${goalId}/readings`, {
      token: tokA, body: reading('2026-12', null, '2026-12-31T10:00:00.000Z'),
    })).status).toBe(201);
    const result = await call('POST', `/api/workspace/goals/${goalId}/decisions/${rowId}/verification`, {
      token: tokA, body: { alternativeExplanations: ['确认缺失'] },
    });
    expect(pick(data(result), 'verification')).toMatchObject({ verdict: 'unknown', gaps: ['value_missing'], observed: { value: null } });
  });

  it('B3 无 metricId 建决定/读数均 400 且零写入', async () => {
    const goalId = await createGoal('B3', null);
    const edges = count('SELECT COUNT(*) AS n FROM graph_triples');
    const readings = count('SELECT COUNT(*) AS n FROM metric_observations');
    const decide = await call('POST', `/api/workspace/goals/${goalId}/decisions`, { token: tokA, body: decision('2026-12-31T00:00:00.000Z') });
    const read = await call('POST', `/api/workspace/goals/${goalId}/readings`, { token: tokA, body: reading('2026-12', 1, '2026-12-01T00:00:00.000Z') });
    expect(decide).toMatchObject({ status: 400, body: { code: 'METRIC_IDENTITY_MISSING' } });
    expect(read).toMatchObject({ status: 400, body: { code: 'METRIC_IDENTITY_MISSING' } });
    expect(count('SELECT COUNT(*) AS n FROM graph_triples')).toBe(edges);
    expect(count('SELECT COUNT(*) AS n FROM metric_observations')).toBe(readings);
  });

  it('B4 expected.metricId 不在目标上为 400', async () => {
    const goalId = await createGoal('B4');
    const body = decision('2026-12-31T00:00:00.000Z');
    body.expected.metricId = 'other.metric';
    const result = await call('POST', `/api/workspace/goals/${goalId}/decisions`, { token: tokA, body });
    expect(result).toMatchObject({ status: 400, body: { code: 'METRIC_NOT_ON_GOAL' } });
  });

  it('B5 空行动/缺 owner/空 reason 均 400 且零新增决定', async () => {
    const goalId = await createGoal('B5');
    const before = count("SELECT COUNT(*) AS n FROM graph_triples WHERE predicate LIKE 'DECISION_%'");
    const empty = decision('2026-12-31T00:00:00.000Z');
    empty.actions = [];
    const noOwner = decision('2026-12-31T00:00:00.000Z');
    noOwner.actions[0].owner = '';
    const noReason = decision('2026-12-31T00:00:00.000Z');
    noReason.reason = '';
    const results = [
      await call('POST', `/api/workspace/goals/${goalId}/decisions`, { token: tokA, body: empty }),
      await call('POST', `/api/workspace/goals/${goalId}/decisions`, { token: tokA, body: noOwner }),
      await call('POST', `/api/workspace/goals/${goalId}/decisions`, { token: tokA, body: noReason }),
    ];
    expect(results.map(result => [result.status, str(result.body, 'code')])).toEqual([
      [400, 'ACTIONS_REQUIRED'], [400, 'ACTIONS_REQUIRED'], [400, 'VALIDATION_ERROR'],
    ]);
    expect(count("SELECT COUNT(*) AS n FROM graph_triples WHERE predicate LIKE 'DECISION_%'")).toBe(before);
  });

  it('B6 reviewAt 不晚于 now 或不可解析为 WINDOW_INVALID', async () => {
    const goalId = await createGoal('B6');
    for (const reviewAt of [clock.nowIso(), 'not-a-date']) {
      const result = await call('POST', `/api/workspace/goals/${goalId}/decisions`, { token: tokA, body: decision(reviewAt) });
      expect(result).toMatchObject({ status: 400, body: { code: 'WINDOW_INVALID' } });
    }
  });

  it('B7 evidenceRef 空为 400', async () => {
    const goalId = await createGoal('B7');
    const body = { ...reading('2026-12', 18, '2026-12-01T00:00:00.000Z'), evidenceRef: '' };
    expect(await call('POST', `/api/workspace/goals/${goalId}/readings`, { token: tokA, body }))
      .toMatchObject({ status: 400, body: { code: 'EVIDENCE_REQUIRED' } });
  });

  it('B8 同四键重复登记不覆盖首行', async () => {
    const goalId = await createGoal('B8');
    const body = reading('2026-12', 18, '2026-12-01T00:00:00.000Z');
    expect((await call('POST', `/api/workspace/goals/${goalId}/readings`, { token: tokA, body })).status).toBe(201);
    const duplicate = await call('POST', `/api/workspace/goals/${goalId}/readings`, {
      token: tokA, body: { ...body, value: 99 },
    });
    expect(duplicate.status).toBe(200);
    expect(data(duplicate)).toMatchObject({ written: false, duplicate: true, reading: { value: 18 } });
  });

  it('B9 字符串 NaN 为 400 且零写入', async () => {
    const goalId = await createGoal('B9');
    const before = count('SELECT COUNT(*) AS n FROM metric_observations');
    const result = await call('POST', `/api/workspace/goals/${goalId}/readings`, {
      token: tokA, body: { ...reading('2026-12', 18, '2026-12-01T00:00:00.000Z'), value: 'NaN' },
    });
    expect(result).toMatchObject({ status: 400, body: { code: 'VALIDATION_ERROR' } });
    expect(count('SELECT COUNT(*) AS n FROM metric_observations')).toBe(before);
  });

  it('B10a store 未注入为 GRAPH_UNAVAILABLE', async () => {
    setGoalNavigationPort(createGoalNavigationPort({ db, clock, decisionCapture, ledgerReader }));
    expect(await call('GET', '/api/workspace/goals/no-goal/experience', { token: tokA }))
      .toMatchObject({ status: 503, body: { code: 'GRAPH_UNAVAILABLE' } });
  });

  it('B10b 读数读取失败为 200+degraded，goal 仍在', async () => {
    const goalId = await createGoal('B10b');
    db.exec('ALTER TABLE metric_observations RENAME TO metric_observations_broken');
    try {
      const result = await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA });
      expect(result.status).toBe(200);
      expect(result.body.degraded).toBe(true);
      expect(data(result).goal).toBeDefined();
      expect(pick(data(result), 'evidence')).toMatchObject({ readings: [] });
      expect(list(result.body, 'errors').some(error => String(error).startsWith('READINGS_READ_FAILED:'))).toBe(true);
    } finally {
      db.exec('ALTER TABLE metric_observations_broken RENAME TO metric_observations');
    }
  });

  it('B10c 严格查询失败时四端点均 503，非 404', async () => {
    const broken: GoalNavigationStore = {
      queryNodesStrict: () => { throw new Error('query failed'); },
      createEdge: () => { throw new Error('unexpected write'); },
      queryEdges: () => [],
    };
    wire(broken);
    const results = await Promise.all([
      call('GET', '/api/workspace/goals/no-goal/experience', { token: tokA }),
      call('POST', '/api/workspace/goals/no-goal/decisions', { token: tokA, body: {} }),
      call('POST', '/api/workspace/goals/no-goal/readings', { token: tokA, body: {} }),
      call('POST', '/api/workspace/goals/no-goal/decisions/no-row/verification', { token: tokA, body: {} }),
    ]);
    for (const result of results) expect(result).toMatchObject({ status: 503, body: { code: 'GRAPH_UNAVAILABLE' } });
  });

  it('B10d 残缺 GOAL props 为 500 GOAL_SHAPE_INVALID', async () => {
    const broken: GoalNavigationStore = {
      queryNodesStrict: () => [{ id: 'node-x', type: 'GOAL', props: { goalId: 'broken' } }],
      createEdge: () => 'unused', queryEdges: () => [],
    };
    wire(broken);
    expect(await call('GET', '/api/workspace/goals/broken/experience', { token: tokA }))
      .toMatchObject({ status: 500, body: { code: 'GOAL_SHAPE_INVALID' } });
  });

  it('B11 ④c 写失败为 503，④a 不新增', async () => {
    const goalId = await createGoal('B11');
    const rowId = await createDecision(goalId);
    clock.advance(31 * DAY);
    const before = count('SELECT COUNT(*) AS n FROM metric_observations');
    const broken: GoalNavigationStore = {
      queryNodesStrict: store.queryNodesStrict.bind(store),
      queryEdges: store.queryEdges.bind(store),
      createEdge: () => { throw new Error('write failed'); },
    };
    wire(broken);
    expect(await call('POST', `/api/workspace/goals/${goalId}/decisions/${rowId}/verification`, {
      token: tokA, body: { alternativeExplanations: ['写失败'] },
    })).toMatchObject({ status: 503, body: { code: 'VERIFICATION_WRITE_FAILED' } });
    expect(count('SELECT COUNT(*) AS n FROM metric_observations')).toBe(before);
  });

  it('B12 recorded:false 全部非 2xx；内部不存在仍按写故障 503', async () => {
    const goalId = await createGoal('B12');
    const cases = [
      { outcome: { recorded: false, silentModification: true, error: 'silent' }, status: 409, code: 'DECISION_SILENT_MODIFICATION_REJECTED' },
      { outcome: { recorded: false, error: '节点不存在' }, status: 503, code: 'DECISION_WRITE_FAILED' },
      { outcome: { recorded: false, error: 'busy' }, status: 503, code: 'DECISION_WRITE_FAILED' },
    ] as const;
    for (const item of cases) {
      const capture = () => async () => item.outcome;
      wire(store, capture);
      const result = await call('POST', `/api/workspace/goals/${goalId}/decisions`, {
        token: tokA, body: decision('2026-12-31T00:00:00.000Z'),
      });
      expect(result).toMatchObject({ status: item.status, body: { code: item.code } });
    }
  });
});

describe('#1537 §7-C 权限与租户', () => {
  beforeEach(reset);

  it('C1a/C1b/C2 无 Bearer、无认证 RBAC、无 orgId 分别 401/403/403', async () => {
    expect(await call('GET', '/api/workspace/goals/no-goal/experience'))
      .toMatchObject({ status: 401, body: { code: 'UNAUTHORIZED' } });
    expect(await call('GET', '/api/workspace/goals/no-goal/experience', { root: depthBase }))
      .toMatchObject({ status: 403, body: { code: 'RBAC_DENIED' } });
    const noOrg = signJwtToken({ sub: 'no-org', role: 'ga', orgId: '' }) ?? '';
    expect(await call('GET', '/api/workspace/goals/no-goal/experience', { token: noOrg }))
      .toMatchObject({ status: 403, body: { code: 'ORG_ID_MISSING' } });
  });

  it('C3/C4 跨租户读与三种写均和不存在同形 404，零新增', async () => {
    const goalId = await createGoal('C3');
    const missing = await call('GET', '/api/workspace/goals/no-goal/experience', { token: tokA });
    const cross = await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokB });
    expect(cross.status).toBe(404);
    expect(cross.body).toEqual(missing.body);
    const beforeEdges = count('SELECT COUNT(*) AS n FROM graph_triples');
    const beforeReadings = count('SELECT COUNT(*) AS n FROM metric_observations');
    const writes = await Promise.all([
      call('POST', `/api/workspace/goals/${goalId}/decisions`, { token: tokB, body: decision('2026-12-31T00:00:00.000Z') }),
      call('POST', `/api/workspace/goals/${goalId}/readings`, { token: tokB, body: reading('2026-12', 1, '2026-12-01T00:00:00.000Z') }),
      call('POST', `/api/workspace/goals/${goalId}/decisions/no-row/verification`, { token: tokB, body: { alternativeExplanations: ['x'] } }),
    ]);
    for (const result of writes) expect(result).toMatchObject({ status: 404, body: { code: 'GOAL_NOT_FOUND', error: 'goal not found' } });
    expect(count('SELECT COUNT(*) AS n FROM graph_triples')).toBe(beforeEdges);
    expect(count('SELECT COUNT(*) AS n FROM metric_observations')).toBe(beforeReadings);
  });

  it('C5 自己的 goalId 配他租户 rowId 回验为 DECISION_ROW_NOT_FOUND', async () => {
    const ownGoal = await createGoal('C5-own');
    const otherGoal = await createGoal('C5-other', METRIC, tokB);
    const otherRow = await createDecision(otherGoal, '2026-12-31T00:00:00.000Z', 20, '2026-12', 8, tokB);
    clock.advance(31 * DAY);
    expect(await call('POST', `/api/workspace/goals/${ownGoal}/decisions/${otherRow}/verification`, {
      token: tokA, body: { alternativeExplanations: ['x'] },
    })).toMatchObject({ status: 404, body: { code: 'DECISION_ROW_NOT_FOUND' } });
  });
});

describe('#1537 §7-D 缺链与坏行', () => {
  beforeEach(reset);

  it('D1 目标无 metricId 时显式缺链', async () => {
    const goalId = await createGoal('D1', null);
    const model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    expect(list(model, 'missingLinks').map(String)).toContain('metric_identity');
  });

  it('D2 无 basis 的决定带 basis_missing，回验永不 reverse', async () => {
    const goalId = await createGoal('D2');
    const rowId = await createDecision(goalId, '2026-12-31T00:00:00.000Z', 20, '2026-12', null);
    let model = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    expect(list(model, 'decisions')[0].gaps).toEqual(['basis_missing']);
    clock.advance(31 * DAY);
    const result = await call('POST', `/api/workspace/goals/${goalId}/decisions/${rowId}/verification`, {
      token: tokA, body: { alternativeExplanations: ['无基线'] },
    });
    expect(pick(data(result), 'verification')).toMatchObject({ verdict: 'unknown', gaps: ['no_reading', 'basis_missing'] });
  });

  it('D4 决策行 JSON 损坏时 200+degraded，跳过坏行且 goal 仍返回', async () => {
    const goalId = await createGoal('D4');
    store.createEdge('DECISION_CONFIRMED', 'u-bad', goalId, 1, { ledger: '{broken' }, 'growth');
    const result = await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA });
    expect(result.status).toBe(200);
    expect(result.body.degraded).toBe(true);
    expect(data(result).goal).toBeDefined();
    expect(list(result.body, 'errors').some(error => String(error).includes('ROW_CORRUPT'))).toBe(true);
  });
});

describe('#610 acceptanceContext · 验签 viewer 与 GOAL responsible props', () => {
  beforeEach(reset);

  it('未指派：experience 始终带 acceptanceContext null/null/false', async () => {
    const goalId = await createGoal('#610 未指派');
    const result = await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA });
    expect(result.status).toBe(200);
    expect(data(result).acceptanceContext).toEqual({
      responsibleUserId: null,
      responsibleAssignmentVersion: null,
      viewerIsResponsible: false,
    });
  });

  it('负责人 = 验签 sub → true；同 org 别用户 → false；goalContentVersion 不变', async () => {
    const goalId = await createGoal('#610 负责人上下文');
    const before = data(await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA }));
    const gcvBefore = (before.goal as Record<string, unknown>).goalContentVersion;
    const node = store.queryNodesStrict('GOAL', { goalId }, 'growth')[0];
    if (!node) throw new Error('目标节点不存在');
    store.updateNode(node.id, {
      ...node.props,
      responsibleUserId: 'u-slice-a',
      responsibleAssignmentVersion: 4,
    }, 'growth');

    const owner = await call('GET', `/api/workspace/goals/${goalId}/experience`, { token: tokA });
    expect(owner.status).toBe(200);
    expect(data(owner).acceptanceContext).toEqual({
      responsibleUserId: 'u-slice-a',
      responsibleAssignmentVersion: 4,
      viewerIsResponsible: true,
    });
    expect((data(owner).goal as Record<string, unknown>).goalContentVersion).toBe(gcvBefore);

    const sameOrgOther = await call('GET', `/api/workspace/goals/${goalId}/experience`, {
      token: token(ORG, 'u-slice-other'),
    });
    expect(sameOrgOther.status).toBe(200);
    expect(data(sameOrgOther).acceptanceContext).toEqual({
      responsibleUserId: 'u-slice-a',
      responsibleAssignmentVersion: 4,
      viewerIsResponsible: false,
    });
    expect((data(sameOrgOther).goal as Record<string, unknown>).goalContentVersion).toBe(gcvBefore);
  });
});
