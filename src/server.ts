/**
 * server.ts — SynovaAgent HTTP 服务
 *
 * 最小 Express 服务器，只挂载必要路由。
 * 初始化逻辑委托给 Bootstrap (src/deploy/bootstrap.ts)。
 * 不引入 Novis 的任何依赖。
 */
import express, { Router, type Request } from 'express';
import { wrapStandardKeyGuard } from './adapters/standard-key-guard';   // #1403：注入前包一次
import * as path from 'path';
import type { Server } from 'http';
import { MemoryMonitor } from './services/memory-monitor';
import { logger } from '@synova/logger';
// C2+C3+C4: 编排层接线 (审计 P0-20260604)
import { initFileDrivenLoaders } from './init/file-driven-loaders'; // v3.6 Batch 1 — 文件驱动加载器
import { ToolRegistry } from './agent/tools';
import { KnowledgeInjector, KnowledgeConflictHandler, AtomicWriter } from './agent/index';
import { BossMailbox } from './agent/boss-mailbox';
import { rbacMiddleware } from './middleware/rbac'; // D947: 仅保留中间件；装配期空调用已删（见 244 区注释）
import { jwtAuthMiddleware, resolveRequestOrgId, type JwtPayload } from './middleware/auth';
import authRoutes from './routes/auth';
import { buildInheritedContext, detectConflicts } from './agent/workspace-service';
// Code Review A1+A3: 凭证加密 + L5 事件总线初始化
import { CredentialVault } from './security/credential-vault';
import { createCorsPolicyMiddleware, isLoopbackBindHost, parseAllowedCorsOrigins, resolveBindHost } from './security/network-exposure'; // SF-03 (#599): 精确 CORS allowlist + 默认 loopback 监听
import { createLlmConfigLoopbackGate } from './security/llm-config-exposure'; // SF-01 (#605): pre-auth LLM 配置只允许本机 loopback
// D603 跨层修复（簇5）: OntologyEventBus 初始化已集中 Bootstrap Phase 1c（deploy/bootstrap.ts:759-760
// 动态装配）；server.ts 的静态 import 为死引用，直接移除（铁律 39: L1 不直触 l5/）。
import homeRoutes from './routes/home';
import chatRoutes from './routes/chat';
import workspaceRoutes from './routes/workspace';
import workspaceDataRoutes from './routes/workspace-data'; // D74 — 工作台数据 API
import { createManagerAcceptanceRouter, managerAcceptanceJsonSyntaxErrorHandler } from './routes/manager-acceptance'; // #596 — 经理接受三路由
import { systemClock } from './services/clock'; // #596 — 注入钟（不新增系统时钟直取）
import workspacesApiRoutes from './routes/workspaces-api';
import gaDiagnosisRoutes from './routes/ga-diagnosis';
import knowledgeAskRoutes from './routes/knowledge-ask';
import deptWorkspaceRoutes from './routes/department-workspace';
import actionsApiRoutes from './routes/actions-api';
import healthRoutes from './routes/health';
import healthzRoutes from './routes/healthz';
import evolutionRoutes from './routes/evolution';
import gaEvolutionRoutes from './routes/ga-evolution';
import { rolePacksPageRoutes } from './routes/role-packs-page'; // #1075 P3 — 说明书页 HTML 壳（**须先于 JWT**；具名 import 兼作 R1.2 生产调用点）
import { roleApprovalsRoutes } from './routes/role-approvals'; // #1075 P3 — 审批读/写 API（**须后于 JWT**；具名 import 兼作 R1.2 生产调用点）
import ontologyRoutes from './routes/ontology';
import ontologyAdminRoutes from './routes/ontology-admin';
import diagnosisRoutes from './routes/diagnosis';
import configRoutes from './routes/config'; // D600 — GET /api/config/dump 客户配置检查表面（--dump-config）
import sessionsRoutes from './routes/sessions';
import conversationsRoutes, { setDecisionCapturePort } from './routes/conversations'; // D590 — 对话 SSE 端点（ConversationEngine × HTTP 接线）
import { setDecisionRecordingSeam } from './agent/conversation-engine'; // J5 / #405：无会话写路径的进程级接缝（装配时注册）
import metricsRoutes from './monitoring/routes';
import reviewRoutes from './routes/review';
import expertRoutes from './routes/expert';
import agentObserverRoutes from './routes/agent-observer';
import imRoutes from './routes/im';
import knowledgeRoutes from './routes/knowledge';
import onboardingRoutes from './routes/onboarding'; // #712 — 建档通道（⓪-b 人侧入口；此前在树但**未挂载** ⇒ 生产不可达）
import credentialRoutes from './routes/credentials';
import { llmConfigRoutes } from './routes/llm-config';
import { onLlmCredentialChanged } from './services/llm-credential-store';
import documentRoutes from './routes/documents';
import permissionRoutes from './routes/permissions';
import sentinelHealthRoutes from './routes/sentinel-health';
import sentinelRoutes from './routes/sentinel';
import thresholdRoutes from './routes/thresholds';
import dataRoutes from './routes/data'; // V4.2.9 — 数据上传 API
import dataLifecycleRoutes from './routes/data-lifecycle'; // D40 — GDPR 可携带权+被遗忘权
import reloadRoutes from './routes/reload';
import adaptersRoutes from './routes/adapters';
import auditRoutes from './routes/audit';
import adminKnowledgeRoutes from "./routes/admin-knowledge";
import gaAdminRoutes from './routes/ga-admin';
import gaCorrectionsRoutes from './routes/ga-corrections';
import gaAnnotationsRoutes from './routes/ga-annotations';
import gaCalibrationRoutes from './routes/ga-calibration'; // D551 — GA 诊断校准/手动信号注入/效用仪表
import solutionsRoutes from './routes/solutions';
import notificationsRoutes from './routes/notifications';
import backupRoutes from './routes/backup';
import selfOpsRoutes from './routes/self-ops';
import overflowRoutes, { setOverflowGraphStore } from './routes/overflow'; // D478 — 挂载 + graphStore 生产注入
import loopRoutes from "./routes/loops";
import enterpriseRoutes from './routes/enterprise'; // D103
import importRoutes from './routes/import'; // D231
import enterpriseScanRoutes from './routes/enterprise-scan';
import cockpitRoutes from './routes/cockpit'; // D220-PHASE3
import type { ServiceContainer } from './services/container';
// Phase 0.1: 全局错误兜底 — uncaughtException + unhandledRejection
// ⚠️ 同名陷阱的一半已根除（#975）: LoopScheduler 侧原 `setMainAgent`（零调用 = 死代码）已按铁律 37 删除；
//    此处 import 的是 routes/loops 的模块级注入函数（只服务 /api/loops/*）。循环点火源由
//    wireLoopExecution() 经 bindMainAgent 写入（src/loops/main-agent-binding.ts）。
import { setMainAgent } from "./routes/loops";
import { setGraphBridge } from "./routes/import"; // D231
import { MainAgent } from "./agent/main-agent";
import { LOOP_TRIGGER_MATRIX } from "./loops/loop-trigger-config";
import { bindMainAgent } from "./loops/main-agent-binding"; // #975（0-1 循环点火）
import { registerGlobalErrorHandlers, unregisterGlobalErrorHandlers } from './services/runtime-global-handlers';

import { Bootstrap } from './deploy/bootstrap';
import { resolveMasterSecret } from './security/master-secret';
import type { BootstrapResult } from './deploy/bootstrap';

// ═══ D590 裁决②: upload-v2 下线 — 410 Gone 显式（非静默 404），指路替代入口 ═══
// 活路由零撞路径（L1 审计 §4.3 已证 /consult* 与 upload 五路径零交集，精确匹配零误伤）。
// 模块级导出便于集成测试直接挂载验证（tests/routes/conversations.test.ts 用例⑩）。
export const uploadV2GoneRouter: Router = Router().all(
  ['/api/diagnosis/upload', '/api/diagnosis/interview', '/api/diagnosis/status/:jobId', '/api/diagnosis/report/:jobId'],
  (_req, res) => {
    res.status(410).json({
      ok: false,
      code: 'GONE',
      message: '文档诊断 upload-v2 已下线——请改用 POST /api/diagnosis/consult（SSE 六阶段诊断）或对话端点 POST /api/conversations',
    });
  },
);

// ═══ D716/1-5: D283 旧 Web 安装引导下线 — 410 Gone 显式（非静默 404），指路唯一入口 ═══
// 形态对齐 D590 先例（uploadV2GoneRouter）。挂载点必须早于 /app 静态挂载（createServer 内
// 顺序即优先级；否则 cwd=仓库根时 static 命中胜出，退场退化为 cwd 巧合）——挂载顺序由
// tests/routes/setup-guide-retired.test.ts 源码断言 + 行为断言锁定，不靠注释约定。
// 契约（铁律 47）：
// @input — 任意方法/任意查询串的 /app/setup.html（all 覆盖 GET/POST/HEAD）
// @output — HTTP 410 + Content-Type: text/html + body 人话三段：
//           ① 此页已下线 ② 唯一入口 = 双击安装包（桌面端首诊页） ③ 开发者路径见 runbook
// @degraded — 无（纯静态响应，无 IO，不抛）
export const setupGuideGoneRouter: Router = Router().all(
  '/app/setup.html',
  (_req, res) => {
    res.status(410).type('html').send(
      '<h1>此安装引导已下线</h1>'
      + '<p>旧 Web 安装引导（四步向导）已随桌面端单一入口收敛下线（D716 验收点 1-5）。</p>'
      + '<p>唯一入口：双击安装包启动 SynovaAgent 桌面端——首次启动将在窗口内直接进入配置引导（首诊页）。</p>'
      + '<p>开发者路径见 docs/synova/runbooks/desktop-dev-prod.md（用户唯一路径 = 安装包双击；命令行路径仅开发）。</p>',
    );
  },
);

// ═══ #975（0-1 总闸）: L2 装配 — MainAgent × 两条消费链 ═══

/** wireLoopExecution() 结果（铁律 31: degraded 显式传播） */
export interface LoopWiringResult {
  ok: boolean;
  degraded: boolean;
  /** 失败原因（degraded=false 时缺省） */
  error?: string;
  /** 已装配的 MainAgent（degraded 时 null；供测试与后续装配复用） */
  mainAgent: MainAgent | null;
}

/**
 * #975（0-1 循环点火）: 创建 MainAgent、注册 LOOP_TRIGGER_MATRIX 6 循环，并把它同时注入两条消费链——
 *   ① 路由模块 src/routes/loops.ts:setMainAgent —— /api/loops/* 的状态查询与手动触发；
 *   ② LoopScheduler 进程级绑定 src/loops/main-agent-binding.ts:bindMainAgent —— 6 个内置 cron 循环
 *      loop-1..6 的点火源。此前该链路零注入 ⇒ 每次触发输出 `[D9] MainAgent 未注入 — 跳过 loop-N (degraded)`
 *      后直接返回，循环从不点火（`grep -rn "\.setMainAgent(" src/` 实测 0 命中）。
 *
 * ⚠️ 同名陷阱: 本文件 import 的 setMainAgent 是 routes/loops 的模块级函数，与 LoopScheduler#setMainAgent
 *    （src/loops/loop-scheduler.ts）同名不同物；后者由下面的 bindMainAgent 覆盖（调度器触发时惰性解析
 *    getBoundMainAgent ⇒ 与 Bootstrap Phase 2e/2f 的装配先后顺序无关）。
 *
 * 契约（铁律 47）:
 *   @input  无（读 LOOP_TRIGGER_MATRIX）
 *   @output { ok:true, degraded:false, mainAgent } | { ok:false, degraded:true, error, mainAgent:null }
 *   @degraded MainAgent 构造/注册异常 → log.warn + degraded:true（不抛，不阻断启动；铁律 24+31）
 *   @侧效  routes/loops 模块状态 + LoopScheduler 进程绑定被写入（同一实例）
 */
export function wireLoopExecution(): LoopWiringResult {
  try {
    const mainAgent = new MainAgent();
    for (const loopConfig of LOOP_TRIGGER_MATRIX) {
      mainAgent.registerLoop(loopConfig);
    }
    // M1b: MainAgent.executeLoop 返回 LoopExecutionRecord（无 ok 字段）—— 结构适配器映射到
    // routes/loops 的 MainAgentLike 契约（status==='completed' ⇒ ok；铁律 38：零 any/never 断言）。
    setMainAgent({
      listLoops: () => mainAgent.listLoops(),
      executeLoop: async (loopId: string) => {
        const rec = await mainAgent.executeLoop(loopId);
        return { ok: rec.status === 'completed', error: rec.error };
      },
    });
    bindMainAgent(mainAgent);
    logger.info({ loops: LOOP_TRIGGER_MATRIX.length }, "[wiring] MainAgent 已注入 loops 路由 + 循环点火绑定");
    return { ok: true, degraded: false, mainAgent };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: msg }, "MainAgent 初始化失败 — loops 路由与循环点火降级");
    return { ok: false, degraded: true, error: msg, mainAgent: null };
  }
}

export async function createServer(): Promise<Server> {
  // SF-03 (#599): 默认只监听 loopback；SYNOVA_HOST 是唯一显式 override（非法值启动即抛）
  const bindHost = resolveBindHost();

  // ═══ D83: Bootstrap 启动序列 — 6 Phase 统一初始化 ═══
  // 替代原有的 ~300 行内联初始化代码
  const boot = new Bootstrap();
  const result: BootstrapResult = await boot.run();

  if (!result.ok) {
    logger.error({
      aborted: result.aborted,
      phases: result.phaseResults.map((r) => ({
        name: r.name,
        status: r.status,
        durationMs: r.durationMs,
        errors: r.errors,
      })),
      degraded: result.services.degradedModules,
    }, 'Bootstrap 启动失败 — 服务器将终止');
    process.exit(1);
  }

  if (result.degraded) {
    logger.warn({
      degradedModules: result.services.degradedModules,
    }, 'Bootstrap 启动完成 — 部分模块降级运行');
  }

  // ═══ 从 Bootstrap 获取已初始化服务 ═══
  const services = result.services;
  const config = services.config;
  if (!isLoopbackBindHost(bindHost)) {
    logger.warn(
      { host: bindHost, code: 'SYNOVA_HOST_NON_LOOPBACK' },
      'SYNOVA_HOST 显式绑定非 loopback 接口 — 仅限受控测试/容器（docker-compose 只发布 host 127.0.0.1）',
    );
  }
  const db = services.db;
  const eventBus = services.eventBus;
  const hookRunner = services.hookRunner;
  const sessionManager = services.sessionManager;
  const stateMachine = services.stateMachine;
  const wiring = services.wiring;
  const federalAdapter = services.federalAdapter;
  // M1b: BootstrapServices.graphStore 为 unknown（降级装配可缺席）—— 判空守卫 + 同源显式收窄
  // （类型源 = l4/graph-bridge.GraphStore，与 wrapStandardKeyGuard/setGraphBridge/setOverflowGraphStore
  //  形参同源；铁律 38 合规：非 any）。graphStore 缺席 → 下游既有降级语义保持（铁律 31）。
  const graphStore = services.graphStore as import('./l4/graph-bridge').GraphStore | undefined;
  const agentMemory = services.agentMemory;
  const connectorToolRegistry = services.connectorToolRegistry;
  const credentialVault = services.credentialVault;
  const credentialPool = services.credentialPool;
  const piiScrubber = services.piiScrubber;

  // Phase 4.2: 配置恢复验证 — 启动时检查配置文件完整性
  // (已在 Bootstrap Phase 4 中执行)
  logger.info('Bootstrap 服务已就绪，开始 Express 设置');

  // Phase 4.1: 注册 Electron 通知适配器
  try {
    const { ElectronNotificationAdapter } = await import('./notifications/electron-adapter');
    const { registerNotificationAdapter } = await import('./notifications/registry');
    registerNotificationAdapter(new ElectronNotificationAdapter());
    logger.info('Electron 通知适配器已注册');
  } catch (err: unknown) {
    logger.warn({ err }, 'Electron 通知适配器注册失败 — degraded');
  }

  // ═══ v2.1: 知识注入器 + 冲突处理器 + 原子写入 — 已在 Bootstrap Phase 4 初始化 ═══
  // (server.ts 中保留这些引用供后续路由使用)
  // 如果 bootstrap 未提供知识服务，在这里 fallback
  const knowledgeInjector = new KnowledgeInjector(process.cwd());
  const knowledgeConflicts = new KnowledgeConflictHandler(db);
  const atomicWriter = new AtomicWriter(process.cwd());
  atomicWriter.cleanup();

  // BossMailbox — 已在 Bootstrap Phase 5 初始化
  // 此处保持 setInterval 逻辑
  const bossMailbox = new BossMailbox(); // PRD v1.6 Slice 5
  // v3.5 PRD §12.4: 老板信箱定时推送 (周一 9:00) — V4.2.1: 注入真实信号+行动数据
  setInterval(async () => {
    try {
      const now = new Date();
      if (now.getDay() !== 1 || now.getHours() !== 9 || now.getMinutes() !== 0) return;
      const webhookUrl = process.env.FEISHU_WEBHOOK_URL || '';
      if (!webhookUrl) return;

      // 从哨兵系统获取信号
      let signals: Array<{ severity: 'critical' | 'warning' | 'info'; title: string; description: string; trend: 'improving' | 'stable' | 'worsening' }> = [];
      try {
        const { getSentinelRegistry } = await import('./sentinel/registry');
        const { aggregateSignals } = await import('./sentinel/signal-aggregator');
        // E5 / #389（周报"无 sink"观测面修复）：runAll 注入 metricSink + teamId
        // —— 此前该路径零写入（metric-readings-writer 头注点名路径③）；
        //    teamId 用实例 org（无租户维度时 writer fail-closed 不写，不串租户）
        // 铁律 39：sink 经 L2 出口（agent/sentinel-service），不直触 L3 sentinel/metric-readings-writer
        const { createSentinelMetricSink } = await import('./agent/sentinel-service');
        // #1486 裁定 c：period 来自 ② 资料（禁 now() 派生）；资料无期间 ⇒ 不传 options（既有降级码语义不变）
        const { resolveLatestMaterialPeriod } = await import('./agent/graph-store-service');
        const materialPeriod = resolveLatestMaterialPeriod(config.orgId, db);
        const findings = await getSentinelRegistry().runAll({
          db, now: new Date(), registry: getSentinelRegistry(),
          metricSink: createSentinelMetricSink(db),
          teamId: config.orgId,
        }, materialPeriod === undefined ? undefined : { period: materialPeriod, db });
        if (findings.length > 0) {
          const checkResults: import('./sentinel/types').SentinelCheckResult[] = [{
            sentinelId: 'boss-mailbox',
            ok: true,
            findings,
            durationMs: 0,
            checkedAt: new Date().toISOString(),
          }];
          const aggregated = aggregateSignals(checkResults);
          signals = aggregated.signals.map(s => ({ severity: s.severity, title: s.title, description: s.title, trend: 'stable' as const }));
        }
      } catch (err: unknown) { logger.warn({ err }, '老板信箱获取信号失败 — degraded'); }

      // 从 AgentMemoryStore 获取行动项
      let actions: Array<{ title: string; status: 'completed' | 'in_progress' | 'stalled'; detail: string }> = [];
      try {
        const am = agentMemory;
        if (am) {
          // AgentMemoryStore recall 接口
          const records: Array<{ value: string }> = [];
          if (records && records.length > 0) {
            actions = records.map(r => {
              try {
                const item = JSON.parse(r.value) as { title?: string; description: string; status: string };
                return { title: item.title || item.description, status: item.status === 'completed' ? 'completed' as const : item.status === 'in_progress' ? 'in_progress' as const : 'stalled' as const, detail: item.description };
              } catch (e) { logger.warn({ err: e }, '解析行动项失败 — degraded'); return { title: '行动项', status: 'in_progress' as const, detail: '' }; }
            });
          }
        }
      } catch (err: unknown) { logger.warn({ err }, '老板信箱获取行动项失败 — degraded'); }

      // E5 / #389：④a 测量值趋势 → 周报（业务读者②；读失败不阻断周报，降级显式进报告）
      let measurements: import('./agent/boss-mailbox').MeasurementTrendView[] = [];
      let measurementErrors: string[] = [];
      try {
        // 铁律 39：趋势读回经 L2 出口（agent/sentinel-service），不直触 L3 sentinel/metric-readings-reader
        const { getMetricTrends } = await import('./agent/sentinel-service');
        const trends = getMetricTrends(db, { orgId: config.orgId, days: 7 });
        if (trends.ok) {
          measurements = trends.summary.map(t => ({
            metricId: t.metricId, entityId: t.entityId, unit: t.unit,
            latestValue: t.latestValue, previousValue: t.previousValue,
            changeRatio: t.changeRatio, latestAt: t.latestAt,
          }));
        } else {
          measurementErrors = trends.errors ?? ['UNKNOWN'];
          logger.warn({ errors: measurementErrors }, '老板信箱测量值段降级 — 不阻断周报');
        }
      } catch (err: unknown) { measurementErrors = [err instanceof Error ? err.message : String(err)]; }

      // E7 / #406：④ 决策台账 → 周报（⑤ 交付读 ④；经 E6 交付的读回口，读失败不阻断周报）
      let decisions: import('./agent/boss-mailbox').DecisionInView[] = [];
      let decisionErrors: string[] = [];
      try {
        const { getDecisionLedgerReader } = await import('./agent/conversation-engine');
        const reader = getDecisionLedgerReader();
        if (!reader) {
          decisionErrors = ['LEDGER_READER_NOT_WIRED'];
          logger.warn({ code: 'LEDGER_READER_NOT_WIRED' }, '老板信箱决策段：读回口未装配 — 降级（不阻断周报）');
        } else {
          const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
          const read = reader(config.orgId)({ limit: 200 });
          decisions = read.entries
            .filter(e => Date.parse(e.row.at) >= weekAgo)
            .map(e => ({
              nodeId: e.nodeId,
              who: e.row.who,
              role: e.row.role ?? null,
              action: e.edgeType.replace('DECISION_', '').toLowerCase(),
              at: e.row.at,
              outputRef: e.row.output?.ref ?? null,
            }));
        }
      } catch (err: unknown) { decisionErrors = [err instanceof Error ? err.message : String(err)]; }

      const report = bossMailbox.generateReport('Synova', `W${Math.ceil(now.getDate()/7)}`, signals, actions, measurements, measurementErrors, decisions, decisionErrors);
      bossMailbox.pushToFeishu(report, webhookUrl).catch((err: unknown) => {
        logger.warn({ err }, '老板信箱飞书推送失败');
      });
    } catch (err: unknown) { logger.warn({ err }, '老板信箱推送失败 — degraded'); }
  }, 60000); // 每分钟检查

  // PRD v1.6 Slice 7: workspace-service 接线
  buildInheritedContext({ parentId: 'init', department: 'dept', title: 'init', source: 'boss_assigned', parentSummary: 'init' });
  detectConflicts([]); // Slice 7 冲突检测初始化
  // D947/P7: 装配期 RBAC「自欺块」（原 :247-249 —— 硬编码管理员身份字面量 + 两处 `void` 丢弃判定结果）已删除；
  // 真实责任在 rbacMiddleware 注入 req.rbac（下方路由区）+ 路由级守卫消费 req.rbac（P3）。

  const app = express();

  // SF-03 (#599): 精确 CORS allowlist 必须在所有业务路由之前（含 /app 静态与 /login redirect）。
  // 未列 Origin（含 `null`）在这里 403 CORS_ORIGIN_NOT_ALLOWED，后续 handler 不执行；
  // 无 Origin 的请求（CLI / 同进程 fetch / 健康探针）照旧。不使用 wildcard cors()。
  // 既有测试用 PORT=0 由 OS 随机分配端口 ⇒ 无固定端口可派生默认 origin，保持空 allowlist
  // （fail-closed：任何带 Origin 的请求 403，无 Origin 不受影响）。
  const allowedCorsOrigins = config.port === 0
    ? []
    : parseAllowedCorsOrigins({ port: config.port, env: process.env });
  app.use(createCorsPolicyMiddleware({ allowedOrigins: allowedCorsOrigins }));

  // ═══ P0 Phase Gate Check — 诊断质量门禁 ═══
  const phaseGateTracking = { evidenceCount: 0, expertResults: [] as Array<{ expertType: string; confidence: number; hypothesis: string; degraded?: boolean }> };
  app.locals.phaseGateTracking = phaseGateTracking;
  const { registerPhaseGateChecks } = await import('./orchestrator/phase-gate-check');
  registerPhaseGateChecks(
    stateMachine,
    { minEvidenceCount: 3, minHypothesisConfidence: 0.5, minExpertsPassed: 4 },
    () => phaseGateTracking.evidenceCount,
    () => phaseGateTracking.expertResults,
  );

  // ═══ P2 DI 深化: 统一服务容器 (单例生命周期管理) ═══
  const container: ServiceContainer = {
    db,
    eventBus, hookRunner, sessionManager, stateMachine,
    enterpriseScanService: services.enterpriseScanService,
    piiScrubber: piiScrubber as never,
    credentialVault: credentialVault as never,
    credentialPool: credentialPool as never,
    federalAdapter: federalAdapter as never,
    expertRegistry: new (await import('./l3/expert-registry')).ExpertRegistry(),
    proposalManager: new (await import('./l2/proposal-manager')).ProposalManager(db),
    reportTemplates: new (await import('./l3/report-templates')).ReportTemplateRegistry(),
    llmCache: new (await import('./services/llm-cache')).LLMCache(),
    faultRecovery: new (await import('./services/fault-recovery')).FaultRecovery(),
    mcpBridge: new (await import('./mcp/bridge')).MCPBridge(),
  };
  // 可选组件
  if (connectorToolRegistry) container.connectorToolRegistry = connectorToolRegistry;
  app.locals.container = container;
  // #1403：注入前**包一次标准键写入守卫**（一处收口 ⇒ 所有经 app.locals.graphStore 的写入路径共用；仅此一处改动）
  if (graphStore) app.locals.graphStore = wrapStandardKeyGuard(graphStore);
  // D603 跨层修复（簇4）: 注入 Bootstrap Phase 0 单例 SessionStore — routes/sessions
  // 消费注入实例（未注入环境回退 L2 兜底装配），L1 不再自建 SessionStore(getDatabase())。
  app.locals.sessionStore = services.sessionStore;
  app.locals.orchestration = { eventBus, hookRunner, sessionManager, stateMachine, wiring, db, eventStore: services.eventStore };
  app.locals.federalAdapter = federalAdapter;
  // K12-08(#191) V1/V6: 决策台账装配口下放 —— Bootstrap 用 Phase 1c 真图存储实例构造的回调工厂。
  // 注入的是**回调工厂**（不是 store）：会话级 ConversationEngine 在构造/恢复时经
  // `setDecisionCapture` 接到 EngineConfig.onDecision 接缝（EC-03: L2 只依赖 L4 类型，不持 L4 运行时实例）。
  // 图存储缺席（Phase 1c 降级）⇒ Bootstrap 侧已 log.warn 且不构造 ⇒ 此处不下放
  // ⇒ 引擎回落既有 `recordDecision` 显式失败（降级不静默，铁律 24/31）。
  if (services.decisionCapture) {
    app.locals.decisionCapture = services.decisionCapture;
    setDecisionCapturePort(services.decisionCapture);
    // J5 / #405：进程级写接缝在**装配时**注册（此前只在首个会话引擎构造时惰性注册 ⇒
    // 全新进程里无会话的生产路径（工单关闭裁决）必然 SEAM_NOT_WIRED —— 端到端实测暴露）。
    // 适配器只转发到同一回调工厂，不新建引擎（与 conversations.wireDecisionCapture 同源）；
    // 会话引擎构造时仍会以"同一实例"覆盖注册，两条路径走同一 onDecision，接缝不分裂。
    setDecisionRecordingSeam({
      recordDecision: (decision) => services.decisionCapture!((config.orgId ?? 'default'))(decision),
    });
  } else {
    logger.warn('K12-08: decisionCapture 未装配（图存储缺席）— 决策台账在生产路径不落账');
  }
  if (connectorToolRegistry) app.locals.connectorToolRegistry = connectorToolRegistry;
  if (credentialVault) app.locals.credentialVault = credentialVault;
  if (credentialPool) app.locals.credentialPool = credentialPool;
  if (piiScrubber) app.locals.piiScrubber = piiScrubber;
  if (agentMemory) app.locals.agentMemory = agentMemory;

  // ═══ C2 上下文预算追踪器 ═══
  const { getBudgetTracker } = await import('./services/context-budget-tracker');
  app.locals.budgetTracker = getBudgetTracker();

  // ═══ P0 AgentMemoryStore — Agent 级记忆系统 ═══
  if (agentMemory) {
    app.locals.agentMemory = agentMemory;
  }

  // ═══ Phase 0: 文件优先范式 — 文件扫描 + 专家文件加载 ═══
  const { FileScanner } = await import('./agent/file-scanner');
  const fileScanner = new FileScanner();
  app.locals.fileScanner = fileScanner;
  const { ExpertFileLoader } = await import('./agent/expert-file-loader');
  const expertFileLoader = new ExpertFileLoader();
  app.locals.expertFileLoader = expertFileLoader;
  try {
    const index = fileScanner.scan();
    const loadResult = expertFileLoader.loadFromIndex(index, {});
    logger.info({ fromFiles: loadResult.fromFiles, total: loadResult.loaded.length },
      'Phase 0 专家文件加载完成');
  } catch (err: unknown) {
    logger.warn({ err }, 'Phase 0 文件加载失败 — degraded, 使用代码默认 prompt');
  }

  // 基础中间件
  // D716/1-5: 旧安装引导 410 显式下线——挂载必须早于下方 /app 静态挂载（顺序即优先级），
  // 且先于 JWT（D590 同纪律：下线信号对未认证客户端也显式）。顺序由
  // tests/routes/setup-guide-retired.test.ts 锁定。
  app.use(setupGuideGoneRouter);
  // D96: 静态文件服务 — 前端 UI (login/dashboard/reports)
  app.use('/app', express.static(path.join(process.cwd(), 'app')));
  app.get('/', (_req, res) => res.redirect('/app/index.html'));
  app.get('/login', (_req, res) => res.redirect('/app/login.html'));

  app.use(express.json({ limit: '10mb' }));
  // #596: 仅 JSON 语法错误 → 400 {ok:false,code:'INVALID_JSON',error:string}（其它 err 交回既有错误路径）
  app.use(managerAcceptanceJsonSyntaxErrorHandler);

  // P1-1.3: 输入脱敏检查
  const { sanitizeCheckMiddleware } = await import('./middleware/sanitize-check');
  app.use(sanitizeCheckMiddleware);

  // Phase 0.1: JWT 认证中间件
  // D575: llmConfigRoutes 必须挂载在本行之前——首启向导在无用户系统时必须可用
  // （spec §6 决策 5: 无认证，对齐 credentials.ts 语义；credentials.ts 本体在 L34x 挂载点
  // 位于 auth 之后，生产态被全局 JWT 拦截——其"无认证"仅路由层成立，本卡实测发现，
  // 已在 evidence/D575/ 登记。/api/llm/* 走"先于 JWT 挂载"路径实现同等语义）。
  // SF-01 (#605): pre-auth LLM 配置入口只允许本机 loopback（socket 远端 + Host，无转发头）；
  // 其余 403 LLM_CONFIG_LOOPBACK_ONLY，不触达原 llmConfigRoutes handler。baseUrl SSRF 白名单不在本票。
  app.use('/api/llm', createLlmConfigLoopbackGate());
  app.use(llmConfigRoutes);
  // D590 裁决②: 410 拦截先于 JWT——下线信号对所有客户端显式（含未认证的 ga 页轮询器，
  // 否则未认证客户端看到 401，裁决②的"显式下线 + 轮询止停"对它们不生效）
  app.use(uploadV2GoneRouter);
  // #1075 P3 / 规格 §2.2-D7（gate-A A2）: 岗位说明书页 = **无数据 HTML 壳**，必须**先于 JWT** 挂载 ——
  //   否则无 token 客户端拿 401 ⇒ 页面不可达（J8 反例①）。页面零数据；数据面 `GET /api/role-packs*`
  //   全在 JWT 之后（下方 `roleApprovalsRoutes`）。顺序由 `tests/routes/role-approvals.test.ts` J8 锁定。
  app.use(rolePacksPageRoutes);
  app.use(jwtAuthMiddleware);

  // Phase 0.1: JWT 认证路由
  app.use(authRoutes);

  // Phase 3.1: 三层速率限制
  const { createFixedWindowLimiter } = await import('./middleware/rate-limit');
  const rateLimitMiddleware = createFixedWindowLimiter(100, 60_000);
  app.use(rateLimitMiddleware);

  // 路由
  app.get('/api/status/budget', (req, res) => {
    try {
      const tracker = req.app.locals.budgetTracker;
      if (!tracker) return res.json({ ok: false, degraded: true, message: '预算追踪器未初始化' });
      res.json({ ok: true, ...tracker.snapshot() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ ok: false, error: msg, degraded: true });
    }
  });
  // D947/P4: RBAC 注入点前移（原 :373 → 此处；仍晚于 jwtAuthMiddleware 与 rateLimitMiddleware）
  app.use(rbacMiddleware);
  // ── D947/P4 前移理由与不变量（供 K3 核对）─────────────────────────────
  // ① 前移前 rbac 位于 workspacesApiRoutes 之后 ⇒ 该路由组永远拿不到 req.rbac ⇒ 路由级守卫必然 fail-closed。
  // ② 前移后本行之前仅剩 6 个路由注册（豁免集，均有既有文档依据）：
  //    setupGuideGoneRouter(D716 410) · llmConfigRoutes(D575 首启向导) · uploadV2GoneRouter(D590② 410) ·
  //    rolePacksPageRoutes(#1075 P3 无数据 HTML 壳 —— 先于 JWT 是 J8 判据) ·
  //    authRoutes(登录入口) · 内联 GET /api/status/budget。判据 = P4 判别谓词（非 REV-6 字面 awk）。
  // ③ 不变量 I4：rbac 不得早于 jwtAuthMiddleware —— 唯一可信来源是 req.auth（验签后注入）。
  // ④ rbacMiddleware 本体语义不变（仅注入 req.rbac + next()，不做拦截）：/api/knowledge/ask(:372→本行后)、
  //    /health 与 /api/healthz 均在本行之后，只有「不拦截」时其直达语义才成立；
  //    拦截责任在路由级守卫（P3），本文件不新增第二份白名单（auth.ts:82 唯一源）。
  app.use(homeRoutes);
  app.use(chatRoutes);
  app.use(workspaceRoutes);
  app.use(workspaceDataRoutes); // D74 — 工作台数据 API
  // #596: 在 jwtAuth → rateLimit → rbac 之后挂 ManagerAcceptance 三路由（授权真源 = UserStore）
  app.use(createManagerAcceptanceRouter({ db, graphStore, now: () => systemClock.now() }));
  app.use(workspacesApiRoutes);
  app.use(gaDiagnosisRoutes);
  app.use(knowledgeAskRoutes);
  app.use(deptWorkspaceRoutes);
  app.use(actionsApiRoutes);
  app.use(dataRoutes);
  app.use(dataLifecycleRoutes);
  app.use(healthRoutes);
  app.use(healthzRoutes);
  app.use(evolutionRoutes);
  app.use(gaEvolutionRoutes);
  app.use(ontologyRoutes);
  app.use(ontologyAdminRoutes);
  app.use(diagnosisRoutes);
  app.use(configRoutes); // D600 — config/dump 挂载（逐层 provenance 检查表面）
  app.use(sessionsRoutes);
  app.use(conversationsRoutes); // D590 — 对话 SSE 端点（sessionsRoutes 旁，spec §5.1）
  app.use(roleApprovalsRoutes); // #1075 P3 — 审批读/写 API（JWT 之后；页面壳另在先于 JWT 处挂载）
  app.use(metricsRoutes);
  app.use(reviewRoutes);
  app.use(expertRoutes);
  app.use(agentObserverRoutes);
  app.use(imRoutes);
  app.use(knowledgeRoutes);
  app.use(onboardingRoutes); // #712 — 建档通道挂载（判据：tests/extensions/onboarding-mount.test.ts，未挂载 ⇒ 404 必红）
  app.use(credentialRoutes);
  app.use(documentRoutes);
  app.use(permissionRoutes);
  app.use('/api/sentinel', sentinelHealthRoutes);
  app.use('/api/sentinel', thresholdRoutes);
  app.use('/api/sentinel', sentinelRoutes);
  app.use(reloadRoutes);
  app.use(adaptersRoutes);
  app.use(auditRoutes);
  app.use(gaAdminRoutes);
  app.use(adminKnowledgeRoutes);
  app.use(gaCorrectionsRoutes);
  app.use(gaAnnotationsRoutes);
  app.use(gaCalibrationRoutes); // D551 — /api/ga/calibration 端点族
  app.use(solutionsRoutes);
  app.use(notificationsRoutes);
  app.use(backupRoutes);
  app.use(selfOpsRoutes);
  app.use(enterpriseRoutes); // D103 — 企业路由
  app.use(importRoutes); // D231
  app.use(enterpriseScanRoutes);
  app.use(loopRoutes); // D20 — 循环状态 API
  app.use(cockpitRoutes); // D220-PHASE3 — 创始人仪表盘
  app.use(overflowRoutes); // D478 — 溢出仪表盘 API（D476 认证+隔离已就绪；修复 D90 仅 import 未挂载）
  // 1A（#1395）：认证 API + SSE。必须在 jwtAuthMiddleware / rbacMiddleware 之后挂载；
  // 身份只取 req.auth（路由内 fail-closed 401），首轮运行才 spawn 固定版本 DSH Sidecar。
  // 动态装配：DSH/MCP 依赖只在装配点加载，避免拖慢既有 server 启动路径。
  {
    const { createDshRouter } = await import('./routes/dsh');
    const { createDefaultDshRunManager } = await import('./runtime/dsh/session');
    app.use(createDshRouter({ runtime: createDefaultDshRunManager(), proposalManager: container.proposalManager }));
  }

  // ═══ D575: LLM 凭证变更热生效（A4 onChanged）═══
  // 按请求解析架构（routes 每请求 loadConfig + createProvider）——凭证更新无需重建任何
  // 客户端单例，下一请求即用新 key；本订阅只落一条 config/llm-changed 审计日志（进程不重启）。
  onLlmCredentialChanged((info) => {
    logger.info({
      event: 'config/llm-changed',
      provider: info.provider,
      maskedKey: info.maskedKey,
      pid: process.pid,
    }, 'LLM 凭证已更新 — 热生效（进程不重启，下一请求按新 key 解析）');
  });

  // ═══ A2: Connector Pipeline — 手动触发 ═══
  app.post('/api/connector/sync', async (req, res) => {
    try {
      const { module: moduleName, orgId } = req.body as { module?: string; orgId?: string };
      if (!moduleName || !orgId) {
        return res.status(400).json({ ok: false, error: 'module 和 orgId 必填', code: 'VALIDATION_ERROR' });
      }
      // #1228 S0-2b 点 12：必填 400（形状）之后才做归属闸；管线租户用来源，不用请求值。
      // 实例权威 = createServer 内既有 `config.orgId`（:216），**不引第二份 env 读**。
      const requestOrg = resolveRequestOrgId(
        req as Request & { auth?: JwtPayload },
        orgId,
        config.orgId,
      );
      if (!requestOrg.ok) {
        logger.warn(
          { code: requestOrg.code, reason: requestOrg.reason, path: req.path },
          '安全判据: 被拒绝 — 声明 orgId 与组织来源不一致（HTTP 403 fail-closed）',
        );
        return res.status(403).json({ ok: false, code: requestOrg.code, reason: requestOrg.reason });
      }
      const { runConnectorPipeline } = await import('./l5/connector-pipeline');
      const vault = req.app.locals.credentialVault;
      const credentials = vault
        ? vault.decryptForSubprocess(moduleName) || '{}'
        : '{}';
      const creds: Record<string, string> = JSON.parse(credentials);
      const result = await runConnectorPipeline(moduleName, requestOrg.orgId, creds);
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ ok: false, error: msg, code: 'PIPELINE_ERROR', degraded: true });
    }
  });

  // Cron 调度器 + 定时任务 — 已在 Bootstrap Phase 5 初始化

  // 404
  app.use((_req, res) => {
    res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Not Found' });
  });

  return new Promise((resolve, reject) => {
    // D20: 注入 MainAgent 到 loops 路由；#975: 同一实例绑定为 LoopScheduler 循环点火源
    const loopWiring = wireLoopExecution();
    if (loopWiring.degraded) {
      logger.warn({ error: loopWiring.error }, "loop 执行链降级 — /api/loops/* 与内置循环 loop-1..6 均不可用");
    }
    try {
      // M1b: setGraphBridge 形参非空（GraphBridgeLike）—— 判空守卫，缺席保持路由侧 500 degraded 语义。
      if (graphStore) setGraphBridge(graphStore); // D231
      // D478: overflow 路由 graphStore 生产注入。services.graphStore 为 unknown（BootstrapServices），
      // 判空守卫 + 显式收窄到 GraphStore（类型源与 setter 形参同源，非 any 断言，铁律 38 合规）。
      // graphStore 缺席（Bootstrap 降级）→ 跳过注入，路由侧既有 if (!graphStore) 503 degraded 语义保持（铁律 31）。
      if (graphStore) {
        setOverflowGraphStore(graphStore as import('./l4/graph-bridge').GraphStore);
      }
    } catch (err: unknown) {
      logger.warn({ err }, "graphStore 注入失败 — overflow 路由降级");
    }

    const server = app.listen(config.port, bindHost, () => {
      const urlHost = bindHost.includes(':') ? `[${bindHost}]` : bindHost;
      logger.info({ port: config.port, host: bindHost }, `Synova-Agent → http://${urlHost}:${config.port}`);

      // P0-5.3: 优雅关闭时加密数据库
      const encryptionConfig = {
        masterSecret: resolveMasterSecret(config),
        salt: config.dbPath,
        dbPath: config.dbPath,
      };

      const shutdown = (signal: string) => {
        const forensics = {
          signal,
          pid: process.pid,
          uptime: process.uptime(),
          memory: process.memoryUsage(),
          timestamp: new Date().toISOString(),
        };
        logger.info({ forensics }, 'shutdown forensics');

        unregisterGlobalErrorHandlers();
        // 关闭时加密数据库
        import('./services/db-encryption').then(({ autoEncryptOnShutdown }) => {
          autoEncryptOnShutdown(encryptionConfig);
        }).catch((err: unknown) => {
          logger.error({ err }, 'Database encryption on shutdown failed');
        });
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000);
      };
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      process.on('SIGINT', () => shutdown('SIGINT'));

      resolve(server);
    });
    server.on('error', reject);

    // Phase 5.3: 内存监控（每 5 分钟）
    const memoryMonitor = new MemoryMonitor();
    memoryMonitor.start();

    // Phase 0.1: 全局错误兜底
    registerGlobalErrorHandlers(server);
  });
}
