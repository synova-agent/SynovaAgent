/**
 * security/llm-base-url-policy — SF-01 (#606) LLM baseUrl origin allowlist
 *
 * 背景：`POST /api/llm/config` 与 `POST /api/llm/test` 接受调用方提交的 baseUrl；
 * #605 的 loopback gate 只把入口限到本机，baseUrl 仍可指向任意 host（SSRF）。
 * 本模块把非空 baseUrl 限定为「该 provider 默认 baseUrl 的 origin」或 operator
 * 显式 `SYNOVA_LLM_ALLOWED_BASE_URLS` allowlist 中的 origin（canonical URL.origin）。
 *
 * @input   provider (10 值枚举), rawBaseUrl (string), env (默认 process.env)
 * @output  ok:true { baseUrl, origin } | ok:false { code: 'LLM_BASE_URL_NOT_ALLOWED', message }
 *          空 rawBaseUrl 保持旧语义：ok:true + origin:null（调用方按原 provider 缺省语义处理）
 * @degraded 无降级：解析失败/非法/不在 allowlist → fail-closed ok:false
 * @authority 唯一生产调用方 = src/routes/llm-config.ts
 * @not-here 不做 DNS 解析/重绑定防护；不约束直接 createProvider()（operator 信任域）；
 *           不改变 provider 运行期/凭据存储
 * @error   LLM_BASE_URL_NOT_ALLOWED（稳定 code；message 不回显用户输入或 key）
 */
import { defaultBaseUrlForProvider, isProviderType } from '../providers';

export const LLM_BASE_URL_NOT_ALLOWED = 'LLM_BASE_URL_NOT_ALLOWED' as const;
export const LLM_BASE_URL_NOT_ALLOWED_MESSAGE =
  'baseUrl 只允许该 provider 的默认 origin 或 SYNOVA_LLM_ALLOWED_BASE_URLS 中显式列出的 origin';

export type LlmBaseUrlValidation =
  | { ok: true; baseUrl: string; origin: string | null }
  | { ok: false; code: typeof LLM_BASE_URL_NOT_ALLOWED; message: string };

/** 只读这一条 env（可注入便于纯函数测试；默认 process.env）。 */
export interface LlmBaseUrlEnv {
  SYNOVA_LLM_ALLOWED_BASE_URLS?: string;
}

/** URL 解析器会静默去掉 tab/换行/首尾空格（WHATWG）→ 必须先拒绝原始串里的空白/控制字符。 */
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;

function rejected(): LlmBaseUrlValidation {
  return { ok: false, code: LLM_BASE_URL_NOT_ALLOWED, message: LLM_BASE_URL_NOT_ALLOWED_MESSAGE };
}

/** 只接受纯 http(s) URL：无 username/password、无 query、无 hash、无空白/控制字符。 */
function parseHttpUrl(raw: string): URL | null {
  if (WHITESPACE_OR_CONTROL.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username.length > 0 || parsed.password.length > 0) return null;
  if (parsed.search.length > 0 || parsed.hash.length > 0) return null;
  return parsed;
}

/**
 * 解析 `SYNOVA_LLM_ALLOWED_BASE_URLS`：逗号分隔；条目 trim 后为空/非法则忽略（绝不会变成通配）；
 * 合法条目归一为 canonical URL.origin（含默认端口、大小写主机名归一）。
 */
export function parseAllowedLlmBaseUrlOrigins(rawEnv: string | undefined): Set<string> {
  const origins = new Set<string>();
  if (typeof rawEnv !== 'string' || rawEnv.length === 0) return origins;
  for (const rawEntry of rawEnv.split(',')) {
    const entry = rawEntry.trim();
    if (entry.length === 0) continue;
    const parsed = parseHttpUrl(entry);
    if (parsed === null) continue;
    origins.add(parsed.origin);
  }
  return origins;
}

/**
 * 校验一份提交的 baseUrl。
 * - 空串 → ok（旧语义：deepseek 用默认；其它 provider 由 /test 报「需要填写 baseUrl」）
 * - 非空 → 必须 http(s)、无 userinfo/query/hash/空白/控制字符，且 origin === provider 默认 origin
 *   或 origin ∈ 显式 env allowlist。
 */
export function validateLlmBaseUrl(
  provider: string,
  rawBaseUrl: string,
  env: LlmBaseUrlEnv = process.env,
): LlmBaseUrlValidation {
  if (rawBaseUrl.length === 0) return { ok: true, baseUrl: rawBaseUrl, origin: null };
  if (!isProviderType(provider)) return rejected();

  const parsed = parseHttpUrl(rawBaseUrl);
  if (parsed === null) return rejected();

  const defaultOrigin = new URL(defaultBaseUrlForProvider(provider)).origin;
  if (parsed.origin === defaultOrigin) {
    return { ok: true, baseUrl: rawBaseUrl, origin: parsed.origin };
  }

  const allowedOrigins = parseAllowedLlmBaseUrlOrigins(env.SYNOVA_LLM_ALLOWED_BASE_URLS);
  if (allowedOrigins.has(parsed.origin)) {
    return { ok: true, baseUrl: rawBaseUrl, origin: parsed.origin };
  }
  return rejected();
}
