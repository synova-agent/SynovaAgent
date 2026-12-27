/**
 * tests/mcp/ingest-auth.test.ts — SYNOVA-MCP-INGEST-AUTH-1A（#604）
 *
 * 配对对象：src/mcp/tool-definitions.ts 的 ingest_document HTTP 桥 + resolveMcpIngestAuth。
 *
 * 契约（A 表，DEV DOC V5 §7）:
 *   A1 合法 SYNOVA_MCP_JWT → fetch 一次；URL / POST / Content-Type / body 原样；
 *      Authorization: Bearer；响应透传。
 *   A2 未设 / 空白 → 不调用 fetch，结构化 { ok:false, code:'MCP_AUTH_REQUIRED' }，无 token 泄漏。
 *   A3 CR/LF/控制字符/过长/畸形 → 视为无效；不调用 fetch；结构化错误；不泄漏 token。
 *   A4 其它 MCP 工具不被本认证门影响（query_ontology / knowledge_ask 不带 Authorization）。
 *
 * 全部用 vi.stubGlobal 注入 fetch 桩（零真实网络）；每个用例前后保存/恢复 env 与全局 fetch。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  handleToolCall,
  resolveMcpIngestAuth,
  MCP_JWT_MAX_LENGTH,
} from '../../src/mcp/tool-definitions';

/** 测试字面量（非真 Secret）：结构合法的三段 base64url JWT，无签名含义。 */
const TEST_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0LXVzZXIiLCJyb2xlIjoiYWRtaW4iLCJvcmdJZCI6Im9yZy1hIn0.sig-placeholder';

const RESPONSE_TEXT = '{"ok":true,"nodeId":"node-test-1"}';
const ARGS = { orgId: 'org-a', name: 'n', type: 'Document', content: 'x' };

const ORIGINAL_JWT = process.env.SYNOVA_MCP_JWT;
const ORIGINAL_PORT = process.env.PORT;

const fetchMock = vi.fn(
  async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> =>
    new Response(RESPONSE_TEXT, { status: 200 }),
);

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  process.env.PORT = '3210';
  delete process.env.SYNOVA_MCP_JWT;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (ORIGINAL_JWT === undefined) delete process.env.SYNOVA_MCP_JWT;
  else process.env.SYNOVA_MCP_JWT = ORIGINAL_JWT;
  if (ORIGINAL_PORT === undefined) delete process.env.PORT;
  else process.env.PORT = ORIGINAL_PORT;
});

/** 解析 handleToolCall 返回的 JSON 文本（失败用例形状） */
function parseAuthError(text: string): { ok: boolean; code?: string; error?: string } {
  return JSON.parse(text) as { ok: boolean; code?: string; error?: string };
}

// ═══ A1 — 合法 token：Bearer + 原请求不变 + 响应透传 ═══

describe('A1: 合法 SYNOVA_MCP_JWT → Authorization Bearer，URL/method/body 不变', () => {
  it('fetch 恰调用一次；URL/POST/Content-Type/body 原样；Authorization 为 trim 后的 Bearer', async () => {
    process.env.SYNOVA_MCP_JWT = `  ${TEST_JWT}  `;

    const text = await handleToolCall('ingest_document', ARGS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    const [url, init] = [call?.[0], call?.[1]];

    expect(url).toBe('http://localhost:3210/api/ontology/ingest');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_JWT}`,
    });
    expect(init?.body).toBe(JSON.stringify(ARGS));
    expect(text).toBe(RESPONSE_TEXT);
    // token 只进 header，不进 URL/body
    expect(String(url)).not.toContain(TEST_JWT);
    expect(String(init?.body)).not.toContain(TEST_JWT);
  });

  it('resolveMcpIngestAuth 返回 trim 后的 token（成功结果只交给 header 构造）', () => {
    const ok = resolveMcpIngestAuth(`  ${TEST_JWT}  `);
    expect(ok).toEqual({ ok: true, token: TEST_JWT });
  });

  it('服务端 401 响应体原样透传（不伪造成功、不重试）', async () => {
    process.env.SYNOVA_MCP_JWT = TEST_JWT;
    const unauthorized = '{"ok":false,"code":"UNAUTHORIZED","message":"Missing or invalid Authorization header."}';
    fetchMock.mockImplementationOnce(async () => new Response(unauthorized, { status: 401 }));

    const text = await handleToolCall('ingest_document', ARGS);

    expect(text).toBe(unauthorized);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('网络失败语义不变（bridgeFetch 返回 null → 本体 API 不可达，不抛）', async () => {
    process.env.SYNOVA_MCP_JWT = TEST_JWT;
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const text = await handleToolCall('ingest_document', ARGS);

    expect(JSON.parse(text)).toEqual({ error: '本体 API 不可达' });
  });

  it('长度边界：恰等于 MCP_JWT_MAX_LENGTH 的合法三段 token 仍可发送', async () => {
    const atLimit = `a.${'b'.repeat(MCP_JWT_MAX_LENGTH - 4)}.c`;
    expect(atLimit.length).toBe(MCP_JWT_MAX_LENGTH);
    process.env.SYNOVA_MCP_JWT = atLimit;

    await handleToolCall('ingest_document', ARGS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${atLimit}`,
    });
  });
});

// ═══ A2 — 未设置 / 空白：不 fetch，结构化 MCP_AUTH_REQUIRED ═══

describe('A2: SYNOVA_MCP_JWT 未设/空白 → 不调用 fetch，结构化错误', () => {
  it('未设置 → { ok:false, code:"MCP_AUTH_REQUIRED" }，不抛，错误给配置指引', async () => {
    const text = await handleToolCall('ingest_document', ARGS);

    expect(fetchMock).not.toHaveBeenCalled();
    const parsed = parseAuthError(text);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('MCP_AUTH_REQUIRED');
    expect(parsed.error).toContain('SYNOVA_MCP_JWT');
    expect(text).not.toContain('Bearer ');
  });

  it.each(['', '   ', '\t\n  '])('空白 env %j → 不调用 fetch，结构化 MCP_AUTH_REQUIRED', async (blank) => {
    process.env.SYNOVA_MCP_JWT = blank;

    const text = await handleToolCall('ingest_document', ARGS);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(parseAuthError(text).code).toBe('MCP_AUTH_REQUIRED');
    expect(parseAuthError(text).ok).toBe(false);
  });
});

// ═══ A3 — CR/LF/控制字符/过长/畸形：拒绝且不泄漏 token ═══

describe('A3: 非法 SYNOVA_MCP_JWT → 不调用 fetch，结构化错误，不回显 token', () => {
  const invalidTokens: Array<[string, string]> = [
    ['内嵌 CRLF', `${TEST_JWT.slice(0, 24)}\r\n${TEST_JWT.slice(24)}`],
    ['内嵌 LF', `${TEST_JWT.slice(0, 24)}\n${TEST_JWT.slice(24)}`],
    ['内嵌 NUL 控制字符', `${TEST_JWT.slice(0, 24)}\u0000${TEST_JWT.slice(24)}`],
    ['内嵌 ESC 控制字符', `${TEST_JWT.slice(0, 24)}\u001b${TEST_JWT.slice(24)}`],
    ['超长', `${'a'.repeat(MCP_JWT_MAX_LENGTH)}.b.c`],
    ['只有两段', 'aaaa.bbbb'],
    ['四段', `${TEST_JWT}.extra`],
    ['非 base64url 字符', 'aaaa.bbbb.cc$c'],
    ['内部空白', 'aaaa.bb bb.cccc'],
    ['完全不是 JWT', 'not-a-jwt'],
  ];

  it.each(invalidTokens)('%s → 不调用 fetch，MCP_AUTH_REQUIRED，错误不含 token', async (_label, bad) => {
    process.env.SYNOVA_MCP_JWT = bad;

    const text = await handleToolCall('ingest_document', ARGS);

    expect(fetchMock).not.toHaveBeenCalled();
    const parsed = parseAuthError(text);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('MCP_AUTH_REQUIRED');
    expect(typeof parsed.error).toBe('string');
    expect(text).not.toContain(bad);
    expect(text).not.toContain(TEST_JWT);
    expect(text).not.toContain('Bearer ');
  });

  it('长度超限恰在 MCP_JWT_MAX_LENGTH + 2 时拒绝；边界值来自导出常量（单一源）', () => {
    const overLimit = `a.${'b'.repeat(MCP_JWT_MAX_LENGTH - 3)}.c`;
    expect(overLimit.length).toBe(MCP_JWT_MAX_LENGTH + 1);
    const result = resolveMcpIngestAuth(overLimit);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('MCP_AUTH_REQUIRED');
  });
});

// ═══ A4 — 只作用于 ingest_document；其它 HTTP 桥不带 Authorization ═══

describe('A4: 其它 MCP 工具不受本认证门影响（不全局注入 token）', () => {
  it('合法 env 下 query_ontology 仍不带 init/Authorization', async () => {
    process.env.SYNOVA_MCP_JWT = TEST_JWT;

    const text = await handleToolCall('query_ontology', { orgId: 'org-a' });

    expect(text).toBe(RESPONSE_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:3210/api/ontology/graph/org-a');
    expect(fetchMock.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('合法 env 下 knowledge_ask 仍不带 init/Authorization（token 不进 URL）', async () => {
    process.env.SYNOVA_MCP_JWT = TEST_JWT;

    await handleToolCall('knowledge_ask', { q: '现金流分析' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(fetchMock.mock.calls[0]?.[1]).toBeUndefined();
    expect(url).toContain('/api/knowledge/ask?q=');
    expect(url).not.toContain(TEST_JWT);
  });

  it('非法/缺失 env 不影响其它工具：query_ontology 照常发请求', async () => {
    process.env.SYNOVA_MCP_JWT = 'not-a-jwt';

    const text = await handleToolCall('query_ontology', { orgId: 'org-a' });

    expect(text).toBe(RESPONSE_TEXT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
