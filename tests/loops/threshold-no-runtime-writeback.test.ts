import express, { type Request } from 'express';
import type { Server } from 'http';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { applyEvolutionActions, type EvolutionAction } from '../../src/loops/middle-evolution-engine';
import { defaultEvolutionHandler } from '../../src/agent/loop-handlers';
import { getFeedbackCollector } from '../../src/growth/feedback-collector';
import { createThresholdPort } from '../../src/deploy/threshold-port';
import { setThresholdPort, type ThresholdPort } from '../../src/agent/threshold-service';
import { getAgentMemoryStore } from '../../src/l4/agent-memory-store';
import { closeEngineContext, getDatabase, initEngineContext } from '../../src/init/engine-context';
import { systemClock } from '../../src/services/clock';
import evolutionRoutes from '../../src/routes/evolution';
import { SentinelRunner, setGlobalSentinelRunner } from '../../src/sentinel/runner';
import type { CronScheduler } from '../../src/cron/scheduler';

const FIXED_NOW = '2026-11-29T00:00:00.000Z';
const TEST_INDUSTRY = `_test_threshold_t3_${process.pid}`;
const TEST_DIR = join(process.cwd(), 'extensions', 'industries', TEST_INDUSTRY);
const TEST_PATH = join(TEST_DIR, 'thresholds.json');
const savedDbPath = process.env.SYNOVA_DB_PATH;

let tmpDir = '';
let db: Database.Database;

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function writeFixture(sentinelKey = 'cash-runway'): void {
  mkdirSync(TEST_DIR, { recursive: true });
  const pair = sentinelKey === 'cash-runway'
    ? { warning: 12, critical: 6 }
    : { warning: 1.5, critical: 1.1 };
  writeFileSync(TEST_PATH, JSON.stringify({
    industry: TEST_INDUSTRY,
    thresholdOverrides: { [sentinelKey]: pair },
  }, null, 2), 'utf-8');
}

function thresholdAction(): EvolutionAction {
  return {
    type: 'threshold_adjust',
    reason: 'cash-runway 连续误报',
    parameter: {
      sentinelKey: 'cash-runway',
      metricKey: 'cash_runway_months',
      enterpriseId: 'org-a',
      adjustPercent: 5,
      direction: 'up',
    },
    confidence: 0.8,
    triggeredAt: FIXED_NOW,
  };
}

function scalarCount(sql: string): number {
  const row = db.prepare(sql).get() as { count: number };
  return row.count;
}

function seedLoopFeedback(sentinelKey: string): void {
  const collector = getFeedbackCollector();
  for (let index = 0; index < 3; index++) {
    collector.collectFeedback({
      enterpriseId: 'org-a',
      actorId: 'ga',
      decision: 'reject',
      targetType: 'sentinel_alert',
      targetId: sentinelKey,
      reason: '误报',
    });
  }
}

async function listen(app: express.Express): Promise<{ server: Server; baseUrl: string }> {
  const server = await new Promise<Server>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器未返回端口');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

describe('#1530 T3 停运行期阈值内容回写', () => {
  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'synova-1530-t3-'));
    process.env.SYNOVA_DB_PATH = join(tmpDir, 'synova.db');
    initEngineContext();
    db = getDatabase();
  });

  beforeEach(() => {
    getAgentMemoryStore(db);
    getFeedbackCollector().setDatabase(db);
    db.prepare('DELETE FROM feedback_log').run();
    db.prepare('DELETE FROM threshold_values').run();
    db.prepare('DELETE FROM agent_memory').run();
    setThresholdPort(createThresholdPort(db, {
      clock: { now: () => 1_795_881_600_000, nowIso: () => FIXED_NOW },
    }));
    vi.spyOn(systemClock, 'nowIso').mockReturnValue(FIXED_NOW);
    writeFixture();
  });

  afterEach(() => {
    setThresholdPort(null);
    setGlobalSentinelRunner(null);
    vi.restoreAllMocks();
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  afterAll(() => {
    closeEngineContext();
    getAgentMemoryStore(new (require('better-sqlite3'))(':memory:'));
    rmSync(TEST_DIR, { recursive: true, force: true });
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (savedDbPath === undefined) delete process.env.SYNOVA_DB_PATH;
    else process.env.SYNOVA_DB_PATH = savedDbPath;
  });

  it('A10: 临时行业目录 sha256 不变，proposal 与审计行新增', async () => {
    const beforeBytes = readFileSync(TEST_PATH);
    const beforeHash = sha256(beforeBytes);
    const proposalsBefore = scalarCount('SELECT COUNT(*) AS count FROM threshold_values');
    const auditBefore = scalarCount("SELECT COUNT(*) AS count FROM agent_memory WHERE key LIKE '_gaCorrections:%'");

    const result = await applyEvolutionActions([thresholdAction()]);
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(proposalsBefore + 1);

    expect(result.applied).toBe(1);
    expect(result.errors).toEqual([]);
    expect(sha256(readFileSync(TEST_PATH))).toBe(beforeHash);
    expect(readFileSync(TEST_PATH).equals(beforeBytes)).toBe(true);
    const proposal = db.prepare(
      `SELECT id, org_id, sentinel_id, metric_key, period, warning, critical, source_type, source_id, idempotency_key, reason
       FROM threshold_values ORDER BY id DESC LIMIT 1`,
    ).get() as Record<string, unknown>;
    expect(proposal).toMatchObject({
      org_id: 'org-a',
      sentinel_id: 'cash-runway',
      metric_key: 'cash_runway_months',
      period: '2026-11',
      warning: 12.6,
      critical: 6.3,
      source_type: 'manual_approved',
      source_id: 'feedback:org-a:cash-runway:cash_runway_months:2026-11:up',
      idempotency_key: 'feedback:org-a:cash-runway:cash_runway_months:2026-11:up',
    });
    expect(String(proposal.reason)).toContain('建议由人工批准');
    expect(String(proposal.reason)).toContain(`adjustedAt=${FIXED_NOW}`);
    expect(String(proposal.reason)).toContain('periodSource=clock');
    expect(scalarCount("SELECT COUNT(*) AS count FROM agent_memory WHERE key LIKE '_gaCorrections:%'"))
      .toBe(auditBefore + 1);
    const audit = db.prepare(
      "SELECT value FROM agent_memory WHERE key LIKE '_gaCorrections:%' ORDER BY rowid DESC LIMIT 1",
    ).get() as { value: string };
    expect(JSON.parse(audit.value)).toMatchObject({ proposal: true, proposalId: proposal.id });
  });

  it('真实循环 success:true 时 proposal 已落库，applied=1', async () => {
    writeFixture('info-distortion');
    seedLoopFeedback('info-distortion');

    const loop = await defaultEvolutionHandler('fast');

    expect(loop.success).toBe(true);
    expect(loop.degraded).toBe(false);
    expect(loop.output).toContain('applied=1');
    expect(loop.output).toContain('已生成人工批准提案，待审批');
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(1);
  });

  it('真实循环端口 ok:false ⇒ success:false、degraded:true、applied=0、零落库', async () => {
    writeFixture('info-distortion');
    seedLoopFeedback('info-distortion');
    const createProposal = vi.fn(async () => ({
      ok: false as const,
      status: 503,
      code: 'THRESHOLD_STORE_UNAVAILABLE',
      message: 'database unavailable',
    }));
    setThresholdPort({ createProposal } as ThresholdPort);

    const loop = await defaultEvolutionHandler('fast');

    expect(loop.success).toBe(false);
    expect(loop.degraded).toBe(true);
    expect(loop.output).toContain('applied=0');
    expect(loop.error).toContain('THRESHOLD_PROPOSAL_FAILED');
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(0);
  });

  it('真实循环端口 reject ⇒ success:false、degraded:true、applied=0、零落库', async () => {
    writeFixture('info-distortion');
    seedLoopFeedback('info-distortion');
    const createProposal = vi.fn(async () => {
      throw new Error('proposal socket closed');
    });
    setThresholdPort({ createProposal } as ThresholdPort);

    const loop = await defaultEvolutionHandler('fast');

    expect(loop.success).toBe(false);
    expect(loop.degraded).toBe(true);
    expect(loop.output).toContain('applied=0');
    expect(loop.error).toContain('THRESHOLD_PROPOSAL_FAILED');
    expect(loop.error).toContain('proposal socket closed');
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(0);
  });

  it('多指标动作缺 metricKey ⇒ THRESHOLD_METRIC_AMBIGUOUS，不猜第一个指标', async () => {
    const action = thresholdAction();
    delete action.parameter.metricKey;

    const result = await applyEvolutionActions([action]);

    expect(result.applied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.errors).toContain('THRESHOLD_METRIC_AMBIGUOUS');
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(0);
  });

  it('显式 metricKey 不属于 manifest ⇒ THRESHOLD_METRIC_NOT_FOUND，零 proposal 且内容不变', async () => {
    const action = thresholdAction();
    action.parameter.metricKey = 'not-a-metric';
    const beforeHash = sha256(readFileSync(TEST_PATH));

    const result = await applyEvolutionActions([action]);

    expect(result.applied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.errors).toContain('THRESHOLD_METRIC_NOT_FOUND');
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(0);
    expect(sha256(readFileSync(TEST_PATH))).toBe(beforeHash);
  });

  it('重复动作使用归一幂等键，只保留一条 proposal', async () => {
    const first = await applyEvolutionActions([thresholdAction()]);
    const second = await applyEvolutionActions([thresholdAction()]);

    expect(first.applied).toBe(1);
    expect(second.errors).toEqual([]);
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(1);
  });

  it('缺 enterpriseId ⇒ THRESHOLD_ORG_MISSING，不回退 synova 租户', async () => {
    const action = thresholdAction();
    delete action.parameter.enterpriseId;

    const result = await applyEvolutionActions([action]);

    expect(result.applied).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.errors).toContain('THRESHOLD_ORG_MISSING');
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(0);
  });

  it('缺端口: 显式错误、计数 0，proposal/审计/内容均零写入', async () => {
    setThresholdPort(null);
    const beforeHash = sha256(readFileSync(TEST_PATH));
    const proposalsBefore = scalarCount('SELECT COUNT(*) AS count FROM threshold_values');
    const auditBefore = scalarCount("SELECT COUNT(*) AS count FROM agent_memory WHERE key LIKE '_gaCorrections:%'");

    const result = await applyEvolutionActions([thresholdAction()]);

    expect(result.applied).toBe(0);
    expect(result.errors).toContain('THRESHOLD_PORT_NOT_WIRED');
    expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(proposalsBefore);
    expect(scalarCount("SELECT COUNT(*) AS count FROM agent_memory WHERE key LIKE '_gaCorrections:%'"))
      .toBe(auditBefore);
    expect(sha256(readFileSync(TEST_PATH))).toBe(beforeHash);
  });

  it('A11: 真聚合路由持久化提案，GET 可读且 approve=200，内容文件不变', async () => {
    setGlobalSentinelRunner(new SentinelRunner({} as CronScheduler, db));
    const memory = getAgentMemoryStore(db);
    for (let i = 0; i < 5; i++) {
      memory.remember({
        orgId: 'global',
        key: `score_${i}`,
        value: JSON.stringify({ sentinelId: 'F1_KZ', score: 1 }),
        type: 'enterprise_fact',
        confidence: 1,
        source: 'test',
        tags: [`industry:${TEST_INDUSTRY}`],
        expiresAt: null,
      });
    }
    const beforeBytes = readFileSync(TEST_PATH);
    const beforeHash = sha256(beforeBytes);
    const persistentProposalsBefore = scalarCount("SELECT COUNT(*) AS count FROM agent_memory WHERE key LIKE 'proposal_%'");
    const thresholdRowsBefore = scalarCount('SELECT COUNT(*) AS count FROM threshold_values');
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res, next) => {
      (req as Request & { rbac: { authenticated: boolean } }).rbac = { authenticated: true };
      (req as Request & { auth: { sub: string; role: string; orgId: string } }).auth = {
        sub: 'admin-a', role: 'admin', orgId: 'org-a',
      };
      next();
    });
    app.use(evolutionRoutes);
    const { server, baseUrl } = await listen(app);

    try {
      const response = await fetch(`${baseUrl}/api/evolution/aggregate/${TEST_INDUSTRY}`, { method: 'POST' });
      const body = await response.json() as {
        ok: boolean;
        contentWrite: string;
        baseline: { suggestions: number };
        proposal: { id: string; status: string } | null;
      };
      expect(response.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.contentWrite).toBe('disabled');
      expect(body.baseline.suggestions).toBe(1);
      expect(body.proposal?.status).toBe('pending');
      expect(scalarCount("SELECT COUNT(*) AS count FROM agent_memory WHERE key LIKE 'proposal_%'"))
        .toBe(persistentProposalsBefore + 1);
      expect(scalarCount('SELECT COUNT(*) AS count FROM threshold_values')).toBe(thresholdRowsBefore);

      const proposalId = body.proposal?.id;
      if (!proposalId) throw new Error('聚合响应缺少 proposal.id');
      const listResponse = await fetch(`${baseUrl}/api/evolution/proposals?status=pending`);
      const listBody = await listResponse.json() as { ok: boolean; proposals: Array<{ id: string; status: string }> };
      expect(listResponse.status).toBe(200);
      expect(listBody.ok).toBe(true);
      expect(listBody.proposals).toContainEqual(expect.objectContaining({ id: proposalId, status: 'pending' }));

      const manualProposalId = 'manual-tenant-check';
      getAgentMemoryStore(db).remember({
        orgId: 'global',
        key: `proposal_${manualProposalId}`,
        value: JSON.stringify({
          id: manualProposalId,
          type: 'threshold_adjustment',
          title: 'tenant check',
          description: '',
          industry: TEST_INDUSTRY,
          changes: [{
            sentinelId: 'ai-ecosystem-fit',
            from: { warning: 1, critical: 1 },
            to: { warning: 1.05, critical: 1.05 },
          }],
          risk: 'low',
          impactEstimate: { orgCount: 1, sentinelIds: ['ai-ecosystem-fit'] },
          evidence: '',
          status: 'pending',
          createdAt: FIXED_NOW,
          updatedAt: FIXED_NOW,
        }),
        type: 'enterprise_fact',
        confidence: 0.8,
        source: 'test',
        tags: ['proposal', TEST_INDUSTRY, 'pending'],
        expiresAt: null,
      });

      const approveResponse = await fetch(`${baseUrl}/api/evolution/proposals/${encodeURIComponent(manualProposalId)}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orgPool: ['attacker-org'] }),
      });
      const approveBody = await approveResponse.json() as { ok: boolean; proposal: { id: string; status: string } };
      expect(approveResponse.status).toBe(200);
      expect(approveBody.ok).toBe(true);
      expect(approveBody.proposal).toMatchObject({ id: manualProposalId, status: 'approved' });
      const orgRows = db.prepare(
        "SELECT COUNT(*) AS count FROM threshold_values WHERE org_id = ? AND record_kind = 'proposal'",
      ).get('org-a') as { count: number };
      expect(orgRows.count).toBeGreaterThan(0);
      const foreignRows = db.prepare(
        'SELECT COUNT(*) AS count FROM threshold_values WHERE org_id = ?',
      ).get('attacker-org') as { count: number };
      expect(foreignRows.count).toBe(0);
      expect(sha256(readFileSync(TEST_PATH))).toBe(beforeHash);
      expect(readFileSync(TEST_PATH).equals(beforeBytes)).toBe(true);
      expect(existsSync(TEST_PATH)).toBe(true);
    } finally {
      await closeServer(server);
    }
  });
});
