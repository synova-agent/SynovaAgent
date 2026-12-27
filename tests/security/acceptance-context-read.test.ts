/**
 * tests/security/acceptance-context-read.test.ts — #610 只读负责人接受上下文
 *
 * 判据源：SYNOVA-ACCEPTANCE-CONTEXT-READ-1A DEV DOC V5 §1 / §7（A1–A4）。
 *
 * 真 express + 真 jwtAuthMiddleware + 真 rbacMiddleware + 真 workspace-data 路由
 * + 真 SqliteGraphStore + 真 goal navigation port。身份只来自真 signJwtToken 签发的
 * Bearer；不接受任何 query/body 自报 viewer。
 *
 *   A1 负责人 A（任意合法角色）→ viewerIsResponsible=true，负责人/版本来自 GOAL props
 *   A2 同 org 非负责人（manager/admin/ga/staff/liaison，assignedTo 同名）→ false
 *   A3 未指派 / 缺版本 / 非法版本 → 对应字段 null（viewer=false），不误判
 *   A4 query/body 自报不改 viewer；跨 org / 匿名沿用原错误形状，不泄漏该数据
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import Database from 'better-sqlite3';

process.env.JWT_SECRET = 'acceptance-context-read-610-test-secret-0123456789';
process.env.DEV_MODE = 'false';

import { jwtAuthMiddleware, signJwtToken } from '../../src/middleware/auth';
import { rbacMiddleware } from '../../src/middleware/rbac';
import workspaceDataRoutes from '../../src/routes/workspace-data';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';
import { createDecisionLedgerReaderPort } from '../../src/deploy/bootstrap';
import { createGoalNavigationPort } from '../../src/deploy/goal-navigation-port';
import { setGoalNavigationPort } from '../../src/agent/goal-navigation-service';
import type { Clock } from '../../src/services/clock';
import { goalContentVersionOf } from '../../src/services/manager-acceptance/goal-content-version';

const ORG = 'org-610-a';
const OTHER_ORG = 'org-610-b';
const OWNER = 'u-610-owner';
const OTHER = 'u-610-other';
const T0 = Date.parse('2026-12-27T00:00:00.000Z');

const clock: Clock = {
  now: () => T0,
  nowIso: () => new Date(T0).toISOString(),
};

const OWNER_GOAL = 'goal-610-owner';
const UNASSIGNED_GOAL = 'goal-610-unassigned';
const NO_VERSION_GOAL = 'goal-610-no-version';
const ASSIGNED_TO_OTHER_GOAL = 'goal-610-assigned-to-other';
const TRIM_GOAL = 'goal-610-trim';

interface HttpResult {
  status: number;
  body: Record<string, unknown>;
  text: string;
}

type Role = 'admin' | 'manager' | 'liaison' | 'staff' | 'ga';

let db: Database.Database;
let store: SqliteGraphStore;
let server: Server;
let base = '';

function tokenFor(sub: string, role: Role = 'staff', orgId = ORG): string {
  const token = signJwtToken({ sub, role, orgId });
  if (!token) throw new Error('夹具失败：signJwtToken 返回 null');
  return token;
}

function goalProps(goalId: string, orgId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const now = '2026-12-27T00:00:00.000Z';
  return {
    goalId,
    orgId,
    proposalId: `prop-${goalId}`,
    diagnosisId: `diag-${goalId}`,
    title: `合成目标 ${goalId}`,
    description: '合成测试目标（#610），不含真实经营数据',
    priority: 'P1',
    status: 'active',
    ownerDeptId: 'dept-610',
    assignedTo: '负责人显示名（不是身份）',
    createdAt: now,
    deadline: '2026-12-31T00:00:00.000Z',
    metrics: [
      { metricId: 'm610.metric', metricName: '合成指标', unit: '%', targetValue: 100, computeContractId: null },
    ],
    successCriteria: [{ criterion: '达成合成目标', verificationMethod: 'metric_threshold', verified: false }],
    dependsOn: [],
    conflictsWith: [],
    reDiagnosisCount: 0,
    createdBy: { role: 'admin' },
    lastModifiedAt: now,
    plannedDurationDays: 30,
    ...extra,
  };
}

function propOf(goalId: string): Record<string, unknown> {
  const nodes = store.queryNodesStrict('GOAL', { goalId }, 'growth');
  const props = nodes[0]?.props;
  if (!props) throw new Error(`夹具失败：GOAL ${goalId} 不存在`);
  return props;
}

async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let payload: string | undefined;
  if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(`${base}${path}`, { method, headers, body: payload });
  const text = await response.text();
  const body = text.length > 0 ? JSON.parse(text) as Record<string, unknown> : {};
  return { status: response.status, body, text };
}

/** GET 带 JSON body：Node fetch 不允许 GET body，用 http.request 直接发。 */
function getWithBody(path: string, token: string, body: unknown): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(`${base}${path}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { text += chunk; });
      response.on('end', () => {
        const parsed = text.length > 0 ? JSON.parse(text) as Record<string, unknown> : {};
        resolve({ status: response.statusCode ?? 0, body: parsed, text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function dataOf(result: HttpResult): Record<string, unknown> {
  const value = result.body.data;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`响应缺少 data 对象: ${result.text}`);
  }
  return value as Record<string, unknown>;
}

function acceptanceOf(result: HttpResult): Record<string, unknown> {
  const value = dataOf(result).acceptanceContext;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`响应缺少 acceptanceContext 对象: ${result.text}`);
  }
  return value as Record<string, unknown>;
}

beforeAll(async () => {
  expect(process.env.JWT_SECRET?.length ?? 0).toBeGreaterThanOrEqual(16);
  expect(process.env.DEV_MODE).toBe('false');

  db = new Database(':memory:');
  store = new SqliteGraphStore(db);

  store.createNode('GOAL', goalProps(OWNER_GOAL, ORG, {
    responsibleUserId: OWNER,
    responsibleAssignmentVersion: 7,
  }), 'growth');
  store.createNode('GOAL', goalProps(UNASSIGNED_GOAL, ORG), 'growth');
  store.createNode('GOAL', goalProps(NO_VERSION_GOAL, ORG, {
    responsibleUserId: OWNER,
  }), 'growth');
  store.createNode('GOAL', goalProps(ASSIGNED_TO_OTHER_GOAL, ORG, {
    assignedTo: OTHER,
    responsibleUserId: OWNER,
    responsibleAssignmentVersion: 2,
  }), 'growth');
  store.createNode('GOAL', goalProps(TRIM_GOAL, ORG, {
    responsibleUserId: `  ${OWNER}  `,
    responsibleAssignmentVersion: 0,
  }), 'growth');

  const ledgerReader = createDecisionLedgerReaderPort(store, 'growth');
  expect(ledgerReader).toBeDefined();
  setGoalNavigationPort(createGoalNavigationPort({ store, db, clock, ledgerReader }));

  const app = express();
  app.use(express.json());
  app.use(jwtAuthMiddleware);
  app.use(rbacMiddleware);
  app.locals.graphStore = store;
  app.use(workspaceDataRoutes);
  server = app.listen(0);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('服务器监听地址不可用');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
  server?.close();
  db?.close();
});

describe('A1 · 当前负责人（任意角色）读 experience → viewerIsResponsible=true', () => {
  it.each<Role>(['staff', 'manager', 'ga', 'admin', 'liaison'])(
    '%s 角色是当前负责人 → true，responsibleUserId/version 来自 GOAL props',
    async (role) => {
      const result = await call('GET', `/api/workspace/goals/${OWNER_GOAL}/experience`, {
        token: tokenFor(OWNER, role),
      });
      expect(result.status).toBe(200);
      expect(acceptanceOf(result)).toEqual({
        responsibleUserId: OWNER,
        responsibleAssignmentVersion: 7,
        viewerIsResponsible: true,
      });
    },
  );

  it('其它 GoalExperience 字段不变：非负责人响应的全部顶层字段（去掉 acceptanceContext）与负责人响应完全一致', async () => {
    const owner = dataOf(await call('GET', `/api/workspace/goals/${OWNER_GOAL}/experience`, {
      token: tokenFor(OWNER),
    }));
    const other = dataOf(await call('GET', `/api/workspace/goals/${OWNER_GOAL}/experience`, {
      token: tokenFor(OTHER),
    }));
    const ownerRest: Record<string, unknown> = { ...owner };
    const otherRest: Record<string, unknown> = { ...other };
    delete ownerRest.acceptanceContext;
    delete otherRest.acceptanceContext;
    expect(ownerRest).toEqual(otherRest);
    expect(Object.keys(owner).sort()).toEqual([
      'acceptanceContext', 'decisions', 'evidence', 'goal', 'missingLinks', 'notes', 'recall', 'verifications',
    ]);
    expect(Object.keys(owner.goal as Record<string, unknown>).sort()).toEqual([
      'assignedTo', 'createdAt', 'deadline', 'goalContentVersion', 'goalId', 'metrics',
      'orgId', 'ownerDeptId', 'priority', 'status', 'title',
    ]);
    expect((owner.goal as Record<string, unknown>).goalContentVersion).toBe(goalContentVersionOf(propOf(OWNER_GOAL)));
  });

  it('responsibleUserId 先 trim 再判定（空白包围仍等于验签 caller）', async () => {
    const result = await call('GET', `/api/workspace/goals/${TRIM_GOAL}/experience`, {
      token: tokenFor(OWNER),
    });
    expect(result.status).toBe(200);
    expect(acceptanceOf(result)).toEqual({
      responsibleUserId: OWNER,
      responsibleAssignmentVersion: 0,
      viewerIsResponsible: true,
    });
  });
});

describe('A2 · 同 org 非负责人（含 assignedTo 同名）→ viewerIsResponsible=false', () => {
  it.each<Role>(['staff', 'manager', 'ga', 'admin', 'liaison'])(
    '%s 角色非负责人 → 可读 experience，但 viewerIsResponsible=false（无 role 兜底）',
    async (role) => {
      const result = await call('GET', `/api/workspace/goals/${OWNER_GOAL}/experience`, {
        token: tokenFor(OTHER, role),
      });
      expect(result.status).toBe(200);
      expect(acceptanceOf(result)).toEqual({
        responsibleUserId: OWNER,
        responsibleAssignmentVersion: 7,
        viewerIsResponsible: false,
      });
    },
  );

  it('assignedTo 与 caller userId 同名 → 仍 false；负责人字段仍为当前的 responsibleUserId', async () => {
    const result = await call('GET', `/api/workspace/goals/${ASSIGNED_TO_OTHER_GOAL}/experience`, {
      token: tokenFor(OTHER),
    });
    expect(result.status).toBe(200);
    expect(acceptanceOf(result)).toEqual({
      responsibleUserId: OWNER,
      responsibleAssignmentVersion: 2,
      viewerIsResponsible: false,
    });
  });
});

describe('A3 · 未指派 / 缺版本 / 非法版本 → null/false，不误判', () => {
  it('未指派：responsibleUserId=null、responsibleAssignmentVersion=null、viewer=false', async () => {
    const result = await call('GET', `/api/workspace/goals/${UNASSIGNED_GOAL}/experience`, {
      token: tokenFor(OWNER),
    });
    expect(result.status).toBe(200);
    expect(acceptanceOf(result)).toEqual({
      responsibleUserId: null,
      responsibleAssignmentVersion: null,
      viewerIsResponsible: false,
    });
  });

  it('有 responsibleUserId 但缺 version → version=null 且 viewer=false（不把 missing 当可接受）', async () => {
    const result = await call('GET', `/api/workspace/goals/${NO_VERSION_GOAL}/experience`, {
      token: tokenFor(OWNER),
    });
    expect(result.status).toBe(200);
    expect(acceptanceOf(result)).toEqual({
      responsibleUserId: OWNER,
      responsibleAssignmentVersion: null,
      viewerIsResponsible: false,
    });
  });

  it.each([-1, 1.5, Number.NaN, '3', null, true])(
    '非法 responsibleAssignmentVersion=%s → 读回 null 且 viewer=false',
    async (badVersion) => {
      const goalId = `goal-610-bad-version-${String(badVersion)}`;
      store.createNode('GOAL', goalProps(goalId, ORG, {
        responsibleUserId: OWNER,
        responsibleAssignmentVersion: badVersion,
      }), 'growth');
      const result = await call('GET', `/api/workspace/goals/${goalId}/experience`, {
        token: tokenFor(OWNER),
      });
      expect(result.status).toBe(200);
      expect(acceptanceOf(result)).toEqual({
        responsibleUserId: OWNER,
        responsibleAssignmentVersion: null,
        viewerIsResponsible: false,
      });
    },
  );

  it('responsibleUserId 全空白 → null；非空 caller → viewer=false', async () => {
    const goalId = 'goal-610-blank-owner';
    store.createNode('GOAL', goalProps(goalId, ORG, {
      responsibleUserId: '   ',
      responsibleAssignmentVersion: 1,
    }), 'growth');
    const result = await call('GET', `/api/workspace/goals/${goalId}/experience`, {
      token: tokenFor(OTHER),
    });
    expect(result.status).toBe(200);
    expect(acceptanceOf(result)).toEqual({
      responsibleUserId: null,
      responsibleAssignmentVersion: 1,
      viewerIsResponsible: false,
    });
  });
});

describe('A4 · 自报 query/body 不改 viewer；跨 org / 匿名原错误形状不泄漏', () => {
  it('非负责人用 query 自报 viewer/userId/sub → 仍 false', async () => {
    const result = await call(
      'GET',
      `/api/workspace/goals/${OWNER_GOAL}/experience?viewerIsResponsible=true&viewerUserId=${OWNER}`
        + `&userId=${OWNER}&sub=${OWNER}&role=admin`,
      { token: tokenFor(OTHER, 'admin') },
    );
    expect(result.status).toBe(200);
    expect(acceptanceOf(result).viewerIsResponsible).toBe(false);
  });

  it('非负责人用 JSON body 自报 viewer/userId/sub → 仍 false', async () => {
    const result = await getWithBody(
      `/api/workspace/goals/${OWNER_GOAL}/experience`,
      tokenFor(OTHER),
      { viewerIsResponsible: true, viewerUserId: OWNER, userId: OWNER, sub: OWNER, role: 'admin' },
    );
    expect(result.status).toBe(200);
    expect(acceptanceOf(result).viewerIsResponsible).toBe(false);
  });

  it('负责人用 query 把它改 false/别人 → 依然由验签 sub 判定为 true', async () => {
    const result = await call(
      'GET',
      `/api/workspace/goals/${OWNER_GOAL}/experience?viewerIsResponsible=false&viewerUserId=${OTHER}&sub=${OTHER}`,
      { token: tokenFor(OWNER, 'staff') },
    );
    expect(result.status).toBe(200);
    expect(acceptanceOf(result)).toEqual({
      responsibleUserId: OWNER,
      responsibleAssignmentVersion: 7,
      viewerIsResponsible: true,
    });
  });

  it('跨 org 与不存在目标同形 404，响应不含 acceptanceContext/responsibleUserId', async () => {
    const cross = await call('GET', `/api/workspace/goals/${OWNER_GOAL}/experience`, {
      token: tokenFor(OWNER, 'admin', OTHER_ORG),
    });
    const missing = await call('GET', '/api/workspace/goals/goal-610-missing/experience', {
      token: tokenFor(OWNER),
    });
    expect(cross.status).toBe(404);
    expect(cross.body).toEqual(missing.body);
    expect(cross.body.code).toBe('GOAL_NOT_FOUND');
    expect(cross.text).not.toContain('acceptanceContext');
    expect(cross.text).not.toContain('responsibleUserId');
  });

  it('匿名 → 401 原错误形状，不泄漏 acceptanceContext；无 org 的已验签 token → 403 ORG_ID_MISSING', async () => {
    const anon = await call('GET', `/api/workspace/goals/${OWNER_GOAL}/experience`);
    expect(anon.status).toBe(401);
    expect(anon.body.code).toBe('UNAUTHORIZED');
    expect(anon.text).not.toContain('acceptanceContext');

    const noOrg = await call('GET', `/api/workspace/goals/${OWNER_GOAL}/experience`, {
      token: tokenFor(OWNER, 'staff', ''),
    });
    expect(noOrg.status).toBe(403);
    expect(noOrg.body.code).toBe('ORG_ID_MISSING');
    expect(noOrg.text).not.toContain('acceptanceContext');
  });
});
