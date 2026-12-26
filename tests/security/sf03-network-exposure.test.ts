/**
 * tests/security/sf03-network-exposure.test.ts — SF-03 (#599)
 *
 * 验收例子 A1–A4：
 *   A1 resolveBindHost 默认 127.0.0.1 / 显式 SYNOVA_HOST override / 非法 host 拒绝
 *   A2 parseAllowedCorsOrigins 默认本机同端口两个 origin / env 精确追加去重 / 非法 fail-closed
 *   A3 mini Express 真监听 127.0.0.1:0 + 真 fetch：
 *      无 Origin 200；allowlist Origin 200 + 精确 ACAO + Vary: Origin；
 *      未列 Origin 403 CORS_ORIGIN_NOT_ALLOWED 且 handler 未执行；Origin: null 403；
 *      allowed / disallowed OPTIONS preflight 分别 204 / 403。
 *   A4 源码/入口回归：server.ts 与 mvp-server.ts 共用同一策略、无 wildcard cors()、
 *      app.listen 均传 host；docker-compose 只发布 127.0.0.1:3000:3000 且容器内
 *      SYNOVA_HOST=0.0.0.0；mcp/sidecar 监听本就 127.0.0.1。
 *
 * 注意：本文件**不 import src/server.ts / src/mvp-server.ts**（会启动 Bootstrap / main），
 *       入口回归只做源码断言 + 上面的 mini Express 动态验证。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer as createNetServer } from 'node:net';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_CORS_HEADERS,
  ALLOWED_CORS_METHODS,
  DEFAULT_BIND_HOST,
  NetworkExposureConfigError,
  createCorsPolicyMiddleware,
  isLoopbackBindHost,
  normalizeCorsOrigin,
  parseAllowedCorsOrigins,
  resolveBindHost,
} from '../../src/security/network-exposure';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function expectConfigError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err: unknown) {
    expect(err).toBeInstanceOf(NetworkExposureConfigError);
    if (err instanceof NetworkExposureConfigError) {
      expect(err.code).toBe(code);
      expect(err.phase).toBe('startup');
      expect(err.retryable).toBe(false);
    }
    return;
  }
  throw new Error(`expected NetworkExposureConfigError(${code}) but no error was thrown`);
}

// ════════════════════════════════════════════════════════════════════════
// A1 — resolveBindHost：默认 loopback / 显式 override / 非法拒绝
// ════════════════════════════════════════════════════════════════════════

describe('SF-03 A1 resolveBindHost', () => {
  it('未设 SYNOVA_HOST 默认 127.0.0.1（含 env 默认参数路径）', () => {
    expect(DEFAULT_BIND_HOST).toBe('127.0.0.1');
    expect(resolveBindHost({})).toBe('127.0.0.1');
    const saved = process.env.SYNOVA_HOST;
    delete process.env.SYNOVA_HOST;
    try {
      expect(resolveBindHost()).toBe('127.0.0.1');
    } finally {
      if (saved === undefined) delete process.env.SYNOVA_HOST;
      else process.env.SYNOVA_HOST = saved;
    }
  });

  it('空串 / 纯空白 → 默认 127.0.0.1', () => {
    expect(resolveBindHost({ SYNOVA_HOST: '' })).toBe('127.0.0.1');
    expect(resolveBindHost({ SYNOVA_HOST: '   ' })).toBe('127.0.0.1');
  });

  it('显式 env override 允许 0.0.0.0 / ::1 / localhost，并 trim 两侧空白', () => {
    expect(resolveBindHost({ SYNOVA_HOST: '0.0.0.0' })).toBe('0.0.0.0');
    expect(resolveBindHost({ SYNOVA_HOST: '::1' })).toBe('::1');
    expect(resolveBindHost({ SYNOVA_HOST: 'localhost' })).toBe('localhost');
    expect(resolveBindHost({ SYNOVA_HOST: ' 127.0.0.1 ' })).toBe('127.0.0.1');
    expect(resolveBindHost({ SYNOVA_HOST: '192.168.31.5' })).toBe('192.168.31.5');
  });

  it.each([
    ['换行注入', '127.0.0.1\nX-Injected: 1'],
    ['NUL', '127.0.0.1\u0000'],
    ['制表符', '127.0.0.1\t'],
    ['内部空白', '127.0.0.1 0.0.0.0'],
    ['端口形态', '127.0.0.1:3000'],
    ['URL 形态', 'http://127.0.0.1'],
    ['通配符', '*'],
    ['路径', 'localhost/app'],
    ['凭据', 'user@localhost'],
    ['方括号 IPv6（URL 形态）', '[::1]'],
  ])('非法 SYNOVA_HOST 拒绝：%s', (_label, value) => {
    expectConfigError(() => resolveBindHost({ SYNOVA_HOST: value }), 'SYNOVA_HOST_INVALID');
  });

  it('isLoopbackBindHost：只把 loopback 当本机（显式 override 不因此被拒）', () => {
    expect(isLoopbackBindHost('127.0.0.1')).toBe(true);
    expect(isLoopbackBindHost('localhost')).toBe(true);
    expect(isLoopbackBindHost('::1')).toBe(true);
    expect(isLoopbackBindHost('0.0.0.0')).toBe(false);
    expect(isLoopbackBindHost('192.168.31.5')).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════
// A2 — parseAllowedCorsOrigins：默认 / env 追加去重 / 非法 fail-closed
// ════════════════════════════════════════════════════════════════════════

describe('SF-03 A2 parseAllowedCorsOrigins', () => {
  it('默认只有本机同端口两个 origin', () => {
    expect(parseAllowedCorsOrigins({ port: 4111, env: {} })).toEqual([
      'http://127.0.0.1:4111',
      'http://localhost:4111',
    ]);
  });

  it('省略 port 时读 env.PORT（缺省 3000）', () => {
    expect(parseAllowedCorsOrigins({ env: { PORT: '5000' } })).toEqual([
      'http://127.0.0.1:5000',
      'http://localhost:5000',
    ]);
    expect(parseAllowedCorsOrigins({ env: {} })).toEqual([
      'http://127.0.0.1:3000',
      'http://localhost:3000',
    ]);
  });

  it('SYNOVA_CORS_ORIGINS 合法精确 origin 追加并去重（含默认值重复）', () => {
    const origins = parseAllowedCorsOrigins({
      port: 4111,
      env: {
        SYNOVA_CORS_ORIGINS:
          ' https://app.example.com , http://localhost:4111,https://app.example.com,,http://127.0.0.1:4111 ',
      },
    });
    expect(origins).toEqual([
      'http://127.0.0.1:4111',
      'http://localhost:4111',
      'https://app.example.com',
    ]);
  });

  it('空 env 列表合法（只有两个默认 origin）', () => {
    expect(parseAllowedCorsOrigins({ port: 4111, env: { SYNOVA_CORS_ORIGINS: '  ,  ' } })).toHaveLength(2);
  });

  it('normalizeCorsOrigin 只接受严格 canonical origin', () => {
    expect(normalizeCorsOrigin('https://app.example.com:8443')).toBe('https://app.example.com:8443');
    expect(normalizeCorsOrigin('http://[::1]:4111')).toBe('http://[::1]:4111');
  });

  it.each([
    ['通配符 *', '*'],
    ['字面量 null', 'null'],
    ['file 协议', 'file:///tmp/index.html'],
    ['data 协议', 'data:text/html,hi'],
    ['ftp 协议', 'ftp://example.com'],
    ['带路径', 'http://localhost:3000/evil'],
    ['带尾斜杠', 'http://localhost:3000/'],
    ['带查询', 'http://localhost:3000?x=1'],
    ['带片段', 'http://localhost:3000#frag'],
    ['带凭据', 'http://user:pass@example.com'],
    ['通配子域', 'https://*.example.com'],
    ['非法端口', 'http://example.com:99999'],
    ['非 canonical 默认端口', 'https://example.com:443'],
    ['含空格', 'http://exa mple.com'],
  ])('非法 origin 抛 CORS_ORIGINS_INVALID：%s', (_label, value) => {
    expectConfigError(
      () => parseAllowedCorsOrigins({ port: 3000, env: { SYNOVA_CORS_ORIGINS: value } }),
      'CORS_ORIGINS_INVALID',
    );
  });

  it.each([0, -1, 65536, 1.5, Number.NaN])('port 非法 → CORS_PORT_INVALID：%s', (port) => {
    expectConfigError(() => parseAllowedCorsOrigins({ port, env: {} }), 'CORS_PORT_INVALID');
  });

  it('env.PORT 非法 → CORS_PORT_INVALID（安全失败）', () => {
    expectConfigError(
      () => parseAllowedCorsOrigins({ env: { PORT: 'not-a-port' } }),
      'CORS_PORT_INVALID',
    );
  });

  it('allowlist 中间件拒绝 * / null（防误用）', () => {
    expectConfigError(
      () => createCorsPolicyMiddleware({ allowedOrigins: ['*'] }),
      'CORS_ORIGINS_INVALID',
    );
    expectConfigError(
      () => createCorsPolicyMiddleware({ allowedOrigins: ['null'] }),
      'CORS_ORIGINS_INVALID',
    );
  });
});

// ════════════════════════════════════════════════════════════════════════
// A3 — mini Express 真监听 + 真 fetch 动态 CORS 验证
// ════════════════════════════════════════════════════════════════════════

async function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo;
      const port = address.port;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

let server: Server;
let baseUrl = '';
let allowedOrigin = '';
let handlerCalls = 0;

beforeAll(async () => {
  const port = await reserveFreePort();
  allowedOrigin = `http://127.0.0.1:${port}`;
  const allowedOrigins = parseAllowedCorsOrigins({ port, env: {} });

  const app = express();
  app.use(createCorsPolicyMiddleware({ allowedOrigins }));
  app.get('/probe', (_req, res) => {
    handlerCalls += 1;
    res.json({ ok: true });
  });
  app.post('/probe', (_req, res) => {
    handlerCalls += 1;
    res.json({ ok: true, wrote: true });
  });

  server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('SF-03 A3 mini Express 动态 CORS', () => {
  it('无 Origin → 200（handler 执行，CLI/同进程 fetch 不受影响）', async () => {
    const before = handlerCalls;
    const res = await fetch(`${baseUrl}/probe`);
    expect(res.status).toBe(200);
    expect(handlerCalls).toBe(before + 1);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('allowlist Origin → 200 + 精确 ACAO（不是 *）+ Vary 含 Origin', async () => {
    const res = await fetch(`${baseUrl}/probe`, { headers: { Origin: allowedOrigin } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(allowedOrigin);
    expect(res.headers.get('access-control-allow-origin')).not.toBe('*');
    expect(res.headers.get('vary') ?? '').toContain('Origin');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('未列 Origin → 403 CORS_ORIGIN_NOT_ALLOWED，handler 不执行，无 ACAO', async () => {
    const before = handlerCalls;
    const res = await fetch(`${baseUrl}/probe`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { ok?: boolean; code?: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe('CORS_ORIGIN_NOT_ALLOWED');
    expect(handlerCalls).toBe(before);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('同 hostname 不同端口的 Origin 也不放行（精确匹配，非前缀匹配）', async () => {
    const port = new URL(allowedOrigin).port;
    const res = await fetch(`${baseUrl}/probe`, {
      headers: { Origin: `http://127.0.0.1:${Number(port) + 1}` },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('Origin: null → 403，无 ACAO', async () => {
    const before = handlerCalls;
    const res = await fetch(`${baseUrl}/probe`, { headers: { Origin: 'null' } });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('CORS_ORIGIN_NOT_ALLOWED');
    expect(handlerCalls).toBe(before);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('allowlist Origin 的 OPTIONS preflight → 204 + 精确 ACAO + 保守的方法/头枚举', async () => {
    const before = handlerCalls;
    const res = await fetch(`${baseUrl}/probe`, {
      method: 'OPTIONS',
      headers: {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization,idempotency-key',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(allowedOrigin);
    expect(res.headers.get('access-control-allow-methods')).toBe(ALLOWED_CORS_METHODS);
    expect(res.headers.get('access-control-allow-headers')).toBe(ALLOWED_CORS_HEADERS);
    expect(res.headers.get('vary') ?? '').toContain('Origin');
    expect(handlerCalls).toBe(before);
  });

  it('未列 Origin 的 OPTIONS preflight → 403，无 ACAO', async () => {
    const res = await fetch(`${baseUrl}/probe`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('CORS_ORIGIN_NOT_ALLOWED');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('allowlist Origin 的 POST → 200 且 handler 执行（写路径未被误伤）', async () => {
    const before = handlerCalls;
    const res = await fetch(`${baseUrl}/probe`, {
      method: 'POST',
      headers: { Origin: allowedOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(res.status).toBe(200);
    expect(handlerCalls).toBe(before + 1);
    expect(res.headers.get('access-control-allow-origin')).toBe(allowedOrigin);
  });

  it('未列 Origin 的 POST → 403 且 handler 不执行（写路径未被绕过）', async () => {
    const before = handlerCalls;
    const res = await fetch(`${baseUrl}/probe`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(res.status).toBe(403);
    expect(handlerCalls).toBe(before);
  });
});

// ════════════════════════════════════════════════════════════════════════
// A4 — 入口 / compose 源码回归（不启动 Bootstrap）
// ════════════════════════════════════════════════════════════════════════

const read = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8');

describe('SF-03 A4 入口与 compose 源码回归', () => {
  const serverSrc = read('src/server.ts');
  const mvpSrc = read('src/mvp-server.ts');
  const compose = read('docker-compose.yml');

  it('server.ts 与 mvp-server.ts 都不再有 wildcard cors() 调用', () => {
    for (const src of [serverSrc, mvpSrc]) {
      expect(src).not.toMatch(/import\s+cors\s+from\s+['"]cors['"]/);
      expect(src).not.toMatch(/app\.use\(\s*cors\(/);
    }
  });

  it('两个入口共用同一 network-exposure 策略（parse + middleware + resolveBindHost）', () => {
    for (const src of [serverSrc, mvpSrc]) {
      expect(src).toContain("from './security/network-exposure'");
      expect(src).toContain('createCorsPolicyMiddleware');
      expect(src).toContain('parseAllowedCorsOrigins');
      expect(src).toContain('resolveBindHost');
      expect(src).toContain('app.use(createCorsPolicyMiddleware(');
    }
  });

  it('两个入口的 app.listen 都显式传 host（不再有未传 host 的 app.listen）', () => {
    const serverListen = serverSrc.split('\n').filter((line) => line.includes('app.listen('));
    expect(serverListen).toHaveLength(1);
    expect(serverListen[0]).toMatch(/app\.listen\(\s*config\.port\s*,\s*bindHost\s*,/);

    const mvpListen = mvpSrc.split('\n').filter((line) => line.includes('app.listen('));
    expect(mvpListen).toHaveLength(1);
    expect(mvpListen[0]).toMatch(/app\.listen\(\s*port\s*,\s*bindHost\s*,/);
  });

  it('server.ts 的 CORS 策略挂在业务路由之前（早于 setupGuideGoneRouter / static）', () => {
    const policyAt = serverSrc.indexOf('app.use(createCorsPolicyMiddleware(');
    const setupGuideAt = serverSrc.indexOf('app.use(setupGuideGoneRouter)');
    const staticAt = serverSrc.indexOf("app.use('/app', express.static");
    expect(policyAt).toBeGreaterThan(-1);
    expect(policyAt).toBeLessThan(setupGuideAt);
    expect(policyAt).toBeLessThan(staticAt);
  });

  it('docker-compose：仅 host 127.0.0.1:3000:3000 发布 + 容器内显式 SYNOVA_HOST=0.0.0.0', () => {
    expect(compose).toContain('"127.0.0.1:3000:3000"');
    expect(compose).not.toMatch(/^\s*-\s*["']3000:3000["']\s*$/m);

    const agentBlock = compose.split('  watchdog:')[0];
    expect(agentBlock).toContain('- SYNOVA_HOST=0.0.0.0');
    expect(compose.match(/SYNOVA_HOST=/g) ?? []).toHaveLength(1);
    // healthcheck 仍访问容器内 localhost（不改）
    expect(compose).toContain("fetch('http://localhost:3000/health')");
  });

  it('其余监听面（mcp / dsh sidecar）本就只绑 127.0.0.1（无遗漏入口）', () => {
    expect(read('src/mcp/http.ts')).toMatch(/\.listen\(0,\s*'127\.0\.0\.1'/);
    expect(read('src/runtime/dsh/sidecar.ts')).toMatch(/\.listen\(0,\s*'127\.0\.0\.1'/);
  });
});
