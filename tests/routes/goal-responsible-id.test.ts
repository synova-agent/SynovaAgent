/**
 * tests/routes/goal-responsible-id.test.ts — #608 稳定 Goal 负责人 userId 指派/读回
 *
 * 判据形态（真实入口，非仅单测 helper）:
 *   · 真 express + 真 jwtAuthMiddleware + 真 rbacMiddleware + 真 workspace-data 路由
 *   · 真 SqliteGraphStore（:memory:），app.locals.graphStore 注入（与 server.ts 同形）
 *   · 身份由真 signJwtToken 签发；目标用户经权威 UserStore 建立/查回
 *   · 审计经真 AuditService / AuditStore 写入并查询
 *
 * 覆盖 #608 / V5 §7（A1–A5）与 #609 的 responsibleAssignmentVersion 回归:
 *   A1 admin PUT 合法 user → 200，props 落 responsibleUserId + responsibleAssignmentVersion=1，其它字段未变
 *   A2 同 org 普通已认证 GET 读回；未指派 null；跨 org/不存在 404
 *   A3 manager/ga/staff/liaison/匿名 PUT 403/401 不写
 *   A4 未知/inactive/异 org target、跨 org goal、bad body 拒绝不写
 *   A5 改派另一合法 user → GET 新值；assignedTo 不变；goalContentVersion 不变；责任版本 +1
 *   A5b 同值再指派 → 版本不增
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';

process.env.JWT_SECRET = 'goal-responsible-id-608-test-secret-0123456789';
process.env.DEV_MODE = 'false';

import { jwtAuthMiddleware, signJwtToken } from '../../src/middleware/auth';
import { rbacMiddleware } from '../../src/middleware/rbac';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';
import workspaceDataRoutes from '../../src/routes/workspace-data';
import { UserStore, type UserProps } from '../../src/growth/user-store';
import { goalContentVersionOf } from '../../src/services/manager-acceptance/goal-content-version';
import { AuditService } from '../../src/services/audit-service';
import { setGoalResponsibleUserId } from '../../src/growth/goal-store';

const ORG_A = 'org-608-a';
const ORG_B = 'org-608-b';
const AUDIT_ACTION = 'goal.responsibleUserId.set';

type Role = UserProps['role'];

interface Actor { userId: string; token: string }
interface HttpResult { status: number; body: Record<string, unknown> }

let db: Database.Database;
let graphStore: SqliteGraphStore;
let userStore: UserStore;
let server: Server;
let app: express.Express;
let base = '';

let adminA: Actor = { userId: '', token: '' };
let staffA: Actor = { userId: '', token: '' };
let managerA: Actor = { userId: '', token: '' };
let gaA: Actor = { userId: '', token: '' };
let liaisonA: Actor = { userId: '', token: '' };
let assignee1: Actor = { userId: '', token: '' };
let assignee2: Actor = { userId: '', token: '' };
let adminB: Actor = { userId: '', token: '' };
let staffB: Actor = { userId: '', token: '' };
let inactiveA: Actor = { userId: '', token: '' };

let goalMainId = '';
let goalMainNodeId = '';
let goalRejectId = '';
let goalRejectNodeId = '';
let goalUnassignedId = '';
let goalBId = '';
let goalBNodeId = '';

function tokenFor(userId: string, role: string, orgId: string): string {
  const token = signJwtToken({ sub: userId, role, orgId });
  if (!token) throw new Error('夹具失败: signJwtToken 返回 null');
  return token;
}

async function seedUser(email: string, role: Role, orgId: string, displayName: string): Promise<Actor> {
  const created = await userStore.createUser(email, 'test-password-608', role, orgId, { displayName });
  if (!created.userId) throw new Error(`夹具失败: 创建用户 ${email} 返回空 id`);
  return { userId: created.userId, token: tokenFor(created.userId, role, orgId) };
}

function seedGoal(goalId: string, orgId: string, assignedTo: string): string {
  const now = '2026-12-27T00:00:00.000Z';
  const props: Record<string, unknown> = {
    goalId,
    orgId,
    proposalId: `prop-${goalId}`,
    diagnosisId: `diag-${goalId}`,
    title: `合成目标 ${goalId}`,
    description: '合成测试目标（#608），不含真实经营数据',
    priority: 'P1',
    status: 'active',
    ownerDeptId: 'dept-608',
    assignedTo,
    createdAt: now,
    deadline: '2026-12-31T00:00:00.000Z',
    metrics: [
      { metricName: '合成指标', currentValue: 10, targetValue: 100, unit: '%', computeContractId: 'COMPUTE-608' },
    ],
    successCriteria: [{ criterion: '达成合成目标', verificationMethod: 'metric_threshold', verified: false }],
    dependsOn: [],
    conflictsWith: [],
    reDiagnosisCount: 0,
    createdBy: { role: 'admin' },
    lastModifiedAt: now,
    plannedDurationDays: 30,
  };
  return graphStore.createNode('GOAL', props, 'growth');
}

function propsOf(nodeId: string): Record<string, unknown> {
  const node = graphStore.getNode(nodeId, 'growth');
  if (!node) throw new Error(`夹具失败: GOAL 节点 ${nodeId} 不存在`);
  return node.props;
}

/** 复制 props 并去掉允许变化的负责人字段（responsibleUserId/responsibleAssignmentVersion/lastModifiedAt），用于比较「其它字段不变」。 */
function stableProps(props: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...props };
  delete copy.responsibleUserId;
  delete copy.responsibleAssignmentVersion;
  delete copy.lastModifiedAt;
  return copy;
}

function dataOf(res: HttpResult): Record<string, unknown> {
  const value = res.body.data;
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; noBody?: boolean } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let payload: string | undefined;
  if (!opts.noBody && opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${base}${path}`, { method, headers, body: payload });
  const raw = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = raw.length > 0 ? JSON.parse(raw) as Record<string, unknown> : {};
  } catch {
    body = { __unparsed: raw };
  }
  return { status: res.status, body };
}

const responsiblePath = (goalId: string): string => `/api/workspace/goals/${goalId}/responsible`;

beforeAll(async () => {
  expect(process.env.JWT_SECRET?.length ?? 0).toBeGreaterThanOrEqual(16);
  expect(process.env.DEV_MODE).toBe('false');

  db = new Database(':memory:');
  graphStore = new SqliteGraphStore(db);
  userStore = new UserStore(graphStore);
  AuditService.init(db);

  adminA = await seedUser('admin-a@608.test', 'admin', ORG_A, '管理员甲');
  staffA = await seedUser('staff-a@608.test', 'staff', ORG_A, '普通员工甲');
  managerA = await seedUser('manager-a@608.test', 'manager', ORG_A, '经理甲');
  gaA = await seedUser('ga-a@608.test', 'ga', ORG_A, '增长顾问甲');
  liaisonA = await seedUser('liaison-a@608.test', 'liaison', ORG_A, '联络人甲');
  assignee1 = await seedUser('assignee-1@608.test', 'staff', ORG_A, '负责人一号显示名');
  assignee2 = await seedUser('assignee-2@608.test', 'staff', ORG_A, '负责人二號顯示名');
  adminB = await seedUser('admin-b@608.test', 'admin', ORG_B, '管理员乙');
  staffB = await seedUser('staff-b@608.test', 'staff', ORG_B, '普通员工乙');
  inactiveA = await seedUser('inactive-a@608.test', 'staff', ORG_A, '停用员工甲');

  const disabled = userStore.updateUser(inactiveA.userId, { status: 'disabled' });
  expect(disabled.ok).toBe(true);

  goalMainId = 'goal-608-main';
  goalMainNodeId = seedGoal(goalMainId, ORG_A, '王负责人（显示名，不是身份）');
  goalRejectId = 'goal-608-reject';
  goalRejectNodeId = seedGoal(goalRejectId, ORG_A, '李负责人（显示名）');
  goalUnassignedId = 'goal-608-unassigned';
  seedGoal(goalUnassignedId, ORG_A, '张负责人（显示名）');
  goalBId = 'goal-608-org-b';
  goalBNodeId = seedGoal(goalBId, ORG_B, '乙组织负责人');

  app = express();
  app.use(express.json());
  app.use(jwtAuthMiddleware);
  app.use(rbacMiddleware);
  app.locals.graphStore = graphStore;
  app.use(workspaceDataRoutes);
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  AuditService.resetInstance();
  if (db) db.close();
});

describe('A2 · GET 未指派 null / 同 org 已认证可读 / 跨 org 与不存在 404', () => {
  it('普通同 org 已认证用户 GET 未指派目标 ⇒ 200 + responsibleUserId:null', async () => {
    const res = await call('GET', responsiblePath(goalUnassignedId), { token: staffA.token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      data: { goalId: goalUnassignedId, responsibleUserId: null },
    });
  });

  it('admin 也可 GET 未指派目标 ⇒ null', async () => {
    const res = await call('GET', responsiblePath(goalUnassignedId), { token: adminA.token });
    expect(res.status).toBe(200);
    expect(dataOf(res).responsibleUserId).toBeNull();
  });

  it('匿名 GET ⇒ 401；已验签但无 org claim ⇒ 403 ORG_ID_MISSING', async () => {
    const anon = await call('GET', responsiblePath(goalUnassignedId));
    expect(anon.status).toBe(401);

    const noOrgToken = tokenFor(staffA.userId, 'staff', '');
    const noOrg = await call('GET', responsiblePath(goalUnassignedId), { token: noOrgToken });
    expect(noOrg.status).toBe(403);
    expect(noOrg.body.code).toBe('ORG_ID_MISSING');
  });

  it('跨 org 与非存在目标同码同形 404 GOAL_NOT_FOUND（不泄漏存在性）', async () => {
    const cross = await call('GET', responsiblePath(goalUnassignedId), { token: adminB.token });
    expect(cross.status).toBe(404);
    expect(cross.body).toEqual({ ok: false, code: 'GOAL_NOT_FOUND', error: 'goal not found' });

    const missing = await call('GET', responsiblePath('goal-608-not-exist'), { token: staffA.token });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ ok: false, code: 'GOAL_NOT_FOUND', error: 'goal not found' });
  });
});

describe('A1 · admin PUT 合法 user ⇒ 持久化 responsibleUserId，其它字段不变', () => {
  it('admin PUT 合法 user → 200；props 落稳定 userId；其它字段/assignedTo 原样；content version 不变', async () => {
    const before = propsOf(goalMainNodeId);
    expect(before.responsibleUserId).toBeUndefined();
    expect(before.responsibleAssignmentVersion).toBeUndefined();
    expect(before.assignedTo).toBe('王负责人（显示名，不是身份）');
    const gcvBefore = goalContentVersionOf(before);

    const res = await call('PUT', responsiblePath(goalMainId), {
      token: adminA.token,
      body: { responsibleUserId: assignee1.userId },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      data: { goalId: goalMainId, responsibleUserId: assignee1.userId },
    });

    const after = propsOf(goalMainNodeId);
    expect(after.responsibleUserId).toBe(assignee1.userId);
    // 首次实际指派（未指派 → 指派）即 +1（缺省视为 0）
    expect(after.responsibleAssignmentVersion).toBe(1);
    expect(after.assignedTo).toBe(before.assignedTo);
    expect(after.status).toBe(before.status);
    // 除新增 responsibleUserId / responsibleAssignmentVersion 与允许变更的 lastModifiedAt 外，其它字段一个都不变
    expect(stableProps(after)).toEqual(stableProps(before));
    // 负责人字段不进 goalContentVersionOf（本票不改哈希）
    expect(goalContentVersionOf(after)).toBe(gcvBefore);
    // 不是 displayName：userId 与显示名是不同字符串
    expect(after.responsibleUserId).not.toBe('负责人一号显示名');
  });

  it('admin 与普通同 org 用户均可 GET 读回同一 userId；跨 org GET 仍 404', async () => {
    const byAdmin = await call('GET', responsiblePath(goalMainId), { token: adminA.token });
    expect(byAdmin.status).toBe(200);
    expect(dataOf(byAdmin).responsibleUserId).toBe(assignee1.userId);

    const byStaff = await call('GET', responsiblePath(goalMainId), { token: staffA.token });
    expect(byStaff.status).toBe(200);
    expect(dataOf(byStaff).responsibleUserId).toBe(assignee1.userId);

    const cross = await call('GET', responsiblePath(goalMainId), { token: staffB.token });
    expect(cross.status).toBe(404);
    expect(cross.body.code).toBe('GOAL_NOT_FOUND');
  });

  it('审计：actor=admin sub、target=GOAL，old/new 只含 responsibleUserId', async () => {
    const entries = AuditService.query(ORG_A, { action: AUDIT_ACTION, limit: 50 });
    const entry = entries.find((e) => e.targetId === goalMainId);
    expect(entry).toBeDefined();
    if (!entry) return;
    expect(entry.orgId).toBe(ORG_A);
    expect(entry.actorId).toBe(adminA.userId);
    expect(entry.actorRole).toBe('admin');
    expect(entry.targetType).toBe('GOAL');
    expect(entry.targetId).toBe(goalMainId);
    expect(JSON.parse(entry.oldValue ?? '{}')).toEqual({ responsibleUserId: null });
    expect(JSON.parse(entry.newValue ?? '{}')).toEqual({ responsibleUserId: assignee1.userId });
    expect(Object.keys(JSON.parse(entry.oldValue ?? '{}'))).toEqual(['responsibleUserId']);
    expect(Object.keys(JSON.parse(entry.newValue ?? '{}'))).toEqual(['responsibleUserId']);
  });
});

describe('A5 · admin 改派另一合法 user ⇒ GET 新值，assignedTo 不变', () => {
  it('第二次 PUT 合法 user → 200；GET 新值；assignedTo 与内容版本仍不变', async () => {
    const before = propsOf(goalMainNodeId);
    expect(before.responsibleAssignmentVersion).toBe(1);
    const gcvBefore = goalContentVersionOf(before);

    const res = await call('PUT', responsiblePath(goalMainId), {
      token: adminA.token,
      body: { responsibleUserId: assignee2.userId },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      data: { goalId: goalMainId, responsibleUserId: assignee2.userId },
    });

    const after = propsOf(goalMainNodeId);
    expect(after.responsibleUserId).toBe(assignee2.userId);
    expect(after.responsibleAssignmentVersion).toBe(2);
    expect(after.assignedTo).toBe(before.assignedTo);
    expect(stableProps(after)).toEqual(stableProps(before));
    expect(goalContentVersionOf(after)).toBe(gcvBefore);

    const read = await call('GET', responsiblePath(goalMainId), { token: staffA.token });
    expect(read.status).toBe(200);
    expect(dataOf(read).responsibleUserId).toBe(assignee2.userId);

    const entries = AuditService.query(ORG_A, { action: AUDIT_ACTION, limit: 50 });
    const reassign = entries.find((e) =>
      e.targetId === goalMainId && e.newValue === JSON.stringify({ responsibleUserId: assignee2.userId }));
    expect(reassign).toBeDefined();
    if (reassign) {
      expect(JSON.parse(reassign.oldValue ?? '{}')).toEqual({ responsibleUserId: assignee1.userId });
    }
  });
});

describe('A5b · 同值再指派不改 responsibleAssignmentVersion（#609）', () => {
  it('同值 PUT → 200；版本仍 2 不增；responsibleUserId 不变；assignedTo/content version 不变', async () => {
    const before = propsOf(goalMainNodeId);
    expect(before.responsibleUserId).toBe(assignee2.userId);
    expect(before.responsibleAssignmentVersion).toBe(2);
    const gcvBefore = goalContentVersionOf(before);

    const res = await call('PUT', responsiblePath(goalMainId), {
      token: adminA.token,
      body: { responsibleUserId: assignee2.userId },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      data: { goalId: goalMainId, responsibleUserId: assignee2.userId },
    });

    const after = propsOf(goalMainNodeId);
    expect(after.responsibleUserId).toBe(assignee2.userId);
    expect(after.responsibleAssignmentVersion).toBe(2);
    expect(after.assignedTo).toBe(before.assignedTo);
    expect(goalContentVersionOf(after)).toBe(gcvBefore);
    expect(stableProps(after)).toEqual(stableProps(before));
  });
});

describe('A3 · 非 admin 角色（manager/ga/staff/liaison）与匿名 PUT ⇒ 拒绝且不写', () => {
  it.each([
    ['manager', () => managerA],
    ['ga', () => gaA],
    ['staff', () => staffA],
    ['liaison', () => liaisonA],
  ])('%s 同 org PUT ⇒ 403 RBAC_DENIED，不写', async (_role, actorOf) => {
    const actor = actorOf();
    const before = propsOf(goalRejectNodeId);
    const res = await call('PUT', responsiblePath(goalRejectId), {
      token: actor.token,
      body: { responsibleUserId: assignee1.userId },
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'access denied', code: 'RBAC_DENIED' });
    expect(propsOf(goalRejectNodeId)).toEqual(before);
    expect(propsOf(goalRejectNodeId).responsibleUserId).toBeUndefined();
  });

  it('匿名 PUT ⇒ 401；无 org claim 的已验签 PUT ⇒ 403 ORG_ID_MISSING；均不写', async () => {
    const before = propsOf(goalRejectNodeId);
    const anon = await call('PUT', responsiblePath(goalRejectId), {
      body: { responsibleUserId: assignee1.userId },
    });
    expect(anon.status).toBe(401);

    const noOrgToken = tokenFor(staffA.userId, 'staff', '');
    const noOrg = await call('PUT', responsiblePath(goalRejectId), {
      token: noOrgToken,
      body: { responsibleUserId: assignee1.userId },
    });
    expect(noOrg.status).toBe(403);
    expect(noOrg.body.code).toBe('ORG_ID_MISSING');
    expect(propsOf(goalRejectNodeId)).toEqual(before);
  });

  it('异 org admin（adminB）PUT 本 org 目标 ⇒ 404 GOAL_NOT_FOUND，不写', async () => {
    const before = propsOf(goalRejectNodeId);
    const res = await call('PUT', responsiblePath(goalRejectId), {
      token: adminB.token,
      body: { responsibleUserId: assignee1.userId },
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('GOAL_NOT_FOUND');
    expect(propsOf(goalRejectNodeId)).toEqual(before);
  });
});

describe('A4 · 非法 target / 跨 org / bad body ⇒ 拒绝不写，既有 {ok:false,code,error} 形状', () => {
  it('未知 userId ⇒ 404 USER_NOT_FOUND，不写', async () => {
    const before = propsOf(goalRejectNodeId);
    const res = await call('PUT', responsiblePath(goalRejectId), {
      token: adminA.token,
      body: { responsibleUserId: 'node-608-unknown-user' },
    });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, code: 'USER_NOT_FOUND', error: 'user not found' });
    expect(propsOf(goalRejectNodeId)).toEqual(before);
  });

  it('inactive 用户 ⇒ 400 USER_INACTIVE，不写', async () => {
    const before = propsOf(goalRejectNodeId);
    const res = await call('PUT', responsiblePath(goalRejectId), {
      token: adminA.token,
      body: { responsibleUserId: inactiveA.userId },
    });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, code: 'USER_INACTIVE', error: 'user is not active' });
    expect(propsOf(goalRejectNodeId)).toEqual(before);
  });

  it('异 org 用户 ⇒ 404 USER_NOT_FOUND（同形不泄漏），不写', async () => {
    const before = propsOf(goalRejectNodeId);
    const res = await call('PUT', responsiblePath(goalRejectId), {
      token: adminA.token,
      body: { responsibleUserId: staffB.userId },
    });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, code: 'USER_NOT_FOUND', error: 'user not found' });
    expect(propsOf(goalRejectNodeId)).toEqual(before);
  });

  it('admin 跨 org goal ⇒ 404 GOAL_NOT_FOUND；异 org goal 的原 props 不变', async () => {
    const beforeB = propsOf(goalBNodeId);
    const res = await call('PUT', responsiblePath(goalBId), {
      token: adminA.token,
      body: { responsibleUserId: assignee1.userId },
    });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, code: 'GOAL_NOT_FOUND', error: 'goal not found' });
    expect(propsOf(goalBNodeId)).toEqual(beforeB);
  });

  it('不存在的 goal ⇒ 404 GOAL_NOT_FOUND', async () => {
    const res = await call('PUT', responsiblePath('goal-608-missing'), {
      token: adminA.token,
      body: { responsibleUserId: assignee1.userId },
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('GOAL_NOT_FOUND');
  });

  it.each([
    ['缺失 responsibleUserId', {}],
    ['空字符串', { responsibleUserId: '' }],
    ['全空白字符串', { responsibleUserId: '   ' }],
    ['数字', { responsibleUserId: 123 }],
    ['null', { responsibleUserId: null }],
    ['数组', { responsibleUserId: ['node-1'] }],
    ['对象', { responsibleUserId: { id: 'node-1' } }],
    ['未知字段同时出现', { responsibleUserId: 'node-1', role: 'admin' }],
    ['只带未知字段', { displayName: '李四' }],
    ['超长', { responsibleUserId: 'x'.repeat(129) }],
    ['数组 body', [{ responsibleUserId: 'node-1' }]],
  ])('bad body: %s ⇒ 400 VALIDATION_ERROR，不写', async (_label, body) => {
    const before = propsOf(goalRejectNodeId);
    const res = await call('PUT', responsiblePath(goalRejectId), { token: adminA.token, body });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
      error: expect.any(String),
    });
    expect(propsOf(goalRejectNodeId)).toEqual(before);
  });

  it('无 body ⇒ 400 VALIDATION_ERROR，不写', async () => {
    const before = propsOf(goalRejectNodeId);
    const res = await call('PUT', responsiblePath(goalRejectId), { token: adminA.token, noBody: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(propsOf(goalRejectNodeId)).toEqual(before);
  });

  it('图存储缺席 ⇒ GET/PUT 503 GRAPH_UNAVAILABLE degraded:true（不冒充成功）', async () => {
    const saved = app.locals.graphStore;
    try {
      app.locals.graphStore = undefined;
      const getMissing = await call('GET', responsiblePath(goalRejectId), { token: staffA.token });
      expect(getMissing.status).toBe(503);
      expect(getMissing.body).toEqual({
        ok: false, code: 'GRAPH_UNAVAILABLE', error: '图存储不可用', degraded: true,
      });
      const putMissing = await call('PUT', responsiblePath(goalRejectId), {
        token: adminA.token,
        body: { responsibleUserId: assignee1.userId },
      });
      expect(putMissing.status).toBe(503);
      expect(putMissing.body).toEqual({
        ok: false, code: 'GRAPH_UNAVAILABLE', error: '图存储不可用', degraded: true,
      });
    } finally {
      app.locals.graphStore = saved;
    }
    expect(propsOf(goalRejectNodeId).responsibleUserId).toBeUndefined();
  });
});

describe('goal-store helper · 错误不静默', () => {
  it('setGoalResponsibleUserId 对不存在的 goal 抛出「不存在」', () => {
    expect(() => setGoalResponsibleUserId('goal-608-helper-missing', assignee1.userId, graphStore))
      .toThrow('Goal goal-608-helper-missing 不存在');
  });

  it('所有被拒尝试后，goalReject 仍与初始 props 一致（无隐式写入）', () => {
    const after = propsOf(goalRejectNodeId);
    expect(after.responsibleUserId).toBeUndefined();
    expect(after.assignedTo).toBe('李负责人（显示名）');
    expect(after.status).toBe('active');
  });
});
