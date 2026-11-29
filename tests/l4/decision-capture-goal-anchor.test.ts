import { describe, expect, it } from 'vitest';
import { captureDecision, type DecisionLedgerRow } from '../../src/l4/decision-capture';

interface Edge { type: string; props: Record<string, unknown> }

function makeStore(goalExists = true) {
  const edges: Edge[] = [];
  const queries: Array<{ type: string; filters?: Record<string, unknown>; graph?: string }> = [];
  return {
    edges,
    queries,
    queryNodes(type: string, filters?: Record<string, unknown>, graph?: string) {
      queries.push({ type, filters, graph });
      return goalExists && type === 'GOAL' && filters?.goalId === 'goal-1' ? [{ id: 'node-real-id' }] : [];
    },
    createEdge(type: string, _from: string, _to: string, _weight?: number, props?: Record<string, unknown>) {
      edges.push({ type, props: props ?? {} });
      return 'edge-goal-1';
    },
  };
}

describe('#1537 GOAL 锚定决策台账', () => {
  it('按 props.goalId 校验 GOAL，并原样保存新增顶层字段', () => {
    const store = makeStore();
    const input = {
      nodeId: 'goal-1', userId: 'u-1', role: 'ga', action: 'confirmed' as const,
      context: { orgId: 'org-1', goalId: 'goal-1', summary: '加投渠道' },
      output: { kind: 'goal-decision', ref: 'goal-decision:goal-1:1:abc' },
      goalId: 'goal-1', orgId: 'org-1', decisionKind: 'adjust_action' as const,
      actions: [{ text: '加投两个渠道', owner: '王五', dueAt: null }],
      expected: { metricId: 'hiring.headcount_ontime', period: '2026-12', comparator: 'gte' as const, target: 20, tolerance: 0 },
      basis: { metricId: 'hiring.headcount_ontime', period: '2026-09', value: 8 },
      reviewAt: '2027-01-15T00:00:00.000Z',
    };
    const result = captureDecision(store, 'growth', input);
    expect(result.recorded).toBe(true);
    expect(result.edgeId).toBe('edge-goal-1');
    expect(store.queries).toEqual([{ type: 'GOAL', filters: { goalId: 'goal-1' }, graph: 'growth' }]);
    expect(store.edges).toHaveLength(1);
    const row = JSON.parse(String(store.edges[0].props.ledger)) as DecisionLedgerRow;
    expect(row).toMatchObject({
      goalId: 'goal-1', orgId: 'org-1', decisionKind: 'adjust_action',
      actions: input.actions, expected: input.expected, basis: input.basis, reviewAt: input.reviewAt,
    });
  });

  it('GOAL 不存在时零写入；既有非 GOAL 锚查询语义不变', () => {
    const missing = makeStore(false);
    expect(captureDecision(missing, 'growth', {
      nodeId: 'goal-1', goalId: 'goal-1', userId: 'u-1', action: 'confirmed',
    }).recorded).toBe(false);
    expect(missing.edges).toHaveLength(0);

    const legacy = makeStore(false);
    legacy.queryNodes = (type: string) => type === 'outcome/risk' ? [{ id: 'rc-1' }] : [];
    expect(captureDecision(legacy, 'org-1', {
      nodeId: 'rc-1', userId: 'u-1', action: 'confirmed', output: 'legacy-1',
    }).recorded).toBe(true);
  });
});
