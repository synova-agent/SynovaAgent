import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EnvFileError } from '../../src/work-signals/errors';
import {
  DEFAULT_GITEA_BASE_URL,
  ENV_FILE_MAX_BYTES,
  loadEnvFile,
  normalizeLoopbackBaseUrl,
  parseEnvContent,
} from '../../src/work-signals/env';
import {
  TEST_163_CODE,
  TEST_163_USER,
  TEST_GITEA_REPO,
  TEST_GITEA_TOKEN,
  TEST_QQ_CODE,
  TEST_QQ_USER,
  TEST_TENANT,
  TEST_TOKEN,
  baseEnvContent,
} from './helpers/fixtures';

const tempDirs: string[] = [];
const POSIX = process.platform !== 'win32';

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synova-env-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeEnv(dir: string, content: string, name = 'ingress.env', mode = 0o600): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return file;
}

function expectEnvError(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.unreachable('expected EnvFileError');
  } catch (error) {
    expect(error).toBeInstanceOf(EnvFileError);
    expect((error as EnvFileError).code).toBe(code);
    expect((error as Error).message).toBe(code);
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('env 文件安全 (A4)', () => {
  it('加载合法外部 0600 env 文件；仅解析白名单键', () => {
    const dir = tempDir();
    const file = writeEnv(dir, baseEnvContent());
    const env = loadEnvFile(file);
    expect(env.token).toBe(TEST_TOKEN);
    expect(env.tenantId).toBe(TEST_TENANT);
    expect(env.qq).toEqual({ user: TEST_QQ_USER, authCode: TEST_QQ_CODE });
    expect(env.netease).toEqual({ user: TEST_163_USER, authCode: TEST_163_CODE });
    expect(env.gitea).toEqual({ baseUrl: 'http://127.0.0.1:3000', repo: TEST_GITEA_REPO, token: TEST_GITEA_TOKEN });
  });

  it('缺来源凭据不阻止加载；Gitea base/repo 使用安全默认值', () => {
    const dir = tempDir();
    const file = writeEnv(
      dir,
      `WORK_SIGNAL_INGRESS_TOKEN=${TEST_TOKEN}\nWORK_SIGNAL_TENANT_ID=${TEST_TENANT}\n`,
    );
    const env = loadEnvFile(file);
    expect(env.qq).toBeUndefined();
    expect(env.netease).toBeUndefined();
    expect(env.gitea).toEqual({ baseUrl: DEFAULT_GITEA_BASE_URL, repo: TEST_GITEA_REPO });
    expect(env.gitea.token).toBeUndefined();
  });

  it('允许空行与 # 注释，拒绝 CR/LF 注入与非法行', () => {
    const parsed = parseEnvContent(`# comment\n\nWORK_SIGNAL_INGRESS_TOKEN=abc\nWORK_SIGNAL_TENANT_ID=t1\n`);
    expect(parsed.WORK_SIGNAL_INGRESS_TOKEN).toBe('abc');
    expectEnvError(() => parseEnvContent(' export WORK_SIGNAL_INGRESS_TOKEN=x\n'), 'env_file_invalid_line');
    expectEnvError(() => parseEnvContent('WORK_SIGNAL_INGRESS_TOKEN\n'), 'env_file_invalid_line');
    expectEnvError(() => parseEnvContent('work_signal_ingress_token=x\n'), 'env_file_invalid_line');
    expectEnvError(() => parseEnvContent('WORK_SIGNAL_INGRESS_TOKEN=a\u0000b\n'), 'env_file_invalid_line');
  });

  it('未知键/重复键/注入值 fail closed 且错误不含值', () => {
    expectEnvError(() => parseEnvContent('UNKNOWN_KEY=value\n'), 'env_file_unknown_key');
    expectEnvError(
      () => parseEnvContent('WORK_SIGNAL_INGRESS_TOKEN=a\nWORK_SIGNAL_INGRESS_TOKEN=b\n'),
      'env_file_duplicate_key',
    );
    const injections = [
      'WORK_SIGNAL_INGRESS_TOKEN=$(touch /tmp/pwned)',
      'WORK_SIGNAL_INGRESS_TOKEN=`id`',
      'WORK_SIGNAL_INGRESS_TOKEN=a;id',
      'WORK_SIGNAL_INGRESS_TOKEN=a b',
      'WORK_SIGNAL_INGRESS_TOKEN="a"',
      'WORK_SIGNAL_QQ_IMAP_AUTH_CODE=a$b',
      'WORK_SIGNAL_163_IMAP_AUTH_CODE=a|b',
    ];
    for (const line of injections) {
      expectEnvError(() => parseEnvContent(`${line}\n`), 'env_file_invalid_value');
    }
    // 值不进入错误信息
    try {
      parseEnvContent('WORK_SIGNAL_INGRESS_TOKEN=super-secret-value-xyz;bad\n');
    } catch (error) {
      expect((error as Error).message).not.toContain('super-secret-value-xyz');
    }
  });

  it('缺少 ingress token 或 tenant fail closed', () => {
    const dir = tempDir();
    const file = writeEnv(dir, `WORK_SIGNAL_INGRESS_TOKEN=${TEST_TOKEN}\n`);
    expectEnvError(() => loadEnvFile(file), 'missing_required_env');
  });

  it('文件缺失/目录/非 0600/符号链接/仓内/超 64KB fail closed', () => {
    const dir = tempDir();
    expectEnvError(() => loadEnvFile(path.join(dir, 'missing.env')), 'env_file_missing');
    expectEnvError(() => loadEnvFile(dir), 'env_file_not_regular');

    if (POSIX) {
      const loose = writeEnv(dir, baseEnvContent(), 'loose.env', 0o644);
      expectEnvError(() => loadEnvFile(loose), 'env_file_permissions');

      const tight = writeEnv(dir, baseEnvContent(), 'tight.env', 0o600);
      const link = path.join(dir, 'link.env');
      fs.symlinkSync(tight, link);
      expectEnvError(() => loadEnvFile(link), 'env_file_symlink');
    }

    const insideRepo = writeEnv(dir, baseEnvContent(), 'inside.env', 0o600);
    expectEnvError(() => loadEnvFile(insideRepo, { repoRoot: dir }), 'env_file_inside_repo');

    const big = path.join(dir, 'big.env');
    fs.writeFileSync(big, `${baseEnvContent()}${'#'.repeat(ENV_FILE_MAX_BYTES)}\n`, { mode: 0o600 });
    fs.chmodSync(big, 0o600);
    expectEnvError(() => loadEnvFile(big), 'env_file_too_large');
  });

  it('Gitea base URL 仅允许 loopback；repo 仅 synova-agent/COS', () => {
    const dir = tempDir();
    const badUrls = [
      'http://example.com:3000',
      'https://github.com/synova-agent/COS',
      'http://127.0.0.1.evil.com:3000',
      'http://user:pass@127.0.0.1:3000',
      'http://127.0.0.1:3000/api/v1',
      'ftp://127.0.0.1:3000',
      'http://127.0.0.1:3000/?x=1',
      'http://127.0.0.1:3000/#hash',
    ];
    for (const url of badUrls) {
      const file = writeEnv(dir, baseEnvContent({ giteaBaseUrl: url }), 'bad-url.env');
      expectEnvError(() => loadEnvFile(file), 'env_file_invalid_value');
    }
    expect(normalizeLoopbackBaseUrl('http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000');
    expect(normalizeLoopbackBaseUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(normalizeLoopbackBaseUrl('http://[::1]:3000')).toBe('http://[::1]:3000');

    for (const repo of ['other/repo', 'synova-agent/OtherRepo', 'synova-agent/COS/extra', 'COS']) {
      const content = `${baseEnvContent()}\n`.replace(`WORK_SIGNAL_GITEA_REPO=${TEST_GITEA_REPO}`, `WORK_SIGNAL_GITEA_REPO=${repo}`);
      const file = writeEnv(dir, content, 'bad-repo.env');
      expectEnvError(() => loadEnvFile(file), 'env_file_invalid_value');
    }
  });

  it('错误信息不包含凭据/路径值', () => {
    const dir = tempDir();
    const file = writeEnv(dir, `WORK_SIGNAL_INGRESS_TOKEN=${TEST_TOKEN}\n`, 'missing-tenant.env');
    try {
      loadEnvFile(file);
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toBe('missing_required_env');
      expect(message).not.toContain(TEST_TOKEN);
      expect(message).not.toContain(dir);
    }
  });
});
