/**
 * ManagerAcceptance E1–E12 / A1–A12 — 真 HTTP + 真 JWT + 真 SQLite + 真 UserStore。
 *
 * 判据源: #590 已签合约 / #596 DEV DOC V5 §6–§7。
 * 每个用例都从空 schema（reconcileSchema → v9）与独立 :memory: 库起跑。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ORG, OTHER_ORG, DEPT, OTHER_DEPT, T0,
  createHarness, createUser, signToken, createGoalFixture, loadGoal,
  countRows, counts, bodyOf,
  type Harness, type GoalFixture,
} from './harness';
import { listDecisionRows } from '../../src/l4/decision-ledger-readback';
import { goalContentVersionOf } from '../../src/services/manager-acceptance/goal-content-version';

const DECL = '本人已阅读并接受此经营目标及其当前内容版本与范围。';
const DECISION_KINDS = ['adjust_action', 'adjust_target', 'stop', 'observe'];

let h: Harness;
let managerId: string;
let managerToken: string;
let adminToken: string;
let goal: GoalFixture;
let version: string;

beforeEach(async () => {
  h = await createHarness();
  managerId = createUser(h, { displayName: '张经理', email: 'zhang.manager@example.test' });
  managerToken = signToken(managerId);
  const adminId = createUser(h, { role: 'admin', displayName: '组织管理员' });
  adminToken = signToken(adminId, ORG, 'admin');
  goal = createGoalFixture(h);
  // #609：创建授权只认当前 Goal.responsibleUserId —— 先由同 org admin 指派给本用例的负责人。
  const assigned = await h.call('PUT', `/api/workspace/goals/${goal.goalId}/responsible`, {
    token: adminToken,
    body: { responsibleUserId: managerId },
  });
  expect(assigned.status).toBe(200);
  goal.props = await loadGoal(h, goal.goalId);
  expect(goal.props.responsibleUserId).toBe(managerId);
  expect(goal.props.responsibleAssignmentVersion).toBe(1);
  const exp = await h.call('GET', `/api/workspace/goals/${goal.goalId}/experience`, { token: managerToken });
  expect(exp.status).toBe(200);
  const data = exp.body.data as Record<string, unknown>;
  version = (data.goal as Record<string, unknown>).goalContentVersion as string;
  expect(version).toMatch(/^gcv_[0-9a-f]{64}$/);
});

afterEach(async () => {
  await h.close();
});

function idemKey(label: string): string {
  return `idem-${label}-0123456789abcdef`;
}

function validBody(v = version, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    goalContentVersion: v,
    declaration: DECL,
    scope: { kind: 'goal_content', goalContentVersion: v },
    ...extra,
  };
}

function post(body: unknown, key?: string, token: string | undefined = managerToken): Promise<import('./harness').HttpResult> {
  const headers: Record<string, string> = {};
  if (key !== undefined) headers['Idempotency-Key'] = key;
  return h.call('POST', `/api/workspace/goals/${goal.goalId}/acceptances`, { token, body, headers });
}

function getOne(acceptanceId: string, token: string | undefined = managerToken) {
  return h.call('GET', `/api/workspace/acceptances/${acceptanceId}`, { token });
}

function getList(goalId: string = goal.goalId, token: string | undefined = managerToken) {
  return h.call('GET', `/api/workspace/goals/${goalId}/acceptances`, { token });
}

async function acceptOk(key: string, body: Record<string, unknown> = validBody()): Promise<Record<string, unknown>> {
  const res = await post(body, key);
  expect(res.status).toBe(201);
  return bodyOf(res);
}

async function experience(goalId: string = goal.goalId, token: string = managerToken): Promise<Record<string, unknown>> {
  const res = await h.call('GET', `/api/workspace/goals/${goalId}/experience`, { token });
  expect(res.status).toBe(200);
  return res.body.data as Record<string, unknown>;
}

function acceptanceCounts() {
  return counts(h);
}

describe('E1/A1 — 成功创建 ManagerAcceptance（真 HTTP+JWT+UserStore+SQLite）', () => {
  it('A1: POST 当前 goalContentVersion + 固定声明 + scope → 201，服务端填字段，不泄漏 token/key', async () => {
    const goalBefore = JSON.stringify(goal.props);
    const decisionsBefore = listDecisionRows(h.store, { nodeId: goal.goalId }, 'growth').entries.length;
    expect(decisionsBefore).toBe(0);

    const res = await post(validBody(), idemKey('e1'));
    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.headers.get('idempotent-replayed')).toBeNull();

    const data = bodyOf(res);
    expect(Object.keys(data).sort()).toEqual([
      'acceptanceId', 'acceptedAt', 'acceptedBy', 'createdAt', 'declaration',
      'goalContentVersion', 'goalId', 'orgId', 'scope', 'source', 'status',
    ].sort());
    expect(data.acceptanceId).toMatch(/^mac_[0-9a-f]{32}$/);
    expect(data.orgId).toBe(ORG);
    expect(data.goalId).toBe(goal.goalId);
    expect(data.goalContentVersion).toBe(version);
    expect(data.status).toBe('active');
    expect(data.source).toBe('synova');
    expect(data.acceptedAt).toBe(new Date(T0).toISOString());
    expect(data.createdAt).toBe(new Date(T0).toISOString());
    expect(data.declaration).toBe(DECL);
    expect(data.scope).toEqual({ kind: 'goal_content', goalContentVersion: version });
    expect(data.acceptedBy).toEqual({
      type: 'human',
      subjectId: managerId,
      displayName: '张经理',
      role: 'manager',
    });
    expect(Object.keys(data.acceptedBy as Record<string, unknown>).sort()).toEqual(
      ['displayName', 'role', 'subjectId', 'type'],
    );
    expect(res.text).not.toContain(managerToken);
    expect(res.text).not.toContain('idempotencyKey');
    expect(res.text).not.toContain('idempotency_key');

    // Goal / GoalDecision 未被触碰
    expect(JSON.stringify(await loadGoal(h, goal.goalId))).toBe(goalBefore);
    expect(listDecisionRows(h.store, { nodeId: goal.goalId }, 'growth').entries.length)
      .toBe(decisionsBefore);

    expect(acceptanceCounts()).toEqual({ acceptances: 1, idempotency: 1, audits: 1 });
    const audit = h.db.prepare("SELECT * FROM audit_log WHERE action = 'ManagerAcceptanceCreated'").get() as Record<string, unknown>;
    expect(audit.target_type).toBe('ManagerAcceptance');
    expect(audit.target_id).toBe(data.acceptanceId);
    const auditPayload = JSON.parse(String(audit.new_value)) as Record<string, unknown>;
    expect(auditPayload.acceptanceId).toBe(data.acceptanceId);
    expect(auditPayload.goalId).toBe(goal.goalId);
    expect(auditPayload.acceptedBy).toEqual(data.acceptedBy);
    expect(auditPayload.acceptedAt).toBe(data.acceptedAt);
    expect(typeof auditPayload.requestId).toBe('string');
  });

  it('A1 反例: 缺字段或信任 body 身份都会红 — acceptedBy 自报 → 422 VALIDATION_ERROR，零写', async () => {
    const res = await post(validBody(version, { acceptedBy: { type: 'human', subjectId: 'fake' } }), idemKey('selfreport'));
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });
});

describe('E2/A2 — GET by id + GET list', () => {
  it('A2: 读回同对象字段一致、不返 token；list 最新在前含历史/outdated/superseded', async () => {
    const created = await acceptOk(idemKey('e2'));
    const byId = await getOne(String(created.acceptanceId));
    expect(byId.status).toBe(200);
    expect(byId.body.ok).toBe(true);
    expect(byId.body.data).toEqual(created);
    expect(byId.text).not.toContain(managerToken);

    const list = await getList();
    expect(list.status).toBe(200);
    expect(list.body.ok).toBe(true);
    const listData = list.body.data as Array<Record<string, unknown>>;
    expect(listData).toHaveLength(1);
    expect(listData[0]).toEqual(created);
    expect(list.text).not.toContain(managerToken);

    // 历史：supersede 后两条均可读，最新在前，旧读回 superseded
    const second = await post(validBody(version, { supersedesAcceptanceId: created.acceptanceId }), idemKey('e2b'));
    expect(second.status).toBe(201);
    const secondData = bodyOf(second);
    const list2 = await getList();
    const rows2 = list2.body.data as Array<Record<string, unknown>>;
    expect(rows2.map(row => row.acceptanceId)).toEqual([secondData.acceptanceId, created.acceptanceId]);
    expect(rows2.map(row => row.status)).toEqual(['active', 'superseded']);
    expect((await getOne(String(created.acceptanceId))).body.data).toMatchObject({ status: 'superseded' });

    // 历史 outdated：内容改变后旧记录仍是 list 成员
    const updated = { ...goal.props, title: 'E2 新标题' };
    h.store.updateNode(goal.nodeId, updated, 'growth');
    const list3 = await getList();
    const rows3 = list3.body.data as Array<Record<string, unknown>>;
    expect(rows3).toHaveLength(2);
    expect(rows3.map(row => row.status)).toEqual(['outdated', 'superseded']);
  });

  it('A2 读取: 未知 id / 跨 org 不泄漏；同 org active 非负责人（含别部门）可读', async () => {
    const created = await acceptOk(idemKey('e2c'));
    const missing = await getOne('mac_does_not_exist');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('ACCEPTANCE_NOT_FOUND');

    const outsider = createUser(h, { orgId: OTHER_ORG, department: DEPT, displayName: '别组织经理' });
    const outsiderToken = signToken(outsider, OTHER_ORG);
    const cross = await getOne(String(created.acceptanceId), outsiderToken);
    expect(cross.status).toBe(404);
    expect(cross.body.code).toBe('ACCEPTANCE_NOT_FOUND');
    expect(cross.text).not.toContain(String(created.acceptanceId));

    // #609：读取放开到同 org active 已认证真人（无 role/department/负责人 gate）。
    const otherDept = createUser(h, { department: OTHER_DEPT, displayName: '别的部门经理' });
    const otherDeptToken = signToken(otherDept);
    const sameOrgRead = await getOne(String(created.acceptanceId), otherDeptToken);
    expect(sameOrgRead.status).toBe(200);
    expect(bodyOf(sameOrgRead).acceptanceId).toBe(created.acceptanceId);
    const sameOrgList = await getList(goal.goalId, otherDeptToken);
    expect(sameOrgList.status).toBe(200);
    expect((sameOrgList.body.data as Array<Record<string, unknown>>).map(row => row.acceptanceId))
      .toContain(created.acceptanceId);

    const listCross = await getList(goal.goalId, outsiderToken);
    expect(listCross.status).toBe(404);
    expect(listCross.body.code).toBe('GOAL_NOT_FOUND');
  });
});

describe('E3/A3 — 同 key 同规范化 body 重放', () => {
  it('重放 → 原 201、同 acceptanceId、Idempotent-Replayed:true；计数/审计不新增', async () => {
    const body = validBody();
    const first = await post(body, idemKey('e3'));
    expect(first.status).toBe(201);
    const firstData = bodyOf(first);
    expect(acceptanceCounts()).toEqual({ acceptances: 1, idempotency: 1, audits: 1 });

    // 不同 key 顺序的同一语义 body 也算同规范化 body
    const reordered = {
      scope: { goalContentVersion: version, kind: 'goal_content' },
      declaration: DECL,
      goalContentVersion: version,
    };
    const replay = await post(reordered, idemKey('e3'));
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(bodyOf(replay).acceptanceId).toBe(firstData.acceptanceId);
    expect(replay.body.data).toEqual(first.body.data);
    expect(acceptanceCounts()).toEqual({ acceptances: 1, idempotency: 1, audits: 1 });
  });
});

describe('E4/A4 — 同 key 不同 body', () => {
  it('409 IDEMPOTENCY_CONFLICT，零新增，不泄原对象', async () => {
    const first = await post(validBody(), idemKey('e4'));
    expect(first.status).toBe(201);
    const firstData = bodyOf(first);
    const before = acceptanceCounts();

    // 结构合法但 body 不同（多了一个 supersedes 指针）→ 同名 key 冲突
    const conflict = await post(validBody(version, { supersedesAcceptanceId: 'mac_other' }), idemKey('e4'));
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.text).not.toContain(String(firstData.acceptanceId));
    expect(acceptanceCounts()).toEqual(before);

    const conflict2 = await post(validBody('gcv_' + '0'.repeat(64)), idemKey('e4'));
    expect(conflict2.status).toBe(409);
    expect(conflict2.body.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(acceptanceCounts()).toEqual(before);
  });
});

describe('E5/A5 — 身份/授权 fail-closed', () => {
  it('无 token → 401 UNAUTHORIZED；未知/非 active subject → 403 HUMAN_ACTOR_REQUIRED', async () => {
    const noToken = await h.call('POST', `/api/workspace/goals/${goal.goalId}/acceptances`, {
      body: validBody(), headers: { 'Idempotency-Key': idemKey('e5-none') },
    });
    expect(noToken.status).toBe(401);
    expect(noToken.body.code).toBe('UNAUTHORIZED');

    const unknownToken = signToken('user-does-not-exist');
    const unknown = await post(validBody(), idemKey('e5-unknown'), unknownToken);
    expect(unknown.status).toBe(403);
    expect(unknown.body.code).toBe('HUMAN_ACTOR_REQUIRED');

    const disabledId = createUser(h, { status: 'disabled', displayName: '已停用' });
    const disabled = await post(validBody(), idemKey('e5-disabled'), signToken(disabledId));
    expect(disabled.status).toBe(403);
    expect(disabled.body.code).toBe('HUMAN_ACTOR_REQUIRED');

    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });

  it('非负责人 staff/admin/ga/liaison 与错部门 → 403 ROLE_NOT_ALLOWED；token org 不符 → 403 ORG_NOT_ALLOWED', async () => {
    for (const role of ['staff', 'admin', 'ga', 'liaison']) {
      const uid = createUser(h, { role, department: DEPT, displayName: `${role} user` });
      const res = await post(validBody(), idemKey(`e5-${role}`), signToken(uid, ORG, role));
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('ROLE_NOT_ALLOWED');
    }
    const wrongDeptId = createUser(h, { department: OTHER_DEPT, displayName: '别的部门经理' });
    const wrongDept = await post(validBody(), idemKey('e5-dept'), signToken(wrongDeptId));
    expect(wrongDept.status).toBe(403);
    expect(wrongDept.body.code).toBe('ROLE_NOT_ALLOWED');

    const emptyDeptId = createUser(h, { department: '', displayName: '空部门经理' });
    const emptyDept = await post(validBody(), idemKey('e5-emptydept'), signToken(emptyDeptId));
    expect(emptyDept.status).toBe(403);
    expect(emptyDept.body.code).toBe('ROLE_NOT_ALLOWED');

    const orgMismatchToken = signToken(managerId, OTHER_ORG);
    const orgMismatch = await post(validBody(), idemKey('e5-org'), orgMismatchToken);
    expect(orgMismatch.status).toBe(403);
    expect(orgMismatch.body.code).toBe('ORG_NOT_ALLOWED');

    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });

  it('跨 org 目标 → 404 GOAL_NOT_FOUND；body 自报身份 → 422 VALIDATION_ERROR；全部零写', async () => {
    const otherOrgGoal = createGoalFixture(h, { orgId: OTHER_ORG });
    const cross = await h.call('POST', `/api/workspace/goals/${otherOrgGoal.goalId}/acceptances`, {
      token: managerToken,
      body: validBody(goalContentVersionOf(otherOrgGoal.props)),
      headers: { 'Idempotency-Key': idemKey('e5-cross') },
    });
    expect(cross.status).toBe(404);
    expect(cross.body.code).toBe('GOAL_NOT_FOUND');
    expect(cross.text).not.toContain('提升到岗人数');

    const selfReport = await post(validBody(version, { acceptedBy: { type: 'human', subjectId: managerId } }), idemKey('e5-self'));
    expect(selfReport.status).toBe(422);
    expect(selfReport.body.code).toBe('VALIDATION_ERROR');

    const bodyRole = await post(validBody(version, { role: 'admin' }), idemKey('e5-rolebody'));
    expect(bodyRole.status).toBe(422);
    expect(bodyRole.body.code).toBe('VALIDATION_ERROR');

    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });

  it('JWT/UserStore role 不是授权真源：只认当前 Goal.responsibleUserId（active 同 org）', async () => {
    // JWT 的 role 是 staff，但 UserStore 记录是 manager 且是当前负责人 → 只认负责人关系，放行
    const throughRecord = await post(validBody(), idemKey('e5-recordtruth'), signToken(managerId, ORG, 'staff'));
    expect(throughRecord.status).toBe(201);
    // JWT 的 role 是 manager，但 UserStore 记录是 staff 且非负责人 → 拒绝
    const staffId = createUser(h, { role: 'staff', department: DEPT });
    const fakeManager = await post(validBody(), idemKey('e5-fakerole'), signToken(staffId, ORG, 'manager'));
    expect(fakeManager.status).toBe(403);
    expect(fakeManager.body.code).toBe('ROLE_NOT_ALLOWED');
  });
});

describe('E6/A6 — 版本冲突', () => {
  it('过期/不存在 goalContentVersion → 409 VERSION_CONFLICT，零写', async () => {
    const stale = await post(validBody('gcv_' + '0'.repeat(64)), idemKey('e6-stale'));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });

    const bogus = await post(validBody('not-a-version'), idemKey('e6-bogus'));
    expect(bogus.status).toBe(409);
    expect(bogus.body.code).toBe('VERSION_CONFLICT');
    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });
});

describe('E7/A7 — 内容变化 → 旧接受 outdated，不自动生成新接受', () => {
  it('真实内容变更后版本必变；旧接受 outdated；旧版本不可当新版本用；需真人重新接受', async () => {
    const created = await acceptOk(idemKey('e7'));
    const oldId = String(created.acceptanceId);
    const before = await experience();
    expect((before.goal as Record<string, unknown>).goalContentVersion).toBe(version);

    h.store.updateNode(goal.nodeId, { ...goal.props, title: '提升到岗人数（新版）' }, 'growth');
    const after = await experience();
    const newVersion = (after.goal as Record<string, unknown>).goalContentVersion as string;
    expect(newVersion).not.toBe(version);
    expect(newVersion).toMatch(/^gcv_[0-9a-f]{64}$/);
    expect(acceptanceCounts()).toEqual({ acceptances: 1, idempotency: 1, audits: 1 });
    expect((await getList()).body.data as Array<Record<string, unknown>>).toHaveLength(1);

    const oldRead = await getOne(oldId);
    expect((oldRead.body.data as Record<string, unknown>).status).toBe('outdated');
    expect((oldRead.body.data as Record<string, unknown>).goalContentVersion).toBe(version);

    // 旧版本仍会被 409 拒绝；不会自动当作新版本接受
    const stale = await post(validBody(version), idemKey('e7-stale'));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
    expect(acceptanceCounts().acceptances).toBe(1);

    // 无 active 时可按当前版本新建（不需要 supersedes）
    const next = await post(validBody(newVersion), idemKey('e7-next'));
    expect(next.status).toBe(201);
    expect((next.body.data as Record<string, unknown>).status).toBe('active');
    const list = (await getList()).body.data as Array<Record<string, unknown>>;
    expect(list).toHaveLength(2);
    expect(list.map(row => row.status)).toEqual(['active', 'outdated']);
    expect(list[0].goalContentVersion).toBe(newVersion);
    expect(list[1].goalContentVersion).toBe(version);
  });
});

describe('E8/A8 — Goal / GoalDecision / GoalExperience 不变', () => {
  it('接受前后 goal.status/reviewAt 原文同；decisions/readings/verification 形状不变；无 acceptances 数组', async () => {
    // 先放一条真的 GoalDecision（既有 GoalDecisionKind = adjust_action）
    const decisionBody = {
      decisionKind: 'adjust_action',
      actions: [{ text: '加投两个招聘渠道', owner: '王五', dueAt: null }],
      expected: {
        metricId: 'hiring.headcount_ontime', period: '2026-12', comparator: 'gte', target: 20, tolerance: 0,
      },
      basis: { metricId: 'hiring.headcount_ontime', period: '2026-09', value: 8 },
      reviewAt: '2026-12-31T00:00:00.000Z',
      reason: '到岗人数不足',
    };
    const decided = await h.call('POST', `/api/workspace/goals/${goal.goalId}/decisions`, {
      token: managerToken,
      body: decisionBody,
    });
    expect(decided.status).toBe(201);

    const experienceBefore = await experience();
    const propsBefore = JSON.stringify(goal.props);
    const decisionRowsBefore = listDecisionRows(h.store, { nodeId: goal.goalId }, 'growth').entries;
    expect(decisionRowsBefore.length).toBe(1);
    expect(decisionRowsBefore[0].row.decisionKind).toBe('adjust_action');

    const created = await acceptOk(idemKey('e8'));
    expect(created.status).toBe('active');

    const experienceAfter = await experience();
    expect(Object.keys(experienceAfter).sort()).toEqual([
      'acceptanceContext', 'decisions', 'evidence', 'goal', 'missingLinks', 'notes', 'recall', 'verifications',
    ]);
    expect('acceptances' in experienceAfter).toBe(false);
    expect('acceptances' in (experienceAfter.goal as Record<string, unknown>)).toBe(false);
    expect(Object.keys(experienceAfter.goal as Record<string, unknown>).sort()).toEqual(expect.arrayContaining([
      'goalId', 'orgId', 'title', 'status', 'priority', 'ownerDeptId', 'assignedTo',
      'deadline', 'createdAt', 'metrics', 'goalContentVersion',
    ]));
    expect(experienceAfter.goal).toEqual(experienceBefore.goal);
    expect(experienceAfter.decisions).toEqual(experienceBefore.decisions);
    expect(experienceAfter.evidence.readings).toEqual(experienceBefore.evidence.readings);
    expect(experienceAfter.verifications).toEqual(experienceBefore.verifications);
    expect(experienceAfter.missingLinks).toEqual(experienceBefore.missingLinks);
    expect(experienceAfter.notes).toEqual(experienceBefore.notes);

    const decisionRowsAfter = listDecisionRows(h.store, { nodeId: goal.goalId }, 'growth').entries;
    expect(decisionRowsAfter.length).toBe(decisionRowsBefore.length);
    expect(decisionRowsAfter.map(entry => entry.row.decisionKind)).toEqual(['adjust_action']);
    expect(decisionRowsAfter.some(entry => String(entry.row.decisionKind) === 'accept')).toBe(false);

    // Goal 节点 props 全同（含 status / createdAt / lastModifiedAt；Synova Goal 无 reviewAt 字段）
    expect(JSON.stringify(goal.props)).toBe(propsBefore);
    const afterProps = await (async () => (await import('./harness')).loadGoal(h, goal.goalId))();
    expect(JSON.stringify(afterProps)).toBe(propsBefore);
    expect(afterProps.status).toBe('active');
    expect('reviewAt' in afterProps).toBe(false);
    expect(afterProps.reviewAt).toBe(goal.props.reviewAt);
  });

  it('GoalDecisionKind 仍恰好 4 值（无第 5 个 accept）', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../../src/agent/goal-navigation-service.ts', import.meta.url)),
      'utf8',
    );
    const match = /export type GoalDecisionKind = ([^;]+);/.exec(src);
    expect(match).not.toBeNull();
    const values = (match?.[1] ?? '').split('|').map(part => part.trim().replace(/^'|'$/g, ''));
    expect(values).toEqual(DECISION_KINDS);
  });
});

describe('E9/A9 — 旧 c5_commitment_refs 边界', () => {
  it('Synova 无 c5_commitment_refs 表；本票没引入任何 c5 表；旧 refId 不能 GET 成 acceptance', async () => {
    const schemaBefore = JSON.stringify(h.db.prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name",
    ).all());
    expect(schemaBefore).not.toContain('c5');
    expect(schemaBefore).not.toContain('commitment_ref');

    const legacy = await getOne('ref-legacy-1');
    expect(legacy.status).toBe(404);
    expect(legacy.body.code).toBe('ACCEPTANCE_NOT_FOUND');

    const created = await acceptOk(idemKey('e9'));
    expect('isSynovaAcceptance' in created).toBe(false);
    expect(created.source).toBe('synova');

    const schemaAfter = JSON.stringify(h.db.prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name",
    ).all());
    expect(schemaAfter).toBe(schemaBefore);
    expect(schemaAfter).not.toContain('c5');
    expect(schemaAfter).not.toContain('commitment_ref');

    // 列表里除本次接受的 1 条外没有旧引用冒充的 acceptance
    const list = (await getList()).body.data as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0].acceptanceId).toBe(created.acceptanceId);
  });
});

describe('E10/A10 — supersede / active 唯一', () => {
  it('已有 active 未带指针 → 409 ALREADY_ACCEPTED；无效指针 → 409 SUPERSEDES_INVALID；合法 → 新 active 旧 superseded', async () => {
    const first = await acceptOk(idemKey('e10-first'));
    const firstId = String(first.acceptanceId);

    const noPointer = await post(validBody(), idemKey('e10-nopointer'));
    expect(noPointer.status).toBe(409);
    expect(noPointer.body.code).toBe('ALREADY_ACCEPTED');

    const badPointer = await post(validBody(version, { supersedesAcceptanceId: 'mac_nope' }), idemKey('e10-bad'));
    expect(badPointer.status).toBe(409);
    expect(badPointer.body.code).toBe('SUPERSEDES_INVALID');

    // 指向另一个 goal 的 acceptance → 无效（另一目标同样先把 manager 指为当前负责人）
    const otherGoal = createGoalFixture(h);
    const assignOther = await h.call('PUT', `/api/workspace/goals/${otherGoal.goalId}/responsible`, {
      token: adminToken,
      body: { responsibleUserId: managerId },
    });
    expect(assignOther.status).toBe(200);
    const otherAcceptedRes = await h.call('POST', `/api/workspace/goals/${otherGoal.goalId}/acceptances`, {
      token: managerToken,
      body: validBody(goalContentVersionOf(otherGoal.props)),
      headers: { 'Idempotency-Key': idemKey('e10-other') },
    });
    expect(otherAcceptedRes.status).toBe(201);
    const otherId = String(bodyOf(otherAcceptedRes).acceptanceId);
    const crossGoalPointer = await post(validBody(version, { supersedesAcceptanceId: otherId }), idemKey('e10-cross'));
    expect(crossGoalPointer.status).toBe(409);
    expect(crossGoalPointer.body.code).toBe('SUPERSEDES_INVALID');

    expect(acceptanceCounts()).toEqual({ acceptances: 2, idempotency: 2, audits: 2 });

    const second = await post(validBody(version, { supersedesAcceptanceId: firstId }), idemKey('e10-second'));
    expect(second.status).toBe(201);
    const secondData = bodyOf(second);
    expect(secondData.status).toBe('active');
    expect(secondData.supersedesAcceptanceId).toBe(firstId);

    const oldRead = await getOne(firstId);
    expect((oldRead.body.data as Record<string, unknown>).status).toBe('superseded');

    const list = (await getList()).body.data as Array<Record<string, unknown>>;
    expect(list.map(row => row.acceptanceId)).toEqual([secondData.acceptanceId, firstId]);
    expect(list.map(row => row.status)).toEqual(['active', 'superseded']);

    // 指针必须指向当前 active（不是旧 superseded）
    const stalePointer = await post(validBody(version, { supersedesAcceptanceId: firstId }), idemKey('e10-staleptr'));
    expect(stalePointer.status).toBe(409);
    expect(stalePointer.body.code).toBe('SUPERSEDES_INVALID');

    // 无 active 时（内容又变了）可带旧 outdated 记录做合法 supersedes
    h.store.updateNode(goal.nodeId, { ...goal.props, priority: 'P1' }, 'growth');
    const v2 = goalContentVersionOf({ ...goal.props, priority: 'P1' });
    expect((await getOne(String(secondData.acceptanceId))).body.data).toMatchObject({ status: 'outdated' });
    const third = await post(validBody(v2, { supersedesAcceptanceId: String(secondData.acceptanceId) }), idemKey('e10-v2'));
    expect(third.status).toBe(201);
    expect((third.body.data as Record<string, unknown>).status).toBe('active');
    expect((await getOne(String(secondData.acceptanceId))).body.data).toMatchObject({ status: 'superseded' });
  });
});

describe('E11/A11 — 校验错误（全部零写）', () => {
  it('declaration / goalContentVersion / scope 的 422 对应码', async () => {
    const noDecl = validBody();
    delete noDecl.declaration;
    expect((await post(noDecl, idemKey('e11-nodecl'))).body.code).toBe('DECLARATION_REQUIRED');
    expect((await post({ ...validBody(), declaration: '' }, idemKey('e11-emptdecl'))).body.code)
      .toBe('DECLARATION_REQUIRED');
    expect((await post({ ...validBody(), declaration: DECL + ' ' }, idemKey('e11-baddecl'))).body.code)
      .toBe('DECLARATION_MISMATCH');
    expect((await post({ ...validBody(), declaration: 'not it' }, idemKey('e11-baddecl2'))).body.code)
      .toBe('DECLARATION_MISMATCH');

    const noVersion = validBody();
    delete noVersion.goalContentVersion;
    expect((await post(noVersion, idemKey('e11-nover'))).body.code).toBe('GOAL_VERSION_REQUIRED');
    expect((await post({ ...validBody(), goalContentVersion: 42 }, idemKey('e11-numver'))).body.code)
      .toBe('GOAL_VERSION_REQUIRED');
    expect((await post({ ...validBody(), goalContentVersion: '' }, idemKey('e11-emptyver'))).body.code)
      .toBe('GOAL_VERSION_REQUIRED');

    const noScope = validBody();
    delete noScope.scope;
    expect((await post(noScope, idemKey('e11-noscope'))).body.code).toBe('SCOPE_INVALID');
    expect((await post({ ...validBody(), scope: { kind: 'goal_content' } }, idemKey('e11-nosv'))).body.code)
      .toBe('SCOPE_INVALID');
    expect((await post({ ...validBody(), scope: { kind: 'other', goalContentVersion: version } }, idemKey('e11-kind'))).body.code)
      .toBe('SCOPE_INVALID');
    expect((await post({ ...validBody(), scope: { kind: 'goal_content', goalContentVersion: 'gcv_' + '1'.repeat(64) } }, idemKey('e11-sv'))).body.code)
      .toBe('SCOPE_INVALID');
    expect((await post({ ...validBody(), scope: { kind: 'goal_content', goalContentVersion: version, extra: 1 } }, idemKey('e11-extra'))).body.code)
      .toBe('SCOPE_INVALID');

    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });

  it('body 类型 / 未知字段 / Idempotency-Key 的 400/422 对应码', async () => {
    expect((await post([validBody()], idemKey('e11-array'))).status).toBe(400);
    expect((await post([validBody()], idemKey('e11-array'))).body.code).toBe('INVALID_BODY');
    expect((await post(null, idemKey('e11-null'))).body.code).toBe('INVALID_BODY');
    expect((await post('text', idemKey('e11-str'))).body.code).toBe('INVALID_BODY');

    expect((await post(validBody(version, { acceptedBy: {} }), idemKey('e11-acceptedby'))).body.code).toBe('VALIDATION_ERROR');
    expect((await post(validBody(version, { status: 'active' }), idemKey('e11-status'))).body.code).toBe('VALIDATION_ERROR');
    expect((await post(validBody(version, { unknownField: 1 }), idemKey('e11-unknown'))).body.code).toBe('VALIDATION_ERROR');

    const noKey = await h.call('POST', `/api/workspace/goals/${goal.goalId}/acceptances`, {
      token: managerToken, body: validBody(),
    });
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const shortKey = await post(validBody(), 'short');
    expect(shortKey.status).toBe(400);
    expect(shortKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const badCharKey = await post(validBody(), 'idem-bad-char-!!!!-0123456789');
    expect(badCharKey.status).toBe(400);
    expect(badCharKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const invalidJson = await h.call('POST', `/api/workspace/goals/${goal.goalId}/acceptances`, {
      token: managerToken,
      rawBody: '{"goalContentVersion":',
      headers: { 'Idempotency-Key': idemKey('e11-json') },
    });
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body.code).toBe('INVALID_JSON');
    expect(invalidJson.body.error).toBeTypeOf('string');

    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });
});

describe('E12/A12 — 并发、写失败、全局限流', () => {
  it('并发同 key → 两 201 同对象，只一条 acceptance + 一条审计；一个重放头', async () => {
    const body = validBody();
    const [a, b] = await Promise.all([post(body, idemKey('e12-same')), post(body, idemKey('e12-same'))]);
    expect([a.status, b.status].sort()).toEqual([201, 201]);
    const ad = bodyOf(a);
    const bd = bodyOf(b);
    expect(ad.acceptanceId).toBe(bd.acceptanceId);
    expect(ad).toEqual(bd);
    const replays = [a, b].filter(res => res.headers.get('idempotent-replayed') === 'true');
    expect(replays).toHaveLength(1);
    expect(acceptanceCounts()).toEqual({ acceptances: 1, idempotency: 1, audits: 1 });
  });

  it('并发不同 key 抢 active → 只一条 active，另一个 409 ALREADY_ACCEPTED', async () => {
    const [a, b] = await Promise.all([post(validBody(), idemKey('e12-a')), post(validBody(), idemKey('e12-b'))]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.code).toBe('ALREADY_ACCEPTED');
    expect(acceptanceCounts()).toEqual({ acceptances: 1, idempotency: 1, audits: 1 });
    const list = (await getList()).body.data as Array<Record<string, unknown>>;
    expect(list.filter(row => row.status === 'active')).toHaveLength(1);
  });

  it('写失败 → 5xx ACCEPTANCE_WRITE_FAILED，事务回滚零半条（acceptance/idempotency/audit 均 0）', async () => {
    // 在事务内“acceptance 已 insert、随后 idempotency insert 失败”处注入失败，证明回滚不到半条
    h.db.exec(`
      CREATE TRIGGER manager_acceptance_test_fail
      BEFORE INSERT ON manager_acceptance_idempotency
      BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;
    `);
    const failed = await post(validBody(), idemKey('e12-fail'));
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(failed.status).toBeLessThan(600);
    expect(failed.body.code).toBe('ACCEPTANCE_WRITE_FAILED');
    expect(failed.text).not.toContain('injected');
    expect(failed.text).not.toContain(managerToken);
    expect(failed.text).not.toContain('sqlite');
    expect(acceptanceCounts()).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });

    h.db.exec('DROP TRIGGER manager_acceptance_test_fail');
    const ok = await post(validBody(), idemKey('e12-fail'));
    expect(ok.status).toBe(201);
    expect(acceptanceCounts()).toEqual({ acceptances: 1, idempotency: 1, audits: 1 });
  });

  it('全局固定窗口限流 → 429 RATE_LIMITED；零新增（复用既有 middleware）', async () => {
    const small = await createHarness({ rateMax: 2 });
    try {
      const uid = createUser(small, { displayName: '限流经理' });
      const token = signToken(uid);
      const g = createGoalFixture(small);
      const v = goalContentVersionOf(g.props);
      const body = {
        goalContentVersion: v,
        declaration: DECL,
        scope: { kind: 'goal_content', goalContentVersion: v },
      };
      const path = `/api/workspace/goals/${g.goalId}/acceptances`;
      const r1 = await small.call('GET', path, { token });
      expect(r1.status).toBe(200);
      const r2 = await small.call('GET', path, { token });
      expect(r2.status).toBe(200);
      const r3 = await small.call('GET', path, { token });
      expect(r3.status).toBe(429);
      expect(r3.body.code).toBe('RATE_LIMITED');
      expect(countRows(small, 'manager_acceptances')).toBe(0);

      // 用独立 key 也会被限流挡在路由之前
      const r4 = await small.call('POST', path, {
        token, body, headers: { 'Idempotency-Key': idemKey('e12-rate') },
      });
      expect(r4.status).toBe(429);
      expect(countRows(small, 'manager_acceptances')).toBe(0);
    } finally {
      await small.close();
    }
  });
});

describe('A13 — experience 暴露权威 goalContentVersion', () => {
  it('两次读取同值；元数据变化不改；内容变化必改；不是 COS sha256 指纹', async () => {
    const first = await experience();
    const second = await experience();
    const v1 = (first.goal as Record<string, unknown>).goalContentVersion;
    const v2 = (second.goal as Record<string, unknown>).goalContentVersion;
    expect(v1).toBe(version);
    expect(v2).toBe(v1);
    expect(String(v1)).toMatch(/^gcv_[0-9a-f]{64}$/);
    expect(String(v1).startsWith('sha256-')).toBe(false);

    // 仅非内容元数据变更 → 版本不变
    h.store.updateNode(goal.nodeId, { status: 'paused', lastModifiedAt: '2030-01-01T00:00:00.000Z' }, 'growth');
    const afterMeta = await experience();
    expect((afterMeta.goal as Record<string, unknown>).goalContentVersion).toBe(v1);

    // 内容变更（metrics.targetValue）→ 版本必变
    const beforeContent = await loadGoal(h, goal.goalId);
    const changedMetrics = [{ ...((beforeContent.metrics as Array<Record<string, unknown>>)[0]), targetValue: 60 }];
    h.store.updateNode(goal.nodeId, { ...beforeContent, metrics: changedMetrics }, 'growth');
    const afterContent = await experience();
    expect((afterContent.goal as Record<string, unknown>).goalContentVersion).not.toBe(v1);
  });
});

describe('A2/v1 — 没有 PUT/PATCH/DELETE 或别名路由', () => {
  it('只存在 create-only 三条路由；改删路径 404', async () => {
    const created = await acceptOk(idemKey('e2-method'));
    const id = String(created.acceptanceId);
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await h.call(method, `/api/workspace/acceptances/${id}`, { token: managerToken, body: {} });
      expect(res.status).toBe(404);
    }
    const alias = await h.call('POST', `/api/workspace/acceptances/${id}`, { token: managerToken, body: {} });
    expect(alias.status).toBe(404);
    // 原记录仍在，且状态仍 active
    const still = await getOne(id);
    expect(still.status).toBe(200);
    expect((still.body.data as Record<string, unknown>).status).toBe('active');
  });
});
