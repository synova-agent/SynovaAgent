/**
 * agent/post-diagnosis-processor.ts — 诊断后处理服务 (L2)
 *
 * 封装 L4 的 GraphBridge/CommunityReports/EntityResolution 调用。
 * 铁律 39: L1 不得直接调用 L4，所有 L4 访问必须通过此 L2 服务。
 *
 * 接线: diagnosis.ts POST /api/diagnosis/consult 诊断完成后调用此服务。
 */
// @state: real
import { createLogger } from '@synova/logger';
import { loadSentinels } from '../sentinel/sentinel-loader';
import {
  getThresholdPort,
  type Actor,
  type PortResult,
} from './threshold-service';

const log = createLogger('agent/post-diagnosis-processor');

export interface EvolutionThresholdProposalInput {
  orgId: string;
  sentinelId: string;
  period: string;
  warning: number;
  critical: number;
  sourceType: 'manual_approved';
  sourceId: string;
  reason: string;
  actor: Actor;
  idempotencyKey: string;
}

export interface EvolutionThresholdProposalPort {
  createProposal(
    input: EvolutionThresholdProposalInput,
  ): Promise<PortResult<{ proposalId: number; idempotent: boolean }>>;
}

/**
 * @input 已注册的 T2 阈值端口与演化动作中的阈值提案字段。
 * @output 带哨兵定义补全的演化专用端口；未注册时返回 null。
 * @degraded 定义或指标不存在时返回 404，不写存储。
 * @authority 仅适配并调用既有 T2 端口，不持 DB、不新增写入口。
 * @not-here 不批准提案、不写内容文件、不处理 HTTP/RBAC。
 * @error 哨兵加载异常经 Promise 拒绝交由调用方显式记录。
 */
export function getEvolutionThresholdPort(): EvolutionThresholdProposalPort | null {
  const port = getThresholdPort();
  if (!port) return null;
  return {
    async createProposal(input) {
      const sentinelId = input.sentinelId.replace(/^sentinel-/, '');
      const found = loadSentinels().sentinels.find(item => item.manifest.name === sentinelId);
      if (!found) {
        return {
          ok: false,
          status: 404,
          code: 'THRESHOLD_DEFINITION_NOT_FOUND',
          message: `哨兵阈值定义不存在: ${sentinelId}`,
        };
      }
      const metricKey = Object.keys(found.manifest.thresholds)[0];
      if (!metricKey) {
        return {
          ok: false,
          status: 404,
          code: 'THRESHOLD_METRIC_NOT_FOUND',
          message: `哨兵阈值指标不存在: ${sentinelId}`,
        };
      }
      return port.createProposal({
        ...input,
        sentinelId,
        metricKey,
        defVersion: found.manifest.version,
      });
    },
  };
}

// ═══ L4 接口镜像 (铁律 39) ═══
// L2 声明所需 L4 接口子集，不直接 import L4 类型定义。
// 结构镜像自 src/l4/graph-bridge.ts:GraphStore — 运行时兼容性由结构子类型保证。
// 若 L4 接口变更, tests/architecture/graphstore-compatibility.test.ts 会检测漂移。

export interface GraphStoreLike {
  createNode(type: string, props: Record<string, unknown>, graph: string): string;
  createNodes(nodes: Array<{ type: string; props: Record<string, unknown> }>, graph: string): string[];
  queryNodes(type: string, filters?: Record<string, unknown>, graph?: string): Array<{ id: string; type: string; props: Record<string, unknown> }>;
  queryEdges(type?: string, from?: string, to?: string, graph?: string): Array<{ id: string; type: string; from: string; to: string; weight: number; props: Record<string, unknown> }>;
  createEdge(type: string, from: string, to: string, weight?: number, props?: Record<string, unknown>, graph?: string): string;
  createEdges(edges: Array<{ type: string; from: string; to: string; weight?: number; props?: Record<string, unknown> }>, graph: string): string[];
  getNode(id: string, graph: string): unknown | null;
  updateNode(id: string, props: Record<string, unknown>, graph: string): void;
  deleteNode(id: string, graph: string): void;
  deleteEdge(id: string, graph: string): void;
  traverse(startNodeId: string, edgeType?: string, maxDepth?: number, graph?: string): unknown;
  findPaths(from: string, to: string, edgeType?: string, maxDepth?: number, graph?: string): unknown[];
  queryTriples(pattern: Record<string, unknown>, graph?: string): unknown[];
  getNodeAtTime(id: string, timestamp: string, graph: string): unknown | null;
}

export interface CommunityReportLike {
  id: string;
  nodeCount: number;
  dominantTypes?: string[];
  summary: string;
  keyNodes?: string[];
}

export interface PostProcessResult {
  keyPersonRisksSynced: boolean;
  honaSynced: boolean;
  financialImpactSynced: boolean;
  capabilityGapSynced: boolean;
  sevenPowersSynced: boolean;
  cpcSynced: boolean;
  communityCount: number;
  autoMerged: number;
  queuedForReview: number;
  errors: string[];
}

export interface GraphBridgeLike {
  upsertFromKeyPersonRisk(risks: Array<{ roleId: string; riskLevel: string; knowledgeDomains: string[]; busFactor: number }>): void;
  upsertFromHONA(people: Array<Record<string, unknown>>, edges: Array<Record<string, unknown>>): void;
  upsertFromFinancialImpact(items: Array<Record<string, unknown>>): void;
  upsertFromCapabilityGap(gaps: Array<Record<string, unknown>>): void;
  upsertFromSevenPowers(powers: Array<Record<string, unknown>>): void;
  upsertFromCPC(processes: Array<Record<string, unknown>>): void;
}

export interface PostProcessEvents {
  onCommunityReports?: (count: number, communities: CommunityReportLike[]) => void;
  onEntityResolution?: (autoMerged: number, queuedForReview: number) => void;
}

/**
 * 执行诊断后处理 — GraphBridge 同步 + 社区报告 + 实体解析。
 *
 * 每步独立 try/catch, 单个失败不阻断整体 (铁律 24+31)。
 * 通过 app.locals DI 注入的 graphStore 实例调用 L4。
 */
export async function runPostDiagnosisProcessing(
  graphStore: GraphStoreLike,
  teamId: string,
  report: Record<string, unknown>,
  events?: PostProcessEvents,
): Promise<PostProcessResult> {
  const result: PostProcessResult = {
    keyPersonRisksSynced: false,
    honaSynced: false,
    financialImpactSynced: false,
    capabilityGapSynced: false,
    sevenPowersSynced: false,
    cpcSynced: false,
    communityCount: 0,
    autoMerged: 0,
    queuedForReview: 0,
    errors: [],
  };

  // 延迟导入 L4 模块 (运行时加载, 避免静态跨层依赖)
  // Step 4 fix: import 可能因 engine-core ESM 兼容问题失败 → 降级不阻断诊断
  let graphBridge: GraphBridgeLike | null = null;
  let generateCommunityReports: ((store: GraphStoreLike, teamId: string) => CommunityReportLike[]) | null = null;
  let resolveEntitiesL3: ((store: GraphStoreLike, teamId: string) => Promise<{ autoMerged: number; queuedForReview: number }>) | null = null;

  try {
    const [bridgeMod, communityMod, entityMod] = await Promise.all([
      import('../l4/graph-bridge'),
      import('../l4/community-reports'),
      import('../l4/entity-resolver'),
    ]);
    graphBridge = bridgeMod.createGraphBridge(graphStore, teamId) as unknown as GraphBridgeLike;
    generateCommunityReports = communityMod.generateCommunityReports as unknown as typeof generateCommunityReports;
    resolveEntitiesL3 = entityMod.resolveEntitiesL3 as unknown as typeof resolveEntitiesL3;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ err: msg }, 'L4 模块加载失败 — post-processing 降级, 诊断结果不受影响');
    result.errors.push(`L4 modules unavailable: ${msg}`);
    return result;
  }

  if (!graphBridge) {
    result.errors.push('GraphBridge: module not loaded');
    return result;
  }

  // 1. 关键人风险同步
  try {
    const findings = (report?.keyFindings || report?.findings) as Array<Record<string, unknown>> | undefined;
    if (findings?.length) {
      const risks = findings
        .filter(f => f.riskLevel)
        .map(f => ({
          roleId: (f.entity || f.roleId || '') as string,
          riskLevel: (f.riskLevel || 'medium') as string,
          knowledgeDomains: (f.domains || []) as string[],
          busFactor: (f.busFactor || 1) as number,
        }));
      if (risks.length > 0) {
        graphBridge.upsertFromKeyPersonRisk(risks);
        result.keyPersonRisksSynced = true;
      }
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "keyPersonRisk 同步失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`GraphBridge: ${msg}`);
  }

  // 1b. HONA — 人-组织网络分析同步
  try {
    const honaData = (report as { hona?: any; humanOrganization?: any }).hona
      || (report as { humanOrganization?: any }).humanOrganization;
    if (honaData?.people?.length > 0) {
      graphBridge.upsertFromHONA(honaData.people, honaData.interactions || honaData.edges || []);
      result.honaSynced = true;
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "HONA 同步失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`GraphBridge(HONA): ${msg}`);
  }

  // 1c. FinancialImpact — 财务影响分析同步
  try {
    const finData = (report as { financialImpact?: any; financial?: any }).financialImpact
      || (report as { financial?: any }).financial;
    if (finData?.items?.length > 0) {
      graphBridge.upsertFromFinancialImpact(finData.items);
      result.financialImpactSynced = true;
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "FinancialImpact 同步失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`GraphBridge(FinancialImpact): ${msg}`);
  }

  // 1d. CapabilityGap — 能力缺口分析同步
  try {
    const capData = (report as { capabilityGap?: any; capabilities?: any }).capabilityGap
      || (report as { capabilities?: any }).capabilities;
    if (capData?.gaps?.length > 0) {
      graphBridge.upsertFromCapabilityGap(capData.gaps);
      result.capabilityGapSynced = true;
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "CapabilityGap 同步失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`GraphBridge(CapabilityGap): ${msg}`);
  }

  // 1e. SevenPowers — 七力战略分析同步
  try {
    const stratData = (report as { sevenPowers?: any; strategy?: any }).sevenPowers
      || (report as { strategy?: any }).strategy;
    if (stratData?.powers?.length > 0) {
      graphBridge.upsertFromSevenPowers(stratData.powers);
      result.sevenPowersSynced = true;
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "SevenPowers 同步失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`GraphBridge(SevenPowers): ${msg}`);
  }

  // 1f. CPC — 关键流程链同步
  try {
    const cpcData = (report as { cpc?: any; processes?: any }).cpc
      || (report as { processes?: any }).processes;
    if (cpcData?.processes?.length > 0) {
      graphBridge.upsertFromCPC(cpcData.processes);
      result.cpcSynced = true;
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "CPC 同步失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`GraphBridge(CPC): ${msg}`);
  }

  // 2. 社区报告生成
  try {
    const communities = generateCommunityReports!(graphStore, teamId);
    result.communityCount = communities.length;
    if (communities.length > 0) {
      log.info({ teamId, count: communities.length }, 'P0-1 社区报告已生成');
      events?.onCommunityReports?.(communities.length, communities);
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "社区报告生成失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`CommunityReports: ${msg}`);
  }

  // 3. 实体解析
  try {
    const resolution = await resolveEntitiesL3!(graphStore, teamId);
    result.autoMerged = resolution.autoMerged;
    result.queuedForReview = resolution.queuedForReview;
    if (resolution.autoMerged > 0 || resolution.queuedForReview > 0) {
      log.info({ teamId, autoMerged: resolution.autoMerged, queued: resolution.queuedForReview }, 'P0-1 实体解析完成');
      events?.onEntityResolution?.(resolution.autoMerged, resolution.queuedForReview);
    }
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "实体解析失败");
    const msg = err instanceof Error ? err.message : String(err);
    result.errors.push(`EntityResolution: ${msg}`);
  }

  // ═══ P0-2: L0 组织自适应 — 纠错处理 + 阈值自适应 ═══
  try {
    const { OrgAdapter } = await import('@synova/evolution');
    const { getAgentMemoryStore } = await import('../l4/agent-memory-store');
    const { getDatabase } = await import('../init/engine-context');
    const db = getDatabase();
    const memoryStore = getAgentMemoryStore(db);
    const { getGlobalSentinelRunner } = await import('../sentinel/runner');
    const l3 = getGlobalSentinelRunner()?.getL0API() ?? null;
    const adapter = new OrgAdapter({
      graphStore: graphStore as import('@synova/evolution').GraphStoreLike,
      memoryStore: memoryStore as unknown as import('@synova/evolution').AgentMemoryStoreLike,
      l3,
      thresholdPort: getEvolutionThresholdPort(),
    });
    const adaptResult = await adapter.afterDiagnosis(teamId);
    if (adaptResult.degraded) {
      log.warn({ teamId, errors: adaptResult.errors }, '组织自适应降级');
    }
    if (adaptResult.correctionsProcessed > 0 || adaptResult.thresholdsAdjusted.length > 0) {
      log.info({ teamId, corrections: adaptResult.correctionsProcessed, adjustments: adaptResult.thresholdsAdjusted.length }, '组织自适应完成');
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ err: msg, teamId }, 'L0 组织自适应失败 — 降级 (不阻断诊断)');
  }

  // Codex #8: record baseline count after each diagnosis
  try {
    const { getBaselineStore } = await import('../sentinel/baseline-store');
    getBaselineStore().record('org-baseline-' + teamId, []);
  } catch (blErr: unknown) {
    log.warn({ err: blErr, teamId }, 'baseline record failed — degraded');
  }

  return result;
}
