/**
 * SYNOVA-RESPONSIBLE-ACCEPTANCE-AUTH-1A（#609）— 负责人接受授权 / 永久失效矩阵。
 *
 * 真 HTTP + 真 JWT + 真 SQLite + 真 UserStore + 真 workspace-data 负责人指派路由。
 * 覆盖 #609 §7 A1–A6：
 *   A1 当前 Goal.responsibleUserId（任意角色）可接受 → 201 active
 *   A2 同部门 manager / admin / ga / staff / liaison / 同名者 / 未指派 → 403 ROLE_NOT_ALLOWED 零写
 *   A3 负责人改派 → 旧接受 outdated；改回原负责人（A→B→A）旧接受仍 outdated 不复活
 *   A4 内容版本变更 / legacy 无 responsibleAssignmentVersion 记录 → outdated
 *   A5 list/get 同 org active 已认证用户可读；跨 org 不泄漏；无 manager 门
 *   A6 幂等重放按当前状态 derive；换负责人复用旧 key → 409 IDEMPOTENCY_CONFLICT 不泄漏旧接受
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ORG, OTHER_ORG, DEPT, T0,
  createHarness, createUser, signToken, createGoalFixture, loadGoal,
  counts,
  type Harness, type GoalFixture, type HttpResult,
} from './harness';
import { goalContentVersionOf } from '../../src/services/manager-acceptance/goal-content-version';

const DECL = '本人已阅读并接受此经营目标及其当前内容版本与范围。';

let h: Harness;
let adminId: string;
let adminToken: string;

beforeEach(async () => {
  h = await createHarness();
  adminId = createUser(h, { role: 'admin', displayName: '组织管理员', department: 'dept-admin' });
  adminToken = signToken(adminId, ORG, 'admin');
});

afterEach(async () => {
  await h.close();
});

function idemKey(label: string): string {
  return `idem-609-${label}-0123456789abcdef`;
}

function bodyForVersion(version: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    goalContentVersion: version,
    declaration: DECL,
    scope: { kind: 'goal_content', goalContentVersion: version },
    ...extra,
  };
}

async function versionOf(goalId: string): Promise<string> {
  return goalContentVersionOf(await loadGoal(h, goalId));
}

async function bodyOfGoal(goalId: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return bodyForVersion(await versionOf(goalId), extra);
}

function assign(goalId: string, userId: string): Promise<HttpResult> {
  return h.call('PUT', `/api/workspace/goals/${goalId}/responsible`, {
    token: adminToken,
    body: { responsibleUserId: userId },
  });
}

function post(
  goalId: string,
  token: string,
  key: string,
  requestBody: Record<string, unknown>,
): Promise<HttpResult> {
  return h.call('POST', `/api/workspace/goals/${goalId}/acceptances`, {
    token,
    body: requestBody,
    headers: { 'Idempotency-Key': key },
  });
}

function list(goalId: string, token: string): Promise<HttpResult> {
  return h.call('GET', `/api/workspace/goals/${goalId}/acceptances`, { token });
}

function getOne(acceptanceId: string, token: string): Promise<HttpResult> {
  return h.call('GET', `/api/workspace/acceptances/${acceptanceId}`, { token });
}

function rowsOf(res: HttpResult): Array<Record<string, unknown>> {
  const data = res.body.data;
  if (!Array.isArray(data)) throw new Error(`expected data array: ${res.text}`);
  return data as Array<Record<string, unknown>>;
}

function dataOf(res: HttpResult): Record<string, unknown> {
  const data = res.body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`expected data object: ${res.text}`);
  }
  return data as Record<string, unknown>;
}

async function acceptOk(goalId: string, token: string, key: string): Promise<Record<string, unknown>> {
  const res = await post(goalId, token, key, await bodyOfGoal(goalId));
  expect(res.status).toBe(201);
  return dataOf(res);
}

describe('A1 — 当前 Goal.responsibleUserId（任意角色）可接受', () => {
  it.each(['staff', 'manager', 'ga', 'liaison', 'admin'])(
    '负责人 UserStore 合法角色 role=%s → 201 active；acceptedBy.role 仅展示；公开 acceptedBy 只四字段',
    async (role) => {
      const goal = createGoalFixture(h);
      const responsibleId = createUser(h, { role, department: DEPT, displayName: `负责人-${role}` });
      const token = signToken(responsibleId, ORG, role);
      expect((await assign(goal.goalId, responsibleId)).status).toBe(200);

      const res = await post(goal.goalId, token, idemKey(`a1-${role}`), bodyForVersion(goalContentVersionOf(goal.props)));
      expect(res.status).toBe(201);
      const data = dataOf(res);
      expect(data.status).toBe('active');
      expect(data.acceptedBy).toEqual({
        type: 'human',
        subjectId: responsibleId,
        displayName: `负责人-${role}`,
        role,
      });
      expect(Object.keys(data.acceptedBy as Record<string, unknown>).sort()).toEqual(
        ['displayName', 'role', 'subjectId', 'type'],
      );
      // 内部 responsibleAssignmentVersion 不泄漏；公开 acceptedBy 只有四字段。
      expect(res.text).not.toContain('responsibleAssignmentVersion');
      expect(res.text).not.toContain('responsibleUserId');
    },
  );
});

describe('A2 — 非负责人一律 403 ROLE_NOT_ALLOWED 且不写', () => {
  it('同部门 manager / admin / ga / staff / liaison / displayName 同名 / assignedTo 同名 / 未指派 → 403 零写', async () => {
    const responsibleId = createUser(h, { role: 'staff', department: DEPT, displayName: '负责人甲' });
    const goal = createGoalFixture(h, { ownerDeptId: DEPT, assignedTo: '王负责人' });
    expect((await assign(goal.goalId, responsibleId)).status).toBe(200);

    const attempts: Array<{ label: string; goalId: string; token: string; key: string }> = [];

    // 同部门 manager 非负责人 + admin / ga / staff / liaison（全部同部门、active）。
    for (const role of ['manager', 'admin', 'ga', 'staff', 'liaison']) {
      const uid = createUser(h, { role, department: DEPT, displayName: `${role} 非负责人` });
      attempts.push({ label: `${role} 非负责人`, goalId: goal.goalId, token: signToken(uid, ORG, role), key: idemKey(`a2-${role}`) });
    }

    // displayName 与负责人完全同名，但 subjectId 不同。
    const sameNameUid = createUser(h, { role: 'staff', department: DEPT, displayName: '负责人甲' });
    attempts.push({ label: 'displayName 与负责人同名', goalId: goal.goalId, token: signToken(sameNameUid), key: idemKey('a2-samename') });

    // displayName 与 goal.assignedTo 完全相同（显示字段不是身份）。
    const assignedToNameUid = createUser(h, { role: 'staff', department: DEPT, displayName: '王负责人' });
    attempts.push({ label: 'displayName === assignedTo', goalId: goal.goalId, token: signToken(assignedToNameUid), key: idemKey('a2-assignedname') });

    // 某人的 userId 恰好等于 goal.assignedTo：仍不是负责人。
    const assignedToIdUid = createUser(h, { role: 'staff', department: DEPT, displayName: 'assignedTo 是 userId' });
    const assignedToGoal = createGoalFixture(h, { ownerDeptId: DEPT, assignedTo: assignedToIdUid });
    attempts.push({ label: 'assignedTo === userId', goalId: assignedToGoal.goalId, token: signToken(assignedToIdUid), key: idemKey('a2-assignedid') });

    // 未指派（responsibleUserId 缺失）的 Goal：任何 active 同 org 用户都不能接受。
    const unassignedGoal = createGoalFixture(h, { ownerDeptId: DEPT, assignedTo: '王负责人' });
    const anyUid = createUser(h, { role: 'staff', department: DEPT, displayName: '普通员工' });
    attempts.push({ label: '未指派 responsibleUserId', goalId: unassignedGoal.goalId, token: signToken(anyUid), key: idemKey('a2-unassigned') });

    for (const attempt of attempts) {
      const res = await post(
        attempt.goalId,
        attempt.token,
        attempt.key,
        await bodyOfGoal(attempt.goalId),
      );
      expect(res.status, attempt.label).toBe(403);
      expect(res.body.code, attempt.label).toBe('ROLE_NOT_ALLOWED');
    }

    expect(counts(h)).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });

  it('负责人被停用（非 active）→ 403 HUMAN_ACTOR_REQUIRED，不写', async () => {
    const goal = createGoalFixture(h);
    const responsibleId = createUser(h, { role: 'staff', department: DEPT, displayName: '将被停用' });
    expect((await assign(goal.goalId, responsibleId)).status).toBe(200);
    const disabled = h.userStore.updateUser(responsibleId, { status: 'disabled' });
    expect(disabled.ok).toBe(true);

    const res = await post(
      goal.goalId,
      signToken(responsibleId),
      idemKey('a2-disabled'),
      await bodyOfGoal(goal.goalId),
    );
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HUMAN_ACTOR_REQUIRED');
    expect(counts(h)).toEqual({ acceptances: 0, idempotency: 0, audits: 0 });
  });
});

describe('A3 — 负责人改派永久失效（A→B→A 不复活）', () => {
  it('A 接受 → 改派 B（旧 A outdated）→ B 接受 → 改回 A（旧 A 仍 outdated）→ A 新建 active、最多一条 active', async () => {
    const aId = createUser(h, { role: 'staff', department: DEPT, displayName: '负责人A' });
    const bId = createUser(h, { role: 'manager', department: DEPT, displayName: '负责人B' });
    const goal = createGoalFixture(h);
    const aToken = signToken(aId, ORG, 'staff');
    const bToken = signToken(bId, ORG, 'manager');
    const contentVersion = goalContentVersionOf(goal.props);
    const assignedToBefore = goal.props.assignedTo;

    expect((await assign(goal.goalId, aId)).status).toBe(200);
    expect((await loadGoal(h, goal.goalId)).responsibleAssignmentVersion).toBe(1);
    const aFirst = await acceptOk(goal.goalId, aToken, idemKey('a3-a1'));
    const aFirstId = String(aFirst.acceptanceId);
    expect(aFirst.status).toBe('active');

    // 同值再指派：版本不增，现有 active 不变。
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    expect((await loadGoal(h, goal.goalId)).responsibleAssignmentVersion).toBe(1);
    expect(dataOf(await getOne(aFirstId, aToken)).status).toBe('active');

    // 改派 B → 版本 2；旧 A 接受立即 outdated；assignedTo / goalContentVersion 不变。
    expect((await assign(goal.goalId, bId)).status).toBe(200);
    const afterB = await loadGoal(h, goal.goalId);
    expect(afterB.responsibleUserId).toBe(bId);
    expect(afterB.responsibleAssignmentVersion).toBe(2);
    expect(afterB.assignedTo).toBe(assignedToBefore);
    expect(goalContentVersionOf(afterB)).toBe(contentVersion);
    expect(dataOf(await getOne(aFirstId, aToken)).status).toBe('outdated');
    expect(rowsOf(await list(goal.goalId, aToken)).filter(row => row.status === 'active')).toHaveLength(0);

    // 旧负责人 A 不能再接受 → 403，不写。
    const beforeRejectedRetry = counts(h);
    const aRetry = await post(goal.goalId, aToken, idemKey('a3-a-retry'), bodyForVersion(contentVersion));
    expect(aRetry.status).toBe(403);
    expect(aRetry.body.code).toBe('ROLE_NOT_ALLOWED');
    expect(counts(h)).toEqual(beforeRejectedRetry);

    // B（新负责人）可接受 → active。
    const bAccept = await acceptOk(goal.goalId, bToken, idemKey('a3-b'));
    const bAcceptId = String(bAccept.acceptanceId);
    expect(bAccept.status).toBe('active');

    // 再改回 A → 版本 3；旧 A 同 subjectId 但版本不符，仍 outdated，不得复活。
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    const backToA = await loadGoal(h, goal.goalId);
    expect(backToA.responsibleUserId).toBe(aId);
    expect(backToA.responsibleAssignmentVersion).toBe(3);
    expect(goalContentVersionOf(backToA)).toBe(contentVersion);
    expect(dataOf(await getOne(aFirstId, aToken)).status).toBe('outdated');
    expect(dataOf(await getOne(bAcceptId, bToken)).status).toBe('outdated');
    expect(rowsOf(await list(goal.goalId, aToken)).filter(row => row.status === 'active')).toHaveLength(0);

    // A 必须新建接受（旧 A 永不复活）；新建后恰一条 active。
    const aSecond = await acceptOk(goal.goalId, aToken, idemKey('a3-a2'));
    const aSecondId = String(aSecond.acceptanceId);
    expect(aSecond.status).toBe('active');
    expect(dataOf(await getOne(aFirstId, aToken)).status).toBe('outdated');
    const finalRows = rowsOf(await list(goal.goalId, aToken));
    const activeRows = finalRows.filter(row => row.status === 'active');
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0].acceptanceId).toBe(aSecondId);
    expect(finalRows.map(row => row.acceptanceId)).toEqual(expect.arrayContaining([aFirstId, bAcceptId, aSecondId]));
  });

  it('改派后无 active 时，带旧 outdated accept 的 supersedesAcceptanceId 合法 → 201 active', async () => {
    const aId = createUser(h, { role: 'staff', displayName: '被改派人' });
    const bId = createUser(h, { role: 'staff', displayName: '新负责人' });
    const goal = createGoalFixture(h);
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    const aAccept = await acceptOk(goal.goalId, signToken(aId), idemKey('a3-sup-a'));
    expect((await assign(goal.goalId, bId)).status).toBe(200);

    const res = await post(goal.goalId, signToken(bId), idemKey('a3-sup-b'), {
      ...(await bodyOfGoal(goal.goalId)),
      supersedesAcceptanceId: String(aAccept.acceptanceId),
    });
    expect(res.status).toBe(201);
    expect(dataOf(res).status).toBe('active');
    expect(dataOf(res).supersedesAcceptanceId).toBe(aAccept.acceptanceId);
    expect(dataOf(await getOne(String(aAccept.acceptanceId), signToken(bId))).status).toBe('superseded');
  });
});

describe('A4 — 内容版本变更 / legacy 无版本记录 → outdated', () => {
  it('内容变更 → 旧接受 outdated（负责人版本不变）；当前负责人可按新内容版本重新接受', async () => {
    const aId = createUser(h, { role: 'staff', displayName: '负责人甲' });
    const token = signToken(aId);
    const goal = createGoalFixture(h);
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    const first = await acceptOk(goal.goalId, token, idemKey('a4-content-first'));
    const firstId = String(first.acceptanceId);
    const responsibleVersionBefore = (await loadGoal(h, goal.goalId)).responsibleAssignmentVersion;

    const changed = { ...(await loadGoal(h, goal.goalId)), title: '内容版本已变更' };
    h.store.updateNode(goal.nodeId, changed, 'growth');
    const newVersion = await versionOf(goal.goalId);
    expect(newVersion).not.toBe(goalContentVersionOf(goal.props));
    expect((await loadGoal(h, goal.goalId)).responsibleAssignmentVersion).toBe(responsibleVersionBefore);
    expect(dataOf(await getOne(firstId, token)).status).toBe('outdated');

    const second = await post(goal.goalId, token, idemKey('a4-content-second'), bodyForVersion(newVersion));
    expect(second.status).toBe(201);
    expect(dataOf(second).status).toBe('active');
    expect(dataOf(await getOne(firstId, token)).status).toBe('outdated');
  });

  it('legacy 无 responsibleAssignmentVersion 的接受（即使 subject/内容都匹配）→ outdated、不 active；可新建接受', async () => {
    const aId = createUser(h, { role: 'staff', displayName: '负责人甲' });
    const token = signToken(aId);
    const goal = createGoalFixture(h);
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    const version = await versionOf(goal.goalId);
    const legacyId = `mac_${'a'.repeat(32)}`;
    h.db.prepare(
      `INSERT INTO manager_acceptances (
        acceptance_id, org_id, goal_id, goal_content_version, accepted_by_json,
        accepted_at, declaration, scope_json, supersedes_acceptance_id, created_at, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'synova')`,
    ).run(
      legacyId, ORG, goal.goalId, version,
      JSON.stringify({ type: 'human', subjectId: aId, displayName: '负责人甲', role: 'staff' }),
      new Date(T0).toISOString(), DECL,
      JSON.stringify({ kind: 'goal_content', goalContentVersion: version }),
      new Date(T0).toISOString(),
    );

    const legacyRead = await getOne(legacyId, token);
    expect(legacyRead.status).toBe(200);
    expect(dataOf(legacyRead).status).toBe('outdated');
    expect(rowsOf(await list(goal.goalId, token)).filter(row => row.status === 'active')).toHaveLength(0);

    // legacy outdated → 不挡新接受（无 ALREADY_ACCEPTED），新接受 active 后 legacy 仍 outdated。
    const fresh = await acceptOk(goal.goalId, token, idemKey('a4-legacy-fresh'));
    expect(fresh.status).toBe('active');
    expect(dataOf(await getOne(legacyId, token)).status).toBe('outdated');
  });
});

describe('A5 — 同 org active 已认证用户可读；跨 org 不泄漏；无 manager 门', () => {
  it('staff/ga/manager/liaison/admin 等他部门同 org 用户可 list/get；跨 org 404 不泄漏；非 active / 匿名拒绝', async () => {
    const responsibleId = createUser(h, { role: 'staff', displayName: '负责人甲' });
    const token = signToken(responsibleId);
    const goal = createGoalFixture(h);
    expect((await assign(goal.goalId, responsibleId)).status).toBe(200);
    const created = await acceptOk(goal.goalId, token, idemKey('a5-read'));
    const acceptanceId = String(created.acceptanceId);

    for (const role of ['staff', 'ga', 'manager', 'liaison', 'admin']) {
      const readerId = createUser(h, { role, department: 'dept-other-609', displayName: `读者-${role}` });
      const readerToken = signToken(readerId, ORG, role);
      const one = await getOne(acceptanceId, readerToken);
      expect(one.status, `${role} get`).toBe(200);
      expect(dataOf(one).acceptanceId).toBe(acceptanceId);
      const all = await list(goal.goalId, readerToken);
      expect(all.status, `${role} list`).toBe(200);
      expect(rowsOf(all).map(row => row.acceptanceId)).toContain(acceptanceId);
    }

    // 跨 org 不泄漏（同形 404；响应不含 acceptanceId 或 goal 标题）。
    const outsider = createUser(h, { role: 'admin', orgId: OTHER_ORG, department: DEPT, displayName: '别组织管理员' });
    const outsiderToken = signToken(outsider, OTHER_ORG, 'admin');
    const crossGet = await getOne(acceptanceId, outsiderToken);
    expect(crossGet.status).toBe(404);
    expect(crossGet.body.code).toBe('ACCEPTANCE_NOT_FOUND');
    expect(crossGet.text).not.toContain(acceptanceId);
    expect(crossGet.text).not.toContain('提升到岗人数');
    const crossList = await list(goal.goalId, outsiderToken);
    expect(crossList.status).toBe(404);
    expect(crossList.body.code).toBe('GOAL_NOT_FOUND');
    expect(crossList.text).not.toContain('提升到岗人数');

    // 非 active / 未认证 / 未知 id。
    const inactiveId = createUser(h, { role: 'staff', department: DEPT, displayName: '停用读者' });
    expect(h.userStore.updateUser(inactiveId, { status: 'disabled' }).ok).toBe(true);
    const inactiveRead = await getOne(acceptanceId, signToken(inactiveId));
    expect(inactiveRead.status).toBe(403);
    expect(inactiveRead.body.code).toBe('HUMAN_ACTOR_REQUIRED');
    const anon = await getOne(acceptanceId, '');
    expect([401, 403]).toContain(anon.status);
    expect((await getOne('mac_does_not_exist_609', token)).status).toBe(404);
  });
});

describe('A6 — 幂等 / 换负责人复用旧 key', () => {
  it('同一负责人同 key 同 body 重放 → 201 同对象、不新增；换负责人复用旧 key → 409 IDEMPOTENCY_CONFLICT 不泄漏', async () => {
    const aId = createUser(h, { role: 'staff', displayName: '负责人A' });
    const bId = createUser(h, { role: 'manager', displayName: '负责人B' });
    const goal = createGoalFixture(h);
    const aToken = signToken(aId);
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    const requestBody = await bodyOfGoal(goal.goalId);

    const first = await post(goal.goalId, aToken, idemKey('a6-shared'), requestBody);
    expect(first.status).toBe(201);
    const firstId = String(dataOf(first).acceptanceId);
    const afterFirst = counts(h);

    const replay = await post(goal.goalId, aToken, idemKey('a6-shared'), requestBody);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(dataOf(replay).acceptanceId).toBe(firstId);
    expect(dataOf(replay).status).toBe('active');
    expect(counts(h)).toEqual(afterFirst);

    // 改派 B：B 复用 A 的旧 key + 同 body → 409，不能拿到 A 的旧接受。
    expect((await assign(goal.goalId, bId)).status).toBe(200);
    const beforeB = counts(h);
    const conflict = await post(goal.goalId, signToken(bId, ORG, 'manager'), idemKey('a6-shared'), requestBody);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.text).not.toContain(firstId);
    expect(counts(h)).toEqual(beforeB);

    // B 用新 key 可正常接受（旧 A 已 outdated，无 active）。
    const bAccept = await post(goal.goalId, signToken(bId, ORG, 'manager'), idemKey('a6-b'), requestBody);
    expect(bAccept.status).toBe(201);
    expect(dataOf(bAccept).status).toBe('active');
  });

  it('A→B→A 后 A 复用旧 key（负责人版本已变）→ 409，不返回旧接受', async () => {
    const aId = createUser(h, { role: 'staff', displayName: '负责人A' });
    const bId = createUser(h, { role: 'staff', displayName: '负责人B' });
    const goal = createGoalFixture(h);
    const aToken = signToken(aId);
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    const requestBody = await bodyOfGoal(goal.goalId);
    const first = await post(goal.goalId, aToken, idemKey('a6-aba'), requestBody);
    expect(first.status).toBe(201);
    const firstId = String(dataOf(first).acceptanceId);

    expect((await assign(goal.goalId, bId)).status).toBe(200);
    const bAccept = await post(goal.goalId, signToken(bId), idemKey('a6-aba-b'), requestBody);
    expect(bAccept.status).toBe(201);
    expect((await assign(goal.goalId, aId)).status).toBe(200);

    const before = counts(h);
    const conflict = await post(goal.goalId, aToken, idemKey('a6-aba'), requestBody);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.text).not.toContain(firstId);
    expect(counts(h)).toEqual(before);
  });

  it('内容版本变后 replay 按当前状态重新 derive（outdated）→ 201 同 acceptanceId、不新增', async () => {
    const aId = createUser(h, { role: 'staff', displayName: '负责人甲' });
    const token = signToken(aId);
    const goal = createGoalFixture(h);
    expect((await assign(goal.goalId, aId)).status).toBe(200);
    const requestBody = await bodyOfGoal(goal.goalId);
    const first = await post(goal.goalId, token, idemKey('a6-rederive'), requestBody);
    expect(first.status).toBe(201);
    const firstId = String(dataOf(first).acceptanceId);
    const before = counts(h);

    const changed = { ...(await loadGoal(h, goal.goalId)), title: '改标题触发内容版本' };
    h.store.updateNode(goal.nodeId, changed, 'growth');

    const replay = await post(goal.goalId, token, idemKey('a6-rederive'), requestBody);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(dataOf(replay).acceptanceId).toBe(firstId);
    expect(dataOf(replay).status).toBe('outdated');
    expect(counts(h)).toEqual(before);
  });
});
