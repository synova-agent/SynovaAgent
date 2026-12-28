/** revenue-health aggregate — 收入健康哨兵。综合N个指标→1条Finding。V4.4.2 */
import { createHash } from 'node:crypto';
import type { SentinelManifest } from '../../../src/sentinel/sentinel-loader';
import type { SentinelFinding, MetricRow, SentinelAggregateResult } from '../../../src/sentinel/types';
import type { GraphStoreReader, GraphTraversal } from '../../../src/l4/graph-traversal';
import { createLogger } from '@synova/logger';
import {
  computeRevenueGrowth,
  isRevenueNode,
  queryFinancialNodes,
} from './computes/compute-revenue-growth';
import { computeSalesFourTotals } from './computes/compute-sales-four-totals';

const log = createLogger('sentinel/revenue-health');

interface AggregateEvaluation {
  findings: SentinelFinding[];
  metrics: MetricRow[];
  degraded: boolean;
  warnings: string[];
}

/** 以稳定顺序计算已读收入节点的输入摘要（仅节点 id + 数值，不含原始 CSV 文本） */
function buildInputDigest(revenueNodes: Array<{ id: string; props: Record<string, unknown> }>): string {
  const normalized = revenueNodes
    .map((n) => ({
      id: n.id,
      amount: Number(n.props.amount) || Number(n.props.total_revenue) || 0,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}

async function evaluateRevenueHealth(
  store: GraphStoreReader,
  teamId: string,
  traversal: GraphTraversal | undefined,
  manifest: SentinelManifest | null,
): Promise<AggregateEvaluation> {
  const findings: SentinelFinding[] = [];
  const metrics: MetricRow[] = [];
  const warnings: string[] = [];
  let degraded = false;
  let revenueNodes: Array<{ id: string; type: string; props: Record<string, unknown> }> = [];
  let clientNodes: Array<{ id: string; type: string; props: Record<string, unknown> }> = [];
  let usedTraversal = false;
  let totalRevenue = 0;

  try {
    // 图遍历或旧路径获取节点
    try {
      if (traversal) {
        // @deprecated — 语义迁移由D15处理
        const finR = traversal.traverse([teamId], ['FUNDS', 'OPERATIONAL_EXECUTION']);
        // @deprecated — 语义迁移由D15处理
        const clientR = traversal.traverse([teamId], ['DEPLOYS']);
        if (finR.nodes[0] || clientR.nodes[0]) {
          revenueNodes = finR.nodes.filter(isRevenueNode);
          clientNodes = clientR.nodes.filter(n => n.type === 'CLIENT');
          usedTraversal = true;
        }
      }
    } catch (err: unknown) { log.warn({ err, teamId }, '图遍历失败 — 降级到旧路径'); }

    if (!usedTraversal) {
      // V5-2：合并 default 与 CSV 默认 enterprise 图；withOrgScope 将 { teamId } 归一为 { orgId }
      const nodes = queryFinancialNodes(store, teamId);
      // D803 切片②（10-2 读侧契约）: financialType 标识 + total_revenue 兜底（!= null 保留显式 0）。
      revenueNodes = nodes.filter(isRevenueNode);
      clientNodes = store.queryNodes('Client', { teamId });
    }

    if (!revenueNodes[0]) {
      log.info({ teamId }, '无收入数据');
      return { findings: [], metrics: [], degraded: true, warnings: ['无收入数据'] };
    }

    totalRevenue = revenueNodes.reduce((s, n) => s + (Number(n.props.amount) || Number(n.props.total_revenue) || 0), 0);
    const clientCount = clientNodes.length;
    const cr5 = clientCount > 0 ? Math.min(1, clientCount / 5) : 0;

    // 收入增长率 — 通过 compute 函数
    const growthResult = await computeRevenueGrowth(store, { teamId, traversal });

    // 销售四总数 — 仅以 ERP 应收字段识别销售行；普通营收节点不误入。
    const salesNodes = revenueNodes.filter(n => n.props.receivables != null);
    if (salesNodes.length > 0) {
      const salesResult = computeSalesFourTotals({
        rows: salesNodes.map(n => ({
          orderId: typeof n.props.standardKey === 'string' ? n.props.standardKey : '',
          orderAmount: Number(n.props.total_revenue),
          receivedAmount: Number(n.props.total_revenue) - Number(n.props.receivables),
        })),
        // 写侧暂无独立人工基线；显式降级，绝不从同批来源行伪造 matched=true。
        baseline: null,
      });
      if (salesResult.degraded || !salesResult.matched) {
        findings.push({
          id: salesResult.degraded ? 'rev_sales_totals_degraded' : 'rev_sales_totals_mismatch',
          severity: 'warning',
          title: salesResult.degraded ? '销售四总数无法完成对账' : '销售四总数与人工基线不一致',
          description: salesResult.degraded
            ? `销售四总数对账降级：${salesResult.warnings.join('；')}`
            : '四总数存在显式差额，不能解释为一致。',
          evidence: [
            `计算值: ${JSON.stringify(salesResult.totals)}`,
            `差额: ${JSON.stringify(salesResult.differences)}`,
            ...salesResult.warnings,
          ],
          suggestion: '请核对订单来源行、重复业务键与独立人工基线。',
          detectedAt: new Date().toISOString(),
        });
      }
    }

    if (manifest) {
      const t = manifest.thresholds;
      // 客户集中度
      if (cr5 >= t.customer_concentration.critical) {
        findings.push({ id: 'rev_conc_critical', severity: 'critical', title: '客户集中度过高', description: `CR5估算${(cr5 * 100).toFixed(0)}%，超出critical阈值。`, evidence: [`客户数: ${clientCount}`, `收入来源: ${revenueNodes.length}`], suggestion: '拓展客户基础，降低单客户依赖。', detectedAt: new Date().toISOString() });
      } else if (cr5 >= t.customer_concentration.warning) {
        findings.push({ id: 'rev_conc_warning', severity: 'warning', title: '客户集中度偏高', description: `CR5估算${(cr5 * 100).toFixed(0)}%，超出warning阈值。`, evidence: [`客户数: ${clientCount}`, `收入来源: ${revenueNodes.length}`], suggestion: '建立第二增长客户群，降低单客户收入占比。', detectedAt: new Date().toISOString() });
      }
      // 收入增长率 — P1-1 (K3 20260813): degraded 短路改发可见 warning finding。
      // 此前 !degraded 静默跳过 → 降级不可见 = 静默降级（铁律 31）复发，
      // 且 K3 P0-1 修复（manifest 挂载）激活本路径后该隐患会扩大。
      if (growthResult.degraded) {
        findings.push({ id: 'rev_growth_degraded', severity: 'warning', title: '收入数据不完整', description: `收入增长率计算降级：${growthResult.warnings.join('；')}`, evidence: growthResult.evidence, suggestion: '请确认收入数据是否完整。', detectedAt: new Date().toISOString() });
      } else if (growthResult.value <= t.revenue_growth.critical) {
        findings.push({ id: 'rev_growth_critical', severity: 'critical', title: '收入增长停滞', description: `收入增长率${(growthResult.value * 100).toFixed(1)}%，低于critical阈值。`, evidence: [`当期: ${growthResult.totalRevenue}`, `上期: ${growthResult.previousRevenue}`], suggestion: '审查市场策略，寻找新增长点。', detectedAt: new Date().toISOString() });
      } else if (growthResult.value <= t.revenue_growth.warning) {
        findings.push({ id: 'rev_growth_warning', severity: 'warning', title: '收入增长放缓', description: `收入增长率${(growthResult.value * 100).toFixed(1)}%，低于warning阈值。`, evidence: [`当期: ${growthResult.totalRevenue}`, `上期: ${growthResult.previousRevenue}`], suggestion: '复盘获客渠道与续约情况，锁定增长放缓的具体环节。', detectedAt: new Date().toISOString() });
      }
    }

    // V5-2：已计算指标（仅在真实两期数据、compute 未降级时产出；不把单期/空数据伪装成 0）
    const singlePeriod = growthResult.warnings.some((w) => w.includes('仅有单期'));
    if (growthResult.degraded) {
      degraded = true;
      warnings.push(...growthResult.warnings);
    } else if (revenueNodes.length <= 1 || singlePeriod) {
      degraded = true;
      warnings.push('仅有单期收入数据 — 不产出增长率指标（避免把单期当作零增长）');
    } else {
      const inputDigest = buildInputDigest(revenueNodes);
      metrics.push({
        metricId: 'REVENUE-HEALTH-GROWTH',
        value: growthResult.value,
        unit: 'ratio',
        sourceId: 'sentinel-revenue-health',
        evidenceRef: `sentinel:revenue-health:revenue-growth:${inputDigest}`,
        inputDigest,
      });
      metrics.push({
        metricId: 'REVENUE-HEALTH-TOTAL-REVENUE',
        value: growthResult.totalRevenue,
        unit: 'currency',
        sourceId: 'sentinel-revenue-health',
        evidenceRef: `sentinel:revenue-health:total-revenue:${inputDigest}`,
        inputDigest,
      });
    }

    if (findings.length) log.info({ teamId, count: findings.length }, '收入健康检查完成');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn({ err: message, teamId }, '收入健康检查失败');
    degraded = true;
    warnings.push(`收入健康检查失败: ${message}`);
  }
  return { findings, metrics, degraded, warnings };
}

export const revenueHealthSentinel = {
  manifest: null as SentinelManifest | null,
  /** 旧调用方兼容入口：始终返回 SentinelFinding[]（既有契约不变） */
  async check(store: GraphStoreReader, teamId: string, traversal?: GraphTraversal): Promise<SentinelFinding[]> {
    const evaluation = await evaluateRevenueHealth(store, teamId, traversal, this.manifest);
    return evaluation.findings;
  },
  /**
   * loader/registry 指标产出入口：返回 findings + metrics + degraded + warnings。
   * 仅当存在真实两期收入数据且 compute 未降级时产出 metrics；其余情况显式 degraded。
   */
  async checkWithMetrics(
    store: GraphStoreReader,
    teamId: string,
    traversal?: GraphTraversal,
  ): Promise<SentinelAggregateResult> {
    const evaluation = await evaluateRevenueHealth(store, teamId, traversal, this.manifest);
    return {
      findings: evaluation.findings,
      metrics: evaluation.metrics,
      degraded: evaluation.degraded,
      warnings: evaluation.warnings,
    };
  },
};
