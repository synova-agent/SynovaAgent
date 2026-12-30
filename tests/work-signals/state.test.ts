import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StateError } from '../../src/work-signals/errors';
import {
  SOURCES_FILE,
  buildInitialState,
  initSourcesState,
  mutateSourceState,
  readSourcesState,
  safeSourceSummary,
  sourcesFilePath,
  writeSourcesState,
} from '../../src/work-signals/state';
import { CANONICAL_SOURCES, SOURCES_SCHEMA } from '../../src/work-signals/types';

const tempDirs: string[] = [];
const POSIX = process.platform !== 'win32';

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synova-state-test-'));
  tempDirs.push(dir);
  return dir;
}

function newDataDir(root: string): string {
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

function expectStateError(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.unreachable('expected StateError');
  } catch (error) {
    expect(error).toBeInstanceOf(StateError);
    expect((error as StateError).code).toBe(code);
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('admin state (A4)', () => {
  it('init 创建 canonical 三条未授权来源；dataDir 0700 / sources.json 0600 / 原子写', () => {
    const root = tempRoot();
    const dataDir = newDataDir(root);
    const result = initSourcesState(dataDir, 'tenant-test-01', '2026-12-30T00:00:00.000Z');
    expect(result.created).toBe(true);
    const state = readSourcesState(dataDir);
    expect(state.schema).toBe(SOURCES_SCHEMA);
    expect(state.tenantId).toBe('tenant-test-01');
    expect(state.sources.map((s) => s.instanceId)).toEqual(CANONICAL_SOURCES.map((s) => s.instanceId));
    for (const source of state.sources) {
      expect(source.authorization).toBe('unauthorized');
      expect(source.enabled).toBe(true);
    }
    const file = sourcesFilePath(dataDir);
    if (POSIX) {
      expect((fs.statSync(dataDir).mode & 0o777).toString(8)).toBe('700');
      expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
    }
    // 无临时文件残留
    expect(fs.readdirSync(dataDir)).toEqual([SOURCES_FILE]);
    // 内容仅非秘密字段
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toMatch(/password|token|authCode|secret|@/i);
  });

  it('init 幂等且不覆盖已有授权/暂停状态', () => {
    const root = tempRoot();
    const dataDir = newDataDir(root);
    initSourcesState(dataDir, null, '2026-12-30T00:00:00.000Z');
    mutateSourceState(dataDir, 'qq-email', 'authorize', '2026-12-30T00:00:01.000Z');
    mutateSourceState(dataDir, 'qq-email', 'pause', '2026-12-30T00:00:02.000Z');
    const second = initSourcesState(dataDir, 'other-tenant', '2026-12-30T00:00:03.000Z');
    expect(second.created).toBe(false);
    const qq = readSourcesState(dataDir).sources.find((s) => s.instanceId === 'qq-email');
    expect(qq?.authorization).toBe('authorized');
    expect(qq?.enabled).toBe(false);
    expect(readSourcesState(dataDir).tenantId).toBeNull();
  });

  it('authorize / pause / resume / revoke 幂等转换，未知 instance 失败', () => {
    const root = tempRoot();
    const dataDir = newDataDir(root);
    initSourcesState(dataDir, 'tenant-test-01', '2026-12-30T00:00:00.000Z');
    const id = 'gitea-cos-pr-comments';

    let state = mutateSourceState(dataDir, id, 'authorize', '2026-12-30T00:00:01.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.authorization).toBe('authorized');
    // 幂等
    state = mutateSourceState(dataDir, id, 'authorize', '2026-12-30T00:00:02.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.authorization).toBe('authorized');

    state = mutateSourceState(dataDir, id, 'pause', '2026-12-30T00:00:03.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.enabled).toBe(false);
    state = mutateSourceState(dataDir, id, 'pause', '2026-12-30T00:00:04.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.enabled).toBe(false);

    state = mutateSourceState(dataDir, id, 'resume', '2026-12-30T00:00:05.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.enabled).toBe(true);

    state = mutateSourceState(dataDir, id, 'revoke', '2026-12-30T00:00:06.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.authorization).toBe('revoked');
    state = mutateSourceState(dataDir, id, 'revoke', '2026-12-30T00:00:07.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.authorization).toBe('revoked');

    // authorize 显式恢复授权
    state = mutateSourceState(dataDir, id, 'authorize', '2026-12-30T00:00:08.000Z');
    expect(state.sources.find((s) => s.instanceId === id)?.authorization).toBe('authorized');

    expectStateError(
      () => mutateSourceState(dataDir, 'unknown-source', 'authorize', '2026-12-30T00:00:09.000Z'),
      'instance_not_found',
    );
  });

  it('损坏/非法/未知字段/权限过宽/符号链接 state fail closed 且不改写', () => {
    const root = tempRoot();
    const cases: Array<(dataDir: string) => void> = [
      (dir) => fs.writeFileSync(path.join(dir, SOURCES_FILE), '{broken', { mode: 0o600 }),
      (dir) => fs.mkdirSync(path.join(dir, SOURCES_FILE), { mode: 0o700 }),
      (dir) => {
        const state = buildInitialState('tenant-test-01', '2026-12-30T00:00:00.000Z');
        fs.writeFileSync(path.join(dir, SOURCES_FILE), JSON.stringify({ ...state, extra: true }), { mode: 0o600 });
      },
      (dir) => {
        const state = buildInitialState('tenant-test-01', '2026-12-30T00:00:00.000Z');
        const tampered = { ...state, sources: state.sources.slice(0, 2) };
        fs.writeFileSync(path.join(dir, SOURCES_FILE), JSON.stringify(tampered), { mode: 0o600 });
      },
      (dir) => {
        const state = buildInitialState('tenant-test-01', '2026-12-30T00:00:00.000Z');
        const first = state.sources[0];
        const tampered = {
          ...state,
          sources: [{ ...first, config: { folder: 'Archive' } }, ...state.sources.slice(1)],
        };
        fs.writeFileSync(path.join(dir, SOURCES_FILE), JSON.stringify(tampered), { mode: 0o600 });
      },
      (dir) => {
        const state = buildInitialState('tenant-test-01', '2026-12-30T00:00:00.000Z');
        const first = state.sources[0];
        const tampered = {
          ...state,
          sources: [{ ...first, authorization: 'admin' }, ...state.sources.slice(1)],
        };
        fs.writeFileSync(path.join(dir, SOURCES_FILE), JSON.stringify(tampered), { mode: 0o600 });
      },
      ...(POSIX
        ? [
            (dir: string) => {
              const state = buildInitialState('tenant-test-01', '2026-12-30T00:00:00.000Z');
              const file = path.join(dir, SOURCES_FILE);
              fs.writeFileSync(file, JSON.stringify(state), { mode: 0o644 });
              fs.chmodSync(file, 0o644);
            },
          ]
        : []),
    ];
    for (const setup of cases) {
      const dataDir = newDataDir(tempRoot());
      setup(dataDir);
      const file = path.join(dataDir, SOURCES_FILE);
      const isDir = fs.lstatSync(file).isDirectory();
      const before = isDir ? null : fs.readFileSync(file, 'utf8');
      expectStateError(() => readSourcesState(dataDir), 'state_invalid');
      expectStateError(
        () => mutateSourceState(dataDir, 'qq-email', 'authorize', '2026-12-30T00:00:01.000Z'),
        'state_invalid',
      );
      expectStateError(
        () => initSourcesState(dataDir, 'tenant-test-01', '2026-12-30T00:00:02.000Z'),
        'state_invalid',
      );
      if (before !== null) expect(fs.readFileSync(file, 'utf8')).toBe(before);
      else expect(fs.lstatSync(file).isDirectory()).toBe(true);
    }

    if (POSIX) {
      const linkRoot = tempRoot();
      const dataDir = newDataDir(linkRoot);
      const target = path.join(linkRoot, 'real.json');
      const state = buildInitialState('tenant-test-01', '2026-12-30T00:00:00.000Z');
      fs.writeFileSync(target, JSON.stringify(state), { mode: 0o600 });
      fs.chmodSync(target, 0o600);
      fs.symlinkSync(target, path.join(dataDir, SOURCES_FILE));
      expectStateError(() => readSourcesState(dataDir), 'state_invalid');
    }
  });

  it('dataDir 权限过宽/符号链接被拒绝；写前校验 state', () => {
    const root = tempRoot();
    const dataDir = newDataDir(root);
    initSourcesState(dataDir, null, '2026-12-30T00:00:00.000Z');
    const state = readSourcesState(dataDir);
    if (POSIX) {
      fs.chmodSync(dataDir, 0o755);
      expectStateError(() => readSourcesState(dataDir), 'data_dir_invalid');
      fs.chmodSync(dataDir, 0o700);
    }
    // 写非法 state 被拒绝
    expectStateError(
      () => writeSourcesState(dataDir, { ...state, schema: 'wrong' as typeof SOURCES_SCHEMA }),
      'state_invalid',
    );

    const linkParent = tempRoot();
    const realDir = newDataDir(linkParent);
    const linkDir = path.join(linkParent, 'link-data');
    fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    expectStateError(() => initSourcesState(linkDir, null, '2026-12-30T00:00:00.000Z'), 'data_dir_invalid');
  });

  it('safeSourceSummary 不含凭据/秘密字段', () => {
    const state = buildInitialState('tenant-test-01', '2026-12-30T00:00:00.000Z');
    for (const source of state.sources) {
      const summary = safeSourceSummary(source);
      expect(Object.keys(summary).sort()).toEqual([
        'authorization',
        'authorized',
        'config',
        'createdAt',
        'enabled',
        'instanceId',
        'label',
        'sourceType',
        'tenantId',
        'updatedAt',
      ]);
      expect(JSON.stringify(summary)).not.toMatch(/token|password|authCode/i);
    }
  });
});
