/**
 * compute-revenue-growth.ts — 收入增长率计算
 *
 * 契约ID: COMPUTE-REVENUE-GROWTH-v2
 * 模块: revenue-health
 * 消费边: FUNDS
 * 输入: store: GraphStoreReader — 通过 queryNodes 获取多期收入数据对比
 *       input: { teamId, traversal? }
 * 输出(正常): { value: number(增长率, 可正可负), totalRevenue: 本期合计,
 *               previousRevenue: 上期合计, confidence:'high',
 *               evidence:['当期(期间): N', '上期(期间): N'], degraded:false, warnings:[], computedAt }
 * 输出(降级): { value:0, totalRevenue:0, previousRevenue:0, confidence:'low', degraded:true,
 *               warnings:['无收入数据'|'仅有单期收入数据'|'上期收入...'|'缺少有效期间'|'金额无效'|'图遍历失败'] }
 *
 * v2.0.0 口径（破坏性语义修正）:
 *   ① 按期间（优先 props.date，缺省用合法 props.period）归并收入：同一期间多行求和，
 *      期间按字典序升序排列，仅取最新两个不同期间 [上期, 本期]，不依赖节点插入顺序。
 *   ② 收入增长率 = (本期合计 − 上期合计) / 上期合计（round4）；收入合计 = 本期合计；
 *      上期合计 = previousRevenue。
 *   ③ 仅一期、上期合计 <= 0、缺期间/非法期间、金额非有限数值、空数据 → degraded，
 *      不产出 growth/total metrics（不用 0 冒充已计算增长率）。显式 0 是合法数值。
 *
 * V5-2 修复:
 *   ① 租户过滤键改用 `{ teamId }`（与 withOrgScope 的 TENANT_ALIAS_KEYS 归一化一致）。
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
 * 提取期间键：优先非空字符串 props.date，缺省用非空字符串 props.period。
 * 去除首尾空白后作为期间比较键；缺失/非字符串/空白 → null（不猜期间）。
 */
export function extractRevenuePeriod(node: { props: Record<string, unknown> }): string | null {
  const { date, period } = node.props;
  if (typeof date === 'string' && date.trim() !== '') {
    return date.trim();
  }
  if (typeof period === 'string' && period.trim() !== '') {
    return period.trim();
  }
  return null;
}

/** 仅接受有限数值（number 或数值字符串）；显式 0 保留；其余返回 null。 */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 提取金额：优先 props.total_revenue，其次 props.amount；仅接受有限数值（含数值字符串），
 * 显式 0 保留；存在首选字段但无效 → null（不静默回退到另一个字段）。
 */
export function extractRevenueAmount(node: { props: Record<string, unknown> }): number | null {
  if (node.props.total_revenue != null) {
    return toFiniteNumber(node.props.total_revenue);
  }
  if (node.props.amount != null) {
    return toFiniteNumber(node.props.amount);
  }
  return null;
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

function dedupeById(nodes: RevenueNode[]): RevenueNode[] {
  const seen = new Set<string>();
  const rows: RevenueNode[] = [];
  for (const node of nodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    rows.push(node);
  }
  return rows;
}

export async function computeRevenueGrowth(
  store: GraphStoreReader,
  input: RevenueInput,
): Promise<RevenueOutput> {
  const warnings: string[] = [];
  const computedAt = new Date().toISOString();
  const degradedResult = (collected: string[]): RevenueOutput => ({
    value: 0,
    totalRevenue: 0,
    previousRevenue: 0,
    confidence: 'low',
    evidence: [],
    degraded: true,
    warnings: collected,
    computedAt,
  });

  try {
    let revenueNodes: RevenueNode[] = [];
    let hasData = false;

    if (input.traversal) {
      try {
        const result = input.traversal.traverse([input.teamId], ['FUNDS', 'OPERATIONAL_EXECUTION']);
        if (result.nodes[0]) {
          revenueNodes = dedupeById(result.nodes.filter(isRevenueNode));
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

    if (!hasData || revenueNodes.length === 0) {
      warnings.push('无收入数据 — 无法计算增长率');
      return degradedResult(warnings);
    }

    const byPeriod = new Map<string, number>();
    let hasMissingPeriod = false;
    let hasInvalidAmount = false;
    for (const node of revenueNodes) {
      const period = extractRevenuePeriod(node);
      if (period === null) {
        hasMissingPeriod = true;
        continue;
      }
      const amount = extractRevenueAmount(node);
      if (amount === null) {
        hasInvalidAmount = true;
        continue;
      }
      byPeriod.set(period, (byPeriod.get(period) ?? 0) + amount);
    }

    if (hasMissingPeriod) {
      warnings.push('收入节点缺少有效期间（date/period）— 无法确定当期与上期');
    }
    if (hasInvalidAmount) {
      warnings.push('收入节点金额无效 — 无法计算增长率');
    }
    if (hasMissingPeriod || hasInvalidAmount) {
      return degradedResult(warnings);
    }

    const periods = [...byPeriod.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (periods.length === 0) {
      warnings.push('无有效收入期间 — 无法计算增长率');
      return degradedResult(warnings);
    }
    if (periods.length === 1) {
      warnings.push('仅有单期收入数据 — 无法计算增长率（需要两个不同期间）');
      return degradedResult(warnings);
    }

    const currentPeriod = periods[periods.length - 1] ?? '';
    const previousPeriod = periods[periods.length - 2] ?? '';
    const current = byPeriod.get(currentPeriod) ?? 0;
    const previous = byPeriod.get(previousPeriod) ?? 0;
    if (previous <= 0) {
      warnings.push(`上期收入为 ${previous}（≤0）— 增长率不可定义`);
      return degradedResult(warnings);
    }

    const growth = (current - previous) / previous;
    return {
      value: Math.round(growth * 10000) / 10000,
      totalRevenue: current,
      previousRevenue: previous,
      confidence: 'high',
      evidence: [`当期(${currentPeriod}): ${current}`, `上期(${previousPeriod}): ${previous}`],
      degraded: false,
      warnings,
      computedAt,
    };
  } catch (err: unknown) {
    return degradedResult([
      ...warnings,
      `计算失败: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
}
