import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { systemClock } from '../services/clock';
import { CredentialsError, StateError, WorkSignalError, safeCode } from './errors';
import { decodeCursor, encodeCursor, compareCursorKey, CursorInvalidError } from './cursor';
import type { CursorKey } from './cursor';
import { fetchEmailEvents } from './email-connector';
import type { EmailConnectorOptions } from './email-connector';
import { fetchGiteaPrComments } from './gitea-connector';
import type { GiteaConnectorOptions } from './gitea-connector';
import { readSourcesState } from './state';
import type { WorkSignalEnv } from './env';
import type {
  AuthorizationState,
  ConnectorResult,
  DegradedCode,
  EventDraft,
  RuntimeSourceStatus,
  SafeErrorCode,
  SourceInstanceId,
  SourceStatus,
  SourceView,
  StoredSource,
} from './types';
import { CANONICAL_SOURCES, canonicalSource } from './types';

/**
 * 独立 loopback 只读 HTTP 服务（仅 127.0.0.1）。
 *
 * 路由（仅 GET，无写 API、无 CORS 通配）：
 * - GET /api/work-signals/v0.1/sources
 * - GET /api/work-signals/v0.1/events?instanceId=&cursor=&limit=
 *
 * 认证：Authorization: Bearer <WORK_SIGNAL_INGRESS_TOKEN>（常量时间摘要比较），
 * 固定 scope worksignals:read；X-Synova-Org-Id 如带必须等于配置 tenant。
 * 响应/错误只含固定安全码与安全字段，不含凭据/地址/原文/原始错误/栈/URL。
 */

const API_PREFIX = '/api/work-signals/v0.1';
const ALLOWED_EVENT_PARAMS = ['instanceId', 'cursor', 'limit'] as const;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;

export type SafeLogEntry = {
  event: string;
  route: string;
  status: number;
  instanceId?: string;
  outcome?: string;
  count?: number;
  hasMore?: boolean;
  degraded?: boolean;
};

export interface WorkSignalServiceOptions {
  dataDir: string;
  env: WorkSignalEnv;
  now?: () => Date;
  logger?: (entry: SafeLogEntry) => void;
  emailOptions?: Partial<Record<'qq-email' | 'netease-163-email', EmailConnectorOptions>>;
  giteaOptions?: GiteaConnectorOptions;
  fetchImpl?: typeof fetch;
}

interface ServiceRuntime {
  statuses: Map<SourceInstanceId, RuntimeSourceStatus>;
  inflight: Map<SourceInstanceId, Promise<ConnectorResult>>;
}

function defaultLogger(entry: SafeLogEntry): void {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

function safeStringEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8').toString(),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(res: http.ServerResponse, status: number, code: SafeErrorCode, extraHeaders: Record<string, string> = {}): void {
  sendJson(res, status, { ok: false, error: code }, extraHeaders);
}

function parseQuery(url: URL, allowed: readonly string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.includes(key) || Object.prototype.hasOwnProperty.call(params, key)) return null;
    params[key] = value;
  }
  return params;
}

function keyOf(draft: EventDraft): CursorKey {
  return { occurredAt: draft.occurredAt, eventId: draft.eventId };
}

function sortAndDedupe(drafts: EventDraft[]): EventDraft[] {
  const seen = new Set<string>();
  const unique: EventDraft[] = [];
  for (const draft of drafts) {
    if (seen.has(draft.eventId)) continue;
    seen.add(draft.eventId);
    unique.push(draft);
  }
  unique.sort((a, b) => compareCursorKey(keyOf(a), keyOf(b)));
  return unique;
}

function defaultRuntimeStatus(): RuntimeSourceStatus {
  return { lastAttemptAt: null, lastSuccessAt: null, lastOutcome: null, consecutiveFailures: 0 };
}

function credentialsAvailable(env: WorkSignalEnv, instanceId: SourceInstanceId): boolean {
  if (instanceId === 'qq-email') return env.qq !== undefined;
  if (instanceId === 'netease-163-email') return env.netease !== undefined;
  return env.gitea.token !== undefined;
}

function deriveSourceStatus(
  source: StoredSource,
  runtime: RuntimeSourceStatus,
  hasCredentials: boolean,
): SourceStatus {
  const authorization: AuthorizationState = source.authorization;
  if (authorization === 'revoked') return 'revoked';
  if (authorization === 'unauthorized') return 'unauthorized';
  if (!source.enabled) return 'paused';
  if (!hasCredentials) return 'not_configured';
  if (runtime.consecutiveFailures >= 2) return 'backoff';
  if (runtime.consecutiveFailures >= 1 || runtime.lastOutcome === 'degraded') return 'degraded';
  return 'ready';
}

function toSourceView(
  source: StoredSource,
  runtime: RuntimeSourceStatus,
  hasCredentials: boolean,
): SourceView {
  return {
    instanceId: source.instanceId,
    sourceType: source.sourceType,
    label: source.label,
    enabled: source.enabled,
    authorized: source.authorization === 'authorized',
    authorization: source.authorization,
    status: deriveSourceStatus(source, runtime, hasCredentials),
    lastAttemptAt: runtime.lastAttemptAt,
    lastSuccessAt: runtime.lastSuccessAt,
    lastOutcome: runtime.lastOutcome,
    consecutiveFailures: runtime.consecutiveFailures,
  };
}

function runtimeFor(runtime: ServiceRuntime, instanceId: SourceInstanceId): RuntimeSourceStatus {
  let entry = runtime.statuses.get(instanceId);
  if (!entry) {
    entry = defaultRuntimeStatus();
    runtime.statuses.set(instanceId, entry);
  }
  return entry;
}

async function invokeConnector(
  options: WorkSignalServiceOptions,
  source: StoredSource,
  instanceId: SourceInstanceId,
): Promise<ConnectorResult> {
  if (instanceId === 'qq-email' || instanceId === 'netease-163-email') {
    const credentials = instanceId === 'qq-email' ? options.env.qq : options.env.netease;
    if (!credentials) throw new CredentialsError();
    const provider = instanceId === 'qq-email' ? 'qq' : ('163' as const);
    return fetchEmailEvents(
      { instanceId, provider },
      credentials,
      options.emailOptions?.[instanceId] ?? {},
    );
  }
  if (instanceId === 'gitea-cos-pr-comments') {
    if (!options.env.gitea.token) throw new CredentialsError();
    return fetchGiteaPrComments(
      {
        baseUrl: options.env.gitea.baseUrl,
        repo: options.env.gitea.repo,
        token: options.env.gitea.token,
        instanceId,
      },
      options.giteaOptions ?? {},
      options.fetchImpl ?? fetch,
    );
  }
  // canonicalSource 校验应已拦截；防御性失败关闭
  throw new StateError('instance_not_found');
}

async function handleSources(
  res: http.ServerResponse,
  options: WorkSignalServiceOptions,
  runtime: ServiceRuntime,
  log: (entry: SafeLogEntry) => void,
): Promise<void> {
  let state;
  try {
    state = readSourcesState(options.dataDir);
  } catch {
    sendError(res, 503, 'state_unavailable');
    log({ event: 'work_signals.sources', route: 'sources', status: 503, outcome: 'state_unavailable' });
    return;
  }
  const byId = new Map(state.sources.map((s) => [s.instanceId, s]));
  const sources: SourceView[] = [];
  for (const def of CANONICAL_SOURCES) {
    const stored = byId.get(def.instanceId);
    if (!stored) {
      sendError(res, 503, 'state_unavailable');
      return;
    }
    sources.push(
      toSourceView(
        stored,
        runtimeFor(runtime, def.instanceId),
        credentialsAvailable(options.env, def.instanceId),
      ),
    );
  }
  sendJson(res, 200, { ok: true, sources });
  log({ event: 'work_signals.sources', route: 'sources', status: 200, count: sources.length });
}

async function handleEvents(
  res: http.ServerResponse,
  url: URL,
  options: WorkSignalServiceOptions,
  runtime: ServiceRuntime,
  log: (entry: SafeLogEntry) => void,
): Promise<void> {
  const now = options.now ?? (() => new Date(systemClock.now()));
  const params = parseQuery(url, ALLOWED_EVENT_PARAMS);
  if (params === null) {
    sendError(res, 400, 'invalid_query');
    return;
  }
  const instanceIdRaw = params.instanceId;
  if (instanceIdRaw === undefined || instanceIdRaw.length === 0) {
    sendError(res, 400, 'invalid_query');
    return;
  }
  const def = canonicalSource(instanceIdRaw);
  if (!def) {
    sendError(res, 404, 'instance_not_found');
    return;
  }
  const instanceId = def.instanceId;

  let limit = DEFAULT_LIMIT;
  if (params.limit !== undefined) {
    if (!/^[1-9]\d*$/.test(params.limit)) {
      sendError(res, 400, 'invalid_limit');
      return;
    }
    const parsedLimit = Number(params.limit);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_LIMIT) {
      sendError(res, 400, 'invalid_limit');
      return;
    }
    limit = parsedLimit;
  }

  let cursorKey: CursorKey | null = null;
  if (params.cursor !== undefined) {
    try {
      const decoded = decodeCursor(params.cursor, instanceId);
      cursorKey = decoded.key;
    } catch (error) {
      if (error instanceof CursorInvalidError) {
        sendError(res, 400, 'cursor_invalid');
        return;
      }
      sendError(res, 400, 'cursor_invalid');
      return;
    }
  }

  let state;
  try {
    state = readSourcesState(options.dataDir);
  } catch {
    sendError(res, 503, 'state_unavailable');
    log({ event: 'work_signals.events', route: 'events', status: 503, instanceId, outcome: 'state_unavailable' });
    return;
  }
  const source = state.sources.find((s) => s.instanceId === instanceId);
  if (!source) {
    sendError(res, 503, 'state_unavailable');
    return;
  }
  if (source.authorization === 'revoked') {
    sendError(res, 403, 'source_revoked');
    log({ event: 'work_signals.events', route: 'events', status: 403, instanceId, outcome: 'source_revoked' });
    return;
  }
  if (source.authorization !== 'authorized') {
    sendError(res, 403, 'source_unauthorized');
    log({ event: 'work_signals.events', route: 'events', status: 403, instanceId, outcome: 'source_unauthorized' });
    return;
  }
  if (!source.enabled) {
    sendError(res, 409, 'source_paused');
    log({ event: 'work_signals.events', route: 'events', status: 409, instanceId, outcome: 'source_paused' });
    return;
  }

  const statusEntry = runtimeFor(runtime, instanceId);
  if (!credentialsAvailable(options.env, instanceId)) {
    const timestamp = now().toISOString();
    statusEntry.lastAttemptAt = timestamp;
    statusEntry.lastOutcome = 'credentials_unavailable';
    sendError(res, 503, 'credentials_unavailable');
    log({
      event: 'work_signals.events',
      route: 'events',
      status: 503,
      instanceId,
      outcome: 'credentials_unavailable',
    });
    return;
  }

  let pending = runtime.inflight.get(instanceId);
  if (!pending) {
    pending = invokeConnector(options, source, instanceId).then(
      (result) => {
        const finishedAt = now().toISOString();
        const entry = runtimeFor(runtime, instanceId);
        entry.lastAttemptAt = finishedAt;
        entry.lastSuccessAt = finishedAt;
        entry.lastOutcome = result.degraded ? 'degraded' : 'success';
        if (result.degraded) entry.consecutiveFailures += 1;
        else entry.consecutiveFailures = 0;
        return result;
      },
      (error: unknown) => {
        const finishedAt = now().toISOString();
        const entry = runtimeFor(runtime, instanceId);
        const code = safeCode(error, 'source_unavailable');
        entry.lastAttemptAt = finishedAt;
        entry.lastOutcome =
          code === 'source_rate_limited' || code === 'source_unavailable' || code === 'credentials_unavailable'
            ? code
            : 'source_unavailable';
        entry.consecutiveFailures += 1;
        throw error;
      },
    );
    runtime.inflight.set(instanceId, pending);
    const scheduled = pending;
    const cleanup = () => {
      if (runtime.inflight.get(instanceId) === scheduled) runtime.inflight.delete(instanceId);
    };
    scheduled.then(cleanup, cleanup);
  }

  let result: ConnectorResult;
  try {
    result = await pending;
  } catch (error) {
    const code = safeCode(error, 'source_unavailable');
    const safeOutcome =
      code === 'source_rate_limited' || code === 'source_unavailable' || code === 'credentials_unavailable'
        ? code
        : 'source_unavailable';
    const httpCode: SafeErrorCode =
      safeOutcome === 'credentials_unavailable' ? 'credentials_unavailable' : safeOutcome === 'source_rate_limited' ? 'source_rate_limited' : 'source_unavailable';
    sendError(res, 503, httpCode);
    log({
      event: 'work_signals.events',
      route: 'events',
      status: 503,
      instanceId,
      outcome: safeOutcome,
    });
    return;
  }

  const observedAt = now().toISOString();
  const sorted = sortAndDedupe(result.events);
  const cursorWindowExceeded =
    cursorKey !== null && sorted.length > 0 && compareCursorKey(cursorKey, keyOf(sorted[0])) < 0;
  const filtered = cursorKey === null ? sorted : sorted.filter((draft) => compareCursorKey(keyOf(draft), cursorKey) > 0);
  const page = filtered.slice(0, limit);
  const hasMore = filtered.length > limit;
  const nextCursor =
    page.length > 0
      ? encodeCursor(instanceId, keyOf(page[page.length - 1]))
      : params.cursor !== undefined
        ? params.cursor
        : null;

  const degraded = cursorWindowExceeded || result.degraded;
  let degradedCode: DegradedCode | undefined;
  if (cursorWindowExceeded) degradedCode = 'cursor_window_exceeded';
  else if (result.degraded) degradedCode = result.degradedCode ?? 'partial_content_unavailable';

  const events = page.map((draft) => ({ ...draft, observedAt }));
  const body: Record<string, unknown> = {
    ok: true,
    events,
    nextCursor,
    hasMore,
    observedAt,
    degraded,
  };
  if (degraded && degradedCode !== undefined) body.degradedCode = degradedCode;
  sendJson(res, 200, body);
  log({
    event: 'work_signals.events',
    route: 'events',
    status: 200,
    instanceId,
    outcome: result.degraded ? 'degraded' : 'success',
    count: events.length,
    hasMore,
    degraded,
  });
}

export function createWorkSignalHandler(
  options: WorkSignalServiceOptions,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const runtime: ServiceRuntime = { statuses: new Map(), inflight: new Map() };
  const log = options.logger ?? defaultLogger;

  return (req, res) => {
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        sendError(res, 400, 'invalid_query');
        return;
      }
      const pathname = url.pathname;
      const isApiPath = pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);

      if (req.method !== 'GET') {
        if (isApiPath) {
          sendError(res, 405, 'method_not_allowed', { Allow: 'GET' });
        } else {
          sendError(res, 404, 'not_found');
        }
        return;
      }

      // 认证：仅 Bearer token，常量时间比较
      const authHeader = req.headers.authorization;
      const tokenMatch = typeof authHeader === 'string' ? /^Bearer ([^\s]+)$/.exec(authHeader) : null;
      if (!tokenMatch || !safeStringEqual(tokenMatch[1], options.env.token)) {
        sendError(res, 401, 'unauthorized', {
          'WWW-Authenticate': 'Bearer realm="synova-work-signals", scope="worksignals:read"',
        });
        return;
      }

      // 租户：如带 X-Synova-Org-Id 必须匹配
      const orgHeader = req.headers['x-synova-org-id'];
      if (orgHeader !== undefined) {
        const orgValue = Array.isArray(orgHeader) ? orgHeader.join(',') : orgHeader;
        if (orgValue !== options.env.tenantId) {
          sendError(res, 403, 'tenant_mismatch');
          return;
        }
      }

      if (pathname === `${API_PREFIX}/sources`) {
        const params = parseQuery(url, []);
        if (params === null) {
          sendError(res, 400, 'invalid_query');
          return;
        }
        await handleSources(res, options, runtime, log);
        return;
      }
      if (pathname === `${API_PREFIX}/events`) {
        await handleEvents(res, url, options, runtime, log);
        return;
      }
      sendError(res, 404, 'not_found');
    })().catch(() => {
      sendError(res, 500, 'internal_error');
    });
  };
}

export interface RunningWorkSignalServer {
  server: http.Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export interface StartServerOptions extends WorkSignalServiceOptions {
  port: number;
}

/** 启动独立 loopback 服务：只绑定 127.0.0.1（不接受 host 覆盖）。 */
export async function startWorkSignalServer(options: StartServerOptions): Promise<RunningWorkSignalServer> {
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new WorkSignalError('invalid_port');
  }
  const handler = createWorkSignalHandler(options);
  const server = http.createServer(handler);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    const onError = () => reject(new WorkSignalError('listen_failed'));
    server.once('error', onError);
    server.listen(options.port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new WorkSignalError('listen_failed');
  }
  const actualPort = address.port;
  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
