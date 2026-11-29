import { describe, it, expect, vi } from 'vitest';
import { OrgAdapter } from '@synova/evolution';

/**
 * 模拟 AgentMemoryStore — 仅用于测试 org-adapter 逻辑。
 * 不做真实持久化, 只在内存中模拟 list/recall/remember。
 */
function makeMemoryStore(initial: Array<{ key: string; value: string; tags: string[]; type: string }> = []) {
  const store = new Map<string, { key: string; value: string; tags: string[]; type: string }>();
  for (const item of initial) {
    store.set(item.key, item);
  }
  return {
    remember: (entry: { orgId: string; key: string; value: string; type: string; tags: string[]; confidence: number; source: string; expiresAt: string | null }) => {
      store.set(entry.key, { key: entry.key, value: entry.value, tags: entry.tags, type: entry.type });
      return entry;
    },
    recall: (orgId: string, key: string) => {
      const item = store.get(key);
      return item ? { value: item.value } : null;
    },
    list: (query: { orgId: string; type?: string; tags?: string[]; limit?: number }) => {
      const results = Array.from(store.values())
        .filter(item => query.type ? item.type === query.type : true)
        .filter(item => query.tags && query.tags.length > 0 ? query.tags.every(t => item.tags.includes(t)) : true)
        .slice(0, query.limit || 50);
      return results.map(r => ({ value: r.value, tags: r.tags, type: r.type }));
    },
    forget: () => true,
  };
}

function makeGraphStore() {
  const nodes = new Map<string, Record<string, unknown>>();
  return {
    createNode: (type: string, props: Record<string, unknown>, graph: string) => {
      const id = `${graph}_${type}`;
      nodes.set(id, props);
      return id;
    },
    updateNode: (id: string, props: Record<string, unknown>, graph: string) => {
      const existing = nodes.get(id) || {};
      nodes.set(id, { ...existing, ...props });
    },
    queryNodes: () => [],
    getNode: (id: string) => nodes.get(id) || null,
  };
}

function makeThresholdPort(options: {
  warning?: number;
  critical?: number;
  proposals?: Array<{ sentinelId: string; createdAt: string }>;
  metrics?: Array<{ metricKey: string; warning: number; critical: number }>;
} = {}) {
  const createProposal = vi.fn(async (_input: Record<string, unknown>) => ({
    ok: true as const,
    value: { proposalId: 1, idempotent: false },
  }));
  const resolve = vi.fn(async (_input: { orgId: string; sentinelId: string; period: string }) => ({
    ok: true as const,
    value: {
      resolved: options.metrics ?? [{
        metricKey: 'F1',
        warning: options.warning ?? 0.4,
        critical: options.critical ?? 1,
      }],
      degraded: false,
      errors: [],
    },
  }));
  const listProposals = vi.fn(async (_input: { orgId: string }) => ({
    ok: true as const,
    value: options.proposals ?? [],
  }));
  return { createProposal, resolve, listProposals };
}

describe('OrgAdapter', () => {
  describe('afterDiagnosis — 无纠错', () => {
    it('无memoryStore → 降级但不抛错', async () => {
      const adapter = new OrgAdapter({ graphStore: makeGraphStore() });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.correctionsProcessed).toBe(0);
      expect(result.degraded).toBe(true); // memoryStore 未注入
    });

    it('无graphStore → 降级但不抛错', async () => {
      const adapter = new OrgAdapter({ memoryStore: makeMemoryStore() });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.correctionsProcessed).toBe(0);
    });

    it('空memoryStore → 零纠错+零阈值调整', async () => {
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: makeMemoryStore(),
      });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.correctionsProcessed).toBe(0);
      expect(result.thresholdsAdjusted).toEqual([]);
      expect(result.ticketsClosed).toBe(0);
    });
  });

  describe('processCorrections — 事实提取', () => {
    it('从纠错文本提取现金流', async () => {
      const memStore = makeMemoryStore([
        { key: 'correction_f1_fb1', value: JSON.stringify({ reason: '现金流实际500万', actionId: 'prop_1', sentinelId: 'F1' }), tags: ['user_correction', 'correction', 'reject', 'F1'], type: 'enterprise_fact' },
      ]);
      const graphStore = makeGraphStore();
      const adapter = new OrgAdapter({ graphStore, memoryStore: memStore });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.correctionsProcessed).toBe(1);
      expect(result.factsWritten).toBeGreaterThanOrEqual(1);
    });

    it('从纠错文本提取营收', async () => {
      const memStore = makeMemoryStore([
        { key: 'correction_f3_fb2', value: JSON.stringify({ reason: '营收大约2亿', actionId: 'prop_2', sentinelId: 'F3' }), tags: ['user_correction', 'correction', 'modify', 'F3'], type: 'enterprise_fact' },
      ]);
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: memStore,
      });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.correctionsProcessed).toBe(1);
      expect(result.factsWritten).toBeGreaterThanOrEqual(1);
    });

    it('无数字的纠错文本 → 不提取事实', async () => {
      const memStore = makeMemoryStore([
        { key: 'correction_o1_fb3', value: JSON.stringify({ reason: '这个判断不对，我们组织架构合理', actionId: 'prop_3', sentinelId: 'O1' }), tags: ['user_correction', 'correction', 'reject', 'O1'], type: 'enterprise_fact' },
      ]);
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: memStore,
      });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.correctionsProcessed).toBe(1);
      expect(result.factsWritten).toBe(0); // 无数字可提取
    });
  });

  describe('adjustThresholds — 阈值自适应', () => {
    it('单次纠错 → 不触发阈值调整 (需≥3次)', async () => {
      const memStore = makeMemoryStore([
        { key: 'c1', value: JSON.stringify({ reason: '现金流不符', actionId: 'a1', sentinelId: 'F1' }), tags: ['user_correction', 'correction', 'reject', 'F1'], type: 'enterprise_fact' },
      ]);
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: memStore,
        minCorrectionsForThresholdAdjustment: 3,
      });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.thresholdsAdjusted).toEqual([]);
    });

    it('同一哨兵纠错≥3次 → 经端口创建校准 proposal，不写 threshold_* 记忆', async () => {
      const entries = [];
      for (let i = 0; i < 3; i++) {
        entries.push({
          key: `c_f1_${i}`,
          value: JSON.stringify({ reason: `现金流不符#${i}`, actionId: `a${i}`, sentinelId: 'F1' }),
          tags: ['user_correction', 'correction', 'reject', 'F1'],
          type: 'enterprise_fact',
        });
      }
      const memStore = makeMemoryStore(entries);
      const port = makeThresholdPort();
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: memStore,
        thresholdPort: port,
        minCorrectionsForThresholdAdjustment: 3,
        thresholdAdjustmentRatio: 0.2,
      });
      const result = await adapter.afterDiagnosis('test-org');
      expect(result.thresholdsAdjusted).toEqual([{ sentinelId: 'F1', old: 1, new: 0.8 }]);
      expect(result.errors).toEqual([]);
      expect(port.createProposal).toHaveBeenCalledTimes(1);
      expect(port.createProposal.mock.calls[0][0]).toMatchObject({
        orgId: 'test-org',
        sentinelId: 'F1',
        critical: 0.8,
        sourceType: 'manual_approved',
        sourceId: expect.stringMatching(/^org_adapter:F1:/),
      });
      expect(String(port.createProposal.mock.calls[0][0].reason)).toContain('periodSource=clock');
      expect(memStore.recall('test-org', 'threshold_F1')).toBeNull();
    });

    it('冷却命中：最近同哨兵 proposal 在 24 小时内 ⇒ 不取新基线、不重复创建', async () => {
      const memStore = makeMemoryStore(Array.from({ length: 3 }, (_, i) => ({
        key: `c_cooling_${i}`,
        value: JSON.stringify({ reason: `现金流不符#${i}`, actionId: `a${i}`, sentinelId: 'F1' }),
        tags: ['user_correction', 'correction', 'reject', 'F1'],
        type: 'enterprise_fact',
      })));
      const port = makeThresholdPort({
        proposals: [{ sentinelId: 'F1', createdAt: new Date().toISOString() }],
      });
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: memStore,
        thresholdPort: port,
        minCorrectionsForThresholdAdjustment: 3,
      });

      const result = await adapter.afterDiagnosis('test-org');

      expect(result.thresholdsAdjusted).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(port.listProposals).toHaveBeenCalledWith({ orgId: 'test-org' });
      expect(port.resolve).not.toHaveBeenCalled();
      expect(port.createProposal).not.toHaveBeenCalled();
    });

    it('基线取自④ resolve 当期值，warning 保持、critical 按当期值计算', async () => {
      const memStore = makeMemoryStore(Array.from({ length: 3 }, (_, i) => ({
        key: `c_baseline_${i}`,
        value: JSON.stringify({ reason: `现金流不符#${i}`, actionId: `a${i}`, sentinelId: 'F1' }),
        tags: ['user_correction', 'correction', 'reject', 'F1'],
        type: 'enterprise_fact',
      })));
      const port = makeThresholdPort({ warning: 0.6, critical: 2.5 });
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: memStore,
        thresholdPort: port,
        minCorrectionsForThresholdAdjustment: 3,
        thresholdAdjustmentRatio: 0.2,
      });

      const result = await adapter.afterDiagnosis('test-org');

      expect(result.thresholdsAdjusted).toEqual([{ sentinelId: 'F1', old: 2.5, new: 2 }]);
      expect(port.resolve).toHaveBeenCalledWith({
        orgId: 'test-org',
        sentinelId: 'F1',
        period: expect.stringMatching(/^\d{4}-\d{2}$/),
      });
      expect(port.createProposal.mock.calls[0][0]).toMatchObject({ warning: 0.6, critical: 2 });
      expect(memStore.recall('test-org', 'threshold_F1')).toBeNull();
    });

    it('多指标 resolved 基线 ⇒ THRESHOLD_METRIC_AMBIGUOUS，跳过且零 proposal', async () => {
      const memStore = makeMemoryStore(Array.from({ length: 3 }, (_, i) => ({
        key: `c_ambiguous_${i}`,
        value: JSON.stringify({ reason: `现金流不符#${i}`, actionId: `a${i}`, sentinelId: 'cash-runway' }),
        tags: ['user_correction', 'correction', 'reject', 'cash-runway'],
        type: 'enterprise_fact',
      })));
      const port = makeThresholdPort({
        metrics: [
          { metricKey: 'cash_runway_months', warning: 12, critical: 6 },
          { metricKey: 'receivable_overdue', warning: 0.15, critical: 0.3 },
        ],
      });
      const adapter = new OrgAdapter({
        graphStore: makeGraphStore(),
        memoryStore: memStore,
        thresholdPort: port,
        minCorrectionsForThresholdAdjustment: 3,
      });

      const result = await adapter.afterDiagnosis('test-org');

      expect(result.thresholdsAdjusted).toEqual([]);
      expect(result.errors).toContain('THRESHOLD_METRIC_AMBIGUOUS');
      expect(port.createProposal).not.toHaveBeenCalled();
    });

    it('端口缺失 → thresholdsAdjusted=[] + degraded + 错误码，零 threshold_* 写', async () => {
      const entries = Array.from({ length: 3 }, (_, i) => ({
        key: `c_no_port_${i}`,
        value: JSON.stringify({ reason: `现金流不符#${i}`, actionId: `a${i}`, sentinelId: 'F1' }),
        tags: ['user_correction', 'correction', 'reject', 'F1'],
        type: 'enterprise_fact',
      }));
      const memStore = makeMemoryStore(entries);
      const adapter = new OrgAdapter({ graphStore: makeGraphStore(), memoryStore: memStore });

      const result = await adapter.afterDiagnosis('test-org');

      expect(result.thresholdsAdjusted).toEqual([]);
      expect(result.degraded).toBe(true);
      expect(result.errors).toContain('THRESHOLD_PORT_NOT_WIRED');
      expect(memStore.recall('test-org', 'threshold_F1')).toBeNull();
    });
  });
});
