import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteGraphStore } from '../../src/adapters/sqlite-graph-store';
import { createGoalNavigationPort, type GoalNavigationStore } from '../../src/deploy/goal-navigation-port';
import { createDecisionCapturePort, createDecisionLedgerReaderPort } from '../../src/deploy/bootstrap';
import { captureDecision, type DecisionInput, type DecisionResult } from '../../src/l4/decision-capture';
import { listDecisionRows } from '../../src/l4/decision-ledger-readback';
import type { GoalDecisionInput } from '../../src/agent/goal-navigation-service';
import type { Clock } from '../../src/services/clock';
import { recordOutcomeVerification } from '../../src/sentinel/outcome-verification';

const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const clock: Clock = { now: () => NOW, nowIso: () => '2026-12-01T00:00:00.000Z' };
const dbs: Database.Database[] = [];

function goalProps(orgId = 'org-a') {
  return {
    goalId: 'goal-1', orgId, title: '到岗人数', status: 'active', priority: 'P0',
    ownerDeptId: 'dept-hr', deadline: '2027-01-01T00:00:00.000Z',
    createdAt: '2026-11-01T00:00:00.000Z', assignedTo: 'u-owner',
    metrics: [{
      metricId: 'hiring.headcount_ontime', metricName: '到岗人数', currentValue: 999,
      targetValue: 50, unit: '人', computeContractId: 'compute-hiring',
    }],
  };
}

function fixture() {
  const db = new Database(':memory:');
  dbs.push(db);
  const store = new SqliteGraphStore(db, { standardKeyGuard: false });
  store.createNode('GOAL', goalProps(), 'growth');
  const decisionCapture = createDecisionCapturePort(store, 'growth');
  const ledgerReader = createDecisionLedgerReaderPort(store, 'growth');
  if (!decisionCapture || !ledgerReader) throw new Error('测试装配失败');
  return {
    db,
    store,
    decisionCapture,
    ledgerReader,
    port: createGoalNavigationPort({ store, db, clock, decisionCapture, ledgerReader }),
  };
}

const decisionInput: GoalDecisionInput = {
  decisionKind: 'adjust_action',
  actions: [{ text: '加投两个渠道', owner: '王五', dueAt: null }],
  expected: { metricId: 'hiring.headcount_ontime', period: '2026-12', comparator: 'gte', target: 20, tolerance: 0 },
  basis: { metricId: 'hiring.headcount_ontime', period: '2026-09', value: 8 },
  reviewAt: '2026-12-31T00:00:00.000Z',
  reason: '当前到岗不足',
};

function failingStore(): GoalNavigationStore {
  return {
    queryNodesStrict() { throw new Error('graph query unavailable'); },
    createEdge() { throw new Error('must not write'); },
    queryEdges() { return []; },
  };
}

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close();
});

describe('#1537 组合根故障与形状', () => {
  it('store 未注入为 GRAPH_UNAVAILABLE；严格查询失败对所有写读均为 503 且零写入', async () => {
    const { db, decisionCapture, ledgerReader } = fixture();
    const absent = createGoalNavigationPort({ db, clock, decisionCapture, ledgerReader });
    const missing = await absent.readExperience({ orgId: 'org-a', goalId: 'goal-1' });
    expect(missing).toMatchObject({ ok: false, code: 'GRAPH_UNAVAILABLE', httpStatus: 503 });

    const port = createGoalNavigationPort({ store: failingStore(), db, clock, decisionCapture, ledgerReader });
    const results = await Promise.all([
      port.readExperience({ orgId: 'org-a', goalId: 'goal-1' }),
      port.recordDecision({ orgId: 'org-a', goalId: 'goal-1', actor: { userId: 'u1', role: 'ga' }, decision: decisionInput }),
      port.recordReading({ orgId: 'org-a', goalId: 'goal-1', actor: { userId: 'u1' }, reading: {
        metricId: 'hiring.headcount_ontime', period: '2026-12', value: 18,
        observedAt: '2026-12-01T00:00:00.000Z', evidenceRef: 'manual-evidence',
      } }),
      port.verifyDecision({ orgId: 'org-a', goalId: 'goal-1', rowId: 'row-x', actor: { userId: 'u1' }, explanation: ['x'] }),
    ]);
    for (const result of results) expect(result).toMatchObject({ ok: false, code: 'GRAPH_UNAVAILABLE', httpStatus: 503 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM graph_triples').get()).toMatchObject({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM metric_observations').get()).toMatchObject({ n: 0 });
  });

  it('严格读命中但 E1 必填字段缺失为 GOAL_SHAPE_INVALID 500', async () => {
    const { db, decisionCapture, ledgerReader } = fixture();
    const store: GoalNavigationStore = {
      queryNodesStrict: () => [{ id: 'node-1', type: 'GOAL', props: { goalId: 'goal-1' } }],
      createEdge: () => 'edge-unused', queryEdges: () => [],
    };
    const port = createGoalNavigationPort({ store, db, clock, decisionCapture, ledgerReader });
    expect(await port.readExperience({ orgId: 'org-a', goalId: 'goal-1' }))
      .toMatchObject({ ok: false, code: 'GOAL_SHAPE_INVALID', httpStatus: 500 });
  });

  it('读数端口失败为 200 等价的 ok+degraded，目标与决定仍可读', async () => {
    const f = fixture();
    const wrote = await f.port.recordDecision({ orgId: 'org-a', goalId: 'goal-1', actor: { userId: 'u1', role: 'ga' }, decision: decisionInput });
    expect(wrote.ok).toBe(true);
    f.db.exec('DROP TABLE metric_observations');
    const result = await f.port.readExperience({ orgId: 'org-a', goalId: 'goal-1' });
    expect(result).toMatchObject({ ok: true, degraded: true });
    if (result.ok) {
      expect(result.data.goal.goalId).toBe('goal-1');
      expect(result.data.decisions).toHaveLength(1);
      expect(result.data.evidence.readings).toEqual([]);
      expect(result.errors?.some(error => error.startsWith('READINGS_READ_FAILED:'))).toBe(true);
    }
  });
});

describe('#1537 captureDecision recorded:false 映射', () => {
  const outcomes: Array<{ name: string; outcome: DecisionResult; code: string; httpStatus: number }> = [
    { name: '静默修改', outcome: { recorded: false, silentModification: true, error: 'silent' }, code: 'DECISION_SILENT_MODIFICATION_REJECTED', httpStatus: 409 },
    { name: '内部节点不存在仍为写故障', outcome: { recorded: false, error: '节点 goal-1 不存在' }, code: 'DECISION_WRITE_FAILED', httpStatus: 503 },
    { name: '其他失败', outcome: { recorded: false, error: 'sqlite busy', degraded: true }, code: 'DECISION_WRITE_FAILED', httpStatus: 503 },
  ];
  for (const item of outcomes) {
    it(`${item.name}不得返回成功`, async () => {
      const f = fixture();
      const capture = () => async (_decision: DecisionInput) => item.outcome;
      const port = createGoalNavigationPort({
        store: f.store, db: f.db, clock, decisionCapture: capture, ledgerReader: f.ledgerReader,
      });
      const result = await port.recordDecision({ orgId: 'org-a', goalId: 'goal-1', actor: { userId: 'u1', role: 'ga' }, decision: decisionInput });
      expect(result).toMatchObject({ ok: false, code: item.code, httpStatus: item.httpStatus });
    });
  }
});

describe('#1537 租户二次过滤与④c写失败', () => {
  it('他租户④b/④c行被丢弃并点名，不进入决定、回验或召回', async () => {
    const f = fixture();
    for (const orgId of ['org-a', 'org-b']) {
      const input: DecisionInput = {
        ...decisionInput,
        nodeId: 'goal-1', userId: `u-${orgId}`, role: 'ga', action: 'confirmed',
        context: { orgId, goalId: 'goal-1', summary: decisionInput.reason },
        output: { kind: 'goal-decision', ref: `goal-decision:${orgId}` },
        goalId: 'goal-1', orgId,
      };
      expect(captureDecision(f.store, 'growth', input).recorded).toBe(true);
    }
    const rows = listDecisionRows(f.store, { nodeId: 'goal-1' }, 'growth').entries;
    for (const entry of rows) {
      const orgId = entry.row.orgId ?? 'missing';
      recordOutcomeVerification(f.store, {
        goalId: 'goal-1', decisionRowId: entry.row.rowId, orgId, actorId: `u-${orgId}`,
        expected: decisionInput.expected, basis: decisionInput.basis ?? null,
        observed: { value: 18, readingId: 1, observedAt: '2026-12-31T00:00:00.000Z', evidenceRef: 'e' },
        result: { verdict: 'deviation', comparison: { delta: -2, deltaPct: -10 }, gaps: [] },
        alternativeExplanations: ['合成样例'], now: NOW, nowIso: clock.nowIso(),
      });
    }
    const result = await f.port.readExperience({ orgId: 'org-a', goalId: 'goal-1' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.decisions.map(row => row.decidedBy)).toEqual(['u-org-a']);
      expect(result.data.verifications.map(row => row.orgId)).toEqual(['org-a']);
      expect(result.data.recall.negative).toHaveLength(1);
      expect(result.errors?.filter(error => error.startsWith('TENANT_MISMATCH_DROPPED:'))).toHaveLength(2);
    }
  });

  it('④c createEdge 抛错映射 VERIFICATION_WRITE_FAILED，且不伪成功', async () => {
    const f = fixture();
    const decision = await f.port.recordDecision({ orgId: 'org-a', goalId: 'goal-1', actor: { userId: 'u1', role: 'ga' }, decision: decisionInput });
    if (!decision.ok) throw new Error('夹具决定未落账');
    const broken: GoalNavigationStore = {
      queryNodesStrict: f.store.queryNodesStrict.bind(f.store),
      queryEdges: f.store.queryEdges.bind(f.store),
      createEdge: () => { throw new Error('verification store busy'); },
    };
    const expiredClock: Clock = {
      now: () => Date.parse('2027-01-01T00:00:00.000Z'),
      nowIso: () => '2027-01-01T00:00:00.000Z',
    };
    const port = createGoalNavigationPort({
      db: f.db, clock: expiredClock, decisionCapture: f.decisionCapture, ledgerReader: f.ledgerReader, store: broken,
    });
    const result = await port.verifyDecision({
      orgId: 'org-a', goalId: 'goal-1', rowId: decision.data.rowId,
      actor: { userId: 'u1' }, explanation: ['跨春节'],
    });
    expect(result).toMatchObject({ ok: false, code: 'VERIFICATION_WRITE_FAILED', httpStatus: 503 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM graph_triples WHERE predicate = 'OUTCOME_VERIFIED'").get()).toMatchObject({ n: 0 });
  });
});
