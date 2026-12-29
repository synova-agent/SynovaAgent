/**
 * tests/sentinels/revenue-health.test.ts — 收入健康哨兵门禁
 *
 * 覆盖（铁律 48：正常 / 降级 / 边界 三路径）:
 *   1. 契约面: check 方法存在 + 返回 SentinelFinding[]
 *   2. 降级面: 空库 → 返回空数组（不抛、不误报）
 *   3. D803 切片② 正常面: 上传形态（financialType='erp-standard' + total_revenue）必须被吃到
 *      —— 回归守卫，防 `financialType === 'revenue'` 硬编码值域断裂复发（K3 断裂②同构）
 *   4. D803 边界面: total_revenue 显式 0 仍算有收入数据（0 是合法营收值，不判空）
 *   5. v2.0.0 口径: 两期增长 (本期-上期)/上期、合计=本期；单期显式 degraded 不产 metrics；
 *      -0.9 负增长触发 critical（方向正确），正增长不误触发 critical/warning。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { revenueHealthSentinel } from '../../extensions/sentinels/revenue-health/aggregate';
import { loadSentinels } from '../../src/sentinel/sentinel-loader';
import type { SentinelManifest } from '../../src/sentinel/sentinel-loader';
import type { GraphStoreReader } from '../../src/l4/graph-traversal';

type Node = { id: string; type: string; props: Record<string, unknown> };

function createStore(byType: Record<string, Node[]> = {}): GraphStoreReader {
  return {
    queryNodes: (type: string) => byType[type] ?? [],
    queryEdges: () => [],
    getNode: () => null,
  };
}

function manifestOf(name: string): SentinelManifest {
  const { sentinels } = loadSentinels();
  const found = sentinels.find((s) => s.manifest.name === name);
  if (!found) throw new Error(`manifest 未找到: ${name}`);
  return found.manifest;
}

const emptyStore = createStore();

/** 包一层计数 store：Client 查询次数 = 代码是否走过 `if (!revenueNodes[0]) return []` 的物理证据 */
function countingStore(store: GraphStoreReader, counter: { client: number }): GraphStoreReader {
  return {
    queryNodes: (type: string) => {
      if (type === 'Client') counter.client += 1;
      return store.queryNodes(type);
    },
    queryEdges: () => [],
    getNode: () => null,
  };
}

afterEach(() => {
  revenueHealthSentinel.manifest = null;
});

describe('revenue-health sentinel', () => {
  it('有 check 方法', () => { expect(typeof revenueHealthSentinel.check).toBe('function'); });

  it('check 返回 SentinelFinding[]', async () => {
    const r = await revenueHealthSentinel.check(emptyStore, 'test-team');
    expect(Array.isArray(r)).toBe(true);
  });

  it('空数据返回空数组（降级不误报）', async () => {
    const r = await revenueHealthSentinel.check(emptyStore, 'test-team');
    expect(r.length).toBe(0);
  });

  it('D803 切片②: 上传形态 financialType=erp-standard + total_revenue 被吃到（不判空）', async () => {
    const store = createStore({
      Financial: [{ id: 'fin-erp-1', type: 'Financial', props: { financialType: 'erp-standard', total_revenue: 1200000, period: '2026-Q2' } }],
    });
    const counter = { client: 0 };

    const r = await revenueHealthSentinel.check(countingStore(store, counter), 'team1');

    // 正控: Client 也被查了 ⇒ 代码走过了 `if (!revenueNodes[0]) return []`（非提前返回）
    expect(counter.client).toBe(1);
    expect(Array.isArray(r)).toBe(true);
  });

  it('D803 切片② 边界: total_revenue 显式 0 仍算有收入数据（0 是合法值，不判空）', async () => {
    const store = createStore({
      Financial: [{ id: 'fin-zero', type: 'Financial', props: { financialType: 'erp-standard', total_revenue: 0, period: '2026-Q2' } }],
    });
    const counter = { client: 0 };

    await revenueHealthSentinel.check(countingStore(store, counter), 'team1');

    // 真值判断（n.props.total_revenue）会让显式 0 判空 → counter.client=0；`!= null` 不会
    expect(counter.client).toBe(1);
  });

  it('v2: 两期 100000→150000 产出 growth=0.5 与 total=150000 指标', async () => {
    const store = createStore({
      Financial: [
        { id: 'jan', type: 'Financial', props: { financialType: 'revenue', amount: 100000, date: '2026-01-15' } },
        { id: 'feb', type: 'Financial', props: { financialType: 'revenue', amount: 150000, date: '2026-02-15' } },
      ],
    });

    const result = await revenueHealthSentinel.checkWithMetrics(store, 'team1');
    expect(result.degraded).toBe(false);
    const growth = result.metrics?.find((m) => m.metricId === 'REVENUE-HEALTH-GROWTH');
    const total = result.metrics?.find((m) => m.metricId === 'REVENUE-HEALTH-TOTAL-REVENUE');
    expect(growth?.value).toBe(0.5);
    expect(total?.value).toBe(150000);
  });

  it('v2: 单期显式 degraded 且不产出 growth/total metrics', async () => {
    const store = createStore({
      Financial: [
        { id: 'jan', type: 'Financial', props: { financialType: 'revenue', amount: 100000, date: '2026-01-15' } },
      ],
    });

    const result = await revenueHealthSentinel.checkWithMetrics(store, 'team1');
    expect(result.degraded).toBe(true);
    expect(result.metrics).toHaveLength(0);
    expect(result.warnings?.some((w) => w.includes('单期'))).toBe(true);
  });

  it('v2: 负增长 -0.9 触发 critical（方向正确）；正增长 0.5 不误触发', async () => {
    revenueHealthSentinel.manifest = manifestOf('revenue-health');

    const declining = createStore({
      Financial: [
        { id: 'jan', type: 'Financial', props: { financialType: 'revenue', amount: 50000, date: '2026-01-15' } },
        { id: 'feb', type: 'Financial', props: { financialType: 'revenue', amount: 5000, date: '2026-02-15' } },
      ],
    });
    const declineFindings = await revenueHealthSentinel.check(declining, 'team1');
    const critical = declineFindings.find((f) => f.id === 'rev_growth_critical');
    expect(critical?.severity).toBe('critical');
    expect(critical?.description).toContain('-90.0%');

    const growing = createStore({
      Financial: [
        { id: 'jan', type: 'Financial', props: { financialType: 'revenue', amount: 100000, date: '2026-01-15' } },
        { id: 'feb', type: 'Financial', props: { financialType: 'revenue', amount: 150000, date: '2026-02-15' } },
      ],
    });
    const growFindings = await revenueHealthSentinel.check(growing, 'team1');
    expect(growFindings.some((f) => f.id === 'rev_growth_critical')).toBe(false);
    expect(growFindings.some((f) => f.id === 'rev_growth_warning')).toBe(false);
  });
});
