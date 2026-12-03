import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchExperience,
  fetchGoals,
  postDecision,
  postReading,
  postVerification,
  type GoalDecision,
  type GoalExperience,
  type GoalFetch,
  type GoalReadingRecord,
  type GoalResponse,
  type GoalVerification,
} from '../../electron-renderer/src/lib/goal-experience';
import {
  canVerifyDecision,
  GoalRecallGroups,
} from '../../electron-renderer/src/components/GoalVerificationPanel';
import { renderToStaticMarkup } from '../../electron-renderer/src/test-support/render';

const BASE = 'http://localhost:18790';
const GOAL_ID = 'goal-synthetic-1';
const ROW_ID = 'confirmed-synthetic-1';
const fetchMock = vi.fn<GoalFetch>();

function jsonResponse(status: number, payload: unknown): GoalResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

const decision: GoalDecision = {
  rowId: ROW_ID,
  edgeId: 'edge-synthetic-1',
  decidedAt: '2026-12-01T00:00:00.000Z',
  decidedBy: 'user-synthetic',
  decisionKind: 'adjust_action',
  actions: [{ text: '加投两个招聘渠道', owner: '王负责人', dueAt: null }],
  expected: { metricId: 'hiring.headcount_ontime', period: '2026-12', comparator: 'gte', target: 20, tolerance: 0 },
  basis: { metricId: 'hiring.headcount_ontime', period: '2026-09', value: 8 },
  reviewAt: '2026-12-31T00:00:00.000Z',
  status: 'pending_review',
  gaps: [],
};

const verification: GoalVerification = {
  verificationId: 'verify-synthetic-1',
  decisionRowId: ROW_ID,
  orgId: 'org-slice1',
  verdict: 'deviation',
  metricId: 'hiring.headcount_ontime',
  period: '2026-12',
  expected: decision.expected,
  basis: decision.basis ?? null,
  observed: { value: 18, readingId: 42, observedAt: '2026-12-31T10:00:00.000Z', evidenceRef: 'synthetic-evidence' },
  comparison: { delta: -2, deltaPct: -10 },
  gaps: [],
  alternativeExplanations: ['本期跨春节'],
  verifiedBy: 'user-synthetic',
  verifiedAt: '2026-12-31T12:00:00.000Z',
  attribution: 'not_established',
  computeVersion: 'outcome-verdict/v1',
};

function experienceFixture(): GoalExperience {
  return {
    goal: {
      goalId: GOAL_ID,
      orgId: 'org-slice1',
      title: '提升到岗人数',
      status: 'active',
      priority: 'P0',
      ownerDeptId: 'default',
      assignedTo: '王负责人',
      deadline: '2027-03-31T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      metrics: [{
        metricId: 'hiring.headcount_ontime',
        metricName: '到岗人数',
        unit: '人',
        targetValue: 50,
        computeContractId: null,
      }],
    },
    evidence: {
      asOf: '2026-12-31T12:00:00.000Z',
      readings: [{
        readingId: 42,
        metricId: 'hiring.headcount_ontime',
        period: '2026-12',
        value: 18,
        valueState: 'observed',
        unit: '人',
        sourceType: 'manual',
        observedAt: '2026-12-31T10:00:00.000Z',
        evidenceRef: 'synthetic-evidence',
        degraded: false,
      }],
      latestByMetric: { 'hiring.headcount_ontime': { period: '2026-12', value: 18 } },
    },
    decisions: [decision],
    verifications: [verification],
    recall: { positive: [], negative: [], counterExamples: [] },
    missingLinks: ['sentinel_binding_not_wired', 'goal_decomposition_not_wired'],
    notes: ['reference_replayable_causality_not_established'],
  };
}

beforeEach(() => {
  fetchMock.mockReset();
});

describe('#1541 goal-experience loader', () => {
  it('成功：fetchGoals 使用部门路径并只消费后端 goalId/title/count', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      ok: true,
      data: [{ goalId: GOAL_ID, title: '提升到岗人数', currentValue: 999 }],
      count: 1,
      degraded: false,
    }));
    const result = await fetchGoals('default', { baseUrl: `${BASE}/`, fetchImpl: fetchMock });
    expect(result).toEqual({
      ok: true,
      data: { goals: [{ goalId: GOAL_ID, title: '提升到岗人数' }], count: 1 },
      degraded: false,
      errors: [],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${BASE}/api/workspace/default/goals`);
    expect(fetchMock.mock.calls[0]?.[1].method).toBe('GET');
  });

  it('成功：fetchExperience 手工解析完整读模型', async () => {
    const fixture = experienceFixture();
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true, degraded: false, errors: [], data: fixture }));
    const result = await fetchExperience(GOAL_ID, { baseUrl: BASE, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: true, data: fixture, degraded: false, errors: [] });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${BASE}/api/workspace/goals/${GOAL_ID}/experience`);
  });

  it('失败：网络异常与 503 都是结构化错误且不抛出', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('connection refused'));
    const network = await fetchGoals('default', { baseUrl: BASE, fetchImpl: fetchMock });
    expect(network).toMatchObject({ ok: false, code: 'NETWORK_ERROR', httpStatus: 0 });
    expect(network.ok === false ? network.message : '').toContain('服务不可用');

    fetchMock.mockResolvedValueOnce(jsonResponse(503, { ok: false, code: 'GRAPH_UNAVAILABLE', error: 'database unavailable' }));
    const server = await fetchExperience(GOAL_ID, { baseUrl: BASE, fetchImpl: fetchMock });
    expect(server).toMatchObject({ ok: false, code: 'GRAPH_UNAVAILABLE', message: 'database unavailable', httpStatus: 503 });
  });

  it('降级：degraded=true 保留完整 data 并逐条透传 errors', async () => {
    const fixture = experienceFixture();
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      ok: true,
      degraded: true,
      errors: ['READINGS_READ_FAILED: synthetic failure'],
      data: fixture,
    }));
    const result = await fetchExperience(GOAL_ID, { baseUrl: BASE, fetchImpl: fetchMock });
    expect(result).toEqual({
      ok: true,
      data: fixture,
      degraded: true,
      errors: ['READINGS_READ_FAILED: synthetic failure'],
    });
  });

  it('失败：成功 HTTP 但字段缺失不得伪装成有效数据', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true, data: { goal: { goalId: GOAL_ID } } }));
    const result = await fetchExperience(GOAL_ID, { baseUrl: BASE, fetchImpl: fetchMock });
    expect(result).toMatchObject({ ok: false, code: 'INVALID_RESPONSE', httpStatus: 200 });
  });

  it('E3：显式 null 原样写入，duplicate=true 原样返回', async () => {
    const fixture = experienceFixture();
    const record: GoalReadingRecord = {
      written: false,
      duplicate: true,
      reading: { ...fixture.evidence.readings[0], value: null, valueState: 'missing' },
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true, data: record }));
    const result = await postReading(GOAL_ID, {
      metricId: 'hiring.headcount_ontime',
      period: '2026-12',
      value: null,
      unit: '人',
      observedAt: '2026-12-31T10:00:00.000Z',
      evidenceRef: 'synthetic-evidence',
    }, { baseUrl: BASE, fetchImpl: fetchMock });
    expect(result).toMatchObject({ ok: true, data: { duplicate: true, written: false, reading: { value: null } } });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body))).toMatchObject({ value: null, period: '2026-12' });
  });

  it('E2/E4：决定与回验路径、body 和嵌套响应形状准确', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { ok: true, data: { rowId: ROW_ID, edgeId: decision.edgeId, decision } }));
    const decisionResult = await postDecision(GOAL_ID, {
      decisionKind: decision.decisionKind,
      actions: decision.actions,
      expected: decision.expected,
      basis: decision.basis,
      reviewAt: decision.reviewAt,
      reason: '合成验收理由',
    }, { baseUrl: BASE, fetchImpl: fetchMock });
    expect(decisionResult).toMatchObject({ ok: true, data: { rowId: ROW_ID } });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${BASE}/api/workspace/goals/${GOAL_ID}/decisions`);

    fetchMock.mockResolvedValueOnce(jsonResponse(201, { ok: true, data: { verification } }));
    const verificationResult = await postVerification(GOAL_ID, ROW_ID, {
      alternativeExplanations: ['本期跨春节'],
    }, { baseUrl: BASE, fetchImpl: fetchMock });
    expect(verificationResult).toMatchObject({ ok: true, data: { verdict: 'deviation', comparison: { delta: -2 } } });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`${BASE}/api/workspace/goals/${GOAL_ID}/decisions/${ROW_ID}/verification`);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1].body))).toEqual({ alternativeExplanations: ['本期跨春节'] });
  });
});

describe('#1541 回验窗口与过去经验', () => {
  it('reviewAt 未到禁用并给出原因，到窗后启用，非法时间禁用', () => {
    const before = Date.parse('2026-12-30T00:00:00.000Z');
    const atWindow = Date.parse(decision.reviewAt);
    expect(canVerifyDecision(decision, before)).toEqual({
      enabled: false,
      reason: `未到回验窗口（reviewAt: ${decision.reviewAt}）`,
    });
    expect(canVerifyDecision(decision, atWindow)).toEqual({ enabled: true, reason: null });
    expect(canVerifyDecision({ reviewAt: 'not-a-time' }, atWindow)).toEqual({ enabled: false, reason: '回验时间无效' });
  });

  it('recall 三组分开渲染，空组显式“暂无”且根容器存在', () => {
    const positive = { decisionRowId: 'row-positive', verificationId: 'verify-positive', summary: '成功经验原文' };
    const counter = { decisionRowId: 'row-counter', verificationId: 'verify-counter', summary: '反例经验原文' };
    const html = renderToStaticMarkup(React.createElement(GoalRecallGroups, {
      positive: [positive],
      negative: [],
      counterExamples: [counter],
    }));
    expect(html).toContain('<section class="goal-recall"');
    expect(html).toContain('data-recall="positive"');
    expect(html).toContain('data-recall="negative"');
    expect(html).toContain('data-recall="counterExamples"');
    expect(html).toContain('成功经验原文');
    expect(html).toContain('反例经验原文');
    expect(html).toContain('<p>暂无</p>');
    expect(html.indexOf('data-recall="positive"')).toBeLessThan(html.indexOf('data-recall="negative"'));
    expect(html.indexOf('data-recall="negative"')).toBeLessThan(html.indexOf('data-recall="counterExamples"'));
  });
});
