/**
 * post-diagnosis-processor.test.ts — L2 诊断后处理服务测试 (铁律 0-2 Step 2)
 *
 * 验证: runPostDiagnosisProcessing 三步独立执行,
 *       单步失败不阻断整体 (铁律 24+31), 返回 degraded errors。
 *
 * Given/When/Then 格式, mock GraphStoreLike 可控。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { GraphStoreLike, CommunityReportLike, PostProcessEvents } from '../../src/agent/post-diagnosis-processor';
import {
  getEvolutionThresholdPort,
  setThresholdPort,
  type EvolutionThresholdProposalInput,
  type ThresholdPort,
} from '../../src/agent/threshold-service';

const orgAdapterDouble = vi.hoisted(() => ({
  constructor: vi.fn(),
  afterDiagnosis: vi.fn(async (_orgId: string) => ({
    correctionsProcessed: 0,
    factsWritten: 0,
    ticketsClosed: 0,
    thresholdsAdjusted: [],
    errors: [],
    degraded: false,
  })),
}));

vi.mock('@synova/evolution', () => ({
  OrgAdapter: class {
    constructor(options: unknown) {
      orgAdapterDouble.constructor(options);
    }

    afterDiagnosis(orgId: string) {
      return orgAdapterDouble.afterDiagnosis(orgId);
    }
  },
}));

vi.mock('../../src/init/engine-context', () => ({ getDatabase: () => ({}) }));
vi.mock('../../src/l4/agent-memory-store', () => ({ getAgentMemoryStore: () => ({}) }));
vi.mock('../../src/sentinel/baseline-store', () => ({
  getBaselineStore: () => ({ record: vi.fn() }),
}));

// ═══ Mock L4 模块 (避免静态跨层依赖) ═══
vi.mock('../../src/l4/graph-bridge', () => ({
  createGraphBridge: (store: GraphStoreLike, _teamId: string) => ({
    upsertFromKeyPersonRisk: (risks: Array<Record<string, unknown>>) => {
      if (store._failGraphBridge) throw new Error('GraphBridge failure');
      store._keyPersonRisks = risks;
      return risks.length;
    },
  }),
}));

vi.mock('../../src/l4/community-reports', () => ({
  generateCommunityReports: (store: GraphStoreLike, _teamId: string) => {
    if (store._failCommunityReports) throw new Error('CommunityReports failure');
    return store._communityReports || [];
  },
}));

vi.mock('../../src/l4/entity-resolver', () => ({
  resolveEntitiesL3: async (store: GraphStoreLike, _teamId: string) => {
    if (store._failEntityResolution) throw new Error('EntityResolution failure');
    return store._entityResolution || { autoMerged: 0, queuedForReview: 0 };
  },
}));

// ═══ Mock GraphStore ═══
function mockGraphStore(overrides: Record<string, unknown> = {}): GraphStoreLike {
  return {
    createNode: vi.fn(() => 'n1'),
    createNodes: vi.fn(() => ['n1']),
    queryNodes: vi.fn(() => []),
    queryEdges: vi.fn(() => []),
    createEdge: vi.fn(() => 'e1'),
    createEdges: vi.fn(() => ['e1']),
    getNode: vi.fn(() => null),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    deleteEdge: vi.fn(),
    traverse: vi.fn(() => null),
    findPaths: vi.fn(() => []),
    queryTriples: vi.fn(() => []),
    getNodeAtTime: vi.fn(() => null),
    ...overrides,
  } as unknown as GraphStoreLike;
}

// ═══ Dynamic import after mocks are set up ═══
async function loadModule() {
  return await import('../../src/agent/post-diagnosis-processor');
}

function evolutionInput(sentinelId: string, metricKey?: string): EvolutionThresholdProposalInput {
  return {
    orgId: 'org-a',
    sentinelId,
    ...(metricKey === undefined ? {} : { metricKey }),
    period: '2026-11',
    warning: 0.16,
    critical: 0.32,
    sourceType: 'manual_approved',
    sourceId: `test:${sentinelId}`,
    reason: 'metric selection test',
    actor: { id: 'system:test', role: 'system' },
    idempotencyKey: `test:${sentinelId}:${metricKey ?? 'inferred'}`,
  };
}

function wireEvolutionPort() {
  const createProposal = vi.fn(async (_input: Record<string, unknown>) => ({
    ok: true as const,
    value: { proposalId: 7, idempotent: false },
  }));
  setThresholdPort({ createProposal } as ThresholdPort);
  const port = getEvolutionThresholdPort();
  if (!port) throw new Error('evolution threshold port 未注册');
  return { port, createProposal };
}

afterEach(() => {
  setThresholdPort(null);
});

// ═══ Tests ═══

describe('getEvolutionThresholdPort — metricKey 选择', () => {
  it('cash-runway 缺省 metricKey ⇒ 400 THRESHOLD_METRIC_AMBIGUOUS，零 proposal', async () => {
    const { port, createProposal } = wireEvolutionPort();

    const result = await port.createProposal(evolutionInput('cash-runway'));

    expect(result).toMatchObject({
      ok: false,
      status: 400,
      code: 'THRESHOLD_METRIC_AMBIGUOUS',
    });
    expect(createProposal).not.toHaveBeenCalled();
  });

  it('cash-runway 显式 metricKey ⇒ 不覆盖调用方值，按显式值写 proposal', async () => {
    const { port, createProposal } = wireEvolutionPort();

    const result = await port.createProposal(evolutionInput('cash-runway', 'receivable_overdue'));

    expect(result).toMatchObject({ ok: true, value: { proposalId: 7 } });
    expect(createProposal).toHaveBeenCalledWith(expect.objectContaining({
      sentinelId: 'cash-runway',
      metricKey: 'receivable_overdue',
      defVersion: '1.0.0',
    }));
  });

  it('单指标 info-distortion 缺省 metricKey ⇒ 推断唯一 score 并正常写 proposal', async () => {
    const { port, createProposal } = wireEvolutionPort();

    const result = await port.createProposal(evolutionInput('info-distortion'));

    expect(result).toMatchObject({ ok: true });
    expect(createProposal).toHaveBeenCalledWith(expect.objectContaining({
      sentinelId: 'info-distortion',
      metricKey: 'score',
    }));
  });

  it('显式 metricKey 不属于 manifest ⇒ 404 THRESHOLD_METRIC_NOT_FOUND，零 proposal', async () => {
    const { port, createProposal } = wireEvolutionPort();

    const result = await port.createProposal(evolutionInput('cash-runway', 'not-a-metric'));

    expect(result).toMatchObject({
      ok: false,
      status: 404,
      code: 'THRESHOLD_METRIC_NOT_FOUND',
    });
    expect(createProposal).not.toHaveBeenCalled();
  });
});

describe('runPostDiagnosisProcessing — L2 诊断后处理', () => {
  it('Given 含风险 findings 的报告, When 处理后, Then keyPersonRisksSynced=true', async () => {
    const store = mockGraphStore();
    const report = {
      keyFindings: [
        { entity: 'u1', riskLevel: 'high', domains: ['tech'], busFactor: 1 },
        { entity: 'u2', riskLevel: 'medium', domains: ['sales'], busFactor: 2 },
      ],
    };
    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't1', report);

    expect(result.keyPersonRisksSynced).toBe(true);
    expect(store._keyPersonRisks).toHaveLength(2);
  });

  it('Given 无 findings 的报告, When 处理后, Then keyPersonRisksSynced=false 且无错误', async () => {
    const store = mockGraphStore();
    const report: Record<string, unknown> = {};
    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't2', report);

    expect(result.keyPersonRisksSynced).toBe(false);
    expect(result.errors).toHaveLength(0);
  });

  it('Given GraphBridge 失败, When 处理后, Then degraded + 错误记录', async () => {
    const store = mockGraphStore({ _failGraphBridge: true });
    const report = {
      keyFindings: [{ entity: 'u1', riskLevel: 'high' }],
    };
    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't3', report);

    expect(result.keyPersonRisksSynced).toBe(false);
    expect(result.errors.some(e => e.includes('GraphBridge'))).toBe(true);
    // 后续步骤仍执行 (不因 GraphBridge 失败而中断)
    expect(result.communityCount).toBe(0);
  });

  it('Given CommunityReports 失败, When 处理后, Then degraded + 错误记录', async () => {
    const store = mockGraphStore({ _failCommunityReports: true });
    const report: Record<string, unknown> = {};
    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't4', report);

    expect(result.errors.some(e => e.includes('CommunityReports'))).toBe(true);
  });

  it('Given EntityResolution 失败, When 处理后, Then degraded + 错误记录', async () => {
    const store = mockGraphStore({ _failEntityResolution: true });
    const report: Record<string, unknown> = {};
    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't5', report);

    expect(result.errors.some(e => e.includes('EntityResolution'))).toBe(true);
  });

  it('Given 有社区报告的 store, When 处理后, Then 触发 onCommunityReports 回调', async () => {
    const communities: CommunityReportLike[] = [
      { id: 'c1', nodeCount: 5, summary: '核心团队' },
      { id: 'c2', nodeCount: 3, summary: '外部协作' },
    ];
    const store = mockGraphStore({ _communityReports: communities });
    const report: Record<string, unknown> = {};
    const events: PostProcessEvents = {
      onCommunityReports: vi.fn(),
    };

    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't6', report, events);

    expect(result.communityCount).toBe(2);
    expect(events.onCommunityReports).toHaveBeenCalledWith(2, communities);
  });

  it('Given 全部步骤成功, When 处理后, Then errors 为空', async () => {
    const communities: CommunityReportLike[] = [
      { id: 'c1', nodeCount: 3, summary: '测试社区' },
    ];
    const store = mockGraphStore({
      _communityReports: communities,
      _entityResolution: { autoMerged: 1, queuedForReview: 2 },
    });
    const report = {
      keyFindings: [{ entity: 'u1', riskLevel: 'low' }],
    };

    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't7', report);

    expect(result.errors).toHaveLength(0);
    expect(result.keyPersonRisksSynced).toBe(true);
    expect(result.communityCount).toBe(1);
    expect(result.autoMerged).toBe(1);
    expect(result.queuedForReview).toBe(2);
  });

  it('Given 多步失败, When 处理后, Then 所有错误被收集且不中断执行', async () => {
    const store = mockGraphStore({
      _failGraphBridge: true,
      _failCommunityReports: true,
    });
    const report = {
      keyFindings: [{ entity: 'u1', riskLevel: 'high' }],
    };

    const { runPostDiagnosisProcessing } = await loadModule();
    const result = await runPostDiagnosisProcessing(store, 't8', report);

    expect(result.errors.length).toBeGreaterThanOrEqual(2);
    expect(result.errors.some(e => e.includes('GraphBridge'))).toBe(true);
    expect(result.errors.some(e => e.includes('CommunityReports'))).toBe(true);
    // EntityResolution 仍尝试执行
    expect(result.autoMerged).toBe(0);
  });

  it('Given 生产 OrgAdapter 构造, When 诊断后处理, Then 仅注入阈值端口且 l3:null、ticketsClosed=0', async () => {
    const store = mockGraphStore();
    const { runPostDiagnosisProcessing } = await loadModule();

    await runPostDiagnosisProcessing(store, 't9', {});

    expect(orgAdapterDouble.constructor).toHaveBeenCalledWith(expect.objectContaining({
      l3: null,
      thresholdPort: null,
    }));
    const calls = orgAdapterDouble.afterDiagnosis.mock.results;
    const adaptation = await calls[calls.length - 1].value;
    expect(adaptation.ticketsClosed).toBe(0);
  });
});
