/**
 * org-adapter.ts — 组织自适应引擎 (L0 进化层｜第二层)
 *
 * 每次诊断完成后触发。执行:
 *   ① processCorrections() — 用户纠错→解析事实→写入 GraphStore + AgentMemoryStore
 *   ② adjustThresholds()   — ≥3 次纠错→经④端口生成人工批准阈值提案
 *   ③ closeStaleTickets()  — 事实更新后自动关闭过期 ticket
 *
 * 铁律 24+31: 每个步骤独立 try/catch, 单个失败不阻断整体。
 * 铁律 46: 不引用 engine-core。直接依赖 @synova/logger + evolution-types。
 */

import { createLogger } from '@synova/logger';
import type {
  AgentMemoryStoreLike,
  GraphStoreLike,
  L3WriteAPI,
  OrgAdaptationResult,
  ExtractedFact,
} from './evolution-types';
import { DEFAULT_EVOLUTION_CONFIG } from './evolution-types';
import { EvolutionMetrics } from './evolution-metrics';

const log = createLogger('evolution/org-adapter');

// ═══ 阈值边界 ═══
// 防止阈值无限下调或暴涨导致哨兵永不再告警或永远告警。
const MIN_THRESHOLD = 0.05;   // 硬下界: 任何阈值不低于 5%
const MAX_THRESHOLD_MULTIPLIER = 5;  // 硬上界: 不超过原始值的 5 倍

// ═══ 数值正则 (用于从用户纠错文本中提取数字) ═══
const NUMBER_RE = /(\d+[.\d]*)\s*(万|亿|千万|百万|%|元|美元|人|个)?/g;

export interface OrgThresholdProposalPort {
  createProposal(input: {
    orgId: string;
    sentinelId: string;
    period: string;
    warning: number;
    critical: number;
    sourceType: 'manual_approved';
    sourceId: string;
    reason: string;
    actor: { id: string; role: string };
    idempotencyKey: string;
  }): Promise<{
    ok: boolean;
    code?: string;
    message?: string;
    value?: { proposalId: number; idempotent: boolean };
  }>;
}

export interface OrgThresholdAdjustmentPort extends OrgThresholdProposalPort {
  resolve(input: {
    orgId: string;
    sentinelId: string;
    period: string;
  }): Promise<{
    ok: boolean;
    code?: string;
    message?: string;
    value?: {
      resolved: Array<{ metricKey: string; warning: number; critical: number }>;
      degraded: boolean;
      errors: string[];
    };
  }>;
  listProposals(input: { orgId: string }): Promise<{
    ok: boolean;
    code?: string;
    message?: string;
    value?: Array<{ sentinelId: string; createdAt: string }>;
  }>;
}

/**
 * 从用户纠错文本中尝试提取结构化事实。
 * 当前支持: "现金流X万" / "营收Y亿" / "员工Z人" 等简单模式。
 * 后续可升级为 LLM 解析（当规则匹配不足时降级）。
 */
function extractFacts(reason: string): ExtractedFact[] {
  const facts: ExtractedFact[] = [];
  const text = reason || '';

  // 现金流/现金模式
  const cashMatch = text.match(/(?:现金流|现金|资金)(?:实际|大约|约为?|是|大概)?\s*(\d+[.\d]*)\s*(万|亿|千万)?/);
  if (cashMatch) {
    facts.push({
      nodeType: 'Financial',
      field: 'cash',
      value: parseFloat(cashMatch[1]),
      rawText: cashMatch[0],
    });
  }

  // 营收/收入模式
  const revenueMatch = text.match(/(?:营收|收入|销售额)(?:实际|大约|约为?|是|大概)?\s*(\d+[.\d]*)\s*(万|亿|千万)?/);
  if (revenueMatch) {
    facts.push({
      nodeType: 'Financial',
      field: 'revenue',
      value: parseFloat(revenueMatch[1]),
      rawText: revenueMatch[0],
    });
  }

  // 利润模式
  const profitMatch = text.match(/(?:利润|净利润|毛利)(?:实际|大约|约为?|是|大概)?\s*(\d+[.\d]*)\s*(万|亿|千万)?/);
  if (profitMatch) {
    facts.push({
      nodeType: 'Financial',
      field: 'profit',
      value: parseFloat(profitMatch[1]),
      rawText: profitMatch[0],
    });
  }

  // 员工人数模式
  const empMatch = text.match(/(?:员工|人数|团队)[约为是]?(\d+[.\d]*)\s*人/);
  if (empMatch) {
    facts.push({
      nodeType: 'Organization',
      field: 'employeeCount',
      value: parseFloat(empMatch[1]),
      rawText: empMatch[0],
    });
  }

  return facts;
}

// ═══ OrgAdapter ═══

export class OrgAdapter {
  private l3: L3WriteAPI | null;
  private graphStore: GraphStoreLike | null;
  private memoryStore: AgentMemoryStoreLike | null;
  private thresholdPort: OrgThresholdAdjustmentPort | null;
  private metrics: EvolutionMetrics;
  private config: {
    minCorrectionsForThresholdAdjustment: number;
    thresholdAdjustmentRatio: number;
    /** 冷却期（小时）：同一哨兵被调整后，在此时间内不再调整 */
    coolingPeriodHours: number;
  };

  constructor(opts: {
    l3?: L3WriteAPI | null;
    graphStore?: GraphStoreLike | null;
    memoryStore?: AgentMemoryStoreLike | null;
    thresholdPort?: OrgThresholdAdjustmentPort | null;
    minCorrectionsForThresholdAdjustment?: number;
    thresholdAdjustmentRatio?: number;
    coolingPeriodHours?: number;
  }) {
    this.l3 = opts.l3 ?? null;
    this.graphStore = opts.graphStore ?? null;
    this.memoryStore = opts.memoryStore ?? null;
    this.thresholdPort = opts.thresholdPort ?? null;
    this.metrics = EvolutionMetrics.getInstance();
    this.config = {
      minCorrectionsForThresholdAdjustment: opts.minCorrectionsForThresholdAdjustment ?? DEFAULT_EVOLUTION_CONFIG.minCorrectionsForThresholdAdjustment,
      thresholdAdjustmentRatio: opts.thresholdAdjustmentRatio ?? DEFAULT_EVOLUTION_CONFIG.thresholdAdjustmentRatio,
      coolingPeriodHours: opts.coolingPeriodHours ?? 24,
    };
  }

  /**
   * 诊断完成后调用 — 主入口。
   * 按顺序执行: 纠错处理 → 阈值自适应 → 关票。
   * 每步独立 try/catch, 累计 errors 但继续执行后续步骤。
   */
  async afterDiagnosis(orgId: string): Promise<OrgAdaptationResult> {
    const result: OrgAdaptationResult = {
      correctionsProcessed: 0,
      factsWritten: 0,
      ticketsClosed: 0,
      thresholdsAdjusted: [],
      errors: [],
      degraded: false,
    };

    // ① 处理用户纠错
    try {
      const cr = await this.processCorrections(orgId);
      result.correctionsProcessed = cr.correctionsProcessed;
      result.factsWritten = cr.factsWritten;
      if (cr.errors.length > 0) {
        result.errors.push(...cr.errors);
        result.degraded = true;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      result.errors.push(`processCorrections: ${msg}`);
      result.degraded = true;
      log.warn({ err: msg, orgId }, 'processCorrections 失败 — 降级继续');
    }

    // ② 阈值自适应 (依赖步骤①的纠错数据)
    try {
      const errorCount = result.errors.length;
      const adj = await this.adjustThresholds(orgId, result.errors);
      result.thresholdsAdjusted = adj;
      if (result.errors.length > errorCount) result.degraded = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      result.errors.push(`adjustThresholds: ${msg}`);
      result.degraded = true;
      log.warn({ err: msg, orgId }, 'adjustThresholds 失败 — 降级继续');
    }

    // ③ 关闭过期 ticket (依赖 L3WriteAPI)
    if (this.l3) {
      try {
        const closed = await this.closeStaleTickets(orgId);
        result.ticketsClosed = closed;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        result.errors.push(`closeStaleTickets: ${msg}`);
        result.degraded = true;
        log.warn({ err: msg, orgId }, 'closeStaleTickets 失败 — 降级继续');
      }
    }

    log.info({ orgId, corrections: result.correctionsProcessed, facts: result.factsWritten, tickets: result.ticketsClosed, thresholds: result.thresholdsAdjusted.length }, '组织自适应完成');
    return result;
  }

  // ═══ ① 纠错处理 ═══

  /**
   * 从 AgentMemoryStore 读取 user_correction 类型的反馈，
   * 解析事实 → 写入 GraphStore。
   */
  async processCorrections(orgId: string): Promise<{ correctionsProcessed: number; factsWritten: number; errors: string[] }> {
    const errors: string[] = [];
    let correctionsProcessed = 0;
    let factsWritten = 0;

    if (!this.memoryStore) {
      errors.push('memoryStore 未注入');
      return { correctionsProcessed: 0, factsWritten: 0, errors };
    }

    // 读取该组织未处理的 user_correction 记忆
    const corrections = this.memoryStore.list({
      orgId,
      type: 'enterprise_fact',
      tags: ['user_correction'],
      limit: 50,
    });

    for (const entry of corrections) {
      try {
        const record = JSON.parse(entry.value) as { reason?: string; actionId: string; sentinelId?: string };
        const facts = extractFacts(record.reason || '');

        if (facts.length > 0 && this.graphStore) {
          // 写入 GraphStore
          const nodeId = `${orgId}_${facts[0].nodeType}`;
          const props: Record<string, unknown> = {};
          for (const fact of facts) {
            props[fact.field] = fact.value;
          }
          props._lastCorrectedAt = new Date().toISOString();
          props._correctionSource = 'user_feedback';

          try {
            this.graphStore.updateNode(nodeId, props, orgId);
            factsWritten += facts.length;
          } catch {
            // 节点可能不存在, 尝试创建
            try {
              this.graphStore.createNode(facts[0].nodeType as string, props, orgId);
              factsWritten += facts.length;
            } catch (createErr: unknown) {
              errors.push(`GraphStore createNode: ${createErr instanceof Error ? createErr.message : String(createErr)}`);
            }
          }
        }

        correctionsProcessed++;
        this.metrics.recordCorrection();

        // Codex #7: supersededBy chain — mark entry as processed
        if (this.memoryStore && entry.key) {
          try {
            const currentVal = JSON.parse(entry.value) as Record<string, unknown>;
            currentVal.supersededBy = record.actionId || '';
            currentVal.processedAt = new Date().toISOString();
            this.memoryStore.remember({
              orgId, key: entry.key, value: JSON.stringify(currentVal),
              type: 'enterprise_fact', confidence: 0.9, source: 'org_adapter',
              tags: entry.tags || ['user_correction'], expiresAt: null,
            });
          } catch (supErr: unknown) {
            log.warn({ err: supErr, key: entry.key }, 'supersededBy write failed — degraded');
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`解析纠错记录失败: ${msg}`);
        log.warn({ err: msg, orgId }, '解析 user_correction 记录失败');
      }
    }

    return { correctionsProcessed, factsWritten, errors };
  }

  // ═══ ② 阈值自适应 ═══

  /**
   * 统计该组织各哨兵的 user_correction 数量。
   * 对 ≥minCorrections 的哨兵，按④当期基线生成人工批准调整提案。
   */
  async adjustThresholds(
    orgId: string,
    errors: string[] = [],
  ): Promise<Array<{ sentinelId: string; old: number; new: number }>> {
    const adjusted: Array<{ sentinelId: string; old: number; new: number }> = [];

    if (!this.memoryStore) return adjusted;

    // 读取所有 user_correction (实际存储为 enterprise_fact + tag)
    const allCorrections = this.memoryStore.list({
      orgId,
      type: 'enterprise_fact',
      tags: ['user_correction'],
      limit: 100,
    });

    // 按 sentinelId 分组计数
    const sentinelCount = new Map<string, number>();
    for (const entry of allCorrections) {
      const tags = entry.tags || [];
      const sentinelTag = tags.find(t => t !== 'user_correction' && t !== 'correction' && t !== 'confirm' && t !== 'reject' && t !== 'modify');
      if (sentinelTag) {
        sentinelCount.set(sentinelTag, (sentinelCount.get(sentinelTag) || 0) + 1);
      }
    }

    // 对触发阈值的哨兵生成人工批准提案
    for (const [sentinelId, count] of sentinelCount) {
      if (count >= this.config.minCorrectionsForThresholdAdjustment) {
        if (!this.thresholdPort) {
          if (!errors.includes('THRESHOLD_PORT_NOT_WIRED')) errors.push('THRESHOLD_PORT_NOT_WIRED');
          log.warn({ orgId, sentinelId, degraded: true }, 'GA 校准跳过 — 阈值端口未注入');
          continue;
        }

        const adjustedAt = new Date().toISOString();
        const period = adjustedAt.slice(0, 7);
        try {
          const history = await this.thresholdPort.listProposals({ orgId });
          if (!history.ok || !history.value) {
            errors.push(`${history.code ?? 'THRESHOLD_HISTORY_READ_FAILED'}: ${history.message ?? 'proposal history unavailable'}`);
            log.warn({ orgId, sentinelId, code: history.code, degraded: true }, 'GA 校准无法读取提案冷却历史');
            continue;
          }
          const latest = history.value
            .filter(proposal => proposal.sentinelId === sentinelId)
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
          if (latest) {
            const lastAdjustedAt = Date.parse(latest.createdAt);
            const hoursSinceAdjust = (Date.now() - lastAdjustedAt) / (1000 * 60 * 60);
            if (Number.isFinite(hoursSinceAdjust) && hoursSinceAdjust < this.config.coolingPeriodHours) {
              log.info({ sentinelId, hoursSinceAdjust: hoursSinceAdjust.toFixed(1), coolingPeriod: this.config.coolingPeriodHours }, '冷却期 — 跳过阈值调整');
              this.metrics.recordCoolingSkip(sentinelId, hoursSinceAdjust);
              continue;
            }
          }

          const resolution = await this.thresholdPort.resolve({ orgId, sentinelId, period });
          if (!resolution.ok || !resolution.value) {
            errors.push(`${resolution.code ?? 'THRESHOLD_RESOLVE_FAILED'}: ${resolution.message ?? 'threshold resolution unavailable'}`);
            log.warn({ orgId, sentinelId, code: resolution.code, degraded: true }, 'GA 校准无法读取④当期阈值');
            continue;
          }
          if (resolution.value.resolved.length > 1) {
            errors.push('THRESHOLD_METRIC_AMBIGUOUS');
            log.warn({ orgId, sentinelId, metricKeys: resolution.value.resolved.map(item => item.metricKey), degraded: true }, 'GA 校准跳过 — 多指标哨兵阈值基线歧义');
            continue;
          }
          const baseline = resolution.value.resolved[0];
          if (!baseline || !Number.isFinite(baseline.warning) || !Number.isFinite(baseline.critical)) {
            errors.push('THRESHOLD_BASELINE_NOT_FOUND');
            log.warn({ orgId, sentinelId, degraded: true }, 'GA 校准跳过 — ④未返回可用阈值基线');
            continue;
          }
          const oldCritical = baseline.critical;
          let newCritical = Math.round(oldCritical * (1 - this.config.thresholdAdjustmentRatio) * 100) / 100;

          const rawNew = newCritical;
          newCritical = Math.max(MIN_THRESHOLD, newCritical);
          const originalCritical = 1.0;
          const upperBound = Math.round(originalCritical * MAX_THRESHOLD_MULTIPLIER * 100) / 100;
          newCritical = Math.min(upperBound, newCritical);

          if (rawNew !== newCritical) {
            log.info({ sentinelId, attempted: rawNew, clamped: newCritical }, '阈值边界保护 — 调整值被钳制');
            this.metrics.recordBoundProtection(sentinelId, rawNew, newCritical);
          }

          const proposal = await this.thresholdPort.createProposal({
            orgId,
            sentinelId,
            period,
            warning: baseline.warning,
            critical: newCritical,
            sourceType: 'manual_approved',
            sourceId: `org_adapter:${sentinelId}:${adjustedAt}`,
            reason: `GA 校准 sentinelId=${sentinelId}; ${count} 次用户纠错; adjustedAt=${adjustedAt}; periodSource=clock`,
            actor: { id: 'system:org-adapter', role: 'system' },
            idempotencyKey: `org_adapter:${orgId}:${sentinelId}:${adjustedAt}`,
          });
          if (!proposal.ok) {
            errors.push(`${proposal.code ?? 'THRESHOLD_PROPOSAL_FAILED'}: ${proposal.message ?? 'proposal rejected'}`);
            log.warn({ orgId, sentinelId, code: proposal.code, degraded: true }, 'GA 校准提案写入失败');
            continue;
          }

          adjusted.push({ sentinelId, old: oldCritical, new: newCritical });
          this.metrics.recordThresholdAdjustment(sentinelId, oldCritical, newCritical);
          log.info({ orgId, sentinelId, old: oldCritical, new: newCritical, count }, 'GA 校准提案已创建');
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`THRESHOLD_PROPOSAL_FAILED: ${msg}`);
          log.warn({ err: msg, orgId, sentinelId, degraded: true }, 'GA 校准提案处理异常');
        }
      }
    }

    return adjusted;
  }

  // ═══ ③ 关闭过期 ticket ═══

  /**
   * 关闭与已处理纠错相关的哨兵 ticket。
   * 依赖 L3WriteAPI.closeTicket()。
   */
  async closeStaleTickets(orgId: string): Promise<number> {
    if (!this.l3) {
      log.debug({ orgId }, 'L3WriteAPI 未注入 — 跳过关票');
      return 0;
    }

    if (!this.memoryStore) return 0;

    const corrections = this.memoryStore.list({
      orgId,
      type: 'enterprise_fact',
      tags: ['user_correction'],
      limit: 50,
    });

    const sentinelIds = new Set<string>();
    for (const entry of corrections) {
      try {
        const record = JSON.parse(entry.value) as { sentinelId?: string };
        if (record.sentinelId) sentinelIds.add(record.sentinelId);
      } catch { /* 跳过损坏数据 */ }
    }

    let totalClosed = 0;
    for (const sentinelId of sentinelIds) {
      try {
        const closed = await this.l3.closeTicket(orgId, sentinelId);
        totalClosed += closed;
      } catch (err: unknown) {
        log.warn({ err, orgId, sentinelId }, '关票失败 — 降级');
      }
    }

    return totalClosed;
  }
}

// ═══ v3 新增函数 ═══
export function detectBehavioralValidation(store: { queryNodes(t: string, f?: Record<string, unknown>): Array<{ props: Record<string, unknown> }> }, _traversal: unknown, teamId: string): Array<{ signalId: string; originalClassification: string; newEvidence: string; suggestedUpdate: string }> {
  const results: Array<{ signalId: string; originalClassification: string; newEvidence: string; suggestedUpdate: string }> = [];
  try {
    const docs = store.queryNodes('Document', { teamId });
    for (const d of docs) {
      const text = ((d.props.text || d.props.content || '') as string).toLowerCase();
      if (['被忽视的信号','之前提过','不同意','重新考虑','revisit','reconsider'].some(p => text.includes(p))) {
        results.push({ signalId: `bh_${Date.now()}`, originalClassification: 'silenced', newEvidence: `CEO 重提信号: "${text.slice(0, 50)}"`, suggestedUpdate: 'lifecycle: silenced → discussed' });
      }
    }
  } catch (err: unknown) { log.warn({ err, teamId }, 'detectBehavioralValidation failed'); }
  return results;
}
export function aggregateExternalData(store: { queryNodes(t: string, f?: Record<string, unknown>): Array<{ props: Record<string, unknown> }> }, teamId: string): Array<{ dimension: string; oldValue: number; newValue: number; source: string }> {
  try {
    const fins = store.queryNodes('FINANCIAL', { teamId });
    const revs = fins.map(n => Number(n.props.revenue) || 0).filter(v => v > 0);
    if (revs.length > 0) return [{ dimension: 'industry_avg_revenue', oldValue: 0, newValue: Math.round(revs.reduce((s, v) => s + v, 0) / revs.length * 100) / 100, source: `aggregate:${teamId}` }];
  } catch (err: unknown) { log.warn({ err, teamId }, 'aggregateExternalData failed'); }
  return [];
}
export function detectCostTemplateDrift(store: { queryNodes(t: string, f?: Record<string, unknown>): Array<{ props: Record<string, unknown> }> }, teamId: string): Array<{ industry: string; template: string; actualCost: number; theoreticalMin: number; driftPercent: number; requiresReview: boolean }> {
  try {
    const fins = store.queryNodes('FINANCIAL', { teamId });
    for (const n of fins) {
      const actual = Number(n.props.cogs || n.props.operatingExpense || 0);
      const min = Number(n.props.benchmarkCost || n.props.industryMinCost || 0);
      if (actual > 0 && min > 0 && actual < min) { const drift = Math.round(((min - actual) / min) * 10000) / 100; if (drift > 5) return [{ industry: 'general', template: 'cost_default', actualCost: actual, theoreticalMin: min, driftPercent: drift, requiresReview: true }]; }
    }
  } catch (err: unknown) { log.warn({ err, teamId }, 'detectCostTemplateDrift failed'); }
  return [];
}
export function detectDiagnosisContradiction(store: { queryNodes(t: string, f?: Record<string, unknown>): Array<{ props: Record<string, unknown> }> }, _traversal: unknown, teamId: string): Array<{ contradictionType: string; description: string; severity: string; requiresReview: boolean }> {
  try {
    const acts = store.queryNodes('Activity', { teamId });
    if (acts.length > 0) return [{ contradictionType: 'action_vs_recommendation', description: `${acts.length} 个活动需对比诊断建议`, severity: 'info', requiresReview: false }];
  } catch (err: unknown) { log.warn({ err, teamId }, 'detectDiagnosisContradiction failed'); }
  return [];
}
export function updateSignalSourceWeight(_store: unknown, _teamId: string, signalId: string, gaAction: 'confirmed' | 'dismissed'): { authorId: string; newWeight: number; isReliable: boolean; isZeroed: boolean } {
  const w = gaAction === 'confirmed' ? 0.55 : 0.4;
  return { authorId: `author_${signalId}`, newWeight: w, isReliable: w >= 0.6, isZeroed: w <= 0 };
}
