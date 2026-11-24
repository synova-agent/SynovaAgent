/**
 * tests/control-tower/commit-msg-issue-note.test.ts — 现行 commit-msg 规则的最小标准测试
 *
 * 目的（#1490）: 证明 claim/task-brief 退役后，提交消息仍要求
 *   ① Conventional Commits；② Gitea Issue 号；③ 非平凡变更引用存在的四态 Note。
 * 这是对 scripts/commit-msg-check.sh 当前行为的真实调用测试，不依赖 claim_store、
 * task-brief、Gitea API 或任何已删除脚本。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const HOOK = join(REPO_ROOT, 'scripts', 'commit-msg-check.sh');
const BASH = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function makeRepo(staged: 'script' | 'docs' | 'none'): string {
  const root = mkdtempSync(join(tmpdir(), 'synova-commit-msg-'));
  dirs.push(root);
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@synova.local']);
  git(['config', 'user.name', 'Test Runner']);
  if (staged !== 'none') {
    const rel = staged === 'script' ? 'scripts/target.sh' : 'docs/readme.md';
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), '#!/bin/bash\ntrue\n');
    git(['add', rel]);
  }
  mkdirSync(join(root, 'memory', 'notes', 'implemented'), { recursive: true });
  writeFileSync(join(root, 'memory', 'notes', 'implemented', 'test-note.md'), '# note\n');
  return root;
}

function runHook(root: string, message: string): number {
  const msgFile = join(root, 'COMMIT_MSG');
  writeFileSync(msgFile, message);
  const r = spawnSync(BASH, [HOOK, msgFile], { cwd: root, encoding: 'utf8' });
  return r.status ?? 2;
}

describe('commit-msg: Issue + 四态 Note（#1490 现行规则）', () => {
  it('非平凡变更：Issue + 存在的 Note ⇒ 通过', () => {
    const root = makeRepo('script');
    expect(
      runHook(
        root,
        'chore(#1490): 示例\n\n正文\n\nNote: memory/notes/implemented/test-note.md\n',
      ),
    ).toBe(0);
  });

  it('非平凡变更：缺 Note 引用 ⇒ 阻断', () => {
    const root = makeRepo('script');
    expect(runHook(root, 'chore(#1490): 示例\n\n正文\n')).toBe(1);
  });

  it('非平凡变更：Note 引用不存在 ⇒ 阻断', () => {
    const root = makeRepo('script');
    expect(
      runHook(
        root,
        'chore(#1490): 示例\n\nNote: memory/notes/implemented/missing.md\n',
      ),
    ).toBe(1);
  });

  it('纯文档变更：Issue 即可，不强制 Note', () => {
    const root = makeRepo('docs');
    expect(runHook(root, 'docs(#1490): 文档\n\n正文\n')).toBe(0);
  });

  it('缺 Issue 号 ⇒ 阻断', () => {
    const root = makeRepo('none');
    expect(runHook(root, 'chore: 无 Issue\n\n正文\n')).toBe(1);
  });
});
