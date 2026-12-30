import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StateError } from './errors';
import {
  CANONICAL_SOURCES,
  SOURCES_SCHEMA,
  canonicalSource,
  isSourceInstanceId,
} from './types';
import type { AuthorizationState, SourceInstanceId, SourcesState, StoredSource } from './types';

/**
 * Admin 状态文件：<dataDir>/sources.json（0600，dataDir 0700，原子写）。
 * 只保存非秘密配置/授权；不含凭据/地址/内容。损坏/未知字段 fail closed，不改写。
 */

export const SOURCES_FILE = 'sources.json';
const SOURCES_FILE_MAX_BYTES = 64 * 1024;
const TENANT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.length === expected.length && expected.every((k) => Object.prototype.hasOwnProperty.call(record, k));
}

function isAuthorization(value: unknown): value is AuthorizationState {
  return value === 'unauthorized' || value === 'authorized' || value === 'revoked';
}

function isIso(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_RE.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString() === value;
}

function validateConfig(instanceId: SourceInstanceId, value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (instanceId === 'gitea-cos-pr-comments') {
    return hasExactKeys(value, ['repo']) && value.repo === 'synova-agent/COS';
  }
  return hasExactKeys(value, ['folder']) && value.folder === 'INBOX';
}

function validateStoredSource(value: unknown): StoredSource | null {
  if (!isRecord(value)) return null;
  if (
    !hasExactKeys(value, [
      'instanceId',
      'sourceType',
      'label',
      'tenantId',
      'enabled',
      'authorization',
      'config',
      'createdAt',
      'updatedAt',
    ])
  ) {
    return null;
  }
  if (typeof value.instanceId !== 'string' || !isSourceInstanceId(value.instanceId)) return null;
  const def = canonicalSource(value.instanceId);
  if (!def) return null;
  if (value.sourceType !== def.sourceType || value.label !== def.label) return null;
  if (!(value.tenantId === null || (typeof value.tenantId === 'string' && TENANT_RE.test(value.tenantId)))) {
    return null;
  }
  if (typeof value.enabled !== 'boolean') return null;
  if (!isAuthorization(value.authorization)) return null;
  if (!validateConfig(value.instanceId, value.config)) return null;
  if (!isIso(value.createdAt) || !isIso(value.updatedAt)) return null;
  return {
    instanceId: value.instanceId,
    sourceType: def.sourceType,
    label: def.label,
    tenantId: value.tenantId,
    enabled: value.enabled,
    authorization: value.authorization,
    config: def.sourceType === 'email' ? { folder: 'INBOX' } : { repo: 'synova-agent/COS' },
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

/** 严格 schema 校验；任何未知字段/非法值返回 false。 */
export function isValidSourcesState(value: unknown): value is SourcesState {
  if (!isRecord(value)) return false;
  if (!hasExactKeys(value, ['schema', 'tenantId', 'updatedAt', 'sources'])) return false;
  if (value.schema !== SOURCES_SCHEMA) return false;
  if (!(value.tenantId === null || (typeof value.tenantId === 'string' && TENANT_RE.test(value.tenantId)))) {
    return false;
  }
  if (!isIso(value.updatedAt)) return false;
  if (!Array.isArray(value.sources) || value.sources.length !== CANONICAL_SOURCES.length) return false;
  const seen = new Set<string>();
  for (const raw of value.sources) {
    const source = validateStoredSource(raw);
    if (!source) return false;
    if (seen.has(source.instanceId)) return false;
    seen.add(source.instanceId);
  }
  return seen.size === CANONICAL_SOURCES.length;
}

export function dataDirPath(dataDir: string): string {
  if (typeof dataDir !== 'string' || dataDir.length === 0 || dataDir.includes('\u0000')) {
    throw new StateError('data_dir_invalid');
  }
  return path.resolve(dataDir);
}

export function sourcesFilePath(dataDir: string): string {
  return path.join(dataDirPath(dataDir), SOURCES_FILE);
}

function assertDataDirSafe(dataDir: string): fs.Stats {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dataDir);
  } catch (error) {
    throw new StateError(errorCode(error) === 'ENOENT' ? 'state_missing' : 'data_dir_invalid');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new StateError('data_dir_invalid');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new StateError('data_dir_invalid');
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700) throw new StateError('data_dir_invalid');
  return stat;
}

/** 创建/收紧 dataDir 到 0700；已存在的符号链接/非目录 fail closed。 */
export function ensureDataDir(dataDir: string): string {
  const resolved = dataDirPath(dataDir);
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw new StateError('data_dir_invalid');
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new StateError('data_dir_invalid');
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new StateError('data_dir_invalid');
    fs.chmodSync(resolved, 0o700);
    return resolved;
  }
  try {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    fs.chmodSync(resolved, 0o700);
  } catch {
    throw new StateError('data_dir_invalid');
  }
  return resolved;
}

function errorCode(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === 'string') return error.code;
  return undefined;
}

/** 读取并严格校验 state；缺失/损坏/权限错/符号链接 fail closed。 */
export function readSourcesState(dataDir: string): SourcesState {
  const dir = dataDirPath(dataDir);
  assertDataDirSafe(dir);
  const file = path.join(dir, SOURCES_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    throw new StateError(errorCode(error) === 'ENOENT' ? 'state_missing' : 'state_invalid');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new StateError('state_invalid');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new StateError('state_invalid');
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) throw new StateError('state_invalid');
  if (stat.size > SOURCES_FILE_MAX_BYTES) throw new StateError('state_invalid');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new StateError('state_invalid');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StateError('state_invalid');
  }
  if (!isValidSourcesState(parsed)) throw new StateError('state_invalid');
  return parsed;
}

export function stateFileExists(dataDir: string): boolean {
  const dir = dataDirPath(dataDir);
  try {
    fs.lstatSync(path.join(dir, SOURCES_FILE));
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw new StateError('state_invalid');
  }
}

/** 原子写（tmp 0600 + fsync + rename + dir fsync）；写前校验 state，拒绝覆盖符号链接。 */
export function writeSourcesState(dataDir: string, state: SourcesState): void {
  if (!isValidSourcesState(state)) throw new StateError('state_invalid');
  const dir = ensureDataDir(dataDir);
  const file = path.join(dir, SOURCES_FILE);
  try {
    const existing = fs.lstatSync(file);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new StateError('state_invalid');
  } catch (error) {
    if (error instanceof StateError) throw error;
    if (errorCode(error) !== 'ENOENT') throw new StateError('state_invalid');
  }

  const tmpName = `.${SOURCES_FILE}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, file);
    if (process.platform !== 'win32') {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    }
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 关闭失败按写入失败处理
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // tmp 可能尚未创建/已 rename
    }
    if (error instanceof StateError) throw error;
    throw new StateError('state_write_failed');
  }
}

export function buildInitialState(tenantId: string | null, nowIso: string): SourcesState {
  if (!isIso(nowIso)) throw new StateError('state_invalid');
  if (!(tenantId === null || TENANT_RE.test(tenantId))) throw new StateError('state_invalid');
  return {
    schema: SOURCES_SCHEMA,
    tenantId,
    updatedAt: nowIso,
    sources: CANONICAL_SOURCES.map((def) => ({
      instanceId: def.instanceId,
      sourceType: def.sourceType,
      label: def.label,
      tenantId,
      enabled: true,
      authorization: 'unauthorized',
      config: def.sourceType === 'email' ? { folder: 'INBOX' } : { repo: 'synova-agent/COS' },
      createdAt: nowIso,
      updatedAt: nowIso,
    })),
  };
}

export type AdminAction = 'authorize' | 'pause' | 'resume' | 'revoke';

function mutatedAuthorization(action: AdminAction, current: AuthorizationState): AuthorizationState {
  if (action === 'authorize') return 'authorized';
  if (action === 'revoke') return 'revoked';
  return current;
}

/** 幂等 init：文件不存在才创建；已存在必须合法且不覆盖。 */
export function initSourcesState(
  dataDir: string,
  tenantId: string | null,
  nowIso: string,
): { created: boolean; state: SourcesState } {
  const dir = ensureDataDir(dataDir);
  if (stateFileExists(dir)) {
    const existing = readSourcesState(dir);
    return { created: false, state: existing };
  }
  const state = buildInitialState(tenantId, nowIso);
  writeSourcesState(dir, state);
  return { created: true, state };
}

/** 修改单条来源的授权/启停状态；未知 instance → instance_not_found。 */
export function mutateSourceState(
  dataDir: string,
  instanceId: string,
  action: AdminAction,
  nowIso: string,
): SourcesState {
  if (!isIso(nowIso)) throw new StateError('state_invalid');
  const state = readSourcesState(dataDir);
  const targetIndex = state.sources.findIndex((s) => s.instanceId === instanceId);
  if (targetIndex < 0 || !isSourceInstanceId(instanceId)) throw new StateError('instance_not_found');
  const current = state.sources[targetIndex];
  const updated: StoredSource = {
    ...current,
    authorization: mutatedAuthorization(action, current.authorization),
    enabled: action === 'pause' ? false : action === 'resume' ? true : current.enabled,
    updatedAt: nowIso,
  };
  const sources = state.sources.slice();
  sources[targetIndex] = updated;
  const next: SourcesState = { ...state, updatedAt: nowIso, sources };
  if (!isValidSourcesState(next)) throw new StateError('state_invalid');
  writeSourcesState(dataDir, next);
  return next;
}

/** 安全状态视图（admin list/输出用；无凭据/内容）。 */
export function safeSourceSummary(source: StoredSource) {
  return {
    instanceId: source.instanceId,
    sourceType: source.sourceType,
    label: source.label,
    tenantId: source.tenantId,
    enabled: source.enabled,
    authorized: source.authorization === 'authorized',
    authorization: source.authorization,
    config: source.config,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };
}
