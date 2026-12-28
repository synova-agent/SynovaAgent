/**
 * agent/sentinel-service.ts — Sentinel 数据服务 (L2)
 * @state: real
 *
 * L2 编排层对 L1 暴露的哨兵发现 + 信号 + 手动触发接口。
 * L1 (routes/) 通过此服务获取哨兵运行结果，不直接访问 L3 (sentinel/runner)。
 *
 * 铁律 39: L1→L2 ✅ | L2→L3 ✅
 */

import type { Sentinel, SentinelContext, SentinelFinding, SentinelCheckResult } from '../sentinel/types';
import type { AggregatedSignal } from '../sentinel/signal-aggregator';
import {
  getGlobalSentinelRunner,
  type GaManualSignalInput,
  type TicketRow,
  type TicketStatus,
  type TicketTransitionTarget,
  type TransitionResult,
} from '../sentinel/runner';
import { aggregateSignals } from '../sentinel/signal-aggregator';
import {
  listRecentReadings,
  summarizeMetricTrends,
  type MetricReadingsQuery,
  type MetricReadingsReadResult,
  type MetricTrendsReadResult,
} from '../sentinel/metric-readings-reader';
import { createMetricSink, type MetricSink } from '../sentinel/metric-readings-writer';
import type { Database } from 'better-sqlite3';
import { createLogger } from '@synova/logger';
import { systemClock } from '../services/clock';

const log = createLogger('agent/sentinel-service');

// ═══ Types ═══

export interface FindingsQuery {
  sentinelId?: string;
  severity?: 'critical' | 'warning' | 'info';
  limit?: number;
  offset?: number;
}

export interface FindingsResponse {
  ok: boolean;
  total: number;
  findings: Array<{
    sentinelId: string;
    sentinelName: string;
    finding: SentinelFinding;
    checkedAt: string;
  }>;
}

export interface SignalsResponse {
  ok: boolean;
  total: number;
  criticalCount: number;
  warningCount: number;
  signals: AggregatedSignal[];
}

export interface RunOnceResponse {
  ok: boolean;
  sentinelId: string;
  result: SentinelCheckResult | null;
  error?: string;
}

/** 哨兵清单项（D595 MCP sentinel_list 消费形状） */
export interface SentinelListItem {
  id: string;
  name: string;
  layer: string;
  priority: string;
  mode: string;
}

/** 哨兵清单响应（D595 L2 出口 listSentinels 契约形状） */
export interface SentinelListResponse {
  ok: boolean;
  total: number;
  sentinels: SentinelListItem[];
}

export interface ExpertReportsResponse {
  ok: boolean;
  reports: Array<{
    sentinelId: string;
    expert: string;
    summary: string;
    confidence: number;
    checkedAt: string;
  }>;
}

/**
 * 工单视图（D580 8-2 扩展）: 旧字段 id/title/severity/createdAt 保持（向后兼容, spec §5.2）;
 * 新增 status 与 resolvedAt?（表行权威字段）。
 */
export interface SentinelTicketView {
  id: string;
  title: string;
  /** J5 / #405：触发工单的哨兵信号 id（台账读回的 nodeId 同口径：signalId 优先，工单 id 兜底） */
  signalId?: string;
  severity: 'critical' | 'warning' | 'info';
  createdAt: string;
  status: TicketStatus;
  resolvedAt?: string;
}

/**
 * 工单查询响应（D580 8-2: source + degraded 双标记 — 裁决 3, 结构化字段优先于约定字符串）:
 *   source: 'table'           — 表有行（权威路径, 写读同源）
 *   source: 'memory-fallback' — 表空/db 失败 → 内存派生兜底（+ degraded: true）
 */
export interface TicketsResponse {
  ok: boolean;
  source: 'table' | 'memory-fallback';
  degraded?: boolean;
  tickets: SentinelTicketView[];
}

/** 工单状态机迁移目标枚举（L1 body.to 校验依据） */
export const TRANSITION_TARGETS = ['acknowledged', 'resolved', 'dismissed'] as const;

/**
 * L1 类型出口（铁律 39 修复）: TicketStatus 重导出自 L3 runner——L1 routes 只经 L2 消费类型,
 * 禁止直触 '../sentinel/runner'（CI check-architecture L1→L3 拦截实证 2026-09-06, type-only import 同拦）。
 */
export type { TicketStatus };

// ═══ D603 L1 出口扩展（扫描报告 §三 簇2 哨兵簇）: GA 标注准确率经 L2 消费 ═══
// routes/ga-annotations 不再直触 '../sentinel/sentinel-accuracy'（L1→L3，基线存量已清）。
export { computeSentinelAccuracy } from '../sentinel/sentinel-accuracy';
export type { AnnotationRecord as SentinelAccuracyAnnotation } from '../sentinel/sentinel-accuracy';

/**
 * transitionSentinelTicket 返回（D580 8-4）: runner TransitionResult 原样传播 + L2 专属分类:
 *   INVALID_TARGET（to 非法枚举 → 路由 400）/ SENTINEL_RUNNER_UNAVAILABLE（runner 未初始化 → 503）。
 */
export type SentinelTicketTransitionResult =
  | TransitionResult
  | { ok: false; error: 'INVALID_TARGET' }
  | { ok: false; degraded: true; error: 'SENTINEL_RUNNER_UNAVAILABLE' };

/** D551: GA 手动信号注入结果（degraded 显式传播，铁律 31） */
export interface ManualSignalInjectionResult {
  ok: boolean;
  /** 注入的 finding id（可在 GET /api/sentinel/findings 按 sentinelId='ga-manual' 查） */
  findingId: string | null;
  degraded?: boolean;
  error?: string;
}

// ═══ Service ═══

/** 查询哨兵发现列表 */
export function getSentinelFindings(query: FindingsQuery = {}): FindingsResponse {
  const runner = getGlobalSentinelRunner();
  if (!runner) {
    return { ok: false, total: 0, findings: [] };
  }

  try {
    const records = runner.getRecentResults();
    const all: Array<{ sentinelId: string; sentinelName: string; finding: SentinelFinding; checkedAt: string }> = [];

    for (const [sentinelId, runs] of records) {
      for (const run of runs) {
        if (!run.result.findings) continue;
        for (const finding of run.result.findings) {
          if (query.severity && finding.severity !== query.severity) continue;
          all.push({
            sentinelId,
            sentinelName: run.sentinelName,
            finding,
            checkedAt: run.result.checkedAt,
          });
        }
      }
    }

    // 排序: critical 优先, 按 detectedAt
    all.sort((a, b) => {
      const sev: Record<string, number> = { emergency: 0, critical: 0, warning: 1, info: 2 };
      const sa = sev[a.finding.severity] ?? 3;
      const sb = sev[b.finding.severity] ?? 3;
      if (sa !== sb) return sa - sb;
      return b.finding.detectedAt.localeCompare(a.finding.detectedAt);
    });

    const total = all.length;
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const findings = all.slice(offset, offset + limit);

    return { ok: true, total, findings };
  } catch (err: unknown) {
    log.warn({ err }, 'getSentinelFindings 失败 — degraded');
    return { ok: false, total: 0, findings: [] };
  }
}

/** 获取聚合信号 */
export function getAggregatedSignals(): SignalsResponse {
  const runner = getGlobalSentinelRunner();
  if (!runner) return { ok: false, total: 0, criticalCount: 0, warningCount: 0, signals: [] };

  try {
    const allFindings: SentinelFinding[] = [];
    for (const runs of runner.getRecentResults().values()) {
      for (const run of runs) {
        if (run.result.findings) allFindings.push(...run.result.findings);
      }
    }
    if (allFindings.length === 0) return { ok: true, total: 0, criticalCount: 0, warningCount: 0, signals: [] };

    // 包装为 SentinelCheckResult 供 aggregateSignals 消费
    const checkResults: import('../sentinel/types').SentinelCheckResult[] = [{
      sentinelId: 'sentinel-service',
      ok: true,
      findings: allFindings,
      durationMs: 0,
      checkedAt: new Date().toISOString(),
    }];
    const aggregated = aggregateSignals(checkResults);
    return {
      ok: true,
      total: aggregated.signals.length,
      criticalCount: aggregated.stats.criticalSignals,
      warningCount: aggregated.signals.filter(s => s.severity === 'warning').length,
      signals: aggregated.signals,
    };
  } catch (err: unknown) {
    log.warn({ err }, 'getAggregatedSignals 失败 — degraded');
    return { ok: false, total: 0, criticalCount: 0, warningCount: 0, signals: [] };
  }
}

/**
 * listSentinels — 哨兵清单查询（D595 新增 L2 出口，供 MCP sentinel_list 消费）
 * 契约:
 *   @input  — 无参
 *   @output — { ok: true, total, sentinels: Array<{id,name,layer,priority,mode}> }
 *             （layer 直读 config.layer——SentinelConfig 已含该字段（sentinel-loader.ts:247
 *              字面量赋值证据），缺失时回退 category；禁断言直读，CT-46）
 *   @degraded — registry 访问失败 → log.warn + { ok: false, total: 0, sentinels: [] }
 *               （铁律 24 不静默）
 *   @error  — 不抛（分类返回，模式对齐 getSentinelFindings 降级路径）
 */
export async function listSentinels(): Promise<SentinelListResponse> {
  try {
    const { getSentinelRegistry } = await import('../sentinel/registry');
    const sentinels = getSentinelRegistry().list().map(s => ({
      id: s.config.id,
      name: s.config.name,
      layer: s.config.layer || s.config.category,
      priority: s.config.priority,
      mode: s.config.mode,
    }));
    return { ok: true, total: sentinels.length, sentinels };
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, '[listSentinels] registry 访问失败 — degraded 空清单');
    return { ok: false, total: 0, sentinels: [] };
  }
}

/** 手动触发单个哨兵运行 (ID 兼容: 同时接受 'sentinel-xxx' 和 'xxx' 格式) */
export async function runSentinelOnce(sentinelId: string): Promise<RunOnceResponse> {
  try {
    const { getSentinelRegistry } = await import('../sentinel/registry');
    const registry = getSentinelRegistry();
    // 先尝试原始 ID, 再尝试带 sentinel- 前缀的完整 ID
    let sentinel = registry.get(sentinelId);
    if (!sentinel && !sentinelId.startsWith('sentinel-')) {
      sentinel = registry.get(`sentinel-${sentinelId}`);
      if (sentinel) sentinelId = `sentinel-${sentinelId}`;
    }
    if (!sentinel) return { ok: false, sentinelId, result: null, error: `哨兵不存在: ${sentinelId}` };

    // GS-05 告警闭环（D356 缺口修复）: runner 可用时走 runner 管线——runOnce（记录运行
    // → recentResults）+ aggregateAndDispatch（信号聚合 → 专家 → sentinel_tickets 工单闭环）。
    // 复用现有管线（I2 单源），不重复工单逻辑。降级（铁律 24/31）: runner 不可用/管线失败
    // → 回退直连 check（保持 D453 行为，log.warn 不静默）。
    const { getGlobalSentinelRunner } = await import('../sentinel/runner');
    const runner = getGlobalSentinelRunner();
    if (runner) {
      try {
        const runResult = await runner.runOnce(sentinelId);
        if (runResult) {
          // 告警闭环: 记录已落 → 聚合信号 → 专家诊断 → 工单（critical/emergency 自动 INSERT OR REPLACE）
          await runner.aggregateAndDispatch();
          return { ok: true, sentinelId, result: runResult };
        }
      } catch (err: unknown) {
        log.warn({ err: err instanceof Error ? err.message : String(err), sentinelId }, '[runSentinelOnce] runner 管线失败 — 降级直连 check');
      }
    }

    // D453: 修复 db:undefined → 哨兵空 store。构造 GraphStore 上下文（对齐 runner.ts:835-852）。
    // 降级: GraphStore 构造失败 → 回退原始 db（log.warn，不静默，铁律 24/31）。
    const { getDatabase } = await import('../init/engine-context');
    const rawDb = getDatabase();
    let graphCtx: unknown = rawDb;
    if (typeof rawDb === 'object' && rawDb !== null && !('queryNodes' in rawDb)) {
      try {
        const { SqliteGraphStore } = await import('../adapters/sqlite-graph-store');
        graphCtx = new SqliteGraphStore(rawDb);
      } catch (err: unknown) {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, '[runSentinelOnce] GraphStore 创建失败 — 降级至原始 db');
        graphCtx = rawDb;
      }
    }
    const context = { db: graphCtx, now: new Date(), registry };
    const result = await sentinel.check(context);
    return { ok: true, sentinelId, result };
  } catch (err: unknown) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "动态模块加载失败");
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, sentinelId, result: null, error: msg };
  }
}

/** 获取专家报告 (从最近哨兵运行结果提取) */
export function getSentinelExpertReports(): ExpertReportsResponse {
  const runner = getGlobalSentinelRunner();
  if (!runner) return { ok: true, reports: [] };
  try {
    const reports: ExpertReportsResponse['reports'] = [];
    for (const [sentinelId, runs] of runner.getRecentResults()) {
      for (const run of runs) {
        if (!run.result.findings) continue;
        for (const f of run.result.findings) {
          reports.push({
            sentinelId,
            expert: f.relatedNodeId || '专家',
            summary: f.description.slice(0, 200),
            confidence: 0.7,
            checkedAt: f.detectedAt,
          });
        }
      }
    }
    return { ok: true, reports: reports.slice(0, 50) };
  } catch (err: unknown) {
    log.warn({ err }, 'getSentinelExpertReports 失败 — degraded');
    return { ok: true, reports: [] };
  }
}

/** 表行 → 视图映射（severity emergency→critical 对齐内存派生先例; title 按 spec §5.2 派生） */
function rowToTicketView(row: TicketRow): SentinelTicketView {
  let title = row.signal_id; // 兜底: 无 diagnosis 或解析失败 → signal_id
  if (row.diagnosis) {
    try {
      const parsed = JSON.parse(row.diagnosis) as { title?: unknown; summary?: unknown };
      const parsedTitle = typeof parsed.title === 'string' ? parsed.title : undefined;
      const parsedSummary = typeof parsed.summary === 'string' ? parsed.summary : undefined;
      title = parsedTitle ?? (parsedSummary !== undefined ? parsedSummary.slice(0, 80) : row.signal_id);
    } catch (err: unknown) {
      // JSON 损坏（区别于 diagnosis 缺失）: log.warn + signal_id 兜底 — 铁律 24 不静默
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ err: msg, ticketId: row.id }, '[getSentinelTickets] diagnosis JSON 损坏 — signal_id 兜底');
    }
  }
  const view: SentinelTicketView = {
    id: row.id,
    title,
    // J5 / #405：暴露 signalId —— 台账读回需与写侧 nodeId 同口径（signal_id 优先，工单 id 兜底）
    signalId: row.signal_id,
    severity: row.severity === 'warning' ? 'warning' : row.severity === 'info' ? 'info' : 'critical',
    createdAt: row.created_at,
    status: row.status,
  };
  if (row.resolved_at) view.resolvedAt = row.resolved_at;
  return view;
}

/** 内存派生兜底（降级专用）: 从 runner 内存 findings 派生伪工单（旧 getSentinelTickets 派生逻辑, 唯一引用点） */
function deriveTicketsFromMemory(runner: NonNullable<ReturnType<typeof getGlobalSentinelRunner>>, status?: TicketStatus): SentinelTicketView[] {
  const tickets: SentinelTicketView[] = [];
  for (const [sentinelId, runs] of runner.getRecentResults()) {
    for (const run of runs) {
      if (!run.result.findings) continue;
      for (const f of run.result.findings) {
        if (f.severity !== 'critical' && f.severity !== 'warning') continue;
        // 内存派生项 = 未处理的 finding 投影 → open 语义（status 过滤在兜底路径同样真实生效）
        if (status && status !== 'open') continue;
        tickets.push({
          id: `${sentinelId}_${f.id}`,
          title: f.title,
          severity: f.severity === 'critical' ? 'critical' : 'warning',
          createdAt: f.detectedAt,
          status: 'open',
        });
      }
    }
  }
  return tickets.slice(0, 20); // 保持旧派生 20 条上限（向后兼容）
}

/**
 * getSentinelTickets — 工单查询（D580 8-2: 表为准, 内存只兜底）
 * 契约:
 *   @input  — status?: TicketStatus（透传; 表路径 SQL WHERE, fallback 路径内存过滤 — 双路径真实生效）
 *   @output — { ok: true, source: 'table', tickets } — 表有行（权威路径）
 *             { ok: true, source: 'memory-fallback', degraded: true, tickets } — 表空或读失败
 *   @degraded — 表空（0 行）或 db 异常 → 内存派生 fallback + degraded: true + log
 *               （铁律 24: 区分 db 失败[warn] 与表空[info 级 fallback]；两者都显式标注）
 *   @error  — 不抛（内部全捕获，降级形状完整）
 */
export function getSentinelTickets(status?: TicketStatus): TicketsResponse {
  const runner = getGlobalSentinelRunner();
  if (!runner) {
    log.warn('[getSentinelTickets] runner 未初始化 — 无数据源, degraded 空列表');
    return { ok: true, source: 'memory-fallback', degraded: true, tickets: [] };
  }

  // ① 表读优先（写读同源 — K3 P2-3 修复）
  try {
    const rows = runner.listSentinelTickets(status);
    if (rows.length > 0) {
      return { ok: true, source: 'table', tickets: rows.map(rowToTicketView) };
    }
    // ② 表空即降级（裁决 3: 健康系统 critical 历史应为表行, 0 行通常意味着写路径故障或冷启动
    //    — 降级标注比静默空列表诚实; info 级, 非错误）
    log.info({ status: status ?? 'all' }, '[getSentinelTickets] 工单表空 — 内存派生兜底（degraded）');
    return { ok: true, source: 'memory-fallback', degraded: true, tickets: deriveTicketsFromMemory(runner, status) };
  } catch (err: unknown) {
    // ③ db 失败 → 内存派生兜底（warn 级 — 区分于表空 info, 铁律 24/31）
    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ err: msg }, '[getSentinelTickets] 工单表读取失败 — 内存派生兜底（degraded）');
    try {
      return { ok: true, source: 'memory-fallback', degraded: true, tickets: deriveTicketsFromMemory(runner, status) };
    } catch (memErr: unknown) {
      const memMsg = memErr instanceof Error ? memErr.message : String(memErr);
      log.warn({ err: memMsg }, '[getSentinelTickets] 内存派生兜底失败 — 返回 degraded 空列表');
      return { ok: true, source: 'memory-fallback', degraded: true, tickets: [] };
    }
  }
}

/**
 * transitionSentinelTicket — 工单状态机迁移（D580 8-4 L2 入口, 模式对齐 getSentinelTickets 的
 * 全局单例 runner 访问, 不绕层直触 L3, 铁律 39）。
 *
 * 契约:
 *   @input  — ticketId: string; to: string（原始 body 值, 枚举校验在此）
 *   @output — runner TransitionResult 原样传播（含 degraded）; to 非法 → { ok:false, error:'INVALID_TARGET' };
 *             runner 未初始化 → { ok:false, degraded:true, error:'SENTINEL_RUNNER_UNAVAILABLE' }
 *   @degraded — runner 不可用/runner db 失败 → degraded 标注传播（铁律 31 全链）
 *   @error  — 不抛（分类返回, HTTP 映射在 L1）
 */
export function transitionSentinelTicket(ticketId: string, to: string): SentinelTicketTransitionResult {
  if (!(TRANSITION_TARGETS as readonly string[]).includes(to)) {
    return { ok: false, error: 'INVALID_TARGET' };
  }
  const runner = getGlobalSentinelRunner();
  if (!runner) {
    log.warn({ ticketId }, '[transitionSentinelTicket] runner 未初始化 — 迁移降级（503）');
    return { ok: false, degraded: true, error: 'SENTINEL_RUNNER_UNAVAILABLE' };
  }
  return runner.transitionTicket(ticketId, to as TicketTransitionTarget);
}

/**
 * D551: GA 手动信号注入（L2 编排入口 — L1 路由专用，模式对齐 getSentinelFindings 的
 * 全局单例 runner 访问，不绕层直触 L3，铁律 39）。
 *
 * 契约:
 *   @input  — GaManualSignalInput（severity 1-10 / confidence 0-100；越界校验在路由层）
 *   @output — ManualSignalInjectionResult；ok=true 时 findingId 可在 /api/sentinel/findings 查
 *   @degraded — runner 未初始化 → log.warn + {ok:false, findingId:null, degraded:true}
 *               （对齐 getSentinelFindings L79-84 模式，不静默，铁律 24/31）
 *   @error  — 不抛（runner 注入异常 → log.error + degraded 返回）
 */
export function injectManualSignal(input: GaManualSignalInput): ManualSignalInjectionResult {
  const runner = getGlobalSentinelRunner();
  if (!runner) {
    log.warn({ signalType: input.signalType, gaId: input.gaId }, '[injectManualSignal] runner 未初始化 — 注入降级');
    return { ok: false, findingId: null, degraded: true, error: 'SENTINEL_RUNNER_UNAVAILABLE' };
  }
  try {
    return runner.injectManualFinding(input);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ err: msg, signalType: input.signalType }, '[injectManualSignal] 注入异常 — degraded');
    return { ok: false, findingId: null, degraded: true, error: msg };
  }
}

// ═══ ④a 测量值（W1 metric_readings）—— L1 出口（L2 唯一桥）═══
// 铁律 39：L1（`src/routes/**` 与 `src/server.ts`）不得直触 L3 `sentinel/metric-readings-*`。
// E5 #389 / E7 #406 遗留的三处 L1→L3 直触（routes/sentinel.ts ×1 + server.ts ×2）收敛至此。
// 本模块 → L3 是 L2→L3（合法）；L1 → 本模块是 L1→L2（合法）。
// ⚠️ 边界口径（**独立复核 #546 更正过一版，勿再写回**）——值/类型两面**不对称**，如实分开说：
//    · **值面**：本段三个**具名契约**（getMetricReadings / getMetricTrends / createSentinelMetricSink）
//      ⇒ L1 不再引用 L3 的**函数名**，import 方向 L1→L2→L3。
//    · **类型面**：**逐字别名再出口**（下方三条 `export type … from '../sentinel/…'`）——
//      L1 仍见到 L3 的同名类型。**这是有意为之**：形状与 L3 契约同源，
//      避免"第二套类型副本"日后与 L3 漂移（铁律 46 的病根是**第二套实现**，不是类型再出口）。
//    · 🔴 **本段不新增行为**：三个函数体都是一行转发（无校验/无日志/无缓存）——
//      不得据此声称"L2 在此做了编排"。

/** 读回查询入参（L1 只见本形状；L3 侧同名类型经此收口） */
export type { MetricReadingsQuery } from '../sentinel/metric-readings-reader';
export type { MetricReadingRow, MetricReadingsReadResult, MetricTrendSummary, MetricTrendsReadResult } from '../sentinel/metric-readings-reader';
export type { MetricSink, MetricReadingInput, MetricReadingResult } from '../sentinel/metric-readings-writer';

/**
 * 读回测量值行（observed_at 倒序）——L1 专用出口。
 *
 * 契约（铁律 47）:
 *   @input    db — better-sqlite3 句柄。L1 侧持有的是 `unknown`（`req.app.locals.orchestration.db`），
 *                 **L1 不做类型断言**；句柄形状由 L3 reader 自行收敛。
 *             query — MetricReadingsQuery（days/limit/metricId/includeRound/orgId）
 *   @output   MetricReadingsReadResult；ok=false 时 errors 必在场（不假装成功）
 *   @degraded 表未迁移（`metric_readings` 不存在）⇒ ok=false + errors=['TABLE_MISSING…']
 *             —— 不静默返回空数组（铁律 11/31）
 *   @error    不抛（L3 reader 已是 fail-closed 返回形态）
 */
export function getMetricReadings(db: unknown, query: MetricReadingsQuery = {}): MetricReadingsReadResult {
  return listRecentReadings(db, query);
}

/**
 * 读回按指标聚合的趋势摘要（周报/前端消费形态）——L1 专用出口。
 *
 * 契约（铁律 47）:
 *   @input    同 getMetricReadings
 *   @output   MetricTrendsReadResult；`changeRatio` 在 previous 缺席/为零时为 null（不假装可算）
 *   @degraded 同 getMetricReadings（表缺失 ⇒ ok=false + errors）
 *   @error    不抛
 */
export function getMetricTrends(db: unknown, query: MetricReadingsQuery = {}): MetricTrendsReadResult {
  return summarizeMetricTrends(db, query);
}

/**
 * 造一个测量值 sink（哨兵轮次写入用）——L1 专用出口。
 *
 * 契约（铁律 47）:
 *   @input    db — better-sqlite3 Database（装配根 `services.db` 的形状；L1 直接把句柄交进来，
 *                 **不再在 L1 写 `as import('better-sqlite3').Database` 断言**）
 *   @output   MetricSink（`(row) => {written, degraded?, reason?}`）；写失败降级不抛出
 *   @degraded 无租户维度（teamId 缺席）时调用方 fail-closed 跳过写入（见 metric-readings-writer 头注）
 *   @error    不抛（sink 内部 catch → log.warn + degraded）
 */
export function createSentinelMetricSink(db: Database): MetricSink {
  return createMetricSink(db);
}

// ═══ V5-2 租户内 revenue-health 计算触发（L2；不依赖进程内内存 runner）═══

/** 单条已计算指标的落库结果摘要（不返回原始 CSV/输入明细） */
export interface RevenueHealthMetricOutcome {
  metricId: string;
  value: number;
  written: boolean;
  degraded: boolean;
  reason?: string;
}

/** 租户内 revenue-health 运行结果 */
export interface RevenueHealthRunResult {
  ok: boolean;
  degraded: boolean;
  code?: string;
  error?: string;
  orgId: string;
  sentinelId: string;
  executed: boolean;
  metrics: RevenueHealthMetricOutcome[];
  metricsWritten: number;
  findingsCount: number;
  warnings?: string[];
  errors?: string[];
  checkedAt?: string;
}

export interface RevenueHealthRunInput {
  orgId: string;
  db: unknown;
  graphStore?: unknown;
}

function isDatabaseHandle(value: unknown): value is Database {
  return typeof value === 'object' && value !== null
    && typeof (value as { prepare?: unknown }).prepare === 'function';
}

interface GraphStoreLike {
  queryNodes(type: string, filters?: Record<string, unknown>, graph?: string): Array<{
    id: string; type: string; props: Record<string, unknown>;
  }>;
}

function isGraphStoreLike(value: unknown): value is GraphStoreLike {
  return typeof value === 'object' && value !== null
    && typeof (value as { queryNodes?: unknown }).queryNodes === 'function';
}

async function resolveRevenueHealthSentinel(): Promise<{
  sentinel: Sentinel | null;
  errors: string[];
  degraded: boolean;
}> {
  try {
    const { getSentinelRegistry } = await import('../sentinel/registry');
    const registry = getSentinelRegistry();
    const existing = registry.get('sentinel-revenue-health');
    if (existing) return { sentinel: existing, errors: [], degraded: false };
    const { loadSentinels, registerLoadedSentinels } = await import('../sentinel/sentinel-loader');
    const loaded = loadSentinels();
    const registered = await registerLoadedSentinels();
    const errors = [...loaded.errors, ...registered.errors];
    const sentinel = registry.get('sentinel-revenue-health') ?? null;
    if (!sentinel) {
      log.warn({ errors }, '[runRevenueHealthForOrg] revenue-health 未注册 — degraded');
      return { sentinel: null, errors: errors.length > 0 ? errors : ['sentinel-revenue-health 未注册'], degraded: true };
    }
    return { sentinel, errors, degraded: errors.length > 0 };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn({ err: message }, '[runRevenueHealthForOrg] 哨兵 registry 不可用 — degraded');
    return { sentinel: null, errors: [message], degraded: true };
  }
}

/**
 * 在认证 org 内运行已注册的 revenue-health 哨兵并持久化 metrics 到 metric_readings。
 *
 * 契约：
 *  @input orgId（调用方已按验签身份与声明校验解析出的租户）、db（真实 SQLite 句柄）、
 *         graphStore（可选真实 GraphStore；缺席时由 db 构造 SqliteGraphStore）
 *  @output ok/degraded/orgId/sentinelId/metrics/metricsWritten/findingsCount 及可选 code/error/warnings
 *  @degraded 空数据/单期/缺字段/写入失败/registry 不可用均显式 degraded + code（绝不写假 0 或假成功）
 *  @authority orgId 只由调用方传入的验签结果决定；本函数不接受 body 自报租户
 *  @not-here 不依赖 getGlobalSentinelRunner 的内存结果；HTTP 路由与 body 校验在 routes/sentinel.ts
 */
export async function runRevenueHealthForOrg(input: RevenueHealthRunInput): Promise<RevenueHealthRunResult> {
  const orgId = typeof input.orgId === 'string' ? input.orgId.trim() : '';
  const base: RevenueHealthRunResult = {
    ok: false,
    degraded: true,
    orgId,
    sentinelId: 'sentinel-revenue-health',
    executed: false,
    metrics: [],
    metricsWritten: 0,
    findingsCount: 0,
  };
  if (orgId === '') {
    return { ...base, code: 'INVALID_ORG_ID', error: 'orgId 为空' };
  }
  if (!isDatabaseHandle(input.db)) {
    return { ...base, code: 'SENTINEL_RUN_DB_NOT_WIRED', error: '数据库未注入（orchestration.db 缺席）' };
  }
  let store: GraphStoreLike;
  if (isGraphStoreLike(input.graphStore)) {
    store = input.graphStore;
  } else {
    try {
      const { SqliteGraphStore } = await import('../adapters/sqlite-graph-store');
      store = new SqliteGraphStore(input.db);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn({ err: message, orgId }, '[runRevenueHealthForOrg] GraphStore 创建失败 — degraded');
      return { ...base, code: 'SENTINEL_RUN_GRAPH_UNAVAILABLE', error: message };
    }
  }
  const registration = await resolveRevenueHealthSentinel();
  if (!registration.sentinel) {
    return {
      ...base,
      code: 'SENTINEL_REGISTRY_UNAVAILABLE',
      error: 'revenue-health 哨兵不可用',
      errors: registration.errors,
    };
  }

  const writes: RevenueHealthMetricOutcome[] = [];
  const baseSink = createMetricSink(input.db);
  const sink: MetricSink = (row) => {
    const outcome = baseSink(row);
    writes.push({
      metricId: row.metricId,
      value: row.value,
      written: outcome.written,
      degraded: outcome.degraded,
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    });
    return outcome;
  };
  const now = new Date(systemClock.now());
  const context: SentinelContext = {
    db: store,
    now,
    teamId: orgId,
    metricSink: sink,
  };
  let checked: SentinelCheckResult;
  try {
    checked = await registration.sentinel.check(context);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn({ err: message, orgId }, '[runRevenueHealthForOrg] 哨兵执行异常 — degraded');
    return { ...base, executed: true, code: 'SENTINEL_RUN_FAILED', error: message };
  }

  const returnedMetrics = checked.metrics ?? [];
  const metricsWritten = writes.filter((w) => w.written).length;
  const metricsAccepted = writes.some((w) => w.written || !w.degraded);
  const writeDegraded = writes.some((w) => w.degraded);
  const warnings = checked.warnings ?? [];
  const degraded = checked.degraded === true || checked.ok === false || writeDegraded || !metricsAccepted;
  let code: string | undefined;
  let error: string | undefined;
  if (checked.ok === false) {
    code = 'SENTINEL_CHECK_FAILED';
    error = checked.error ?? '哨兵检查失败';
  } else if (!metricsAccepted) {
    if (warnings.some((w) => w.includes('无收入数据'))) {
      code = 'NO_REVENUE_DATA';
    } else if (warnings.some((w) => w.includes('单期'))) {
      code = 'INSUFFICIENT_REVENUE_PERIODS';
    } else {
      code = 'NO_REVENUE_METRICS';
    }
    error = warnings.length > 0 ? warnings.join('; ') : '未产出有效指标';
  } else if (writeDegraded) {
    code = 'METRIC_WRITE_DEGRADED';
    error = writes.find((w) => w.degraded)?.reason ?? '指标写入降级';
  }

  return {
    ok: !degraded,
    degraded,
    ...(code !== undefined ? { code } : {}),
    ...(error !== undefined ? { error } : {}),
    orgId,
    sentinelId: 'sentinel-revenue-health',
    executed: true,
    metrics: writes.length > 0 ? writes : returnedMetrics.map((m) => ({
      metricId: m.metricId,
      value: m.value,
      written: false,
      degraded: true,
      reason: 'metric-sink-not-invoked',
    })),
    metricsWritten,
    findingsCount: checked.findings?.length ?? 0,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(registration.errors.length > 0 ? { errors: registration.errors } : {}),
    checkedAt: checked.checkedAt ?? now.toISOString(),
  };
}

// ═══ 自举（M5 卡1 / #704）—— MCP 启动期装载全部哨兵（46 目录 ＋ 4 内置）═══

/**
 * 自举结果契约（MCP 启动期与测试共用的单一形状；字段不得减）。
 *
 * @field ok           — true ⇔ `!report.degraded ∧ errors.length===0 ∧ dirCount>0 ∧ total===dirCount+builtinCount`
 * @field alreadyLoaded— 调用前 registry 是否已非空（**只作可观测，不参与决策**）
 * @field total        — `getSentinelRegistry().count()`
 * @field dirCount     — 目录源计数（`loadSentinels().sentinels.length`）
 * @field builtinCount — 内置适配器文件数（`src/sentinel/adapters/*-sentinel.{ts,js}`，与 builtins.ts:138 同规则）
 * @field errors       — content-registry 的 errors ＋ warnings（非空 ⇒ ok=false；铁律 31 不丢信号）
 * @field degraded     — `!ok`（铁律 11/31：降级必须显式）
 * @field code         — 失败 `'SENTINEL_BOOTSTRAP_FAILED'`；已声明未自举的 fail-closed 默认值用
 *                       `'SENTINEL_BOOTSTRAP_NOT_RUN'`（反例②指纹）
 */
export interface SentinelBootstrapResult {
  ok: boolean;
  alreadyLoaded: boolean;
  total: number;
  dirCount: number;
  builtinCount: number;
  errors: string[];
  degraded: boolean;
  code?: 'SENTINEL_BOOTSTRAP_FAILED' | 'SENTINEL_BOOTSTRAP_NOT_RUN';
}

/**
 * 自举全局哨兵注册表（M5 卡1；MCP 启动期调用一次）—— **复用**既有装载链，不新建第二套扫描。
 *
 * 复用点（禁重造，SPEC §9.2）:
 *   ① 46 目录哨兵 = `initContentTypes({ types: ['sentinel'] })`（content-registry 的唯一 type→loader 表，
 *      sentinel 条目 init=`registerLoadedSentinels`）；**不复用** `initFileDrivenLoaders()`（装配 9 类面，副作用超范围）。
 *   ② 4 内置 = `registerBuiltinSentinels()`（content-registry **不覆盖**内置，必须单独调）。
 *
 * 契约（铁律 47）:
 *   @input    无参（隐式读全局 registry ＋ `extensions/sentinels`（或 D751 注入缝 `SENTINELS_FIXTURE_DIR`））
 *   @output   `SentinelBootstrapResult`；ok 规则见接口注释（口径锚 46／4 由测试独立派生，不写死 50）
 *   @degraded 任一环节失败 ⇒ `ok:false` ＋ `degraded:true` ＋ `errors[]` ＋ `log.warn`（铁律 24/31）；
 *             内容面损坏／`SYNOVA_CONTENT_REGISTRY_DISABLE=1` 时**显式失败**，不静默当 0 哨兵成功
 *   @error    **从不抛**（含 registry 访问失败：catch ⇒ code='SENTINEL_BOOTSTRAP_FAILED'）；
 *             该"不抛"是契约而非疏漏 —— 自举失败不阻断 MCP 启动，由 sentinel_list 守卫诚实报错
 *   @authority 只允许 MCP 装配层（`src/mcp/index.ts`）与 tests 调用；领域层不得以它替代 boot 装配
 *
 * 幂等：register 已幂等（`src/sentinel/registry.ts:39` 重复跳过）；**不设 memo** ⇒ 除 `alreadyLoaded`
 * 外两次调用同形，第二次 `alreadyLoaded===true` 且实例引用不变（测试隔离用
 * `destroySentinelRegistry()` ＋ `clearSentinelCache()`）。
 */
export async function ensureSentinelRegistryLoaded(): Promise<SentinelBootstrapResult> {
  let alreadyLoaded = false;
  // catch 路径**不得再触碰**可能已失效的 registry ⇒ 用已确立的计数快照（默认 0）
  let lastTotal = 0;
  try {
    const { getSentinelRegistry } = await import('../sentinel/registry');
    const registry = getSentinelRegistry();
    alreadyLoaded = registry.count() > 0;

    const { initContentTypes } = await import('../deploy/content-registry');
    const { registerBuiltinSentinels } = await import('../sentinel/builtins');
    const { loadSentinels } = await import('../sentinel/sentinel-loader');
    const { readdirSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');

    // ① 46 目录哨兵：复用唯一 type→loader 表（content-registry 的 sentinel 条目）
    const report = await initContentTypes({ types: ['sentinel'] });
    // ② 4 内置：content-registry 不覆盖内置，单独注册
    await registerBuiltinSentinels();

    const dirCount = loadSentinels().sentinels.length;
    const adaptersDir = fileURLToPath(new URL('../sentinel/adapters/', import.meta.url));
    const builtinCount = readdirSync(adaptersDir).filter((f) => /-sentinel\.(ts|js)$/.test(f)).length;
    const total = registry.count();
    lastTotal = total;
    // 覆盖 loader 软降级（warnings）—— 只看 errors 会把"部分失败"读成成功
    const errors = [...report.errors, ...report.warnings];
    const ok =
      !report.degraded &&
      errors.length === 0 &&
      dirCount > 0 &&
      total === dirCount + builtinCount;

    const result: SentinelBootstrapResult = {
      ok,
      alreadyLoaded,
      total,
      dirCount,
      builtinCount,
      errors,
      degraded: !ok,
    };
    if (!ok) {
      result.code = 'SENTINEL_BOOTSTRAP_FAILED';
      log.warn({ dirCount, builtinCount, total, errors }, '[ensureSentinelRegistryLoaded] 自举降级 — degraded');
    }
    return result;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn({ err: message }, '[ensureSentinelRegistryLoaded] 自举失败 — degraded');
    return {
      ok: false,
      alreadyLoaded,
      total: lastTotal,
      dirCount: 0,
      builtinCount: 0,
      errors: [`SENTINEL_BOOTSTRAP_FAILED: ${message}`],
      degraded: true,
      code: 'SENTINEL_BOOTSTRAP_FAILED',
    };
  }
}
