/**
 * compute-revenue-growth.ts — 收入增长率计算
 *
 * 契约ID: COMPUTE-REVENUE-GROWTH-v1
 * 模块: revenue-health
 * 消费边: FUNDS
 * 输入: store: GraphStoreReader — 通过 queryNodes 获取多期收入数据对比
 *       input: { teamId, traversal? }
 * 输出(正常): { value: number(增长率, 可正可负), confidence:'high',
 *               evidence:['当期: N', '上期: N'], degraded:false, warnings:[], computedAt }
 * 输出(降级): { value:0, confidence:'low', degraded:true,
 *               warnings:['无收入数据'|'图遍历失败'] }
 * 边界: 仅有当期无上期 → value=0, warnings=['仅有单期数据']
 * 超时: 5秒。不抛异常。
 *
 * V5-2 修复:
 *   ① 租户过滤键改用 `{ teamId }`（与 withOrgScope 的 TENANT_ALIAS_KEYS 归一化一致），
 *      不再使用会被当作普通属性的动态键 `{ [teamId]: teamId }`。
 *   ② 收入节点识别同时兼容 `financialType === 'revenue'` 与 CSV 导入落的
 *      `total_revenue != null`（含显式 0）。
 *   ③ CSV 连接器默认写入 `enterprise` 图，哨兵默认读 `default` 图；收入查询合并两图并按 id 去重。
 */
import type { GraphStoreReader } from '../../../../src/l4/graph-traversal';
import type { GraphTraversal } from '../../../../src/l4/graph-traversal';

export interface RevenueInput {
  teamId: string;
  traversal?: GraphTraversal;
}

export interface RevenueOutput {
  value: number;
  totalRevenue: number;
  previousRevenue: number;
  confidence: 'high' | 'medium' | 'low';
  evidence: string[];
  degraded: boolean;
  warnings: string[];
  computedAt: string;
}

interface RevenueNode {
  id: string;
  type: string;
  props: Record<string, unknown>;
}

/** 收入节点判定：既有 financialType 形态 ∪ CSV 导入的 total_revenue（含显式 0） */
export function isRevenueNode(node: { props: Record<string, unknown> }): boolean {
  return node.props.financialType === 'revenue' || node.props.total_revenue != null;
}

/**
 * 读取租户内 Financial 节点（合并 default 与 CSV 连接器默认 enterprise 图，按 id 去重）。
 * 经 withOrgScope 包装后，{ teamId } 会被归一化为 { orgId }（租户唯一真源）。
 */
export function queryFinancialNodes(store: GraphStoreReader, teamId: string): RevenueNode[] {
  const seen = new Set<string>();
  const rows: RevenueNode[] = [];
  for (const graph of [undefined, 'enterprise'] as const) {
    const found = graph === undefined
      ? store.queryNodes('Financial', { teamId })
      : store.queryNodes('Financial', { teamId }, graph);
    for (const node of found) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      rows.push(node);
    }
  }
  return rows;
}

export async function computeRevenueGrowth(
  store: GraphStoreReader,
  input: RevenueInput,
): Promise<RevenueOutput> {
  const warnings: string[] = [];
  const computedAt = new Date().toISOString();
  let revenueNodes: RevenueNode[] = [];
  let hasData = false;

  try {
    if (input.traversal) {
      try {
        const result = input.traversal.traverse([input.teamId], ['FUNDS', 'OPERATIONAL_EXECUTION']);
        if (result.nodes[0]) {
          revenueNodes = result.nodes.filter(isRevenueNode);
          hasData = true;
        }
      } catch (err: unknown) {
        warnings.push(`图遍历失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!hasData) {
      const nodes = queryFinancialNodes(store, input.teamId);
      if (nodes.length > 0) {
        revenueNodes = nodes.filter(isRevenueNode);
        hasData = true;
      }
    }

    if (!hasData) {
      return {
        value: 0,
        totalRevenue: 0,
        previousRevenue: 0,
        confidence: 'low',
        evidence: [],
        degraded: true,
        warnings: ['无收入数据 — 无法计算增长率'],
        computedAt,
      };
    }

    const totalRevenue = revenueNodes.reduce((s, n) => s + (Number(n.props.amount) || Number(n.props.total_revenue) || 0), 0);
    const prev = revenueNodes.length > 1 ? Number(revenueNodes[revenueNodes.length - 2]?.props.amount || 0) : 0;
    const growth = prev > 0 ? (totalRevenue - prev) / prev : 0;

    if (revenueNodes.length <= 1) {
      warnings.push('仅有单期收入数据 — 使用零增长率');
    }

    return {
      value: Math.round(growth * 10000) / 10000,
      totalRevenue,
      previousRevenue: prev,
      confidence: revenueNodes.length > 1 ? 'high' : 'medium',
      evidence: [`当期: ${totalRevenue}`, `上期: ${prev}`],
      degraded: false,
      warnings,
      computedAt,
    };
  } catch (err: unknown) {
    return {
      value: 0,
      totalRevenue: 0,
      previousRevenue: 0,
      confidence: 'low',
      evidence: [],
      degraded: true,
      warnings: [`计算失败: ${err instanceof Error ? err.message : String(err)}`],
      computedAt,
    };
  }
}
