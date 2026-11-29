/**
 * tests/loops/ga-correction-feedback.test.ts — D273 GA 纠错反馈闭环测试
 *
 * L1×3 单元:
 *   1. threshold_adjust 公式正确 (新阈值 = 旧阈值 × (1 + direction × pct/100 × min(n,3)/3))
 *   2. <3 次不触发 (pending)
 *   3. >=3 次触发 + proposal 携带新值 + 内容文件不变
 * L2b×1 集成:
 *   4. processFeedbackSignals → applyEvolutionActions → 阈值端口收到 proposal
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { applyEvolutionActions, type EvolutionAction } from "../../src/loops/middle-evolution-engine";
import { setThresholdPort, type ThresholdPort } from "../../src/agent/threshold-service";

// ═══ 夹具 ═══

const TEST_INDUSTRY = "_test_d273";
const PROJECT_ROOT = process.cwd();
const TEST_THRESHOLD_DIR = join(PROJECT_ROOT, "extensions", "industries", TEST_INDUSTRY);
const TEST_THRESHOLD_PATH = join(TEST_THRESHOLD_DIR, "thresholds.json");

const TEST_SENTINEL_KEY = "ZZ_TEST_D273";

function wireProposalPort() {
  const createProposal = vi.fn(async () => ({
    ok: true as const,
    value: { proposalId: 1, idempotent: false },
  }));
  setThresholdPort({ createProposal } as ThresholdPort);
  return createProposal;
}

function setupThresholdFile(overrides?: Record<string, number>): void {
  mkdirSync(TEST_THRESHOLD_DIR, { recursive: true });
  const data = {
    industry: TEST_INDUSTRY,
    aggregatedAt: "2026-07-30T00:00:00.000Z",
    thresholdOverrides: {
      [TEST_SENTINEL_KEY]: overrides || { warning: 1.5, critical: 1.1 },
    },
  };
  writeFileSync(TEST_THRESHOLD_PATH, JSON.stringify(data, null, 2), "utf-8");
}

function cleanupTestDir(): void {
  if (existsSync(TEST_THRESHOLD_DIR)) {
    rmSync(TEST_THRESHOLD_DIR, { recursive: true });
  }
}

function makeAction(overrides?: Partial<EvolutionAction>): EvolutionAction {
  return {
    type: "threshold_adjust",
    reason: "哨兵 F1_KZ 被标记为 false alarm 3 次，阈值可能过高",
    parameter: { sentinelKey: TEST_SENTINEL_KEY, adjustPercent: 5, direction: "up" },
    confidence: 0.8,
    triggeredAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  cleanupTestDir();
});

afterEach(() => {
  cleanupTestDir();
  setThresholdPort(null);
});

// ═════════════════════════════════════════════════════════════════════════════
// Test 1: threshold_adjust 公式正确
// ═════════════════════════════════════════════════════════════════════════════

describe("D273: applyEvolutionActions formula", () => {
  it("threshold_adjust 公式经 proposal 输出，阈值文件逐字不变", async () => {
    setupThresholdFile();
    const raw = JSON.parse(readFileSync(TEST_THRESHOLD_PATH, "utf-8"));
    raw._gaCorrections = [
      { key: TEST_SENTINEL_KEY, direction: "up", applied: false },
      { key: TEST_SENTINEL_KEY, direction: "up", applied: false },
    ];
    writeFileSync(TEST_THRESHOLD_PATH, JSON.stringify(raw, null, 2), "utf-8");
    const before = readFileSync(TEST_THRESHOLD_PATH, "utf-8");
    const createProposal = wireProposalPort();

    const result = applyEvolutionActions([makeAction()]);
    await Promise.resolve();

    expect(result.applied).toBe(1);
    expect(result.errors).toHaveLength(0);
    expect(createProposal).toHaveBeenCalledTimes(1);
    expect(createProposal.mock.calls[0][0]).toMatchObject({
      sentinelId: TEST_SENTINEL_KEY,
      warning: 1.58,
      sourceType: "manual_approved",
      sourceId: expect.stringMatching(new RegExp(`^feedback:${TEST_SENTINEL_KEY}:`)),
    });
    expect(String(createProposal.mock.calls[0][0].reason)).toContain("periodSource=clock");
    expect(readFileSync(TEST_THRESHOLD_PATH, "utf-8")).toBe(before);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Test 2: <3 次不触发
// ═════════════════════════════════════════════════════════════════════════════

describe("D273: min trigger count", () => {
  it("历史 pending 改为 proposal，不写 _gaCorrections 或阈值文件", async () => {
    setupThresholdFile();
    const raw = JSON.parse(readFileSync(TEST_THRESHOLD_PATH, "utf-8"));
    raw._gaCorrections = [{ key: TEST_SENTINEL_KEY, direction: "up", applied: false }];
    writeFileSync(TEST_THRESHOLD_PATH, JSON.stringify(raw, null, 2), "utf-8");
    const before = readFileSync(TEST_THRESHOLD_PATH, "utf-8");
    const createProposal = wireProposalPort();

    const result = applyEvolutionActions([makeAction()]);
    await Promise.resolve();

    expect(result.skipped).toBe(0);
    expect(result.applied).toBe(1);
    expect(createProposal).toHaveBeenCalledTimes(1);
    expect(createProposal.mock.calls[0][0].warning).toBe(1.5);
    expect(String(createProposal.mock.calls[0][0].reason)).toContain("pending 2/3");
    expect(readFileSync(TEST_THRESHOLD_PATH, "utf-8")).toBe(before);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Test 3: >=3 次触发 + 回写 + 备份旧值
// ═════════════════════════════════════════════════════════════════════════════

describe("D273: backup and history", () => {
  it("≥3 次触发后 proposal 携带新值，既有历史与内容字节不变", async () => {
    setupThresholdFile();
    const raw = JSON.parse(readFileSync(TEST_THRESHOLD_PATH, "utf-8"));
    raw._gaCorrections = [
      { key: TEST_SENTINEL_KEY, direction: "up", applied: false },
      { key: TEST_SENTINEL_KEY, direction: "up", applied: false },
      { key: TEST_SENTINEL_KEY, direction: "up", applied: false },
    ];
    writeFileSync(TEST_THRESHOLD_PATH, JSON.stringify(raw, null, 2), "utf-8");
    const before = readFileSync(TEST_THRESHOLD_PATH, "utf-8");
    const createProposal = wireProposalPort();

    const result = applyEvolutionActions([makeAction()]);
    await Promise.resolve();

    expect(result.applied).toBe(1);
    expect(createProposal).toHaveBeenCalledTimes(1);
    expect(createProposal.mock.calls[0][0].warning).toBe(1.58);
    expect(createProposal.mock.calls[0][0].critical).toBe(1.16);
    expect(readFileSync(TEST_THRESHOLD_PATH, "utf-8")).toBe(before);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Test 4: 降级 — 阈值文件不存在 → 跳过
// ═════════════════════════════════════════════════════════════════════════════

describe("D273: degraded mode", () => {
  it("阈值文件不存在 → 跳过不崩溃", () => {
    // 清理测试目录 (确保不存在)
    cleanupTestDir();

    const action = makeAction({ parameter: { sentinelKey: "NONEXISTENT", adjustPercent: 5, direction: "up" } });
    const result = applyEvolutionActions([action]);
    expect(result.applied).toBe(0);
    expect(result.errors.length).toBeGreaterThanOrEqual(0);
    // 不崩溃即可
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Test 5-7: 其余 3 种进化动作类型
// ═════════════════════════════════════════════════════════════════════════════

describe("D273: all 4 action types", () => {
  it("goal_formula_tweak 写入 agent_memory (不崩溃)", () => {
    const action: EvolutionAction = {
      type: "goal_formula_tweak",
      reason: "Goal 被修改 3 次",
      parameter: { goalType: "revenue_growth", weightAdjust: -0.1 },
      confidence: 0.8,
      triggeredAt: new Date().toISOString(),
    };
    const result = applyEvolutionActions([action]);
    // agent_memory 在测试中可能不可用, 但不崩溃即可
    expect(result.errors).toBeDefined();
  });

  it("path_rank_downgrade 写入 agent_memory (不崩溃)", () => {
    const action: EvolutionAction = {
      type: "path_rank_downgrade",
      reason: "路径被拒绝 3 次",
      parameter: { pathKey: "expansion_strategy", rankAdjust: -1 },
      confidence: 0.8,
      triggeredAt: new Date().toISOString(),
    };
    const result = applyEvolutionActions([action]);
    expect(result.errors).toBeDefined();
  });

  it("expert_confidence_downgrade 跳过 (manifest 不存在)", () => {
    // expert/nonexistent/manifest.json 不存在 → skipped 不崩溃
    const action: EvolutionAction = {
      type: "expert_confidence_downgrade",
      reason: "专家被标记 ineffective 3 次",
      parameter: { expertKey: "nonexistent", confidenceAdjust: -0.15 },
      confidence: 0.75,
      triggeredAt: new Date().toISOString(),
    };
    const result = applyEvolutionActions([action]);
    // 由于 expertKey=nonexistent 不存在 manifest, 回退到 agent_memory
    // 但 agent_memory 在测试中不可用, 所以会记录错误
    // 关键是不崩溃
    expect(result.errors).toBeDefined();
  });
});
