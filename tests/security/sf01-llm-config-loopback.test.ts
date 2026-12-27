/**
 * tests/security/sf01-llm-config-loopback.test.ts — SF-01 (#605)
 *
 * 认证前 LLM 配置入口（GET/POST /api/llm/config、POST /api/llm/test）只允许本机 loopback。
 * 验收例子：
 *   A1 loopback remote + 本机 Host（IPv4 / IPv6 / mapped）→ next，原 handler 执行
 *   A2 非 loopback remote + Host loopback → 403 LLM_CONFIG_LOOPBACK_ONLY，不 next、不触达 handler
 *   A3 loopback remote + evil.example / 缺 Host / 非法 Host → 403
 *   A4 loopback remote + 本机 Host 但带 x-forwarded-for / forwarded / x-real-ip 等 → 403
 *   A5 gate 只挂 /api/llm，其它 API 不受影响；挂载在 llmConfigRoutes 前、JWT 顺序不变
 *
 * 动态验证用真实 Express + 真实 HTTP；非 loopback 的 remoteAddress 用请求级
 * Object.defineProperty 改写 socket 远端（socket 本身由 Node HTTP server 提供）。
 * 不经 server.ts 的 createServer（避免 Bootstrap 依赖/副作用）——原入口回归由既有
 * tests/routes/llm-config.test.ts（真实 createServer + 127.0.0.1/localhost）承担。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import net from 'node:net';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORWARDING_HEADER_NAMES,
  LLM_CONFIG_LOOPBACK_MESSAGE,
  LLM_CONFIG_LOOPBACK_ONLY,
  createLlmConfigLoopbackGate,
  evaluateLlmConfigLoopback,
  hasForwardingHeader,
  isLoopbackHostHeader,
  isLoopbackRemoteAddress,
} from '../../src/security/llm-config-exposure';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SERVER_TS = path.join(ROOT, 'src/server.ts');

// ════════════════════════════════════════════════════════════════════════
// 纯函数：remoteAddress / Host 解析
// ════════════════════════════════════════════════════════════════════════

describe('SF-01 helper: isLoopbackRemoteAddress', () => {
  it('A1 accepts IPv4 127.0.0.0/8, ::1 and IPv4-mapped ::ffff:127.* (including hex forms)', () => {
    const allowed = [
      '127.0.0.1',
      '127.0.0.2',
      '127.1.2.3',
      '127.255.255.255',
      '::1',
      '0:0:0:0:0:0:0:1',
      '0000:0000:0000:0000:0000:0000:0000:0001',
      '::ffff:127.0.0.1',
      '::ffff:127.1.2.3',
      '::FFFF:7F00:1',
      '0:0:0:0:0:ffff:7f00:1',
    ];
    for (const address of allowed) {
      expect(isLoopbackRemoteAddress(address), address).toBe(true);
    }
  });

  it('rejects empty/unknown/non-loopback/port/scope forms (fail-closed)', () => {
    const denied = [
      undefined,
      null,
      '',
      'localhost',
      '203.0.113.10',
      '10.0.0.1',
      '192.168.1.10',
      '0.0.0.0',
      '127.0.0.1:3000',
      '127.0.0.1/24',
      '127.1',
      '2130706433',
      '::',
      '::2',
      'fc00::1',
      'fe80::1',
      '::ffff:10.0.0.1',
      '::ffff:192.168.1.1',
      '::1%lo0',
      'not-an-ip',
    ];
    for (const address of denied) {
      expect(isLoopbackRemoteAddress(address), String(address)).toBe(false);
    }
  });
});

describe('SF-01 helper: isLoopbackHostHeader', () => {
  it('A1 accepts loopback Host values with optional valid port', () => {
    const allowed = [
      '127.0.0.1',
      '127.0.0.1:3000',
      '127.0.0.2:1',
      '127.255.255.255:65535',
      'localhost',
      'localhost:3000',
      'LOCALHOST:3000',
      '[::1]',
      '[::1]:3000',
      '[0:0:0:0:0:0:0:1]:3000',
      '[::ffff:127.0.0.1]:3000',
      '[::ffff:7f00:1]',
    ];
    for (const host of allowed) {
      expect(isLoopbackHostHeader(host), host).toBe(true);
    }
  });

  it('A3 rejects non-loopback / missing / malformed / ambiguous Host values', () => {
    const denied: Array<string | readonly string[] | null | undefined> = [
      undefined,
      null,
      '',
      'evil.example',
      'evil.example:3000',
      'localhost.evil.example',
      '127.0.0.1.evil.example',
      '127.0.0.1@evil.example',
      'evil.example@127.0.0.1',
      '127.0.0.1/path',
      '127.0.0.1?x=1',
      '127.0.0.1:3000,evil.example',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:abc',
      '127.0.0.1:',
      'localhost:',
      'localhost:99999',
      '::1',
      '[::1',
      '[::1]x',
      '[::1]:99999',
      '[::1]:',
      '[127.0.0.1]:3000',
      '127.1',
      '2130706433',
      '0x7f000001',
      '127.000.000.001',
      '127.0.0.1 ',
      ' localhost',
      'localhost.',
      'local host',
      ['127.0.0.1', '127.0.0.2'],
    ];
    for (const host of denied) {
      expect(isLoopbackHostHeader(host), JSON.stringify(host)).toBe(false);
    }
  });
});

describe('SF-01 helper: forwarding headers are never trusted', () => {
  it('A4 any forwarding header name (case-insensitive, even empty value) → true', () => {
    for (const name of FORWARDING_HEADER_NAMES) {
      expect(hasForwardingHeader({ [name]: '127.0.0.1' }), name).toBe(true);
      expect(hasForwardingHeader({ [name.toUpperCase()]: '' }), `${name.toUpperCase()} empty`).toBe(true);
    }
    expect(hasForwardingHeader({ 'x-forwarded-proto': 'https' })).toBe(true);
    expect(hasForwardingHeader({ 'x-forwarded-custom': 'x' })).toBe(true);
    expect(hasForwardingHeader({ host: '127.0.0.1:3000' })).toBe(false);
  });

  it('evaluateLlmConfigLoopback is fail-closed on missing facts / duplicate Host', () => {
    expect(evaluateLlmConfigLoopback({}).allow).toBe(false);
    expect(evaluateLlmConfigLoopback({ socket: { remoteAddress: '127.0.0.1' } }).allow).toBe(false);
    expect(evaluateLlmConfigLoopback({ headers: { host: '127.0.0.1:3000' } }).allow).toBe(false);
    expect(
      evaluateLlmConfigLoopback({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:3000' },
        rawHeaders: ['Host', '127.0.0.1:3000', 'Host', 'evil.example'],
      }).allow,
    ).toBe(false);
    expect(
      evaluateLlmConfigLoopback({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:3000' },
      }),
    ).toEqual({ allow: true });
    expect(
      evaluateLlmConfigLoopback({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:3000', 'x-forwarded-for': '127.0.0.1' },
      }),
    ).toEqual({ allow: false, reason: 'FORWARDING_HEADER_PRESENT' });
  });
});

// ════════════════════════════════════════════════════════════════════════
// 动态验证：真实 Express 应用 + 真实 HTTP
// ════════════════════════════════════════════════════════════════════════

interface GateApp {
  server: Server;
  port: number;
  calls: { configGet: number; configPost: number; testPost: number; other: number };
  close: () => Promise<void>;
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function httpRequest(
  port: number,
  pathname: string,
  options: {
    method?: string;
    host?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: options.host ?? `127.0.0.1:${port}`,
      ...(options.headers ?? {}),
    };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method: options.method ?? 'GET',
        headers,
        setHost: false,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** 原始 HTTP/1.0（无 Host 头）与重复 Host 等 Node 客户端不便构造的请求。 */
function rawHttpRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(payload);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
    socket.setTimeout(5_000, () => socket.destroy(new Error('raw HTTP timeout')));
  });
}

function rawStatus(raw: string): number {
  const match = /^HTTP\/1\.[01] (\d{3})/.exec(raw);
  return match ? Number(match[1]) : 0;
}

function parseJson(body: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('expected JSON object');
  return parsed as Record<string, unknown>;
}

async function startGateApp(forcedRemoteAddress: string | null): Promise<GateApp> {
  const calls = { configGet: 0, configPost: 0, testPost: 0, other: 0 };
  const app = express();
  app.use(express.json());

  if (forcedRemoteAddress !== null) {
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        configurable: true,
        enumerable: true,
        value: forcedRemoteAddress,
      });
      next();
    });
  }

  // 挂载方式与 src/server.ts 一致：只在 /api/llm 子树上生效，且先于原 llmConfigRoutes。
  app.use('/api/llm', createLlmConfigLoopbackGate());
  app.get('/api/llm/config', (_req, res) => {
    calls.configGet += 1;
    res.json({ ok: true, configured: false });
  });
  app.post('/api/llm/config', (_req, res) => {
    calls.configPost += 1;
    res.json({ ok: true, maskedKey: '****0000' });
  });
  app.post('/api/llm/test', (_req, res) => {
    calls.testPost += 1;
    res.json({ ok: true, latencyMs: 1 });
  });
  app.get('/api/other', (_req, res) => {
    calls.other += 1;
    res.json({ ok: true, other: true });
  });

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let loopbackApp: GateApp;
let remoteApp: GateApp;

beforeAll(async () => {
  loopbackApp = await startGateApp(null);
  remoteApp = await startGateApp('203.0.113.10');
});

afterAll(async () => {
  if (loopbackApp) await loopbackApp.close();
  if (remoteApp) await remoteApp.close();
});

describe('SF-01 A1: loopback remote + 本机 Host → next（handler 执行）', () => {
  it('127.0.0.1 Host → 200，原 GET /api/llm/config handler 被调用', async () => {
    const before = loopbackApp.calls.configGet;
    const res = await httpRequest(loopbackApp.port, '/api/llm/config', {
      host: `127.0.0.1:${loopbackApp.port}`,
    });
    expect(res.status).toBe(200);
    expect(parseJson(res.body)).toEqual({ ok: true, configured: false });
    expect(loopbackApp.calls.configGet).toBe(before + 1);
  });

  it.each([
    ['localhost', (port: number) => `localhost:${port}`],
    ['[::1]', (port: number) => `[::1]:${port}`],
    ['127.0.0.2', (port: number) => `127.0.0.2:${port}`],
    ['[::ffff:127.0.0.1]', (port: number) => `[::ffff:127.0.0.1]:${port}`],
  ])('本机 Host (%s) → next', async (label, hostFor) => {
    const before = loopbackApp.calls.configGet;
    const res = await httpRequest(loopbackApp.port, '/api/llm/config', {
      host: hostFor(loopbackApp.port),
    });
    expect(res.status, label).toBe(200);
    expect(loopbackApp.calls.configGet).toBe(before + 1);
  });

  it('loopback POST /api/llm/config 与 POST /api/llm/test 同样放行到原 handler', async () => {
    const beforePost = loopbackApp.calls.configPost;
    const saved = await httpRequest(loopbackApp.port, '/api/llm/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', model: 'm', apiKey: 'sk-test-12345678' }),
    });
    expect(saved.status).toBe(200);
    expect(loopbackApp.calls.configPost).toBe(beforePost + 1);

    const beforeTest = loopbackApp.calls.testPost;
    const tested = await httpRequest(loopbackApp.port, '/api/llm/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', model: 'm', apiKey: 'sk-test-12345678' }),
    });
    expect(tested.status).toBe(200);
    expect(loopbackApp.calls.testPost).toBe(beforeTest + 1);
  });
});

describe('SF-01 A2: 非 loopback remote + Host loopback → 403，不 next', () => {
  it('GET /api/llm/config → 403 LLM_CONFIG_LOOPBACK_ONLY；handler 未执行；响应结构固定', async () => {
    const before = remoteApp.calls.configGet;
    const res = await httpRequest(remoteApp.port, '/api/llm/config', {
      host: `127.0.0.1:${remoteApp.port}`,
    });
    expect(res.status).toBe(403);
    expect(parseJson(res.body)).toEqual({
      ok: false,
      code: LLM_CONFIG_LOOPBACK_ONLY,
      message: LLM_CONFIG_LOOPBACK_MESSAGE,
    });
    expect(remoteApp.calls.configGet).toBe(before);
  });

  it('POST /api/llm/config 与 POST /api/llm/test → 403，不触达 handler/上游', async () => {
    const beforeConfig = remoteApp.calls.configPost;
    const beforeTest = remoteApp.calls.testPost;
    const saved = await httpRequest(remoteApp.port, '/api/llm/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', model: 'm', apiKey: 'sk-test-12345678' }),
    });
    expect(saved.status).toBe(403);
    expect(parseJson(saved.body)['code']).toBe(LLM_CONFIG_LOOPBACK_ONLY);
    expect(remoteApp.calls.configPost).toBe(beforeConfig);

    const tested = await httpRequest(remoteApp.port, '/api/llm/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', model: 'm', apiKey: 'sk-test-12345678' }),
    });
    expect(tested.status).toBe(403);
    expect(parseJson(tested.body)['code']).toBe(LLM_CONFIG_LOOPBACK_ONLY);
    expect(remoteApp.calls.testPost).toBe(beforeTest);
  });
});

describe('SF-01 A3: loopback remote + evil.example / 缺 Host / 非法 Host → 403', () => {
  it.each([
    'evil.example',
    'evil.example:3000',
    '127.0.0.1.evil.example',
    '127.0.0.1@evil.example',
    '127.0.0.1/path',
    '127.0.0.1:99999',
    'localhost.evil.example',
  ])('Host=%s → 403，handler 未执行', async (host) => {
    const before = loopbackApp.calls.configGet;
    const res = await httpRequest(loopbackApp.port, '/api/llm/config', { host });
    expect(res.status).toBe(403);
    expect(parseJson(res.body)['code']).toBe(LLM_CONFIG_LOOPBACK_ONLY);
    expect(loopbackApp.calls.configGet).toBe(before);
  });

  it('缺失 Host（HTTP/1.0 raw）→ 403 而非放行', async () => {
    const before = loopbackApp.calls.configGet;
    const raw = await rawHttpRequest(
      loopbackApp.port,
      'GET /api/llm/config HTTP/1.0\r\n\r\n',
    );
    expect(rawStatus(raw)).toBe(403);
    expect(raw).toContain('LLM_CONFIG_LOOPBACK_ONLY');
    expect(loopbackApp.calls.configGet).toBe(before);
  });

  it('重复 Host（raw，含一个 loopback Host）→ fail-closed 403', async () => {
    const before = loopbackApp.calls.configGet;
    const raw = await rawHttpRequest(
      loopbackApp.port,
      [
        'GET /api/llm/config HTTP/1.1',
        `Host: 127.0.0.1:${loopbackApp.port}`,
        'Host: evil.example',
        'Connection: close',
        '',
        '',
      ].join('\r\n'),
    );
    expect(rawStatus(raw)).toBe(403);
    expect(loopbackApp.calls.configGet).toBe(before);
  });
});

describe('SF-01 A4: loopback remote + Host loopback + 任一转发头 → 403（不信任转发头）', () => {
  it.each([
    ['x-forwarded-for', '203.0.113.10'],
    ['x-forwarded-for', '127.0.0.1'],
    ['forwarded', 'for=127.0.0.1'],
    ['x-real-ip', '127.0.0.1'],
    ['x-forwarded-host', 'evil.example'],
    ['x-forwarded-proto', 'https'],
  ])('%s: %s → 403，handler 未执行', async (name, value) => {
    const before = loopbackApp.calls.configGet;
    const res = await httpRequest(loopbackApp.port, '/api/llm/config', {
      host: `127.0.0.1:${loopbackApp.port}`,
      headers: { [name]: value },
    });
    expect(res.status).toBe(403);
    expect(parseJson(res.body)['code']).toBe(LLM_CONFIG_LOOPBACK_ONLY);
    expect(loopbackApp.calls.configGet).toBe(before);
  });

  it('值为空的转发头也算「头出现」→ 403（fail-closed）', async () => {
    const before = loopbackApp.calls.configGet;
    const res = await httpRequest(loopbackApp.port, '/api/llm/config', {
      host: `127.0.0.1:${loopbackApp.port}`,
      headers: { 'x-forwarded-for': '' },
    });
    expect(res.status).toBe(403);
    expect(loopbackApp.calls.configGet).toBe(before);
  });
});

describe('SF-01 A5: gate 只在 /api/llm 子树生效，且挂载顺序保持 D575/JWT 不变量', () => {
  it('非 /api/llm 路径不受 gate 影响（即使 Host 为 evil.example、远端被改成非 loopback）', async () => {
    const beforeLoop = loopbackApp.calls.other;
    const otherLoop = await httpRequest(loopbackApp.port, '/api/other', {
      host: 'evil.example',
    });
    expect(otherLoop.status).toBe(200);
    expect(loopbackApp.calls.other).toBe(beforeLoop + 1);

    const beforeRemote = remoteApp.calls.other;
    const otherRemote = await httpRequest(remoteApp.port, '/api/other', {
      host: 'evil.example',
    });
    expect(otherRemote.status).toBe(200);
    expect(remoteApp.calls.other).toBe(beforeRemote + 1);
  });

  it('server.ts: gate 在 llmConfigRoutes 之前，两者都在 jwtAuthMiddleware 之前（顺序未改）', () => {
    const src = readFileSync(SERVER_TS, 'utf8');
    const gateAt = src.indexOf("app.use('/api/llm', createLlmConfigLoopbackGate());");
    const routesAt = src.indexOf('app.use(llmConfigRoutes);');
    const jwtAt = src.indexOf('app.use(jwtAuthMiddleware);');
    expect(gateAt).toBeGreaterThan(-1);
    expect(routesAt).toBeGreaterThan(-1);
    expect(jwtAt).toBeGreaterThan(-1);
    expect(gateAt).toBeLessThan(routesAt);
    expect(routesAt).toBeLessThan(jwtAt);
    expect(src).toContain("from './security/llm-config-exposure'");
  });
});
