import { describe, it, expect } from 'vitest';
import { computeRevenueGrowth } from '../../../extensions/sentinels/revenue-health/computes/compute-revenue-growth';
import type { GraphStoreReader } from '../../../src/l4/graph-traversal';

type Node = { id: string; type: string; props: Record<string, unknown> };

function mockStore(nodes: Node[]): GraphStoreReader {
  return { queryNodes: () => nodes, queryEdges: () => [], getNode: () => null };
}

function dateRow(id: string, date: string, amount: number): Node {
  return { id, type: 'Financial', props: { financialType: 'revenue', amount, date } };
}

function periodRow(id: string, period: string, amount: number): Node {
  return { id, type: 'Financial', props: { financialType: 'erp-standard', total_revenue: amount, period } };
}

describe('computeRevenueGrowth v2.0.0 口径', () => {
  it('两期正向 100000→150000: 增长 0.5、本期合计 150000、上期 100000', async () => {
    const store = mockStore([
      dateRow('r1', '2026-01-15', 100000),
      dateRow('r2', '2026-02-15', 150000),
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(false);
    expect(r.value).toBe(0.5);
    expect(r.totalRevenue).toBe(150000);
    expect(r.previousRevenue).toBe(100000);
    expect(r.confidence).toBe('high');
    expect(r.evidence.some((e) => e.includes('当期'))).toBe(true);
    expect(r.evidence.some((e) => e.includes('上期'))).toBe(true);
  });

  it('下降 50000→5000: 增长 -0.9、本期合计 5000', async () => {
    const store = mockStore([
      periodRow('r1', '2026-01', 50000),
      periodRow('r2', '2026-02', 5000),
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(false);
    expect(r.value).toBe(-0.9);
    expect(r.totalRevenue).toBe(5000);
    expect(r.previousRevenue).toBe(50000);
  });

  it('增长率保留 4 位小数', async () => {
    const store = mockStore([
      periodRow('r1', '2026-01', 3),
      periodRow('r2', '2026-02', 4),
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(false);
    expect(r.value).toBe(0.3333);
    expect(r.totalRevenue).toBe(4);
  });

  it('多期乱序 + 同期间多行: 按期间归并求和后仅取最新两期，与插入顺序无关', async () => {
    const store = mockStore([
      periodRow('mar', '2026-03', 150),
      periodRow('jan', '2026-01', 100),
      periodRow('feb-a', '2026-02', 50),
      periodRow('feb-b', '2026-02', 60),
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(false);
    expect(r.previousRevenue).toBe(110);
    expect(r.totalRevenue).toBe(150);
    expect(r.value).toBe(0.3636); // (150-110)/110 = 0.363636… → 0.3636

    // 调换插入顺序结果一致
    const reversed = await computeRevenueGrowth(mockStore([
      periodRow('feb-b', '2026-02', 60),
      periodRow('feb-a', '2026-02', 50),
      periodRow('jan', '2026-01', 100),
      periodRow('mar', '2026-03', 150),
    ]), { teamId: 't1' });
    expect(reversed.value).toBe(r.value);
    expect(reversed.totalRevenue).toBe(r.totalRevenue);
    expect(reversed.previousRevenue).toBe(r.previousRevenue);
  });

  it('同期间多行（同 date）求和: 100000 + 50000 → 本期 150000，增长 0.5', async () => {
    const store = mockStore([
      dateRow('r2b', '2026-02-15', 50000),
      dateRow('r1', '2026-01-15', 100000),
      dateRow('r2a', '2026-02-15', 100000),
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(false);
    expect(r.totalRevenue).toBe(150000);
    expect(r.previousRevenue).toBe(100000);
    expect(r.value).toBe(0.5);
  });

  it('无 date 时回退合法 period；有 date 时优先 date', async () => {
    const fallback = await computeRevenueGrowth(mockStore([
      periodRow('a', '2026-Q1', 100),
      periodRow('b', '2026-Q2', 150),
    ]), { teamId: 't1' });
    expect(fallback.degraded).toBe(false);
    expect(fallback.value).toBe(0.5);
    expect(fallback.totalRevenue).toBe(150);

    const preferred = await computeRevenueGrowth(mockStore([
      { id: 'a', type: 'Financial', props: { financialType: 'revenue', amount: 100, date: '2026-01-15', period: 'z' } },
      { id: 'b', type: 'Financial', props: { financialType: 'revenue', amount: 200, date: '2026-02-15', period: 'a' } },
    ]), { teamId: 't1' });
    expect(preferred.degraded).toBe(false);
    expect(preferred.previousRevenue).toBe(100);
    expect(preferred.totalRevenue).toBe(200);
    expect(preferred.value).toBe(1);
  });

  it('显式 0 是合法当期值: 上期 100000 → 本期 0 得 -1 与合计 0', async () => {
    const store = mockStore([
      periodRow('jan', '2026-01', 100000),
      periodRow('feb', '2026-02', 0),
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(false);
    expect(r.value).toBe(-1);
    expect(r.totalRevenue).toBe(0);
    expect(r.previousRevenue).toBe(100000);
  });

  it('上期为 0 → degraded，不把上期 0 算成 0 增长', async () => {
    const store = mockStore([
      periodRow('jan', '2026-01', 0),
      periodRow('feb', '2026-02', 100000),
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(true);
    expect(r.value).toBe(0);
    expect(r.totalRevenue).toBe(0);
    expect(r.warnings.some((w) => w.includes('上期'))).toBe(true);
  });

  it('单期 → degraded，不伪装成 0 增长', async () => {
    const store = mockStore([dateRow('r1', '2026-01-15', 100000)]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(true);
    expect(r.value).toBe(0);
    expect(r.totalRevenue).toBe(0);
    expect(r.confidence).toBe('low');
    expect(r.warnings.some((w) => w.includes('单期'))).toBe(true);
  });

  it('缺 date 与 period（即使有金额）→ degraded，不猜期间', async () => {
    const store = mockStore([
      { id: 'r1', type: 'Financial', props: { financialType: 'revenue', amount: 100 } },
      { id: 'r2', type: 'Financial', props: { financialType: 'revenue', amount: 200 } },
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(true);
    expect(r.totalRevenue).toBe(0);
    expect(r.warnings.some((w) => w.includes('期间'))).toBe(true);
  });

  it('空白 date/period 视为缺失 → degraded', async () => {
    const store = mockStore([
      { id: 'r1', type: 'Financial', props: { financialType: 'revenue', amount: 100, date: '   ' } },
      { id: 'r2', type: 'Financial', props: { financialType: 'revenue', amount: 200, period: '  ' } },
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(true);
    expect(r.warnings.some((w) => w.includes('期间'))).toBe(true);
  });

  it('非法金额（非有限数值字符串）→ degraded，不当作 0', async () => {
    const store = mockStore([
      periodRow('jan', '2026-01', 100000),
      { id: 'feb', type: 'Financial', props: { financialType: 'erp-standard', total_revenue: 'not-a-number', period: '2026-02' } },
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(true);
    expect(r.totalRevenue).toBe(0);
    expect(r.warnings.some((w) => w.includes('金额'))).toBe(true);
  });

  it('空数据 → degraded 且警告包含无收入数据', async () => {
    const r = await computeRevenueGrowth(mockStore([]), { teamId: 't1' });
    expect(r.degraded).toBe(true);
    expect(r.value).toBe(0);
    expect(r.totalRevenue).toBe(0);
    expect(r.warnings.some((w) => w.includes('无收入数据'))).toBe(true);
  });

  it('仅成本节点（非收入）→ 视作无收入数据 degraded', async () => {
    const store = mockStore([
      { id: 'c1', type: 'Financial', props: { amount: 300, category: 'cogs', date: '2026-01-15' } },
      { id: 'c2', type: 'Financial', props: { amount: 400, category: 'cogs', date: '2026-02-15' } },
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(true);
    expect(r.warnings.some((w) => w.includes('无收入数据'))).toBe(true);
  });

  it('合并 default/enterprise 图并按 id 去重（不重复计入同期间）', async () => {
    const shared: Node[] = [
      periodRow('jan', '2026-01', 100),
      periodRow('feb', '2026-02', 150),
    ];
    const seenGraphs: Array<string | undefined> = [];
    const store: GraphStoreReader = {
      queryNodes: (_type: string, _filters?: Record<string, unknown>, graph?: string) => {
        seenGraphs.push(graph);
        if (graph === undefined) return shared;
        return shared;
      },
      queryEdges: () => [],
      getNode: () => null,
    };
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(seenGraphs).toContain(undefined);
    expect(seenGraphs).toContain('enterprise');
    expect(r.degraded).toBe(false);
    expect(r.totalRevenue).toBe(150);
    expect(r.previousRevenue).toBe(100);
    expect(r.value).toBe(0.5);
  });

  it('total_revenue 优先于 amount（同一节点两字段不一致时）', async () => {
    const store = mockStore([
      { id: 'jan', type: 'Financial', props: { total_revenue: 100000, amount: 1, period: '2026-01' } },
      { id: 'feb', type: 'Financial', props: { total_revenue: 150000, amount: 1, period: '2026-02' } },
    ]);
    const r = await computeRevenueGrowth(store, { teamId: 't1' });
    expect(r.degraded).toBe(false);
    expect(r.totalRevenue).toBe(150000);
    expect(r.previousRevenue).toBe(100000);
    expect(r.value).toBe(0.5);
  });
});
