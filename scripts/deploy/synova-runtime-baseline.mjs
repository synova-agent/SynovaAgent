#!/usr/bin/env node
/**
 * scripts/deploy/synova-runtime-baseline.mjs — Synova 隔离可运行基线 smoke/证据脚本。
 *
 * 做什么：
 *   1. （默认）清理 dist 并执行 `npm run build`，再以生产入口 `node dist/backend.mjs`
 *      与源入口 `node --import tsx src/index.ts` 分别启动隔离后端；
 *   2. 非 dev、loopback、独立临时 0700 data dir、动态空闲端口，临时随机
 *      JWT_SECRET / CREDENTIAL_MASTER_KEY，不继承 DEV_MODE / SYNOVA_ALLOW_DEV_ADMIN /
 *      LLM 供应商 key；
 *   3. 验证 /health、/api/status、/api/healthz、受保护端点无/错 Bearer 401、
 *      合成管理员注册/登录/受权成员读回、同 data dir 重启重登录/读回、
 *      SQLite 一致性备份（better-sqlite3 backup API）+ integrity_check + 恢复新目录读回；
 *   4. 统计生产 bundle 动态 sentinel 加载失败与适配器不可读，输出脱敏 JSON 证据与日志。
 *
 * 契约（铁律 47）:
 *   @input   无（环境变量不受信任地继承；显式白名单构造子进程 env）；可选 `--skip-build`。
 *   @output  out/synova-runtime-baseline-1a/runtime-baseline.json 与脱敏日志（可用 --output-dir 覆盖）。
 *   @exit    0=全部基线断言通过；1=基线断言失败（真红）；2=环境/构建/检查自身失败。
 *   @degraded 生产 bundle sentinel 动态加载失败、适配器目录不可读等在证据/文档中显式计数披露，
 *             不把 /health 200 冒充完整客户可用。
 *   @边界    仅本机 loopback 与临时合成数据；不调用 LLM、不访问外网/真实客户/真实 Synova live DB、
 *             不部署、不打印/落盘任何 secret/JWT/密码。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const SELF_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SELF_PATH), '..', '..');
const DEFAULT_OUTPUT_DIR = join(REPO_ROOT, 'out', 'synova-runtime-baseline-1a');
const LOOPBACK = '127.0.0.1';
const CHILD_ENV_ALLOWLIST = ['PATH', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'SystemRoot', 'ComSpec'];
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,}/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}\b/g;

class SetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SetupError';
  }
}

class BaselineAssertionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BaselineAssertionError';
  }
}

/** 简单断言：失败抛 BaselineAssertionError（错误消息只含检查项描述，不含秘密值）。 */
export function expectBaseline(condition, message) {
  if (!condition) throw new BaselineAssertionError(message);
}

/** 脱敏文本：替换给定秘密/私有值、临时路径，并兜底清洗 JWT/Bearer/sk- 形态。 */
export function redactSensitiveText(text, options = {}) {
  const { secrets = [], paths = [] } = options;
  let out = String(text ?? '');
  for (const pathValue of paths) {
    if (typeof pathValue === 'string' && pathValue.length >= 4) {
      out = out.split(pathValue).join('<temp-dir>');
    }
  }
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(JWT_PATTERN, '[REDACTED_JWT]')
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(SK_KEY_PATTERN, '[REDACTED_KEY]');
  return out;
}

/** 扫描最终输出是否仍残留秘密/凭据形态（返回命中的类别，不回显值）。 */
export function findSensitiveLeak(text, secrets = []) {
  const hits = [];
  const value = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6 && value.includes(secret)) {
      hits.push('secret-value');
      break;
    }
  }
  if (new RegExp(JWT_PATTERN.source).test(value)) hits.push('jwt');
  if (new RegExp(BEARER_PATTERN.source).test(value)) hits.push('bearer-token');
  if (new RegExp(SK_KEY_PATTERN.source).test(value)) hits.push('sk-key');
  return [...new Set(hits)];
}

/**
 * 构造子进程 env：白名单继承最小变量，显式覆盖非 dev / loopback / 临时密钥；
 * 不继承 DEV_MODE、SYNOVA_ALLOW_DEV_ADMIN、任何 LLM 供应商 key 或外层 JWT/主密钥。
 */
export function buildBaselineChildEnv(parentEnv, params) {
  const { port, dataDir, jwtSecret, masterKey, homeDir } = params;
  const env = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = parentEnv[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.NODE_ENV = 'production';
  env.NO_COLOR = '1';
  // 阻止启动期 MCP bridge 的 `npx -y` 访问 npm registry：离线缓存模式 + 隔离空 cache，
  // 未缓存包立即 ENOTCACHED 失败（不发起网络请求），避免基线产生外网调用或遗留 npx 子进程。
  env.npm_config_offline = 'true';
  env.npm_config_cache = join(homeDir, '.npm-cache');
  env.npm_config_update_notifier = 'false';
  env.npm_config_fund = 'false';
  env.npm_config_audit = 'false';
  env.HTTP_PROXY = 'http://127.0.0.1:9';
  env.HTTPS_PROXY = 'http://127.0.0.1:9';
  env.ALL_PROXY = 'http://127.0.0.1:9';
  env.NO_PROXY = '127.0.0.1,localhost';
  env.SYNOVA_DATA_DIR = dataDir;
  env.SYNOVA_DB_PATH = join(dataDir, 'synova.db');
  env.SYNOVA_HOST = LOOPBACK;
  env.PORT = String(port);
  env.JWT_SECRET = jwtSecret;
  env.CREDENTIAL_MASTER_KEY = masterKey;
  return env;
}

/** 解析运行日志：统计 sentinel 动态加载失败（原始条目/唯一模块）、degradedModules、适配器不可读。 */
export function analyzeRuntimeLog(text) {
  const rawLines = String(text ?? '').split(/\r?\n/).filter(line => line.trim().length > 0);
  const entries = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') entries.push(parsed);
    } catch {
      // 非 JSON 日志行忽略（例如 npm/tsx 提示）。
    }
  }
  const dynamicFailures = entries.filter(entry =>
    entry.service === 'sentinel/loader' && typeof entry.msg === 'string' && entry.msg.includes('动态模块加载失败'));
  const uniqueModules = new Map();
  for (const failure of dynamicFailures) {
    const err = String(failure.err ?? '');
    const match = /extensions[\\/]sentinels[\\/]([^\\/]+)/.exec(err) || /src[\\/]l3[\\/]([^\\/'" ]+)/.exec(err);
    const id = match ? match[1] : 'unknown';
    uniqueModules.set(id, (uniqueModules.get(id) ?? 0) + 1);
  }
  const loaderSummaries = entries
    .filter(entry => entry.service === 'sentinel/loader' && entry.msg === '文件驱动哨兵已注册')
    .map(entry => ({
      registered: typeof entry.registered === 'number' ? entry.registered : null,
      skipped: typeof entry.skipped === 'number' ? entry.skipped : null,
      errors: typeof entry.errors === 'number' ? entry.errors : null,
    }));
  const degradedEntries = entries
    .filter(entry => Array.isArray(entry.degradedModules))
    .map(entry => ({
      count: entry.degradedModules.length,
      modules: [...new Set(entry.degradedModules
        .map(item => (item !== null && typeof item === 'object'
          ? `${String(item.phase ?? '?')}:${String(item.module ?? '?')}`
          : 'unknown')))].sort(),
    }));
  const adapterUnreadable = entries
    .filter(entry => entry.service === 'sentinel/builtins'
      && typeof entry.msg === 'string' && entry.msg.includes('adapters/ 目录不可读')).length;
  const sentinelCliExit = entries
    .filter(entry => entry.code === 'SIDECAR_NOT_RUNNING').length;
  return {
    rawLogLines: rawLines.length,
    parsedJsonLines: entries.length,
    sentinelDynamicImportFailures: {
      rawLogEntries: dynamicFailures.length,
      uniqueModuleCount: uniqueModules.size,
      moduleIds: [...uniqueModules.keys()].sort(),
    },
    sentinelLoaderSummaries: loaderSummaries,
    degradedBootstrapModules: degradedEntries,
    adapterDirectoryUnreadableLogEntries: adapterUnreadable,
    sidecarCliErrorLogEntries: sentinelCliExit,
  };
}

function delay(ms) {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

function hashLabel(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, LOOPBACK, () => {
      const address = srv.address();
      const port = address !== null && typeof address === 'object' ? address.port : null;
      srv.close(err => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function runCommand(command, args, options = {}) {
  return new Promise((resolveCommand, rejectCommand) => {
    let output = '';
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd ?? REPO_ROOT,
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      rejectCommand(new SetupError(`cannot spawn ${command}: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    child.stdout.on('data', chunk => { output += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { output += chunk.toString('utf8'); });
    child.once('error', err => {
      rejectCommand(new SetupError(`cannot spawn ${command}: ${err instanceof Error ? err.message : String(err)}`));
    });
    child.once('exit', code => resolveCommand({ code: code ?? -1, output }));
  });
}

function startServerProcess(entryName, port, env) {
  const isProduction = entryName === 'production';
  const args = isProduction ? ['dist/backend.mjs'] : ['--import', 'tsx', 'src/index.ts'];
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const server = {
    entryName,
    port,
    child,
    stdout: '',
    stderr: '',
    exited: false,
    exitInfo: { code: null, signal: null },
    spawnError: null,
  };
  child.stdout.on('data', chunk => { server.stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { server.stderr += chunk.toString('utf8'); });
  child.once('error', err => { server.spawnError = err; });
  server.exitPromise = new Promise(resolveExit => {
    child.once('exit', (code, signal) => {
      server.exited = true;
      server.exitInfo = { code, signal };
      resolveExit(server.exitInfo);
    });
  });
  return server;
}

async function httpRequest(port, path, options = {}) {
  const response = await fetch(`http://${LOOPBACK}:${port}${path}`, {
    method: options.method ?? 'GET',
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json };
}

async function waitForHealth(server, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no attempt';
  while (Date.now() < deadline) {
    if (server.spawnError !== null) {
      throw new BaselineAssertionError(`server spawn failed: ${server.spawnError.message}`);
    }
    if (server.exited) {
      throw new BaselineAssertionError(
        `server exited before health ready (code=${server.exitInfo.code}, signal=${server.exitInfo.signal})`);
    }
    try {
      const health = await httpRequest(server.port, '/health');
      if (health.status === 200 && health.json !== null && health.json.status === 'ok') return health;
      last = `http status=${health.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await delay(250);
  }
  throw new BaselineAssertionError(`health timeout after ${timeoutMs}ms (${last})`);
}

async function stopServer(server, timeoutMs = 10_000) {
  if (server.exited) {
    return { ...server.exitInfo, gracefulTerm: false, alreadyExited: true };
  }
  server.child.kill('SIGTERM');
  const timedOut = await Promise.race([
    server.exitPromise.then(() => false),
    delay(timeoutMs).then(() => true),
  ]);
  if (timedOut) {
    server.child.kill('SIGKILL');
    await Promise.race([server.exitPromise, delay(3_000)]);
  }
  return { ...server.exitInfo, gracefulTerm: !timedOut, alreadyExited: false };
}

function combinedLog(server) {
  return `=== stdout ===\n${server.stdout.trimEnd()}\n=== stderr ===\n${server.stderr.trimEnd()}\n`;
}

function publicHealth(health) {
  const json = health.json ?? {};
  return {
    status: health.status,
    name: typeof json.name === 'string' ? json.name : null,
    version: typeof json.version === 'string' ? json.version : null,
    ok: typeof json.status === 'string' ? json.status : null,
  };
}

function publicStatus(status) {
  const json = status.json ?? {};
  return {
    status: status.status,
    ok: json.ok === true,
    devMode: json.devMode === true,
    llmConfigured: json.llmConfigured === true,
    hasApiKey: json.hasApiKey === true,
    gatewayHostConfigured: typeof json.gatewayHost === 'string' && json.gatewayHost.length > 0,
  };
}

function publicHealthz(healthz) {
  const json = healthz.json ?? {};
  const checks = json.checks !== null && typeof json.checks === 'object' ? json.checks : {};
  const safeChecks = {};
  for (const [name, check] of Object.entries(checks)) {
    if (check !== null && typeof check === 'object') {
      safeChecks[name] = {
        status: typeof check.status === 'string' ? check.status : null,
        detail: typeof check.detail === 'string' ? check.detail : null,
      };
    }
  }
  return {
    status: healthz.status,
    overall: typeof json.status === 'string' ? json.status : null,
    checks: safeChecks,
    degradedChecks: Object.entries(safeChecks).filter(([, check]) => check.status === 'degraded').map(([name]) => name).sort(),
    downChecks: Object.entries(safeChecks).filter(([, check]) => check.status === 'down').map(([name]) => name).sort(),
  };
}

async function backupSqliteDatabase(dbPath, backupPath) {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    await db.backup(backupPath);
  } finally {
    db.close();
  }
}

function integrityCheckSqlite(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    return rows.map(row => String(row.integrity_check ?? '')).join('; ');
  } finally {
    db.close();
  }
}

function dirLabel(label, dir) {
  return { label, pathHash: hashLabel(dir), mode: '0700' };
}

function collectLogList(logs, value) {
  logs.push(value);
}

/**
 * 对一个入口执行完整基线流程：初始启动/认证/组织读回 → 同 data dir 重启 →
 * SQLite 一致性备份 + integrity_check → 备份恢复新目录读回 → 清理。
 * 任何阶段失败都记录到返回结果的 failure 中，并在 finally 清理子进程与临时目录。
 */
async function runEntryFlow(entryName, options) {
  const { outputDir, secrets, logs, buildMode } = options;
  const email = `baseline-${randomUUID().slice(0, 8)}@example.invalid`;
  const password = randomBytes(18).toString('base64url');
  const jwtSecret = randomBytes(48).toString('base64url');
  const masterKey = randomBytes(48).toString('hex');
  secrets.push(password, jwtSecret, masterKey);
  const privateValues = [...secrets, email];
  const tempDirs = [];
  const dirs = {};
  const result = {
    entry: entryName,
    command: entryName === 'production' ? 'node dist/backend.mjs' : 'node --import tsx src/index.ts',
    builtFromCleanBundle: buildMode === 'clean-build',
    checks: {},
    logs: [],
    failure: null,
  };
  let currentServer = null;
  const makeDir = (key, prefix) => {
    const dir = makeTempDir(prefix);
    dirs[key] = dir;
    tempDirs.push(dir);
    return dir;
  };
  const saveLog = async (name, text) => {
    const sanitized = redactSensitiveText(text, { secrets: privateValues, paths: tempDirs });
    const leak = findSensitiveLeak(sanitized, privateValues);
    if (leak.length > 0) {
      throw new BaselineAssertionError(`sensitive pattern detected in ${name}: ${leak.join(',')}`);
    }
    const rel = `${entryName}-${name}.log`;
    writeFileSync(join(outputDir, rel), sanitized, 'utf8');
    collectLogList(logs, rel);
    result.logs.push(rel);
  };
  try {
    const dataDir = makeDir('dataDir', `synova-baseline-${entryName}-data-`);
    const restoreDir = makeDir('restoreDir', `synova-baseline-${entryName}-restore-`);
    const backupDir = makeDir('backupDir', `synova-baseline-${entryName}-backup-`);
    const homeDir = makeDir('homeDir', `synova-baseline-${entryName}-home-`);

    // ── 阶段 1：初始启动 + 非 dev + 认证失败关闭 + 合成组织读回 ──
    const port1 = await getFreePort();
    const env1 = buildBaselineChildEnv(process.env, { port: port1, dataDir, jwtSecret, masterKey, homeDir });
    currentServer = startServerProcess(entryName, port1, env1);
    const health1 = await waitForHealth(currentServer);
    const healthBody1 = publicHealth(health1);
    expectBaseline(healthBody1.status === 200 && healthBody1.ok === 'ok' && healthBody1.name === 'Synova-Agent',
      'initial /health must return 200 with name Synova-Agent');
    await delay(300);
    expectBaseline(!currentServer.exited, 'server must stay alive after /health 200');

    const status1 = publicStatus(await httpRequest(port1, '/api/status'));
    expectBaseline(status1.status === 200 && status1.ok === true, '/api/status must return ok');
    expectBaseline(status1.devMode === false, '/api/status devMode must be false');
    expectBaseline(status1.llmConfigured === false && status1.hasApiKey === false && status1.gatewayHostConfigured === false,
      '/api/status must show no LLM key configured');

    const healthzRaw1 = await httpRequest(port1, '/api/healthz');
    const healthz1 = publicHealthz(healthzRaw1);
    expectBaseline(healthz1.status === 200, '/api/healthz must return HTTP 200 for degraded state');
    expectBaseline(healthz1.overall === 'degraded', '/api/healthz must honestly report degraded overall (no LLM key)');
    expectBaseline(healthz1.checks.llm_connectivity?.status === 'degraded',
      '/api/healthz llm_connectivity must be degraded without LLM key');

    const unauthStatus = await httpRequest(port1, '/api/enterprise/status');
    expectBaseline(unauthStatus.status === 401, '/api/enterprise/status without Bearer must return 401');
    const wrongBearerStatus = await httpRequest(port1, '/api/enterprise/status', {
      headers: { Authorization: 'Bearer invalid-token-for-baseline' },
    });
    expectBaseline(wrongBearerStatus.status === 401, '/api/enterprise/status with wrong Bearer must return 401');

    const register = await httpRequest(port1, '/api/enterprise/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, orgName: 'Synova Runtime Baseline Synthetic Org' }),
    });
    const registerData = register.json?.data ?? {};
    const orgId = typeof registerData.orgId === 'string' ? registerData.orgId : null;
    expectBaseline(register.status === 200 && register.json?.ok === true && orgId !== null,
      'synthetic admin registration must succeed with orgId');

    const login1 = await httpRequest(port1, '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
    });
    const token1 = typeof login1.json?.token === 'string' ? login1.json.token : null;
    if (token1 !== null) secrets.push(token1);
    expectBaseline(login1.status === 200 && token1 !== null && token1.length > 20, 'synthetic admin login must issue token');
    const loginOrg1 = login1.json?.payload?.orgId ?? null;
    expectBaseline(loginOrg1 === orgId, 'login payload orgId must match registered orgId');

    const members1 = await httpRequest(port1, '/api/enterprise/members', {
      headers: { Authorization: `Bearer ${token1}` },
    });
    const membersList1 = Array.isArray(members1.json?.data) ? members1.json.data : [];
    expectBaseline(members1.status === 200 && members1.json?.ok === true, 'authorized members read must succeed');
    expectBaseline(membersList1.some(member => member?.email === email), 'members list must include synthetic admin');
    expectBaseline(membersList1.every(member => member?.email !== undefined), 'members entries must carry safe identity fields');

    const enterpriseStatus1 = await httpRequest(port1, '/api/enterprise/status', {
      headers: { Authorization: `Bearer ${token1}` },
    });
    expectBaseline(enterpriseStatus1.status === 200 && enterpriseStatus1.json?.data?.orgId === orgId,
      'authorized /api/enterprise/status must return matching orgId before restart');

    const stop1 = await stopServer(currentServer);
    const initialLog = combinedLog(currentServer);
    currentServer = null;
    await saveLog('initial', initialLog);
    const initialAnalysis = analyzeRuntimeLog(initialLog);
    expectBaseline(stop1.gracefulTerm === true && stop1.alreadyExited === false,
      'initial server must stop gracefully on SIGTERM within timeout');

    result.checks.initial = {
      health: healthBody1,
      apiStatus: status1,
      healthz: healthz1,
      authFailClosed: {
        noBearerStatus: unauthStatus.status,
        wrongBearerStatus: wrongBearerStatus.status,
      },
      syntheticAdmin: {
        registerStatus: register.status,
        registerOk: register.json?.ok === true,
        orgId,
        emailDomain: 'example.invalid',
        loginStatus: login1.status,
        tokenIssued: token1 !== null,
        loginOrgIdMatches: loginOrg1 === orgId,
        membersStatus: members1.status,
        membersCount: membersList1.length,
        containsSyntheticAdmin: membersList1.some(member => member?.email === email),
        enterpriseStatusBeforeRestart: enterpriseStatus1.status,
        enterpriseStatusOrgIdMatches: enterpriseStatus1.json?.data?.orgId === orgId,
      },
      stop: { exitCode: stop1.code, signal: stop1.signal, gracefulTerm: stop1.gracefulTerm },
      logAnalysis: initialAnalysis,
    };

    // ── 阶段 2：同 data dir 重启，重新登录并受权读回 ──
    const port2 = await getFreePort();
    const env2 = buildBaselineChildEnv(process.env, { port: port2, dataDir, jwtSecret, masterKey, homeDir });
    currentServer = startServerProcess(entryName, port2, env2);
    const health2 = await waitForHealth(currentServer);
    const login2 = await httpRequest(port2, '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
    });
    const token2 = typeof login2.json?.token === 'string' ? login2.json.token : null;
    if (token2 !== null) secrets.push(token2);
    expectBaseline(login2.status === 200 && token2 !== null && token2.length > 20, 'login after restart must succeed');
    const loginOrg2 = login2.json?.payload?.orgId ?? null;
    expectBaseline(loginOrg2 === orgId, 'orgId must be preserved after restart');
    const members2 = await httpRequest(port2, '/api/enterprise/members', {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const membersList2 = Array.isArray(members2.json?.data) ? members2.json.data : [];
    expectBaseline(members2.status === 200 && membersList2.some(member => member?.email === email),
      'members read after restart must retain synthetic admin');
    const enterpriseStatus2 = await httpRequest(port2, '/api/enterprise/status', {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const stop2 = await stopServer(currentServer);
    const restartLog = combinedLog(currentServer);
    currentServer = null;
    await saveLog('restart', restartLog);
    result.checks.restart = {
      healthStatus: health2.status,
      sameDataDir: true,
      loginStatus: login2.status,
      orgIdPreserved: loginOrg2 === orgId,
      membersStatus: members2.status,
      membersCount: membersList2.length,
      membersRetained: membersList2.some(member => member?.email === email),
      enterpriseStatusAfterRestart: enterpriseStatus2.status,
      knownInMemoryMapGapObserved: enterpriseStatus2.status === 404,
      stop: { exitCode: stop2.code, signal: stop2.signal, gracefulTerm: stop2.gracefulTerm },
    };

    // ── 阶段 3：SQLite 一致性备份 + integrity_check ──
    const dbPath = join(dataDir, 'synova.db');
    expectBaseline(existsSync(dbPath), 'SQLite database file must exist after server stopped');
    const backupPath = join(backupDir, 'synova-backup.db');
    await backupSqliteDatabase(dbPath, backupPath);
    expectBaseline(existsSync(backupPath) && statSync(backupPath).size > 0, 'SQLite backup file must be created');
    const integrity = integrityCheckSqlite(backupPath);
    expectBaseline(integrity === 'ok', 'SQLite backup PRAGMA integrity_check must be ok');
    result.checks.backup = {
      method: 'better-sqlite3.backup (SQLite online backup API)',
      integrityCheck: integrity,
      backupSizeBytes: statSync(backupPath).size,
      directLiveFileCopy: false,
    };

    // ── 阶段 4：备份恢复到全新临时 data dir，再次启动/登录/读回 ──
    copyFileSync(backupPath, join(restoreDir, 'synova.db'));
    chmodSync(join(restoreDir, 'synova.db'), 0o600);
    const port3 = await getFreePort();
    const env3 = buildBaselineChildEnv(process.env, { port: port3, dataDir: restoreDir, jwtSecret, masterKey, homeDir });
    currentServer = startServerProcess(entryName, port3, env3);
    const health3 = await waitForHealth(currentServer);
    const login3 = await httpRequest(port3, '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
    });
    const token3 = typeof login3.json?.token === 'string' ? login3.json.token : null;
    if (token3 !== null) secrets.push(token3);
    expectBaseline(login3.status === 200 && token3 !== null && token3.length > 20, 'login from restored backup must succeed');
    const loginOrg3 = login3.json?.payload?.orgId ?? null;
    expectBaseline(loginOrg3 === orgId, 'orgId must be preserved in restored backup');
    const members3 = await httpRequest(port3, '/api/enterprise/members', {
      headers: { Authorization: `Bearer ${token3}` },
    });
    const membersList3 = Array.isArray(members3.json?.data) ? members3.json.data : [];
    expectBaseline(members3.status === 200 && membersList3.some(member => member?.email === email),
      'members read from restored backup must retain synthetic admin');
    const stop3 = await stopServer(currentServer);
    const restoreLog = combinedLog(currentServer);
    currentServer = null;
    await saveLog('restore', restoreLog);
    result.checks.restore = {
      healthStatus: health3.status,
      restoredToNewTempDir: true,
      loginStatus: login3.status,
      orgIdPreserved: loginOrg3 === orgId,
      membersStatus: members3.status,
      membersCount: membersList3.length,
      membersRetained: membersList3.some(member => member?.email === email),
      stop: { exitCode: stop3.code, signal: stop3.signal, gracefulTerm: stop3.gracefulTerm },
    };
    result.checks.tempDirs = Object.fromEntries(Object.entries(dirs).map(([key, dir]) => [key, dirLabel(key, dir)]));
    result.status = 'pass';
  } catch (err) {
    result.status = 'fail';
    result.failure = redactSensitiveText(err instanceof Error ? err.message : String(err), {
      secrets: secrets,
      paths: tempDirs,
    });
    if (currentServer !== null) {
      try { await stopServer(currentServer); } catch { /* 清理失败不掩盖主错误 */ }
      currentServer = null;
    }
  } finally {
    if (currentServer !== null) {
      try { await stopServer(currentServer); } catch { /* 忽略清理错误 */ }
    }
    const cleanup = { tempDirsRemoved: {}, allRemoved: true };
    for (const [key, dir] of Object.entries(dirs)) {
      for (let attempt = 0; attempt < 5 && existsSync(dir); attempt += 1) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch { /* 下一轮重试 */ }
        if (existsSync(dir)) await delay(150);
      }
      const removed = !existsSync(dir);
      cleanup.tempDirsRemoved[key] = removed;
      if (!removed) cleanup.allRemoved = false;
    }
    result.checks.cleanup = cleanup;
  }
  return result;
}

async function runDirectSidecarCliCheck(outputDir, logs) {
  const dshHome = makeTempDir('synova-baseline-sidecar-home-');
  const tempDirs = [dshHome];
  try {
    const run = await runCommand(process.execPath, [
      '--import', 'tsx', 'src/runtime/dsh/sidecar.ts',
      '--action', 'status', '--dsh-home', dshHome,
    ], { cwd: REPO_ROOT });
    const lines = run.output.split(/\r?\n/).filter(line => line.trim().startsWith('{'));
    let last = null;
    if (lines.length > 0) {
      try { last = JSON.parse(lines.at(-1)); } catch { last = null; }
    }
    const sanitized = redactSensitiveText(run.output, { paths: tempDirs });
    const leak = findSensitiveLeak(sanitized, []);
    if (leak.length > 0) throw new BaselineAssertionError(`sensitive pattern detected in sidecar-cli-direct.log`);
    writeFileSync(join(outputDir, 'sidecar-cli-direct.log'), sanitized, 'utf8');
    collectLogList(logs, 'sidecar-cli-direct.log');
    return {
      command: 'node --import tsx src/runtime/dsh/sidecar.ts --action status --dsh-home <temp-dir>',
      exitCode: run.code,
      code: typeof last?.code === 'string' ? last.code : null,
      retryable: typeof last?.retryable === 'boolean' ? last.retryable : null,
      behavesAsBefore: run.code === 1 && last?.code === 'SIDECAR_NOT_RUNNING' && last?.retryable === false,
    };
  } finally {
    for (const dir of tempDirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理错误 */ }
    }
  }
}

function gitInfo() {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return {
    commit: head.status === 0 ? head.stdout.trim() : null,
    branch: branch.status === 0 ? branch.stdout.trim() : null,
    worktreeDirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
  };
}

function parseArgs(argv) {
  const args = { skipBuild: false, outputDir: DEFAULT_OUTPUT_DIR, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--skip-build') args.skipBuild = true;
    else if (arg === '--output-dir') {
      const value = argv[index + 1];
      if (value === undefined) throw new SetupError('--output-dir requires a value');
      args.outputDir = resolve(REPO_ROOT, value);
      index += 1;
    } else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new SetupError(`unknown argument: ${arg}`);
  }
  return args;
}

function printHelp() {
  process.stdout.write([
    'Usage: node scripts/deploy/synova-runtime-baseline.mjs [--skip-build] [--output-dir <dir>]',
    '',
    '  --skip-build        reuse existing dist/backend.mjs instead of cleaning dist and running npm run build',
    '  --output-dir <dir>  evidence output directory (default: out/synova-runtime-baseline-1a)',
    '',
    'Runs an isolated loopback baseline with synthetic data only; never prints secrets.',
    '',
  ].join('\n'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }
  const outputDir = args.outputDir;
  ensureDir(outputDir);
  const secrets = [];
  const logs = [];
  let buildMode = 'reused-existing-bundle';

  if (!args.skipBuild) {
    const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    rmSync(join(REPO_ROOT, 'dist'), { recursive: true, force: true });
    const build = await runCommand(npmCommand, ['run', 'build'], { cwd: REPO_ROOT, env: process.env });
    const sanitizedBuild = redactSensitiveText(build.output, {});
    writeFileSync(join(outputDir, 'build-output.log'), sanitizedBuild, 'utf8');
    collectLogList(logs, 'build-output.log');
    if (build.code !== 0) {
      throw new SetupError(`npm run build failed with exit ${build.code}`);
    }
    buildMode = 'clean-build';
  }
  if (!existsSync(join(REPO_ROOT, 'dist', 'backend.mjs'))) {
    throw new SetupError('dist/backend.mjs missing; run without --skip-build or build first');
  }

  const startedAt = new Date().toISOString();
  const logsAll = logs;
  const sidecarCli = await runDirectSidecarCliCheck(outputDir, logsAll);
  const source = await runEntryFlow('source', { outputDir, secrets, logs: logsAll, buildMode });
  const production = await runEntryFlow('production', { outputDir, secrets, logs: logsAll, buildMode });

  const entries = { source, production };
  const sourceInitial = source.checks?.initial;
  const prodInitial = production.checks?.initial;
  const checks = {
    A1_productionEntryStarts: Boolean(
      production.status === 'pass'
      && prodInitial?.health?.status === 200
      && prodInitial?.health?.ok === 'ok'
      && prodInitial?.stop?.gracefulTerm === true
      && (prodInitial?.logAnalysis?.sidecarCliErrorLogEntries ?? 1) === 0
      && sidecarCli.behavesAsBefore,
    ),
    A2_nonDevStatusAndHonestDegradedHealthz: Boolean(
      source.status === 'pass' && production.status === 'pass'
      && sourceInitial?.apiStatus?.devMode === false && sourceInitial?.apiStatus?.llmConfigured === false
      && prodInitial?.apiStatus?.devMode === false && prodInitial?.apiStatus?.llmConfigured === false
      && sourceInitial?.healthz?.overall === 'degraded' && prodInitial?.healthz?.overall === 'degraded'
      && sourceInitial?.healthz?.checks?.llm_connectivity?.status === 'degraded'
      && prodInitial?.healthz?.checks?.llm_connectivity?.status === 'degraded',
    ),
    A3_authFailClosedAndSyntheticOrgReadback: Boolean(
      source.status === 'pass' && production.status === 'pass'
      && sourceInitial?.authFailClosed?.noBearerStatus === 401
      && sourceInitial?.authFailClosed?.wrongBearerStatus === 401
      && prodInitial?.authFailClosed?.noBearerStatus === 401
      && prodInitial?.authFailClosed?.wrongBearerStatus === 401
      && sourceInitial?.syntheticAdmin?.containsSyntheticAdmin === true
      && prodInitial?.syntheticAdmin?.containsSyntheticAdmin === true
      && sourceInitial?.syntheticAdmin?.loginOrgIdMatches === true
      && prodInitial?.syntheticAdmin?.loginOrgIdMatches === true
      && sourceInitial?.syntheticAdmin?.enterpriseStatusOrgIdMatches === true
      && prodInitial?.syntheticAdmin?.enterpriseStatusOrgIdMatches === true,
    ),
    A4_restartBackupRestore: Boolean(
      source.status === 'pass' && production.status === 'pass'
      && source.checks?.restart?.orgIdPreserved === true && source.checks?.restart?.membersRetained === true
      && production.checks?.restart?.orgIdPreserved === true && production.checks?.restart?.membersRetained === true
      && source.checks?.backup?.integrityCheck === 'ok' && production.checks?.backup?.integrityCheck === 'ok'
      && source.checks?.backup?.directLiveFileCopy === false && production.checks?.backup?.directLiveFileCopy === false
      && source.checks?.restore?.orgIdPreserved === true && source.checks?.restore?.membersRetained === true
      && production.checks?.restore?.orgIdPreserved === true && production.checks?.restore?.membersRetained === true
      && source.checks?.cleanup?.allRemoved === true && production.checks?.cleanup?.allRemoved === true,
    ),
    A5_degradationDisclosure: Boolean(
      typeof prodInitial?.logAnalysis?.sentinelDynamicImportFailures?.uniqueModuleCount === 'number'
      && typeof sourceInitial?.logAnalysis?.sentinelDynamicImportFailures?.uniqueModuleCount === 'number'
      && typeof prodInitial?.logAnalysis?.adapterDirectoryUnreadableLogEntries === 'number'
      && typeof production.checks?.restart?.enterpriseStatusAfterRestart === 'number',
    ),
  };
  const failedAssertions = Object.entries(checks).filter(([, passed]) => !passed).map(([id]) => id);
  const prodFailures = prodInitial?.logAnalysis?.sentinelDynamicImportFailures ?? { uniqueModuleCount: null, rawLogEntries: null };
  const sourceFailures = sourceInitial?.logAnalysis?.sentinelDynamicImportFailures ?? { uniqueModuleCount: null, rawLogEntries: null };
  const degradedModules = prodInitial?.logAnalysis?.degradedBootstrapModules ?? [];
  const knownGaps = [
    `enterprise/invitations/ima/ga-access remain in-memory Maps: authorized GET /api/enterprise/status after restart returned HTTP ${production.checks?.restart?.enterpriseStatusAfterRestart ?? 'unknown'} (UserStore members/orgId persist in SQLite). Not fixed in this slice.`,
    `Production bundle dynamic sentinel loading: ${prodFailures.uniqueModuleCount ?? 'unknown'} unique sentinel modules failed dynamic import (${prodFailures.rawLogEntries ?? 'unknown'} raw log entries; loader summary errors=${prodInitial?.logAnalysis?.sentinelLoaderSummaries?.at(-1)?.errors ?? 'unknown'}); sentinel adapters/ directory unreadable entries=${prodInitial?.logAnalysis?.adapterDirectoryUnreadableLogEntries ?? 'unknown'}; degradedModules=${degradedModules.map(item => item.count).join(',') || '0'}. Source entry unique failures=${sourceFailures.uniqueModuleCount ?? 'unknown'}. Disclosed, not rewritten.`,
    'DSH sidecar is not installed or verified on this machine (no fixed-version install / no ~/.synova/dsh-sidecar lifecycle verification); real DSH session and LLM calls are unverified.',
    'Public unauthenticated /api/auth/register and /api/enterprise/register remain existing risks; they are not a production customer registration path and require a controlled invitation/identity slice.',
    'SF-01–SF-08 are not all closed; real LLM/provider, real customer data, production IAM/SSO/DPA, multi-user invitation registration, task/workflow, deployment and G2–G4 are unverified or out of scope.',
  ];
  const evidence = {
    schema: 'synova.runtime-baseline/1',
    startedAt,
    finishedAt: new Date().toISOString(),
    repository: { name: 'synova-agent/SynovaAgent', ...gitInfo() },
    build: { mode: buildMode, artifact: 'dist/backend.mjs', artifactExists: existsSync(join(REPO_ROOT, 'dist', 'backend.mjs')) },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      loopbackOnly: true,
      host: LOOPBACK,
      devMode: false,
      devAdminOptIn: false,
      llmKeysConfigured: false,
      outboundLlmCalls: false,
      outboundNetworkBlocked: true,
      npmOfflineForMcpNpx: true,
      realCustomerData: false,
      tempDirMode: '0700',
      secretsGeneratedInMemoryOnly: true,
      secretsNeverPrintedOrPersisted: true,
      sqliteBackupMethod: 'better-sqlite3.backup (SQLite online backup API), not cp of live DB',
    },
    directSidecarCli: sidecarCli,
    entries,
    assertions: checks,
    failedAssertions,
    knownGaps,
    boundaries: [
      'Isolated synthetic baseline only: proves production/source entry startup, non-dev auth fail-closed, synthetic user/org readback across restart, and SQLite backup/restore.',
      'Does not prove complete customer readiness, production deployment, DSH/LLM real conversation, multi-user invitation registration, task/workflow, IAM/SSO/DPA, or G2–G4.',
      'No COS/A+ contract, repository, allowlist, deployment config, real DB or real credential was modified.',
    ],
    userVisibleSummary: 'Synova isolated backend starts via both production bundle and source entry; non-dev auth fails closed; synthetic admin login/members/orgId survives restart and backup/restore; remaining production gaps are disclosed explicitly.',
    logs: logsAll,
  };
  const jsonText = redactSensitiveText(JSON.stringify(evidence, null, 2) + '\n', { secrets, paths: [] });
  const leak = findSensitiveLeak(jsonText, secrets);
  if (leak.length > 0) {
    throw new BaselineAssertionError(`sensitive pattern detected in runtime-baseline.json: ${leak.join(',')}`);
  }
  const evidencePath = join(outputDir, 'runtime-baseline.json');
  writeFileSync(evidencePath, jsonText, 'utf8');
  const summary = {
    result: failedAssertions.length === 0 && source.status === 'pass' && production.status === 'pass' ? 'pass' : 'fail',
    assertions: checks,
    failedAssertions,
    sourceStatus: source.status,
    productionStatus: production.status,
    productionSentinelUniqueFailures: prodFailures.uniqueModuleCount,
    sourceSentinelUniqueFailures: sourceFailures.uniqueModuleCount,
    evidence: evidencePath,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.result === 'pass' ? 0 : 1;
}

const invokedAsMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedAsMain) {
  main().then(code => {
    // 所有子进程与临时目录已在 finally 中回收；显式退出避免持久化驱动句柄拖住事件循环。
    process.exit(code);
  }).catch(err => {
    const message = err instanceof SetupError ? `cannot judge: ${err.message}` : `baseline error: ${err instanceof Error ? err.message : String(err)}`;
    process.stderr.write(`${message}\n`);
    process.exit(err instanceof SetupError ? 2 : 1);
  });
}
