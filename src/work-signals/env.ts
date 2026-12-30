import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnvFileError } from './errors';

/**
 * 外部 0600 env 文件加载与严格校验（serve 侧凭据唯一来源）。
 * 约束：repo 外、当前用户所有、非符号链接普通文件、严格 0600、≤64KB、
 * KEY=VALUE allowlist、无 shell 展开/执行；错误只返回固定码，不含值/路径。
 * 不读取 process.env 作为凭据兜底。
 */

export const ENV_FILE_MAX_BYTES = 64 * 1024;
export const GITEA_ALLOWED_REPO = 'synova-agent/COS' as const;
export const DEFAULT_GITEA_BASE_URL = 'http://127.0.0.1:3000';

export const ALLOWED_ENV_KEYS = [
  'WORK_SIGNAL_INGRESS_TOKEN',
  'WORK_SIGNAL_TENANT_ID',
  'WORK_SIGNAL_QQ_IMAP_USER',
  'WORK_SIGNAL_QQ_IMAP_AUTH_CODE',
  'WORK_SIGNAL_163_IMAP_USER',
  'WORK_SIGNAL_163_IMAP_AUTH_CODE',
  'WORK_SIGNAL_GITEA_BASE_URL',
  'WORK_SIGNAL_GITEA_TOKEN',
  'WORK_SIGNAL_GITEA_REPO',
] as const;

export type AllowedEnvKey = (typeof ALLOWED_ENV_KEYS)[number];

export interface WorkSignalEnv {
  token: string;
  tenantId: string;
  qq?: { user: string; authCode: string };
  netease?: { user: string; authCode: string };
  gitea: { baseUrl: string; repo: typeof GITEA_ALLOWED_REPO; token?: string };
}

const VALUE_PATTERNS: Record<AllowedEnvKey, RegExp> = {
  WORK_SIGNAL_INGRESS_TOKEN: /^[A-Za-z0-9._~+/=-]{1,1024}$/,
  WORK_SIGNAL_TENANT_ID: /^[A-Za-z0-9._-]{1,128}$/,
  WORK_SIGNAL_QQ_IMAP_USER: /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/,
  WORK_SIGNAL_QQ_IMAP_AUTH_CODE: /^[A-Za-z0-9_-]{1,256}$/,
  WORK_SIGNAL_163_IMAP_USER: /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/,
  WORK_SIGNAL_163_IMAP_AUTH_CODE: /^[A-Za-z0-9_-]{1,256}$/,
  WORK_SIGNAL_GITEA_BASE_URL: /^[A-Za-z0-9._~:/\[\]-]{1,512}$/,
  WORK_SIGNAL_GITEA_TOKEN: /^[A-Za-z0-9._~+/=-]{1,1024}$/,
  WORK_SIGNAL_GITEA_REPO: /^[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,64}$/,
};

function isAllowedKey(key: string): key is AllowedEnvKey {
  return (ALLOWED_ENV_KEYS as readonly string[]).includes(key);
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

/** base URL 仅允许本机 loopback、http/https、无凭据/路径/查询/片段；返回规范化 origin。 */
export function normalizeLoopbackBaseUrl(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    throw new EnvFileError('env_file_invalid_value');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EnvFileError('env_file_invalid_value');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new EnvFileError('env_file_invalid_value');
  if (url.username !== '' || url.password !== '') throw new EnvFileError('env_file_invalid_value');
  if (!isLoopbackHostname(url.hostname)) throw new EnvFileError('env_file_invalid_value');
  if (url.pathname !== '' && url.pathname !== '/') throw new EnvFileError('env_file_invalid_value');
  if (url.search !== '' || url.hash !== '') throw new EnvFileError('env_file_invalid_value');
  return url.origin;
}

function repoRootDefault(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/work-signals/env.ts → 仓库根
  return path.resolve(here, '..', '..');
}

function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

export interface LoadEnvOptions {
  /** 测试可覆盖仓库根；生产默认按模块位置推导。 */
  repoRoot?: string;
}

/**
 * 解析 env 文本（导出供测试）；返回原始键值映射。任何非法行/未知键/重复键/regex 失败 fail closed。
 */
export function parseEnvContent(content: string): Partial<Record<AllowedEnvKey, string>> {
  if (content.length > ENV_FILE_MAX_BYTES) throw new EnvFileError('env_file_too_large');
  if (content.includes('\u0000')) throw new EnvFileError('env_file_invalid_line');
  const result: Partial<Record<AllowedEnvKey, string>> = {};
  const lines = content.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === '') continue;
    if (line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new EnvFileError('env_file_invalid_line');
    const key = match[1];
    const value = match[2];
    if (!isAllowedKey(key)) throw new EnvFileError('env_file_unknown_key');
    if (Object.prototype.hasOwnProperty.call(result, key)) throw new EnvFileError('env_file_duplicate_key');
    if (!VALUE_PATTERNS[key].test(value)) throw new EnvFileError('env_file_invalid_value');
    result[key] = value;
  }
  return result;
}

/** 加载并校验外部 env 文件；错误只带固定安全码。 */
export function loadEnvFile(envFilePath: string, options: LoadEnvOptions = {}): WorkSignalEnv {
  if (typeof envFilePath !== 'string' || envFilePath.length === 0 || envFilePath.includes('\u0000')) {
    throw new EnvFileError('env_file_missing');
  }
  const resolved = path.resolve(envFilePath);
  const repoRoot = path.resolve(options.repoRoot ?? repoRootDefault());

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    throw new EnvFileError(errorCode(error) === 'ENOENT' ? 'env_file_missing' : 'env_file_unreadable');
  }
  if (stat.isSymbolicLink()) throw new EnvFileError('env_file_symlink');
  if (!stat.isFile()) throw new EnvFileError('env_file_not_regular');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new EnvFileError('env_file_not_owned');
  }
  // Windows 无 POSIX mode 语义（只读/写位），严格 0600 仅在 POSIX 强制；Windows 依赖本机账户/OS ACL。
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) throw new EnvFileError('env_file_permissions');
  if (stat.size > ENV_FILE_MAX_BYTES) throw new EnvFileError('env_file_too_large');

  let realEnvPath: string;
  let realRepoRoot: string;
  try {
    realEnvPath = fs.realpathSync(resolved);
    realRepoRoot = fs.realpathSync(repoRoot);
  } catch {
    throw new EnvFileError('env_file_unreadable');
  }
  if (realEnvPath === realRepoRoot || isPathInside(realRepoRoot, realEnvPath)) {
    throw new EnvFileError('env_file_inside_repo');
  }

  let content: string;
  try {
    content = fs.readFileSync(resolved, 'utf8');
  } catch {
    throw new EnvFileError('env_file_unreadable');
  }
  const parsed = parseEnvContent(content);

  const token = parsed.WORK_SIGNAL_INGRESS_TOKEN;
  const tenantId = parsed.WORK_SIGNAL_TENANT_ID;
  if (!token || !tenantId) throw new EnvFileError('missing_required_env');

  let giteaBaseUrl = DEFAULT_GITEA_BASE_URL;
  if (parsed.WORK_SIGNAL_GITEA_BASE_URL !== undefined) {
    giteaBaseUrl = normalizeLoopbackBaseUrl(parsed.WORK_SIGNAL_GITEA_BASE_URL);
  }
  let giteaRepo: typeof GITEA_ALLOWED_REPO = GITEA_ALLOWED_REPO;
  if (parsed.WORK_SIGNAL_GITEA_REPO !== undefined) {
    if (parsed.WORK_SIGNAL_GITEA_REPO !== GITEA_ALLOWED_REPO) throw new EnvFileError('env_file_invalid_value');
    giteaRepo = GITEA_ALLOWED_REPO;
  }
  const giteaToken = parsed.WORK_SIGNAL_GITEA_TOKEN;
  const qqUser = parsed.WORK_SIGNAL_QQ_IMAP_USER;
  const qqAuth = parsed.WORK_SIGNAL_QQ_IMAP_AUTH_CODE;
  const neteaseUser = parsed.WORK_SIGNAL_163_IMAP_USER;
  const neteaseAuth = parsed.WORK_SIGNAL_163_IMAP_AUTH_CODE;

  const env: WorkSignalEnv = {
    token,
    tenantId,
    gitea: {
      baseUrl: giteaBaseUrl,
      repo: giteaRepo,
      ...(giteaToken !== undefined ? { token: giteaToken } : {}),
    },
  };
  if (qqUser !== undefined && qqAuth !== undefined) env.qq = { user: qqUser, authCode: qqAuth };
  if (neteaseUser !== undefined && neteaseAuth !== undefined) env.netease = { user: neteaseUser, authCode: neteaseAuth };
  return env;
}
