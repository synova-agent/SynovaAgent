/**
 * src/security/llm-config-exposure.ts — SF-01 (#605): pre-auth LLM 配置入口 loopback-only gate
 *
 * 背景：D575 首启把 `llmConfigRoutes` 挂在 JWT 之前（用户系统尚未建立时也能配置 LLM）。
 * 该路由族（`GET/POST /api/llm/config`、`POST /api/llm/test`）因此没有认证；本模块只收
 * 「网络入口」这一面：只有本机 loopback 的请求能到达原路由，其余一律 403
 * `LLM_CONFIG_LOOPBACK_ONLY`，不 next、不触达 handler / 上游 fetch。
 *
 * 规则（全部取自 socket / 原始 Host header，不信任客户端自报）：
 *   - `req.socket.remoteAddress` 必须是 loopback（IPv4 127.0.0.0/8、IPv6 ::1、
 *     IPv4-mapped ::ffff:127.0.0.0/104）。不读 `req.ip`（可能受 trust proxy 影响）。
 *   - `Host` header 的 host 必须是本机回环名（`localhost`、127.*、`[::1]` /
 *     `[::ffff:127.*]`，端口可选）。缺失 / 非法 / 非 loopback → 拒绝。
 *   - 出现 `x-forwarded-for`、`forwarded`、`x-real-ip` 等任一转发头 → 拒绝（即使值为
 *     loopback 也不采信；本地反代场景同样 fail-closed）。
 *   - 无法可靠解析 → fail-closed 拒绝。
 *
 * 契约（铁律 47）：
 *   @input  Express Request 的 socket.remoteAddress / headers / rawHeaders（见 LlmConfigRequestFacts）
 *   @output 允许 → next()；拒绝 → 403 `{ok:false, code:"LLM_CONFIG_LOOPBACK_ONLY", message}`
 *   @error  仅此 403；不抛异常、不读 body、不写存储、不打印 Secret 或 key
 *   @degraded 无降级（解析失败即拒绝）
 *   @authority 唯一生产调用方 = src/server.ts 的 createServer（挂在 llmConfigRoutes 之前）
 *   @not-here 不改 LLM handler / baseUrl 校验 / SSRF 白名单 / JWT 顺序 / 其它 SF
 *
 * 范围边界：仅 SF-01 的 pre-auth LLM 配置网络入口；`baseUrl` 仍可由本机客户端指向任意
 * 地址（SSRF 白名单 residual，另票）。不改其它 `/api/*` 路径的认证或可达性。
 */
import { isIP } from 'node:net';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@synova/logger';

const log = createLogger('security/llm-config-exposure');

/** 拒绝响应的稳定机器码（客户端/测试按 code 判定；不解析 message）。 */
export const LLM_CONFIG_LOOPBACK_ONLY = 'LLM_CONFIG_LOOPBACK_ONLY';

/** 拒绝响应的固定文案（不含请求细节 / Secret）。 */
export const LLM_CONFIG_LOOPBACK_MESSAGE = 'LLM 配置仅允许来自本机 loopback 的首次配置请求';

/**
 * 出现即拒绝的代理/转发头（大小写不敏感；值为空串也算「头出现」）。
 * `x-forwarded-*` 前缀整体拒绝（覆盖 proto / host / port / prefix 等）。
 */
export const FORWARDING_HEADER_NAMES = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-prefix',
  'x-forwarded-server',
  'x-original-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
] as const;

const FORWARDING_HEADER_SET: ReadonlySet<string> = new Set(FORWARDING_HEADER_NAMES);

/** 中间件只看最小事实面：便于纯函数测试（不依赖完整 Express Request 实例）。 */
export interface LlmConfigRequestFacts {
  readonly socket?: { readonly remoteAddress?: string | null };
  readonly headers?: Record<string, string | string[] | undefined>;
  readonly rawHeaders?: readonly string[];
}

export type LlmConfigLoopbackDecision =
  | { readonly allow: true }
  | {
      readonly allow: false;
      readonly reason:
        | 'FORWARDING_HEADER_PRESENT'
        | 'HOST_HEADER_AMBIGUOUS'
        | 'REMOTE_NOT_LOOPBACK'
        | 'HOST_NOT_LOOPBACK';
    };

function parseIpv6Groups(address: string): number[] | null {
  let working = address.toLowerCase();
  if (working.includes('%')) return null; // scope id 非 canonical loopback 输入，直接拒绝

  const lastColon = working.lastIndexOf(':');
  if (lastColon < 0) return null;
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    // IPv4-mapped 的尾部（::ffff:127.0.0.1）→ 两个十六进制组
    if (isIP(tail) !== 4) return null;
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];

  let groups: string[];
  if (halves.length === 2) {
    const zeros = 8 - left.length - right.length;
    if (zeros < 1) return null; // `::` 至少压一个组（isIP 已在前置校验，这里只是防御）
    groups = [...left, ...Array.from({ length: zeros }, () => '0'), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;

  const numeric: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    numeric.push(parseInt(group, 16));
  }
  return numeric;
}

/**
 * `req.socket.remoteAddress` 是否 loopback。
 * 接受 IPv4 127.0.0.0/8、IPv6 ::1、IPv4-mapped ::ffff:127.0.0.0/104（含等价十六进制写法）。
 * 空/未知/带端口/带 scope id/其它地址 → false。不基于字符串 includes 宽泛匹配。
 */
export function isLoopbackRemoteAddress(address: string | null | undefined): boolean {
  if (typeof address !== 'string' || address.length === 0 || address.length > 64) return false;
  const family = isIP(address);
  if (family === 4) {
    // isIP 已校验四段；第一段为 127 即 127.0.0.0/8
    return address.split('.')[0] === '127';
  }
  if (family !== 6) return false;

  const groups = parseIpv6Groups(address);
  if (groups === null) return false;

  const isIpv6Loopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isIpv6Loopback) return true;

  // ::ffff:127.x.x.x / 0:0:0:0:0:ffff:7f00:1
  const isIpv4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  return isIpv4Mapped && (groups[6] & 0xff00) === 0x7f00;
}

function isValidPort(port: string): boolean {
  if (!/^\d{1,5}$/.test(port)) return false;
  const value = Number(port);
  return value >= 1 && value <= 65535;
}

/**
 * 原始 `Host` header 是否指向本机回环名（端口可选）。
 * 允许：`localhost` / `localhost:3000`（大小写不敏感）、`127.*`、`[::1]`、`[::ffff:127.*]`。
 * 拒绝：缺失、数组（重复头由中间件另行检测）、带用户信息/路径/空白/逗号、非法端口、
 *       无方括号的 IPv6、`localhost.evil.example`、整数/十六进制 IP 等非常规写法。
 */
export function isLoopbackHostHeader(
  hostHeader: string | readonly string[] | null | undefined,
): boolean {
  if (typeof hostHeader !== 'string') return false;
  if (hostHeader.length === 0 || hostHeader.length > 255) return false;
  if (/[\s\u0000-\u001f\u007f,]/.test(hostHeader)) return false;
  if (/[@/\\?#%]/.test(hostHeader)) return false;

  if (hostHeader.startsWith('[')) {
    const close = hostHeader.indexOf(']');
    if (close < 0) return false;
    const inner = hostHeader.slice(1, close).toLowerCase();
    const rest = hostHeader.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':') || !isValidPort(rest.slice(1))) return false;
    }
    if (isIP(inner) !== 6) return false; // 方括号内只能是 IPv6（拒绝 [127.0.0.1]）
    return isLoopbackRemoteAddress(inner);
  }

  let host = hostHeader;
  const firstColon = host.indexOf(':');
  if (firstColon >= 0) {
    if (host.indexOf(':', firstColon + 1) >= 0) return false; // 未加方括号的 IPv6 → 非法 Host
    if (!isValidPort(host.slice(firstColon + 1))) return false;
    host = host.slice(0, firstColon);
  }
  host = host.toLowerCase();
  if (host === 'localhost') return true;
  if (isIP(host) !== 4) return false;
  return isLoopbackRemoteAddress(host);
}

/** 任一转发/代理头出现（值为空也算）→ true。 */
export function hasForwardingHeader(headers: Record<string, string | string[] | undefined>): boolean {
  for (const key of Object.keys(headers)) {
    const name = key.toLowerCase();
    if (FORWARDING_HEADER_SET.has(name)) return true;
    if (name.startsWith('x-forwarded-')) return true;
  }
  return false;
}

function hasDuplicateHostHeader(rawHeaders: readonly string[] | undefined): boolean {
  if (!rawHeaders) return false;
  let count = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === 'host') count += 1;
  }
  return count > 1;
}

/**
 * 纯判定：fail-closed 的 loopback gate 决策。
 * 顺序：转发头（含随意重复）→ 重复 Host → socket 远端 → Host 值。
 */
export function evaluateLlmConfigLoopback(
  req: LlmConfigRequestFacts,
): LlmConfigLoopbackDecision {
  const headers = req.headers ?? {};
  if (hasForwardingHeader(headers)) {
    return { allow: false, reason: 'FORWARDING_HEADER_PRESENT' };
  }
  if (hasDuplicateHostHeader(req.rawHeaders)) {
    return { allow: false, reason: 'HOST_HEADER_AMBIGUOUS' };
  }
  if (!isLoopbackRemoteAddress(req.socket?.remoteAddress ?? undefined)) {
    return { allow: false, reason: 'REMOTE_NOT_LOOPBACK' };
  }

  const hostValues: Array<string | string[] | undefined> = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'host') hostValues.push(value);
  }
  if (hostValues.length !== 1 || !isLoopbackHostHeader(hostValues[0])) {
    return { allow: false, reason: 'HOST_NOT_LOOPBACK' };
  }
  return { allow: true };
}

/** 便捷布尔版（同 evaluateLlmConfigLoopback().allow）。 */
export function isLoopbackLlmRequest(req: LlmConfigRequestFacts): boolean {
  return evaluateLlmConfigLoopback(req).allow;
}

/**
 * Express 中间件工厂：允许 → next()；拒绝 → 403 `LLM_CONFIG_LOOPBACK_ONLY`。
 * 必须由 server.ts 以 `app.use('/api/llm', ...)` 挂在原 `llmConfigRoutes` 之前；不要全局挂载。
 */
export function createLlmConfigLoopbackGate(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const decision = evaluateLlmConfigLoopback(req);
    if (decision.allow) {
      next();
      return;
    }
    log.warn(
      { code: LLM_CONFIG_LOOPBACK_ONLY, reason: decision.reason },
      '拒绝非本机 loopback 的 LLM 配置请求（未触达 handler）',
    );
    res.status(403).json({
      ok: false,
      code: LLM_CONFIG_LOOPBACK_ONLY,
      message: LLM_CONFIG_LOOPBACK_MESSAGE,
    });
  };
}
