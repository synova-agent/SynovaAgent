/**
 * tests/runtime/synova-runtime-baseline.test.ts — 运行基线脚本契约与 bundle 入口回归。
 *
 * 覆盖：
 *   1. 真实 esbuild 单文件 bundle 导入 sidecar 模块时不得误触发 sidecar CLI（生产入口回归对象）；
 *   2. 基线脚本子进程 env 白名单：不继承 DEV_MODE / SYNOVA_ALLOW_DEV_ADMIN / LLM key / 外层密钥；
 *   3. 日志解析识别动态 sentinel 加载失败（原始条目/唯一模块）、degradedModules、适配器不可读；
 *   4. 输出脱敏移除 secret/JWT/Bearer/sk- 与临时路径，泄漏扫描不留凭据形态。
 * 真实 HTTP 启动/重启/备份恢复由 scripts/deploy/synova-runtime-baseline.mjs 执行并落证据。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import {
  analyzeRuntimeLog,
  buildBaselineChildEnv,
  findSensitiveLeak,
  redactSensitiveText,
} from '../../scripts/deploy/synova-runtime-baseline.mjs';

const repoRoot = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runNode(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolveRun => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('exit', code => resolveRun({ code, stdout, stderr }));
  });
}

afterAll(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ }
  }
});

describe('synova runtime baseline: bundle 入口回归', () => {
  it('单文件 bundle 导入 sidecar.ts 后只执行调用方逻辑，不被 sidecar CLI 抢占退出', async () => {
    const dir = makeTempDir('synova-baseline-bundle-');
    const home = makeTempDir('synova-baseline-bundle-home-');
    const sidecarPath = join(repoRoot, 'src', 'runtime', 'dsh', 'sidecar.ts');
    const entryPath = join(dir, 'entry.mjs');
    const bundlePath = join(dir, 'bundle.mjs');
    writeFileSync(entryPath, [
      `import { defaultDshHome } from ${JSON.stringify(sidecarPath)};`,
      "process.stdout.write('BUNDLE_RESULT:' + JSON.stringify({ home: defaultDshHome() }) + '\\n');",
      '',
    ].join('\n'), 'utf8');
    await build({
      entryPoints: [entryPath],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile: bundlePath,
      logLevel: 'silent',
    });
    const run = await runNode([bundlePath], { PATH: process.env.PATH ?? '', HOME: home, NODE_ENV: 'production' });
    expect(run.stderr).not.toContain('SIDECAR_NOT_RUNNING');
    expect(run.code).toBe(0);
    const resultLine = run.stdout.split(/\r?\n/).find(line => line.startsWith('BUNDLE_RESULT:'));
    expect(resultLine).toBeDefined();
    const parsed = JSON.parse((resultLine ?? '').slice('BUNDLE_RESULT:'.length)) as { home: string };
    expect(parsed.home.startsWith(home)).toBe(true);
    expect(parsed.home.endsWith(join('.synova', 'dsh-sidecar', 'home'))).toBe(true);
  });
});

describe('synova runtime baseline: 脚本契约', () => {
  it('子进程 env 不继承 DEV_MODE/DEV_ADMIN/LLM keys/外层密钥，且显式 loopback 与临时密钥', () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      DEV_MODE: 'true',
      SYNOVA_ALLOW_DEV_ADMIN: 'true',
      LLM_API_KEY: 'sk-parent-llm-key-1234567890',
      DEEPSEEK_API_KEY: 'sk-parent-deepseek-1234567890',
      OPENAI_API_KEY: 'sk-parent-openai-1234567890',
      JWT_SECRET: 'parent-jwt-secret-must-not-leak',
      CREDENTIAL_MASTER_KEY: 'parent-master-key-must-not-leak-1234567890',
    };
    const dataDir = '/tmp/synthetic-data-dir';
    const homeDir = '/tmp/synthetic-home-dir';
    const env = buildBaselineChildEnv(parentEnv, {
      port: 45678,
      dataDir,
      jwtSecret: 'child-random-jwt-secret',
      masterKey: 'child-random-master-key-0123456789abcdef',
      homeDir,
    }) as Record<string, string>;
    expect(env.DEV_MODE).toBeUndefined();
    expect(env.SYNOVA_ALLOW_DEV_ADMIN).toBeUndefined();
    expect(env.LLM_API_KEY).toBeUndefined();
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.JWT_SECRET).toBe('child-random-jwt-secret');
    expect(env.CREDENTIAL_MASTER_KEY).toBe('child-random-master-key-0123456789abcdef');
    expect(env.JWT_SECRET).not.toBe(parentEnv.JWT_SECRET);
    expect(env.CREDENTIAL_MASTER_KEY).not.toBe(parentEnv.CREDENTIAL_MASTER_KEY);
    expect(env.NODE_ENV).toBe('production');
    expect(env.SYNOVA_HOST).toBe('127.0.0.1');
    expect(env.PORT).toBe('45678');
    expect(env.SYNOVA_DATA_DIR).toBe(dataDir);
    expect(env.SYNOVA_DB_PATH).toBe(join(dataDir, 'synova.db'));
    expect(env.HOME).toBe(homeDir);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.npm_config_offline).toBe('true');
    expect(env.npm_config_cache).toBe(join(homeDir, '.npm-cache'));
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:9');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:9');
    expect(env.NO_PROXY).toBe('127.0.0.1,localhost');
  });

  it('日志解析统计动态 sentinel 失败（原始条目/唯一模块）、degradedModules 与适配器不可读', () => {
    const lines = [
      JSON.stringify({ service: 'sentinel/loader', msg: '动态模块加载失败', err: "Cannot find module '/repo/extensions/sentinels/alpha/computes/compute-alpha' imported from /repo/extensions/sentinels/alpha/aggregate.ts" }),
      JSON.stringify({ service: 'sentinel/loader', msg: '动态模块加载失败', err: "Cannot find module '/repo/extensions/sentinels/alpha/computes/compute-alpha' imported from /repo/extensions/sentinels/alpha/aggregate.ts" }),
      JSON.stringify({ service: 'sentinel/loader', msg: '动态模块加载失败', err: "Cannot find module '/repo/extensions/sentinels/beta/computes/compute-beta' imported from /repo/extensions/sentinels/beta/aggregate.ts" }),
      JSON.stringify({ service: 'sentinel/loader', msg: '文件驱动哨兵已注册', registered: 5, skipped: 0, errors: 2 }),
      JSON.stringify({ msg: 'Bootstrap 启动完成 — 部分模块降级运行', degradedModules: [{ phase: 2, module: 'sentinel-register', error: 'detail-a' }, { phase: 2, module: 'sentinel-register', error: 'detail-b' }, { phase: 3, module: 'adapters', error: 'detail-c' }] }),
      JSON.stringify({ service: 'sentinel/builtins', level: 50, msg: '[builtins] adapters/ 目录不可读 — 哨兵注册失败' }),
      'non-json line ignored',
    ].join('\n');
    const analysis = analyzeRuntimeLog(lines);
    expect(analysis.parsedJsonLines).toBe(6);
    expect(analysis.sentinelDynamicImportFailures.rawLogEntries).toBe(3);
    expect(analysis.sentinelDynamicImportFailures.uniqueModuleCount).toBe(2);
    expect(analysis.sentinelDynamicImportFailures.moduleIds).toEqual(['alpha', 'beta']);
    expect(analysis.sentinelLoaderSummaries).toEqual([{ registered: 5, skipped: 0, errors: 2 }]);
    expect(analysis.degradedBootstrapModules).toEqual([{ count: 3, modules: ['2:sentinel-register', '3:adapters'] }]);
    expect(analysis.adapterDirectoryUnreadableLogEntries).toBe(1);
  });

  it('脱敏移除 secret/JWT/Bearer/sk- 与临时路径；泄漏扫描不回显值且不误报占位符', () => {
    const secrets = ['supersecretpassword', 'random-master-key-abcdef0123456789'];
    const tempPath = '/tmp/synova-baseline-secret-dir';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.abcdef123456';
    const raw = `password=${secrets[0]} key=${secrets[1]} path=${tempPath}/synova.db jwt=${jwt} Authorization: Bearer abcdefghijklmnopqrstuvwxyz sk-1234567890abcdefghijklmno`;
    expect(findSensitiveLeak(raw, secrets).length).toBeGreaterThan(0);
    const redacted = redactSensitiveText(raw, { secrets, paths: [tempPath] });
    expect(redacted).not.toContain(secrets[0]);
    expect(redacted).not.toContain(secrets[1]);
    expect(redacted).not.toContain(tempPath);
    expect(redacted).not.toContain(jwt);
    expect(redacted).toContain('<temp-dir>/synova.db');
    expect(redacted).toContain('[REDACTED_JWT]');
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redacted).toContain('[REDACTED_KEY]');
    expect(findSensitiveLeak(redacted, secrets)).toEqual([]);
    expect(findSensitiveLeak('Use: Authorization: Bearer <token>', [])).toEqual([]);
  });

  it('脚本文件存在且包含真实入口/一致性备份/三态退出契约标识', () => {
    const scriptPath = join(repoRoot, 'scripts', 'deploy', 'synova-runtime-baseline.mjs');
    const source = readFileSync(scriptPath, 'utf8');
    expect(source).toContain('dist/backend.mjs');
    expect(source).toContain('--import');
    expect(source).toContain('db.backup(backupPath)');
    expect(source).toContain('PRAGMA integrity_check');
    expect(source).toContain('process.exit(err instanceof SetupError ? 2 : 1)');
    expect(source).toContain('process.exit(code)');
  });
});
