/**
 * src/security/network-exposure.ts — SF-03：CORS 精确 allowlist + 默认 loopback 监听面
 *
 * 背景：`src/server.ts` 与 `src/mvp-server.ts` 曾用 `app.use(cors())`（任意 Origin 都会拿到
 * `Access-Control-Allow-Origin: *`），且 `app.listen(port)` 不传 host（Node 默认绑定全部
 * 网络接口）。SF-03 把这两个面同时收紧：
 *
 *   - 监听：默认 127.0.0.1；唯一显式 override 是 `SYNOVA_HOST`（docker-compose 容器内用）。
 *   - CORS：仅对 allowlist 里的精确 Origin 回显 `Access-Control-Allow-Origin`；未列 Origin
 *           （含 `null`）在业务 handler 之前 403 `CORS_ORIGIN_NOT_ALLOWED`；无 Origin 的请求
 *           （CLI / 同进程 fetch / 健康探针）照旧放行。
 *
 * 契约（铁律 47）：
 *   @input  resolveBindHost(env = process.env) / parseAllowedCorsOrigins({ port, env })
 *   @output 监听 host 字符串；精确 origin allowlist（string[]）
 *   @error  配置非法 → 抛 NetworkExposureConfigError（code = SYNOVA_HOST_INVALID /
 *           CORS_PORT_INVALID / CORS_ORIGINS_INVALID；phase=startup；retryable=false）
 *           ⇒ 启动失败（fail-closed），不忽略、不回退 wildcard
 *   @degraded 无降级
 *   @authority 唯一生产调用方 = src/server.ts 与 src/mvp-server.ts 的 createServer/main
 *           （本票 DEV DOC V5 §3；Gitea Issue #599）
 *   @not-here 不改认证 / 不改其它 SF-01/02/04/05/06/07/08 安全门 / 不部署 / 不读 DB
 *
 * 边界：本模块只收口 SF-03。SF-01/02/04/05/06/07/08 仍 OPEN，不由本模块改变。
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@synova/logger';

const log = createLogger('network-exposure');

/** 默认只监听 loopback —— `SYNOVA_HOST` 是唯一显式 override。 */
export const DEFAULT_BIND_HOST = '127.0.0.1';

/** Preflight 允许的方法：保守枚举，绝不使用 `*`。 */
export const ALLOWED_CORS_METHODS = 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS';

/** Preflight 允许的请求头：只列当前前端实际需要，绝不反射任意请求头。 */
export const ALLOWED_CORS_HEADERS = 'Content-Type,Authorization,Idempotency-Key';

export type NetworkExposureErrorCode =
  | 'SYNOVA_HOST_INVALID'
  | 'CORS_PORT_INVALID'
  | 'CORS_ORIGINS_INVALID';

/** 启动期配置错误：带机器可读 code / phase / retryable（铁律 32）。 */
export class NetworkExposureConfigError extends Error {
  readonly code: NetworkExposureErrorCode;
  readonly phase = 'startup';
  readonly retryable = false;

  constructor(code: NetworkExposureErrorCode, detail: string) {
    super(`[code=${code} phase=startup retryable=false] ${detail}`);
    this.name = 'NetworkExposureConfigError';
    this.code = code;
  }
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HOSTNAME_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function isValidHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  return host.split('.').every((label) => HOSTNAME_LABEL.test(label));
}

/**
 * 解析监听 host：`SYNOVA_HOST` 未设/空白 → 默认 127.0.0.1；显式值 trim 后必须是
 * IPv4/IPv6（`net.isIP`）或合法主机名（如 `localhost`）。端口、URL、通配符、控制字符、
 * 内部空白一律拒绝（抛 SYNOVA_HOST_INVALID）。
 *
 * 注意：这是「默认收紧」，不是完整的安全边界 —— 显式 `SYNOVA_HOST=0.0.0.0` 被允许
 * （docker-compose 容器内需要）；调用方应对非 loopback 结果打 warning。
 */
export function resolveBindHost(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env['SYNOVA_HOST'];
  if (raw === undefined) return DEFAULT_BIND_HOST;
  if (CONTROL_CHARS.test(raw)) {
    throw new NetworkExposureConfigError(
      'SYNOVA_HOST_INVALID',
      'SYNOVA_HOST 含控制字符（含换行/制表符）— 拒绝',
    );
  }
  const host = raw.trim();
  if (host === '') return DEFAULT_BIND_HOST;
  if (host.length > 253) {
    throw new NetworkExposureConfigError('SYNOVA_HOST_INVALID', 'SYNOVA_HOST 过长（>253）— 拒绝');
  }
  if (isIP(host) !== 0) return host;
  if (!isValidHostname(host)) {
    throw new NetworkExposureConfigError(
      'SYNOVA_HOST_INVALID',
      'SYNOVA_HOST 不是合法 host（不接受端口/URL/通配符/空白/非法字符）— 拒绝',
    );
  }
  return host;
}

/** 给启动日志用：判断解析出的 host 是否 loopback。 */
export function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost' || normalized === '::1') return true;
  if (isIP(normalized) === 4) return normalized.split('.')[0] === '127';
  if (isIP(normalized) === 6) return normalized === '::ffff:127.0.0.1' || normalized === '::ffff:7f00:1';
  return false;
}

function invalidOrigin(detail: string): NetworkExposureConfigError {
  return new NetworkExposureConfigError('CORS_ORIGINS_INVALID', detail);
}

/**
 * 校验并规范化一个精确 CORS origin。
 *
 * 只接受 `http(s)://host[:port]` 且**输入必须严格等于 `new URL(input).origin`**：
 * 带路径/尾斜杠/查询/片段/用户名密码、`null`、`file:`、`data:`、通配符（`*` 或子域通配）
 * 与非法端口一律抛 CORS_ORIGINS_INVALID。
 * 不做任何「容错式规范化」——写成非 canonical 形式的 origin 会让 allowlist 静默放宽。
 */
export function normalizeCorsOrigin(value: string): string {
  const candidate = value.trim();
  if (candidate.length === 0) throw invalidOrigin('origin 为空 — 拒绝');
  if (candidate === 'null') throw invalidOrigin('`null` origin 不允许 — 拒绝');
  if (candidate.includes('*')) throw invalidOrigin('通配符 origin 不允许 — 拒绝');

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw invalidOrigin('不是合法 URL — 拒绝');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalidOrigin('只允许 http/https origin — 拒绝');
  }
  if (url.username !== '' || url.password !== '') {
    throw invalidOrigin('origin 不得携带用户名/密码 — 拒绝');
  }
  if (url.hostname.length === 0 || url.hostname.includes('*')) {
    throw invalidOrigin('hostname 非法或含通配符 — 拒绝');
  }
  if (url.search !== '' || url.hash !== '') {
    throw invalidOrigin('origin 不得带查询串或片段 — 拒绝');
  }
  if (candidate !== url.origin) {
    throw invalidOrigin(
      '不是精确 origin（必须严格等于 new URL(input).origin：无路径/尾斜杠/凭据，小写 canonical）— 拒绝',
    );
  }
  return url.origin;
}

export interface ParseAllowedCorsOriginsOptions {
  /** 本进程监听端口（1–65535）。省略时读 env.PORT（缺省 3000）。 */
  port?: number;
  env?: NodeJS.ProcessEnv;
}

function portFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env['PORT'];
  if (raw === undefined || raw.trim() === '') return 3000;
  return Number(raw);
}

/**
 * 生成 CORS allowlist：固定追加本机同端口两个默认 origin
 * （`http://127.0.0.1:<port>` / `http://localhost:<port>`），再解析 `SYNOVA_CORS_ORIGINS`
 * 的逗号分隔精确 origin（trim、去空项、去重）。
 *
 * 任何一项非法都抛 CORS_ORIGINS_INVALID（fail-closed，不静默跳过）。端口不在
 * 1–65535 的整数范围时抛 CORS_PORT_INVALID。
 */
export function parseAllowedCorsOrigins(options: ParseAllowedCorsOriginsOptions = {}): string[] {
  const env = options.env ?? process.env;
  const port = options.port ?? portFromEnv(env);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new NetworkExposureConfigError(
      'CORS_PORT_INVALID',
      `端口必须是 1–65535 的整数（收到 ${String(port)}）— 拒绝`,
    );
  }

  const origins = new Set<string>([
    new URL(`http://127.0.0.1:${port}`).origin,
    new URL(`http://localhost:${port}`).origin,
  ]);

  const raw = env['SYNOVA_CORS_ORIGINS'] ?? '';
  const parts = raw.split(',');
  for (let index = 0; index < parts.length; index++) {
    const item = parts[index].trim();
    if (item === '') continue;
    try {
      origins.add(normalizeCorsOrigin(item));
    } catch (err: unknown) {
      if (err instanceof NetworkExposureConfigError) {
        throw invalidOrigin(
          `SYNOVA_CORS_ORIGINS 第 ${index + 1} 项非法：${err.message}`,
        );
      }
      throw err;
    }
  }
  return [...origins];
}

export interface CorsPolicyMiddlewareOptions {
  /** 精确 origin allowlist（应来自 parseAllowedCorsOrigins）。 */
  allowedOrigins: readonly string[];
}

function originDigest(origin: string): string {
  return createHash('sha256').update(origin, 'utf8').digest('hex').slice(0, 16);
}

function rejectOrigin(origin: string, res: Response): void {
  log.warn(
    { code: 'CORS_ORIGIN_NOT_ALLOWED', originHash: originDigest(origin) },
    '拒绝未在 CORS allowlist 中的 Origin（业务 handler 未执行）',
  );
  res.status(403).json({
    ok: false,
    code: 'CORS_ORIGIN_NOT_ALLOWED',
    message: 'Origin 不在允许列表中',
  });
}

/**
 * 生成 CORS allowlist 中间件（必须挂在业务路由之前）。
 *
 * - 无 `Origin` 头 → next()（CLI / 同进程 fetch / 健康探针不受影响）。
 * - Origin 命中 allowlist → 精确回显 `Access-Control-Allow-Origin: <origin>` + `Vary: Origin`；
 *   若是 OPTIONS 预检 → 204（允许方法/头为保守枚举，不含 `*`）。
 * - Origin 未命中（含字面量 `null`）→ 403 `CORS_ORIGIN_NOT_ALLOWED`，不调用后续 handler，
 *   响应不带 ACAO、不反射 Origin；日志只写 origin 的 sha256 前缀。
 *
 * 不设置 `Access-Control-Allow-Credentials`（不扩大既有语义）。
 */
export function createCorsPolicyMiddleware(options: CorsPolicyMiddlewareOptions): RequestHandler {
  for (const origin of options.allowedOrigins) {
    if (origin === '*' || origin === 'null' || origin.includes('*')) {
      throw invalidOrigin('allowlist 不得包含通配符或 `null` — 拒绝');
    }
  }
  const allowed = new Set(options.allowedOrigins);

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (origin === undefined) {
      next();
      return;
    }
    if (typeof origin !== 'string' || !allowed.has(origin)) {
      rejectOrigin(typeof origin === 'string' ? origin : 'invalid-origin-header', res);
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.vary('Origin');

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_CORS_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_CORS_HEADERS);
      res.status(204).end();
      return;
    }
    next();
  };
}
