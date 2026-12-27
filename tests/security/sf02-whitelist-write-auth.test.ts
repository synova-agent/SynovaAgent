/**
 * tests/security/sf02-whitelist-write-auth.test.ts — SF-02（Gitea CompanyOS#603）
 *
 * 判据源：DEV DOC V5 `SYNOVA-SF02-WHITELIST-WRITE-AUTH-1A` §1 / §7 A1–A5。
 *
 * 目标：`/api/sentinel/*` 只有 GET/HEAD 仍在白名单；所有其它 method 走正常 JWT
 * 分支。`/api/ontology/ingest` 从白名单移除（任何 method 都必须认证）。
 * 只修 authentication gate —— 不改 role/RBAC/IAM（SF-07 仍 OPEN）。
 *
 * 铁律 12: 用真实 `jwtAuthMiddleware` / `signJwtToken`，只 mock 最小 req/res.
 * 铁律 38: 零 `as any` / `as never`。
 * 铁律 48: 每条用例均有真断言（正常 / 拒绝 / 边界）。
 */
import { describe, it, expect } from 'vitest';
import type { Request, Response } from 'express';
import {
  clearRevokedTokens,
  isWhitelisted,
  jwtAuthMiddleware,
  signJwtToken,
  type JwtPayload,
} from '../../src/middleware/auth';

const TEST_SECRET = 'sf02-whitelist-auth-test-secret-0123456789';

const ORIGINAL_ENV = {
  DEV_MODE: process.env.DEV_MODE,
  JWT_SECRET: process.env.JWT_SECRET,
  SYNOVA_ORG_ID: process.env.SYNOVA_ORG_ID,
};
type EnvKey = keyof typeof ORIGINAL_ENV;

/**
 * 逐例设置生产姿态 env（DEV_MODE=false + 强 JWT_SECRET），并在 finally 中恢复到
 * 进入前的值 —— 断言失败也不把 env 泄漏到同文件后续用例。
 */
async function withProdEnv(fn: () => Promise<void>): Promise<void> {
  const saved: Partial<Record<EnvKey, string>> = {};
  for (const key of Object.keys(ORIGINAL_ENV) as EnvKey[]) saved[key] = process.env[key];
  process.env.DEV_MODE = 'false';
  process.env.JWT_SECRET = TEST_SECRET;
  process.env.SYNOVA_ORG_ID = 'inst-org';
  clearRevokedTokens();
  try {
    await fn();
  } finally {
    for (const key of Object.keys(ORIGINAL_ENV) as EnvKey[]) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearRevokedTokens();
  }
}

interface MockAuthRequest {
  path: string;
  method: string;
  headers: Record<string, string>;
  auth?: JwtPayload;
}

interface MockResponse {
  statusCode?: number;
  body?: unknown;
  status: (code: number) => MockResponse;
  json: (body: unknown) => MockResponse;
}

interface ProbeResult {
  nextCalled: boolean;
  statusCode?: number;
  body?: unknown;
  auth?: JwtPayload;
}

function makeRes(): MockResponse {
  const res: MockResponse = {
    statusCode: undefined,
    body: undefined,
    status: () => res,
    json: () => res,
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  return res;
}

/** 用真实 jwtAuthMiddleware 打一条最小 mock req/res，返回可断言的观测面。 */
async function probe(
  path: string,
  method: string,
  headers: Record<string, string> = {},
): Promise<ProbeResult> {
  const req: MockAuthRequest = { path, method, headers: { ...headers } };
  const res = makeRes();
  let nextCalled = false;
  await jwtAuthMiddleware(req as unknown as Request, res as unknown as Response, () => {
    nextCalled = true;
  });
  return { nextCalled, statusCode: res.statusCode, body: res.body, auth: req.auth };
}

/** 研究点名的三个 sentinel 写点 + ontology ingest（A1/A2/A3）。 */
const AUTH_REQUIRED_WRITES: ReadonlyArray<readonly [string, string]> = [
  ['/api/sentinel/run/s1', 'POST'],
  ['/api/sentinel/tickets/t1/transition', 'POST'],
  ['/api/sentinel/alerts/a1/action', 'POST'],
  ['/api/ontology/ingest', 'POST'],
];

// ════════════════════════════════════════════════════════════════
// A1 / A2 — 匿名写路由：401，next 不调用，不注入 req.auth
// ════════════════════════════════════════════════════════════════

describe('SF-02 A1/A2 — 匿名写路由 → 401，before handler（next 不调用）', () => {
  it.each(AUTH_REQUIRED_WRITES)('匿名 POST %s → 401；next 不调用；无 req.auth', async (path, method) => {
    await withProdEnv(async () => {
      const r = await probe(path, method);
      expect(r.nextCalled).toBe(false);
      expect(r.statusCode).toBe(401);
      expect(r.body).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(r.auth).toBeUndefined();
    });
  });

  it.each(AUTH_REQUIRED_WRITES)('无效 Bearer（POST %s）→ 401；不 next；无 req.auth', async (path, method) => {
    await withProdEnv(async () => {
      const r = await probe(path, method, { authorization: 'Bearer not.a.valid.jwt' });
      expect(r.nextCalled).toBe(false);
      expect(r.statusCode).toBe(401);
      expect(r.body).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(r.auth).toBeUndefined();
    });
  });

  it.each(AUTH_REQUIRED_WRITES)('空 Bearer（POST %s）→ 401；不 next', async (path, method) => {
    await withProdEnv(async () => {
      const r = await probe(path, method, { authorization: 'Bearer ' });
      expect(r.nextCalled).toBe(false);
      expect(r.statusCode).toBe(401);
      expect(r.auth).toBeUndefined();
    });
  });
});

// ════════════════════════════════════════════════════════════════
// A5 — method / 尾斜杠 / 后缀写不绕过；合法身份跨 org 仍 403
// ════════════════════════════════════════════════════════════════

describe('SF-02 A5 — 非 GET/HEAD 写方法不因尾斜杠或后缀回落白名单', () => {
  it.each([
    ['/api/sentinel/run/s1/', 'POST'],
    ['/api/sentinel/tickets/t1/transition/', 'POST'],
    ['/api/sentinel/alerts/a1/action/', 'POST'],
    ['/api/sentinel/run/s1.html', 'POST'],
    ['/api/sentinel/tickets/t1/transition.js', 'POST'],
    ['/api/sentinel/run/s1', 'PUT'],
    ['/api/sentinel/tickets/t1/transition', 'PATCH'],
    ['/api/sentinel/alerts/a1/action', 'DELETE'],
  ])('匿名 %s %s → 401（不进白名单/不 next）', async (path, method) => {
    await withProdEnv(async () => {
      const r = await probe(path, method);
      expect(r.nextCalled).toBe(false);
      expect(r.statusCode).toBe(401);
      expect(r.body).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(r.auth).toBeUndefined();
    });
  });

  it('合法 JWT + x-org-id 跨 org → 403 CROSS_ORG_FORBIDDEN（不 next、不注入 auth）', async () => {
    await withProdEnv(async () => {
      const token = signJwtToken({ sub: 'u-sf02', role: 'admin', orgId: 'org-a' });
      if (token === null) throw new Error('signJwtToken 返回 null（JWT_SECRET 未生效）');
      for (const [path, method] of AUTH_REQUIRED_WRITES) {
        const r = await probe(path, method, {
          authorization: `Bearer ${token}`,
          'x-org-id': 'org-b',
        });
        expect(r.nextCalled).toBe(false);
        expect(r.statusCode).toBe(403);
        expect(r.body).toMatchObject({ ok: false, code: 'CROSS_ORG_FORBIDDEN' });
        expect(r.auth).toBeUndefined();
      }
    });
  });
});

// ════════════════════════════════════════════════════════════════
// A3 — 同四处 + 合法 JWT：走正常认证分支，next + req.auth 来自 token
// ════════════════════════════════════════════════════════════════

describe('SF-02 A3 — 同四处合法 JWT → next，req.auth 来自验签 payload', () => {
  it.each(AUTH_REQUIRED_WRITES)('合法 JWT POST %s → next；req.auth = token 身份', async (path, method) => {
    await withProdEnv(async () => {
      const token = signJwtToken({ sub: 'u-sf02', role: 'employee', orgId: 'org-a' });
      if (token === null) throw new Error('signJwtToken 返回 null（JWT_SECRET 未生效）');
      const r = await probe(path, method, { authorization: `Bearer ${token}` });
      expect(r.nextCalled).toBe(true);
      expect(r.statusCode).toBeUndefined();
      expect(r.auth).toMatchObject({ sub: 'u-sf02', role: 'employee', orgId: 'org-a' });
      expect(typeof r.auth?.jti).toBe('string');
    });
  });

  it('合法 JWT + 同 org x-org-id → next（跨 org 规则未误伤同组织）', async () => {
    await withProdEnv(async () => {
      const token = signJwtToken({ sub: 'u-sf02', role: 'admin', orgId: 'org-a' });
      if (token === null) throw new Error('signJwtToken 返回 null（JWT_SECRET 未生效）');
      const r = await probe('/api/sentinel/run/s1', 'POST', {
        authorization: `Bearer ${token}`,
        'x-org-id': 'org-a',
      });
      expect(r.nextCalled).toBe(true);
      expect(r.statusCode).toBeUndefined();
      expect(r.auth?.orgId).toBe('org-a');
    });
  });
});

// ════════════════════════════════════════════════════════════════
// A4 — GET/HEAD sentinel 与其他只读白名单保持
// ════════════════════════════════════════════════════════════════

describe('SF-02 A4 — 其他白名单读路径不变', () => {
  it.each([
    ['/api/sentinel/metrics/readings', 'GET'],
    ['/api/sentinel/tickets', 'GET'],
    ['/api/sentinel/tickets', 'HEAD'],
    ['/api/sentinel/reports', 'GET'],
    ['/api/ontology/graph/org-a', 'GET'],
    ['/api/ontology/graph/org-a.html', 'GET'],
    ['/api/knowledge/ask', 'GET'],
    ['/api/healthz', 'GET'],
    ['/api/auth/login', 'GET'],
  ])('匿名 %s %s → 仍白名单（next 调用，无 401）', async (path, method) => {
    await withProdEnv(async () => {
      const r = await probe(path, method);
      expect(r.nextCalled).toBe(true);
      expect(r.statusCode).toBeUndefined();
      expect(r.auth).toBeUndefined();
    });
  });

  it('D947 保持：只读白名单路径带有效 Bearer 仍会验签并注入 req.auth', async () => {
    await withProdEnv(async () => {
      const token = signJwtToken({ sub: 'u-read', role: 'employee', orgId: 'org-a' });
      if (token === null) throw new Error('signJwtToken 返回 null（JWT_SECRET 未生效）');
      const r = await probe('/api/sentinel/tickets', 'GET', { authorization: `Bearer ${token}` });
      expect(r.nextCalled).toBe(true);
      expect(r.auth).toMatchObject({ sub: 'u-read', role: 'employee', orgId: 'org-a' });
    });
  });

  it('GET/HEAD sentinel 带无效 Bearer 仍照旧放行（白名单=不要求认证，不因凭据问题拦）', async () => {
    await withProdEnv(async () => {
      const r = await probe('/api/sentinel/tickets', 'GET', { authorization: 'Bearer not.valid.jwt' });
      expect(r.nextCalled).toBe(true);
      expect(r.statusCode).toBeUndefined();
      expect(r.auth).toBeUndefined();
    });
  });

  it('非白名单路径不受影响：GET /api/workspaces 匿名 → 401', async () => {
    await withProdEnv(async () => {
      const r = await probe('/api/workspaces', 'GET');
      expect(r.nextCalled).toBe(false);
      expect(r.statusCode).toBe(401);
    });
  });
});

// ════════════════════════════════════════════════════════════════
// isWhitelisted 纯函数：method 判据的判别力（不是仅看措辞）
// ════════════════════════════════════════════════════════════════

describe('SF-02 isWhitelisted(path, method) — 方法判据与 ontology ingest 收口', () => {
  it('sentinel: 仅 GET/HEAD 命中白名单（含嵌套/尾斜杠/后缀写法）', () => {
    for (const path of [
      '/api/sentinel/run/s1',
      '/api/sentinel/tickets/t1/transition',
      '/api/sentinel/alerts/a1/action',
      '/api/sentinel/run/s1/',
      '/api/sentinel/run/s1.html',
    ]) {
      expect(isWhitelisted(path, 'GET')).toBe(true);
      expect(isWhitelisted(path, 'HEAD')).toBe(true);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(isWhitelisted(path, method)).toBe(false);
      }
    }
  });

  it('/api/ontology/ingest: 任何 method 都不再白名单', () => {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isWhitelisted('/api/ontology/ingest', method)).toBe(false);
    }
  });

  it('其他白名单路径保持（method 不影响既有 read 白名单）', () => {
    expect(isWhitelisted('/api/ontology/graph/org-a', 'GET')).toBe(true);
    expect(isWhitelisted('/api/ontology/graph/org-a.html', 'GET')).toBe(true);
    expect(isWhitelisted('/api/knowledge/ask', 'GET')).toBe(true);
    expect(isWhitelisted('/api/healthz', 'GET')).toBe(true);
    expect(isWhitelisted('/api/auth/login', 'POST')).toBe(true);
    expect(isWhitelisted('/api/workspaces', 'GET')).toBe(false);
  });
});
