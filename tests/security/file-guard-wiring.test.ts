/**
 * tests/security/file-guard-wiring.test.ts — #1052 写入门禁**接线**（穿生产函数 `applyEvolutionActions`）
 *
 * 为什么要单开一件（与 tests/security/file-guard.test.ts 的分工）:
 *   · 既有件测的是 FileGuard **纯判定逻辑**（canWrite/canRead 的允许/拒绝表）；
 *   · 本件测的是**接线回归**：阈值动作改走 proposal 后不再调用 FileGuard，
 *     无论守卫允许或拒绝都不写内容文件（铁律 4/5：入口 → 交互 → 结果）。
 *
 * 覆盖面声明：阈值动作不再经过文件门；expert manifest 的既有门禁不在本件回归范围。
 *
 * 契约（铁律 47）
 *   @input   — 夹具 `extensions/industries/_test_1052_file_guard/thresholds.json`
 *              （`thresholdOverrides[ZZ_TEST_1052_FILE_GUARD]` + 2 条 pending ⇒ 本次为第 3 次 =
 *              MIN_TRIGGER_COUNT）；动作 = 手构 `threshold_adjust`（sentinelKey/direction/adjustPercent）
 *   @output  — 阈值端口收到 proposal；`canWrite` 零调用；内容逐字未变；
 *              不产生该阈值路径的 `file_write_denied` 审计
 *   @degraded— 审计通道未初始化 ⇒ `AuditService.log` 内部 `log.warn` 后跳过，
 *              **门禁判定不变**（铁律 24/31：审计失败不改判、也不放行）；本件不单独断言该路径
 *              （由 `tests/services` 侧既有件与单元件 `onDecision 抛错` 用例覆盖）
 *
 * 隔离与安全:
 *   · 夹具目录 `extensions/industries/_test_1052_file_guard/`（引擎 EXTENSIONS_DIR 无 env 接缝）
 *   · 哨兵键 `ZZ_TEST_1052_FILE_GUARD`（真行业配置零命中）⇒ 清理失败也不会改写真配置
 *   · 库形态 = 真实文件库（mkdtemp 临时目录，非 `:memory:`）；**禁 `data/synova.db`**
 *     （`data/` 被 .gitignore 排除，干净检出下不存在）
 *   · afterAll: 还原 FileGuard 单例 → 删夹具目录 → 删临时目录
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { applyEvolutionActions, type EvolutionAction } from '../../src/loops/middle-evolution-engine';
import { FileGuard, getFileGuard } from '../../src/security/file-guard';
import { AuditService } from '../../src/services/audit-service';
import { getAgentMemoryStore } from '../../src/l4/agent-memory-store';
import { setThresholdPort, type ThresholdPort } from '../../src/agent/threshold-service';

const PROJECT_ROOT = process.cwd();
const TEST_INDUSTRY = '_test_1052_file_guard';
const TEST_DIR = join(PROJECT_ROOT, 'extensions', 'industries', TEST_INDUSTRY);
const TEST_PATH = join(TEST_DIR, 'thresholds.json');
const TEST_KEY = 'ZZ_TEST_1052_FILE_GUARD';
const TMP_DIR = mkdtempSync(join(tmpdir(), 'fg-1052-'));
const DENY_WORKDIR = join(TMP_DIR, 'not-the-root');

function wireProposalPort() {
  const createProposal = vi.fn(async () => ({
    ok: true as const,
    value: { proposalId: 1, idempotent: false },
  }));
  setThresholdPort({ createProposal } as ThresholdPort);
  return createProposal;
}

/** 写夹具：2 条 pending ⇒ 本次为第 3 次（MIN_TRIGGER_COUNT=3）⇒ 走 applied 分支（`:517` 门） */
function writeFixture(): void {
  mkdirSync(TEST_DIR, { recursive: true });
  const pending = Array.from({ length: 2 }, () => ({
    key: TEST_KEY, direction: 'up', applied: false, reason: 'pending fixture（#1052）',
  }));
  writeFileSync(TEST_PATH, JSON.stringify({
    industry: TEST_INDUSTRY,
    thresholdOverrides: { [TEST_KEY]: { warning: 1.5, critical: 1.2 } },
    _gaCorrections: pending,
  }, null, 2), 'utf-8');
}

function readThresholdRaw(): string {
  return readFileSync(TEST_PATH, 'utf-8');
}

function thresholdAction(): EvolutionAction {
  return {
    type: 'threshold_adjust',
    reason: 'fixture（#1052 接线取证）',
    parameter: { sentinelKey: TEST_KEY, direction: 'up', adjustPercent: 5 },
    confidence: 1,
    triggeredAt: new Date().toISOString(),
  };
}

let auditDb: Database.Database;

beforeAll(() => {
  auditDb = new Database(join(TMP_DIR, 'audit.db'));
  // 生产审计通道（唯一）：其构造会建 audit_log 表
  AuditService.init(auditDb);
  // 阈值回写路径会调 logCorrection → agent_memory（未初始化时降级跳过）
  getAgentMemoryStore(new Database(join(TMP_DIR, 'agent-memory.db')));
});

afterAll(() => {
  // 还原单例（避免污染同进程其它测试）
  getFileGuard(undefined, new FileGuard(process.cwd()));
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  rmSync(TMP_DIR, { recursive: true, force: true });
  setThresholdPort(null);
});

describe('#1052 写入门禁接线（穿生产函数 applyEvolutionActions）', () => {
  it('阈值动作改走 proposal：不调用 guardWrite，内容逐字不变', async () => {
    const guard = new FileGuard(process.cwd());
    getFileGuard(undefined, guard);
    const canWrite = vi.spyOn(guard, 'canWrite');
    writeFixture();
    const before = readThresholdRaw();
    const createProposal = wireProposalPort();

    const result = applyEvolutionActions([thresholdAction()]);
    await Promise.resolve();

    expect(result.applied).toBe(1);
    expect(result.errors).toEqual([]);
    expect(createProposal).toHaveBeenCalledTimes(1);
    expect(canWrite).not.toHaveBeenCalled();
    expect(readThresholdRaw()).toBe(before);
  });

  it('FileGuard 拒绝域也不影响只读语义：无文件写、无门禁错误', async () => {
    const guard = new FileGuard(DENY_WORKDIR);
    getFileGuard(undefined, guard);
    const canWrite = vi.spyOn(guard, 'canWrite');
    writeFixture();
    const before = readThresholdRaw();
    wireProposalPort();

    const result = applyEvolutionActions([thresholdAction()]);
    await Promise.resolve();

    expect(readThresholdRaw()).toBe(before);
    expect(result.errors).toEqual([]);
    expect(canWrite).not.toHaveBeenCalled();
  });

  it('阈值动作不产生 file_write_denied 审计（未请求文件写）', async () => {
    const guard = new FileGuard(DENY_WORKDIR);
    getFileGuard(undefined, guard);
    const canWrite = vi.spyOn(guard, 'canWrite');
    writeFixture();
    const before = readThresholdRaw();
    wireProposalPort();

    applyEvolutionActions([thresholdAction()]);
    await Promise.resolve();

    const rows = AuditService.query('system', { action: 'file_write_denied' });
    expect(rows.some((r) => r.targetId === TEST_PATH)).toBe(false);
    expect(canWrite).not.toHaveBeenCalled();
    expect(readThresholdRaw()).toBe(before);
  });
});
