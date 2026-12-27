/**
 * tests/security/sf01-llm-baseurl-allowlist.test.ts — SF-01 (#606) LLM baseUrl origin allowlist
 *
 * 验收例子（V5 §7）：
 *   A1 provider 默认 origin / 空 baseUrl 旧语义保持 → 10 个 provider 默认 origin 允许
 *   A2 任意公网/私网/元数据/userinfo/query/hash/file → policy 拒绝（稳定 code，不 echoback 输入）
 *   A3 显式 `SYNOVA_LLM_ALLOWED_BASE_URLS` → 仅精确 canonical origin；非法条目不会变通配
 *   A4 真实 llmConfigRoutes：拒绝发生在保存/fetch 之前；/api/llm/test 的 fetch redirect:'error'
 *
 * 纯函数 + 真实 Express/真实 HTTP（同 tests/security/sf01-llm-config-loopback.test.ts 惯例）。
 * 环境变量在 beforeAll 保存、afterAll 恢复；每个用例前清掉 allowlist —— 不设全局默认。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LLM_BASE_URL_NOT_ALLOWED,
  LLM_BASE_URL_NOT_ALLOWED_MESSAGE,
  parseAllowedLlmBaseUrlOrigins,
  validateLlmBaseUrl,
} from '../../src/security/llm-base-url-policy';
import { defaultBaseUrlForProvider, type ProviderType } from '../../src/providers';
import { llmConfigRoutes } from '../../src/routes/llm-config';
import { isRecord, listen, request, type RunningHttpServer } from '../user-visible/support/http';

const PROVIDER_BASE_URLS: Array<readonly [ProviderType, string]> = [
  ['deepseek', 'https://api.deepseek.com/v1'],
  ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
  ['glm', 'https://open.bigmodel.cn/api/paas/v4'],
  ['kimi', 'https://api.moonshot.cn/v1'],
  ['yi', 'https://api.lingyiwanwu.com/v1'],
  ['minimax', 'https://api.minimax.chat/v1'],
  ['step', 'https://api.stepfun.com/v1'],
  ['ernie', 'https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop/chat'],
  ['openai', 'https://api.openai.com/v1'],
  ['gateway', 'http://127.0.0.1:18789'],
];

const EMPTY_ENV = { SYNOVA_LLM_ALLOWED_BASE_URLS: undefined };

function bodyRecord(body: unknown): Record<string, unknown> {
  expect(isRecord(body)).toBe(true);
  if (!isRecord(body)) throw new Error('expected a JSON object body');
  return body;
}

// ════════════════════════════════════════════════════════════════════════
// 纯函数：A1 / A2 / A3
// ════════════════════════════════════════════════════════════════════════

describe('SF-01 #606 A1 — provider 默认 origin / 空 baseUrl 旧语义', () => {
  it('10 个 provider 默认 baseUrl 的 origin 全部允许，默认值来自 providers 单一源', () => {
    for (const [provider, expected] of PROVIDER_BASE_URLS) {
      expect(defaultBaseUrlForProvider(provider), provider).toBe(expected);
      const result = validateLlmBaseUrl(provider, expected, EMPTY_ENV);
      expect(result.ok, provider).toBe(true);
      if (result.ok) expect(result.origin).toBe(new URL(expected).origin);
    }
  });

  it('同 origin 的其他路径 / 默认端口 canonical 形式 / 大小写主机名允许', () => {
    expect(validateLlmBaseUrl('deepseek', 'https://api.deepseek.com/some/path', EMPTY_ENV).ok).toBe(true);
    expect(validateLlmBaseUrl('deepseek', 'https://api.deepseek.com:443/v1', EMPTY_ENV).ok).toBe(true);
    expect(validateLlmBaseUrl('openai', 'https://API.OPENAI.COM/v1', EMPTY_ENV).ok).toBe(true);
  });

  it('空 baseUrl 不额外拒绝（policy 保持旧语义：origin=null）', () => {
    expect(validateLlmBaseUrl('deepseek', '', EMPTY_ENV)).toEqual({ ok: true, baseUrl: '', origin: null });
    expect(validateLlmBaseUrl('qwen', '', EMPTY_ENV).ok).toBe(true);
  });

  it('错误 scheme / 非默认端口被拒', () => {
    expect(validateLlmBaseUrl('deepseek', 'http://api.deepseek.com/v1', EMPTY_ENV).ok).toBe(false);
    expect(validateLlmBaseUrl('deepseek', 'https://api.deepseek.com:8443/v1', EMPTY_ENV).ok).toBe(false);
    expect(validateLlmBaseUrl('gateway', 'http://127.0.0.1:18790', EMPTY_ENV).ok).toBe(false);
  });
});

describe('SF-01 #606 A2 — 任意公网/私网/元数据/userinfo/query/hash/file 被拒', () => {
  const denied: Array<[string, string]> = [
    ['deepseek', 'https://evil.example/v1'],
    ['deepseek', 'https://api.deepseek.com.evil.example/v1'],
    ['deepseek', 'https://api.deepseek.com@evil.example/v1'],
    ['deepseek', 'https://user:pass@api.deepseek.com/v1'],
    ['deepseek', 'http://169.254.169.254/latest/meta-data'],
    ['deepseek', 'http://10.0.0.1/v1'],
    ['deepseek', 'http://192.168.1.10/v1'],
    ['deepseek', 'http://localhost:3000/v1'],
    ['deepseek', 'http://127.0.0.1:19001/v1'],
    ['deepseek', 'https://api.deepseek.com/v1?x=1'],
    ['deepseek', 'https://api.deepseek.com/v1#x'],
    ['deepseek', 'https://api.deepseek.com/v1 '],
    ['deepseek', ' https://api.deepseek.com/v1'],
    ['deepseek', 'https://api.deepseek.com/v1\n.evil.example'],
    ['deepseek', 'https://api.deepseek.com/\u0000v1'],
    ['deepseek', 'file:///etc/passwd'],
    ['deepseek', 'javascript:alert(1)'],
    ['deepseek', 'ftp://api.deepseek.com/v1'],
    ['deepseek', 'not a url'],
  ];

  it.each(denied)('拒绝 %s: %s — 稳定 code + 通用消息（不回显输入）', (provider, baseUrl) => {
    const result = validateLlmBaseUrl(provider, baseUrl, EMPTY_ENV);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(LLM_BASE_URL_NOT_ALLOWED);
      expect(result.message).toBe(LLM_BASE_URL_NOT_ALLOWED_MESSAGE);
      expect(result.message).not.toContain(baseUrl);
    }
  });
});

describe('SF-01 #606 A3 — 显式 SYNOVA_LLM_ALLOWED_BASE_URLS 只放行 exact canonical origin', () => {
  it('列出的 origin 可通过（同 origin 任意路径），其它端口 / 主机被拒', () => {
    const env = { SYNOVA_LLM_ALLOWED_BASE_URLS: ' http://127.0.0.1:19001 , http://127.0.0.1:12345 ' };
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19001/v1', env).ok).toBe(true);
    expect(validateLlmBaseUrl('qwen', 'http://127.0.0.1:12345', env).ok).toBe(true);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19001/v1', env).ok).toBe(true);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19002/v1', env).ok).toBe(false);
    expect(validateLlmBaseUrl('openai', 'http://localhost:19001/v1', env).ok).toBe(false);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19001.evil.example/v1', env).ok).toBe(false);
    // provider default 仍允许（allowlist 是额外例外，不替换默认 origin）
    expect(validateLlmBaseUrl('openai', 'https://api.openai.com/v1', env).ok).toBe(true);
  });

  it('条目 canonical 化：大小写 / 默认端口 / 尾斜杠 / 路径 → URL.origin', () => {
    const raw = 'https://Allowed.Example:443/v1/, http://127.0.0.1:19001/';
    expect(parseAllowedLlmBaseUrlOrigins(raw)).toEqual(new Set(['https://allowed.example', 'http://127.0.0.1:19001']));
    const env = { SYNOVA_LLM_ALLOWED_BASE_URLS: raw };
    expect(validateLlmBaseUrl('openai', 'https://allowed.example/v1', env).ok).toBe(true);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19001/v1', env).ok).toBe(true);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19002/v1', env).ok).toBe(false);
  });

  it('非法条目被忽略，绝不变通配', () => {
    const raw = '*, http://127.0.0.1:*, not-a-url, https://, http://127.0.0.1:19001?x=1, http://user:pass@127.0.0.1:19002, ftp://127.0.0.1:19003, http://127.0.0.1:19001';
    expect(parseAllowedLlmBaseUrlOrigins(raw)).toEqual(new Set(['http://127.0.0.1:19001']));
    const env = { SYNOVA_LLM_ALLOWED_BASE_URLS: raw };
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19001/v1', env).ok).toBe(true);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19002/v1', env).ok).toBe(false);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19003/v1', env).ok).toBe(false);
    expect(validateLlmBaseUrl('openai', 'https://evil.example/v1', env).ok).toBe(false);
  });

  it('未设置 / 空 env → 无任何额外 origin（不默认放行 localhost/127/私网）', () => {
    expect(parseAllowedLlmBaseUrlOrigins(undefined).size).toBe(0);
    expect(parseAllowedLlmBaseUrlOrigins('').size).toBe(0);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19001/v1', { SYNOVA_LLM_ALLOWED_BASE_URLS: '' }).ok).toBe(false);
    expect(validateLlmBaseUrl('openai', 'http://127.0.0.1:19001/v1', EMPTY_ENV).ok).toBe(false);
    expect(validateLlmBaseUrl('openai', 'http://localhost:19001/v1', EMPTY_ENV).ok).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════
// 真实路由：A4（拒绝先于保存 / fetch；redirect 不跟随）
// ════════════════════════════════════════════════════════════════════════

describe('SF-01 #606 A4 — 真实 llmConfigRoutes：拒绝先于保存/fetch + redirect 不跟随', () => {
  let appServer: RunningHttpServer;
  let tempDir = '';
  let upstream: HttpServer;
  let upstreamBase = '';
  let redirectTarget: HttpServer;
  let redirectTargetBase = '';
  let upstreamHits = 0;
  let redirectTargetHits = 0;
  let savedDataDir: string | undefined;
  let savedAllowlist: string | undefined;

  const credentialFile = (): string => join(tempDir, 'llm-credentials.json');
  const KEY = 'sk-sf01-baseurl-1234567890';

  beforeAll(async () => {
    savedDataDir = process.env.SYNOVA_DATA_DIR;
    savedAllowlist = process.env.SYNOVA_LLM_ALLOWED_BASE_URLS;
    tempDir = mkdtempSync(join(tmpdir(), 'synova-sf01-baseurl-'));
    process.env.SYNOVA_DATA_DIR = tempDir;
    delete process.env.SYNOVA_LLM_ALLOWED_BASE_URLS;

    redirectTarget = createHttpServer((_req, res) => {
      redirectTargetHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve));
    redirectTargetBase = `http://127.0.0.1:${(redirectTarget.address() as AddressInfo).port}`;

    upstream = createHttpServer((req, res) => {
      upstreamHits += 1;
      if ((req.url ?? '').startsWith('/redirect/')) {
        res.writeHead(302, { Location: `${redirectTargetBase}/chat/completions` });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const app = express();
    app.use(express.json());
    app.use(llmConfigRoutes);
    appServer = await listen(app);
  });

  afterEach(() => {
    rmSync(credentialFile(), { force: true });
    delete process.env.SYNOVA_LLM_ALLOWED_BASE_URLS;
  });

  afterAll(async () => {
    await appServer.close();
    for (const server of [upstream, redirectTarget]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    rmSync(tempDir, { recursive: true, force: true });
    if (savedDataDir === undefined) delete process.env.SYNOVA_DATA_DIR;
    else process.env.SYNOVA_DATA_DIR = savedDataDir;
    if (savedAllowlist === undefined) delete process.env.SYNOVA_LLM_ALLOWED_BASE_URLS;
    else process.env.SYNOVA_LLM_ALLOWED_BASE_URLS = savedAllowlist;
  });

  it.each([
    ['https://evil.example/v1'],
    ['http://169.254.169.254/latest/meta-data'],
    ['http://127.0.0.1:19001/v1'],
  ])('无 allowlist 的 %s → config 400 不落盘 / test 200 ok:false 不 fetch', async (baseUrl) => {
    const hitsBefore = upstreamHits;
    const payload = { provider: 'openai', model: 'gpt-4o', apiKey: KEY, baseUrl };

    const saved = await request(appServer.baseUrl, 'POST', '/api/llm/config', { body: payload });
    expect(saved.status).toBe(400);
    const savedBody = bodyRecord(saved.body);
    expect(savedBody['ok']).toBe(false);
    expect(savedBody['code']).toBe('VALIDATION_ERROR');
    expect(saved.raw).not.toContain(KEY);
    expect(saved.raw).not.toContain(baseUrl);
    expect(existsSync(credentialFile())).toBe(false);
    expect(upstreamHits).toBe(hitsBefore);

    const tested = await request(appServer.baseUrl, 'POST', '/api/llm/test', { body: payload });
    expect(tested.status).toBe(200);
    const testedBody = bodyRecord(tested.body);
    expect(testedBody['ok']).toBe(false);
    expect(testedBody['code']).toBe('VALIDATION_ERROR');
    expect(tested.raw).not.toContain(KEY);
    expect(tested.raw).not.toContain(baseUrl);
    expect(upstreamHits).toBe(hitsBefore);
  });

  it('显式 allowlist 的 origin 可通过：config 保存成功 + test 真正 fetch 成功', async () => {
    process.env.SYNOVA_LLM_ALLOWED_BASE_URLS = upstreamBase;
    const hitsBefore = upstreamHits;
    const payload = { provider: 'openai', model: 'gpt-4o', apiKey: KEY, baseUrl: `${upstreamBase}/v1` };

    const saved = await request(appServer.baseUrl, 'POST', '/api/llm/config', { body: payload });
    expect(saved.status).toBe(200);
    expect(bodyRecord(saved.body)['ok']).toBe(true);
    expect(existsSync(credentialFile())).toBe(true);

    const tested = await request(appServer.baseUrl, 'POST', '/api/llm/test', { body: payload });
    expect(tested.status).toBe(200);
    expect(bodyRecord(tested.body)['ok']).toBe(true);
    expect(upstreamHits).toBe(hitsBefore + 1);
  });

  it('302 到非 allowlist origin：redirect:\'error\' 不跟随，目标 0 命中，code 仍为 NETWORK', async () => {
    process.env.SYNOVA_LLM_ALLOWED_BASE_URLS = upstreamBase;
    const upstreamBefore = upstreamHits;
    const targetBefore = redirectTargetHits;
    const tested = await request(appServer.baseUrl, 'POST', '/api/llm/test', {
      body: { provider: 'openai', model: 'gpt-4o', apiKey: KEY, baseUrl: `${upstreamBase}/redirect` },
    });
    expect(tested.status).toBe(200);
    const testedBody = bodyRecord(tested.body);
    expect(testedBody['ok']).toBe(false);
    expect(testedBody['code']).toBe('NETWORK');
    expect(upstreamHits).toBe(upstreamBefore + 1);
    expect(redirectTargetHits).toBe(targetBefore);
    expect(tested.raw).not.toContain(KEY);
  });
});
