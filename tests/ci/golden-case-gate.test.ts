/**
 * tests/ci/golden-case-gate.test.ts — D300 黄金数据集门禁接线测试
 *
 * 验证 C-G1 修复的物理接线（A线产品完整性审计第三章）：
 *   1. pre-push-check.sh 必须调用 golden-case-checker.ts（F1 门禁）
 *   2. pre-push-check.sh 必须调用 diagnosis-quality-check.sh（结构检查）
 *   3. ci.yml golden-case job 必须存在且调用两个门禁
 *   4. 10 个黄金案例 fixture 存在且 JSON 可解析（夹具完整性 — 防无声退化）
 *
 * 失败即门禁未接线 — 无声退化防护失效。
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** 读文件, 不存在则抛错（测试失败） */
function readFile(relPath: string): string {
  const fullPath = path.join(REPO_ROOT, relPath);
  return fs.readFileSync(fullPath, 'utf-8');
}

describe('D300 接线 — CI 门禁调用方（D-A/D1202: pre-push 侧已退役，权威在 CI）', () => {
  const ci = readFile('.github/workflows/ci.yml');

  it('ci.yml golden-case job 存在（合并级必需 context 之一）', () => {
    expect(ci).toContain('golden-case:');
    expect(ci).toContain('Golden Case F1 Gate');
  });

  it('ci.yml golden-case job 调用 golden-case-checker 与诊断质量检查', () => {
    expect(ci).toContain('golden-case-checker');
    expect(ci).toContain('diagnosis-quality-check.sh');
  });

  it('pre-push 侧已退役（D-A: 本地不再重复跑 60s+ 的黄金面）', () => {
    const prepush = readFile('scripts/pre-push-check.sh');
    expect(prepush).not.toContain('npx tsx scripts/ci/golden-case-checker.ts');
  });
});

describe('D300 接线 — CI job', () => {
  const ci = readFile('.github/workflows/ci.yml');

  it('ci.yml 存在 golden-case job', () => {
    expect(ci).toMatch(/^\s*golden-case:/m);
  });

  it('golden-case job 调用两个门禁（F1 + 结构检查）', () => {
    // 提取 golden-case job 块, 断言其中包含两个门禁命令
    const jobBlock = ci.match(/golden-case:[\s\S]*?(?=^\s{2}\w[\w-]*:|\n\s*\n\s*\w[\w-]*:|$)/);
    const block = jobBlock ? jobBlock[0] : ci;
    expect(block).toMatch(/golden-case-checker\.ts/);
    expect(block).toMatch(/diagnosis-quality-check\.sh/);
  });
});

describe('D300 夹具完整性 — 黄金案例 fixture', () => {
  const fixturesDir = path.join(REPO_ROOT, 'tests', 'fixtures', 'golden-cases');

  it('fixture 目录存在且包含 11 个黄金案例（D396 新增 golden-case-11 快照用例）', () => {
    expect(fs.existsSync(fixturesDir)).toBe(true);
    const files = fs
      .readdirSync(fixturesDir)
      .filter((f) => f.endsWith('.json') && f.startsWith('golden-case'));
    expect(files.length).toBe(11);
  });

  it('每个 fixture 均为可解析 JSON 且含 expected 字段（冻结快照结构）', () => {
    const files = fs
      .readdirSync(fixturesDir)
      .filter((f) => f.endsWith('.json') && f.startsWith('golden-case'));
    for (const f of files) {
      const data = JSON.parse(fs.readFileSync(path.join(fixturesDir, f), 'utf-8')) as {
        id?: string;
        expected?: { matchedEdgeIds?: unknown[]; rootCauseNodeTypes?: unknown[]; severity?: unknown };
      };
      expect(data.id, `${f} 缺少 id`).toBeTruthy();
      expect(data.expected, `${f} 缺少 expected`).toBeTruthy();
      expect(Array.isArray(data.expected?.matchedEdgeIds), `${f} expected.matchedEdgeIds 非数组`).toBe(true);
      expect(Array.isArray(data.expected?.rootCauseNodeTypes), `${f} expected.rootCauseNodeTypes 非数组`).toBe(true);
      expect(typeof data.expected?.severity, `${f} expected.severity 非字符串`).toBe('string');
    }
  });
});

/**
 * #1490 / PR #1491 · 本地门禁精简契约
 *
 * Founder 裁定（2026-12-03）：原型期只保留简单有效门禁；本地多余检查与控制塔旧实现
 * 要**实际清理**，不能把「退出流程」冒充「已删除」。本组断言把"清理后的形状"钉成机器判据：
 *   · 默认快跑集 = 主树保护 / 冲突标记 / Secrets（3 组），`--full` 另加 3 组
 *   · 三条本地入口（pre-commit / pre-push / commit-msg）**不得**再引用任何已退役治理入口
 *   · install-hooks 只装三个钩子，且包装器 exec 并透传退出码（判定即阻断）
 *   · 核心 CI 仍是唯一权威，且不得引用本地门禁脚本
 */
describe('#1490 本地门禁精简契约（默认三条快检 + 显式 --full）', () => {
  const preCommit = readFile('scripts/pre-commit-check.sh');
  const prePush = readFile('scripts/pre-push-check.sh');
  const commitMsg = readFile('scripts/commit-msg-check.sh');
  const installHooks = readFile('scripts/install-hooks.sh');
  const coreGates = readFile('.gitea/workflows/core-gates.yml');

  /** 已随 #1490 退役的治理入口（本地三条入口都不得再指向它们） */
  const RETIRED = [
    'claim_store',
    'merge_writeset_gate',
    'resolve-commit-brief',
    'brief_parser',
    'check-brief-parseable',
    'synova-commit',
    'verify-parallel',
    'probe-line-signals',
    'check-merge-conditions',
    'task-start.sh',
  ];

  it('默认快跑集 = 主树保护／冲突标记／Secrets，且提供显式 --full', () => {
    expect(preCommit).toContain('main-tree-guard.sh');
    expect(preCommit).toContain('check-conflict-markers.sh');
    expect(preCommit).toContain('check-secrets.sh');
    expect(preCommit).toContain('--full');
    // 组横幅真值（AGENTS.md「pre-commit 组数＝指针」的同一口径）：
    // 默认 3 组 + --full 追加 3 组 = 6
    expect((preCommit.match(/── 组 [0-9]+:/g) ?? []).length).toBe(6);
  });

  it('三条本地入口都不再引用已退役治理入口（禁把退出流程冒充已删除）', () => {
    for (const [name, body] of [
      ['pre-commit-check.sh', preCommit],
      ['pre-push-check.sh', prePush],
      ['commit-msg-check.sh', commitMsg],
    ] as const) {
      for (const retired of RETIRED) {
        expect(body, `${name} 仍引用已退役入口 ${retired}`).not.toContain(retired);
      }
    }
  });

  it('pre-push 只做 Secrets 与全仓冲突标记（旧同步/账本/写集检查不复活）', () => {
    expect(prePush).toContain('check-secrets.sh');
    expect(prePush).toContain('check-conflict-markers.sh');
    expect(prePush).toContain('--all');
  });

  it('install-hooks 只装 pre-commit/commit-msg/pre-push，且包装器 exec 透传退出码', () => {
    const hooks = (installHooks.match(/^install_hook "([a-z-]+)"/gm) ?? []).map((line) =>
      line.replace(/^install_hook "|"$/g, ''),
    );
    expect(hooks.sort()).toEqual(['commit-msg', 'pre-commit', 'pre-push']);
    expect(installHooks).toContain('exec bash');
  });

  it('核心 CI 仍是唯一权威：core-gates 不调用任何本地门禁脚本', () => {
    expect(coreGates).toContain('pull_request_target');
    expect(coreGates).not.toContain('scripts/pre-commit-check.sh');
    expect(coreGates).not.toContain('scripts/pre-push-check.sh');
    expect(coreGates).not.toContain('scripts/commit-msg-check.sh');
  });
});
