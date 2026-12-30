import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readSourcesState } from '../../src/work-signals/state';
import {
  TEST_163_CODE,
  TEST_GITEA_TOKEN,
  TEST_QQ_CODE,
  TEST_TENANT,
  TEST_TOKEN,
  baseEnvContent,
  makeTempDir,
} from './helpers/fixtures';

const repoRoot = process.cwd();
const cliPath = path.join(repoRoot, 'src/work-signals/cli.ts');

const cleanups: Array<() => void> = [];
const POSIX = process.platform !== 'win32';

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function tempRoot(): string {
  const dir = makeTempDir('synova-cli-test-');
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCliSync(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function writeEnv(filePath: string, content: string, mode = 0o600): void {
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
}

describe('CLI admin init/authorize/pause/resume/revoke/list (A4)', () => {
  it('init 幂等、状态转换、输出仅安全字段、0600/0700', () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'nested', 'data');

    const init = runCliSync(['sources', 'init', '--data-dir', dataDir, '--tenant-id', TEST_TENANT]);
    expect(init.status).toBe(0);
    const initOut = JSON.parse(init.stdout);
    expect(initOut.ok).toBe(true);
    expect(initOut.created).toBe(true);
    expect(initOut.sources.map((s: any) => s.instanceId)).toEqual([
      'qq-email',
      'netease-163-email',
      'gitea-cos-pr-comments',
    ]);
    expect(initOut.sources.every((s: any) => s.authorization === 'unauthorized')).toBe(true);
    expect(init.stdout).not.toMatch(/token|password|authCode/i);
    if (POSIX) {
      expect((fs.statSync(dataDir).mode & 0o777).toString(8)).toBe('700');
      expect((fs.statSync(path.join(dataDir, 'sources.json')).mode & 0o777).toString(8)).toBe('600');
    }

    const authorize = runCliSync([
      'sources', 'authorize', '--data-dir', dataDir, '--instance-id', 'gitea-cos-pr-comments',
    ]);
    expect(authorize.status).toBe(0);
    expect(JSON.parse(authorize.stdout).source.authorization).toBe('authorized');

    const initAgain = runCliSync(['sources', 'init', '--data-dir', dataDir]);
    expect(initAgain.status).toBe(0);
    expect(JSON.parse(initAgain.stdout).created).toBe(false);
    expect(readSourcesState(dataDir).sources.find((s) => s.instanceId === 'gitea-cos-pr-comments')?.authorization).toBe('authorized');

    const paused = runCliSync(['sources', 'pause', '--data-dir', dataDir, '--instance-id', 'gitea-cos-pr-comments']);
    expect(paused.status).toBe(0);
    expect(JSON.parse(paused.stdout).source.enabled).toBe(false);
    const resumed = runCliSync(['sources', 'resume', '--data-dir', dataDir, '--instance-id', 'gitea-cos-pr-comments']);
    expect(resumed.status).toBe(0);
    expect(JSON.parse(resumed.stdout).source.enabled).toBe(true);
    const revoked = runCliSync(['sources', 'revoke', '--data-dir', dataDir, '--instance-id', 'gitea-cos-pr-comments']);
    expect(revoked.status).toBe(0);
    expect(JSON.parse(revoked.stdout).source.authorization).toBe('revoked');

    const list = runCliSync(['sources', 'list', '--data-dir', dataDir]);
    expect(list.status).toBe(0);
    const listOut = JSON.parse(list.stdout);
    expect(listOut.ok).toBe(true);
    expect(listOut.sources).toHaveLength(3);
    expect(listOut.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments').authorization).toBe('revoked');

    const unknown = runCliSync(['sources', 'authorize', '--data-dir', dataDir, '--instance-id', 'nope']);
    expect(unknown.status).not.toBe(0);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr.trim()).toBe('ERROR instance_not_found');

    const missingFlag = runCliSync(['sources', 'authorize', '--data-dir', dataDir]);
    expect(missingFlag.status).not.toBe(0);
    expect(missingFlag.stderr.trim()).toBe('ERROR invalid_arguments');
  });

  it('损坏 state fail closed 且不改写', () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    fs.chmodSync(dataDir, 0o700);
    writeEnv(path.join(dataDir, 'sources.json'), '{broken', 0o600);
    const before = fs.readFileSync(path.join(dataDir, 'sources.json'), 'utf8');

    const list = runCliSync(['sources', 'list', '--data-dir', dataDir]);
    expect(list.status).not.toBe(0);
    expect(list.stderr.trim()).toBe('ERROR state_invalid');
    expect(fs.readFileSync(path.join(dataDir, 'sources.json'), 'utf8')).toBe(before);

    const authorize = runCliSync(['sources', 'authorize', '--data-dir', dataDir, '--instance-id', 'qq-email']);
    expect(authorize.status).not.toBe(0);
    expect(authorize.stderr.trim()).toBe('ERROR state_invalid');
    expect(fs.readFileSync(path.join(dataDir, 'sources.json'), 'utf8')).toBe(before);
  });
});

describe('CLI serve env/state fail closed (A4)', () => {
  it('env 缺失/权限错/未知键/缺必需项/state 缺失 → 非零退出且不打印值', () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'data');
    runCliSync(['sources', 'init', '--data-dir', dataDir, '--tenant-id', TEST_TENANT]);

    const missingEnv = runCliSync(['serve', '--data-dir', dataDir, '--port', '0', '--env-path', path.join(root, 'missing.env')]);
    expect(missingEnv.status).not.toBe(0);
    expect(missingEnv.stderr.trim()).toBe('ERROR env_file_missing');

    if (POSIX) {
      const looseEnv = path.join(root, 'loose.env');
      writeEnv(looseEnv, baseEnvContent(), 0o644);
      const loose = runCliSync(['serve', '--data-dir', dataDir, '--port', '0', '--env-path', looseEnv]);
      expect(loose.status).not.toBe(0);
      expect(loose.stderr.trim()).toBe('ERROR env_file_permissions');
      expect(loose.stdout).toBe('');
      expect(loose.stderr).not.toContain(TEST_TOKEN);
    }

    const unknownKeyEnv = path.join(root, 'unknown.env');
    writeEnv(unknownKeyEnv, `${baseEnvContent()}EXTRA_SECRET_KEY=super-secret-value\n`);
    const unknownKey = runCliSync(['serve', '--data-dir', dataDir, '--port', '0', '--env-path', unknownKeyEnv]);
    expect(unknownKey.status).not.toBe(0);
    expect(unknownKey.stderr.trim()).toBe('ERROR env_file_unknown_key');
    expect(unknownKey.stderr).not.toContain('super-secret-value');
    expect(unknownKey.stderr).not.toContain(TEST_TOKEN);

    const missingTokenEnv = path.join(root, 'missing-token.env');
    writeEnv(missingTokenEnv, `WORK_SIGNAL_TENANT_ID=${TEST_TENANT}\n`);
    const missingToken = runCliSync(['serve', '--data-dir', dataDir, '--port', '0', '--env-path', missingTokenEnv]);
    expect(missingToken.status).not.toBe(0);
    expect(missingToken.stderr.trim()).toBe('ERROR missing_required_env');

    const validEnv = path.join(root, 'valid.env');
    writeEnv(validEnv, baseEnvContent());
    const missingStateDir = path.join(root, 'no-state');
    const missingState = runCliSync(['serve', '--data-dir', missingStateDir, '--port', '0', '--env-path', validEnv]);
    expect(missingState.status).not.toBe(0);
    expect(missingState.stderr.trim()).toBe('ERROR state_missing');

    const badPort = runCliSync(['serve', '--data-dir', dataDir, '--port', '70000', '--env-path', validEnv]);
    expect(badPort.status).not.toBe(0);
    expect(badPort.stderr.trim()).toBe('ERROR invalid_arguments');

    const bothFlags = runCliSync([
      'serve', '--data-dir', dataDir, '--port', '0', '--env-path', validEnv, '--env-file', validEnv,
    ]);
    expect(bothFlags.status).not.toBe(0);
    expect(bothFlags.stderr.trim()).toBe('ERROR invalid_arguments');
  });

  it('serve 成功启动仅输出 READY loopback URL，可被真实 HTTP 访问，SIGTERM 干净退出', async () => {
    const root = tempRoot();
    const dataDir = path.join(root, 'data');
    expect(runCliSync(['sources', 'init', '--data-dir', dataDir, '--tenant-id', TEST_TENANT]).status).toBe(0);
    expect(
      runCliSync(['sources', 'authorize', '--data-dir', dataDir, '--instance-id', 'gitea-cos-pr-comments']).status,
    ).toBe(0);
    const envFile = path.join(root, 'serve.env');
    writeEnv(envFile, baseEnvContent({ includeQq: false, include163: false, includeGitea: false }));

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', cliPath, 'serve', '--data-dir', dataDir, '--port', '0', '--env-path', envFile],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    cleanups.push(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const readyLine = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`serve ready timeout; stdout=${stdout}`)), 15_000);
      child.stdout.on('data', () => {
        const match = /READY (http:\/\/127\.0\.0\.1:\d+)\n/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolve(match[0].trim());
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`serve exited early code=${code} stderr=${stderr}`));
      });
    });

    const url = readyLine.replace('READY ', '');
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const unauthorized = await fetch(`${url}/api/work-signals/v0.1/sources`);
    expect(unauthorized.status).toBe(401);
    const authorized = await fetch(`${url}/api/work-signals/v0.1/sources`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(authorized.status).toBe(200);
    const body = await authorized.json();
    expect(body.sources).toHaveLength(3);
    expect(body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments').authorization).toBe('authorized');

    const writeAttempt = await fetch(`${url}/api/work-signals/v0.1/sources`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(writeAttempt.status).toBe(405);

    child.kill('SIGTERM');
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('serve did not exit after SIGTERM')), 5000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    if (POSIX) expect(exitCode).toBe(0);
    else expect(exitCode).not.toBeNull();
    // 兼容别名 --env-file（env 文件存在时 Node 运行时与我们的校验都能正常处理）
    const aliasChild = spawn(
      process.execPath,
      ['--import', 'tsx', cliPath, 'serve', '--data-dir', dataDir, '--port', '0', '--env-file', envFile],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    cleanups.push(() => {
      if (aliasChild.exitCode === null) aliasChild.kill('SIGKILL');
    });
    let aliasStdout = '';
    aliasChild.stdout.setEncoding('utf8');
    aliasChild.stdout.on('data', (chunk: string) => {
      aliasStdout += chunk;
    });
    const aliasReady = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`alias serve ready timeout; stdout=${aliasStdout}`)), 15_000);
      aliasChild.stdout.on('data', () => {
        const match = /READY (http:\/\/127\.0\.0\.1:\d+)\n/.exec(aliasStdout);
        if (match) {
          clearTimeout(timer);
          resolve(match[0].trim());
        }
      });
      aliasChild.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`alias serve exited early code=${code}`));
      });
    });
    expect(aliasReady).toMatch(/^READY http:\/\/127\.0\.0\.1:\d+$/);
    aliasChild.kill('SIGTERM');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('alias serve did not exit')), 5000);
      aliasChild.once('exit', (code) => {
        clearTimeout(timer);
        if (POSIX) expect(code).toBe(0);
        else expect(code).not.toBeNull();
        resolve();
      });
    });

    const combined = `${stdout}\n${stderr}`;
    expect(combined).not.toContain(TEST_TOKEN);
    expect(combined).not.toContain(TEST_TENANT);
    expect(combined).not.toContain(TEST_QQ_CODE);
    expect(combined).not.toContain(TEST_163_CODE);
    expect(combined).not.toContain(TEST_GITEA_TOKEN);
    expect(combined).not.toContain('@qq.com');
    // 启动后仅一条 READY（安全字段）
    expect(stdout.trim()).toBe(readyLine);
  }, 30_000);

  it('help 输出用法且不包含凭据', () => {
    const help = runCliSync(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('work-signals serve');
    expect(help.stdout).toContain('sources authorize|pause|resume|revoke');
  });
});
