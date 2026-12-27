/**
 * tests/security/sf04-dev-admin-optin.test.ts — SF-04（Gitea CompanyOS#602）
 *
 * DEV_MODE=true 不再默认自动 admin；无凭据 dev-admin 只在
 * DEV_MODE=true + SYNOVA_ALLOW_DEV_ADMIN=true + 无可用 JWT_SECRET 时保留。
 *
 * 铁律 12: 真实 jwtAuthMiddleware + mock req/res（不 mock 被测中间件）。
 * 铁律 38: 零 as any / as never。
 * 铁律 48: 每组用例均有真 expect() 断言；正常 / 拒绝 / 边界各覆盖。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';

const logCapture = vi.hoisted(() => {
  const calls: Array<{ level: string; meta?: Record<string, unknown>; msg?: unknown }> = [];
  return { calls };
});

vi.mock('@synova/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@synova/logger')>();
  const record = (level: string) => (meta?: Record<string, unknown>, msg?: unknown) => {
    logCapture.calls.push({ level, meta, msg });
  };
  return {
    ...actual,
    createLogger: () => ({
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      debug: record('debug'),
    }),
  };
});

import {
  clearRevokedTokens,
  isDevAdminOptIn,
  jwtAuthMiddleware,
  signJwtToken,
  verifyJwtToken,
  type JwtPayload,
} from '../../src/middleware/auth';

const TEST_SECRET = 'sf04-dev-admin-optin-test-secret-0123456789';

const ORIGINAL_ENV = {
  JWT_SECRET: process.env.JWT_SECRET,
  DEV_MODE: process.env.DEV_MODE,
  SYNOVA_ALLOW_DEV_ADMIN: process.env.SYNOVA_ALLOW_DEV_ADMIN,
  SYNOVA_ORG_ID: process.env.SYNOVA_ORG_ID,
};

type EnvKey = keyof typeof ORIGINAL_ENV;
type ScenarioEnv = Partial<Record<EnvKey, string>>;

/**
 * 逐例设置 env，并在 finally 中恢复到进入前的值 —— 即使断言失败也不泄漏到其它用例。
 * 缺省字段显式 delete（不能赋 undefined，Node 会将其字符串化）。
 */
async function withEnv(scenario: ScenarioEnv, fn: () => Promise<void>): Promise<void> {
  const saved: Partial<Record<EnvKey, string>> = {};
  for (const key of Object.keys(ORIGINAL_ENV) as EnvKey[]) {
    saved[key] = process.env[key];
  }
  for (const key of Object.keys(ORIGINAL_ENV) as EnvKey[]) {
    const value = scenario[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const key of Object.keys(ORIGINAL_ENV) as EnvKey[]) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

afterEach(() => {
  clearRevokedTokens();
  expect(process.env.SYNOVA_ALLOW_DEV_ADMIN).toBe(ORIGINAL_ENV.SYNOVA_ALLOW_DEV_ADMIN);
  expect(process.env.DEV_MODE).toBe(ORIGINAL_ENV.DEV_MODE);
});

interface MockAuthRequest {
  path: string;
  headers: Record<string, string>;
  auth?: JwtPayload;
}

interface MockResponse {
  statusCode?: number;
  body?: unknown;
  status: (code: number) => MockResponse;
  json: (body: unknown) => MockResponse;
}

function makeReq(headers: Record<string, string> = {}, reqPath = '/api/workspaces'): MockAuthRequest {
  return { path: reqPath, headers: { ...headers } };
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

async function invoke(req: MockAuthRequest, res: MockResponse): Promise<boolean> {
  let nextCalled = false;
  await jwtAuthMiddleware(req as unknown as Request, res as unknown as Response, () => {
    nextCalled = true;
  });
  return nextCalled;
}

function codesSince(mark: number): string[] {
  return logCapture.calls
    .slice(mark)
    .map((call) => call.meta?.code)
    .filter((code): code is string => typeof code === 'string');
}

// ════════════════════════════════════════════════════════════════
// A1 — 缺/非 true opt-in：DEV_MODE 单独不得自动 admin
// ════════════════════════════════════════════════════════════════

describe('SF-04 A1 — 无显式 opt-in 时 DEV_MODE 不再自动 admin', () => {
  it('A1a: DEV_MODE=true + 无 JWT_SECRET + 无 opt-in → 401，不 next，不注入 admin，无 grant 记录', async () => {
    await withEnv({ DEV_MODE: 'true', SYNOVA_ORG_ID: 'org-a' }, async () => {
      const mark = logCapture.calls.length;
      const req = makeReq();
      const res = makeRes();

      const nextCalled = await invoke(req, res);

      expect(nextCalled).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(res.body).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
      expect(req.auth).toBeUndefined();
      expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
    });
  });

  it.each(['false', '1', 'TRUE', 'true ', 'yes'])(
    'A1b: opt-in=%j（非严格 true）→ 401，不注入 admin，无 grant 记录',
    async (optIn) => {
      await withEnv({ DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: optIn }, async () => {
        const mark = logCapture.calls.length;
        const req = makeReq();
        const res = makeRes();

        const nextCalled = await invoke(req, res);

        expect(nextCalled).toBe(false);
        expect(res.statusCode).toBe(401);
        expect(req.auth).toBeUndefined();
        expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
      });
    },
  );

  it('A1c: 无 opt-in + 无 JWT_SECRET + 任意 Bearer → 401（不回落 admin，也不放行）', async () => {
    await withEnv({ DEV_MODE: 'true' }, async () => {
      const mark = logCapture.calls.length;
      const req = makeReq({ authorization: 'Bearer not.a.valid.token' });
      const res = makeRes();

      const nextCalled = await invoke(req, res);

      expect(nextCalled).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(req.auth).toBeUndefined();
      expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
    });
  });

  it('A1d: gate 严格判等（缺一或非字符串 true 都 false）', () => {
    expect(isDevAdminOptIn({ DEV_MODE: 'true' })).toBe(false);
    expect(isDevAdminOptIn({ SYNOVA_ALLOW_DEV_ADMIN: 'true' })).toBe(false);
    expect(isDevAdminOptIn({ DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'false' })).toBe(false);
    expect(isDevAdminOptIn({ DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: '1' })).toBe(false);
    expect(isDevAdminOptIn({ DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'TRUE' })).toBe(false);
    expect(isDevAdminOptIn({ DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'true' })).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════
// A2 — 显式 opt-in：保留旧 dev-admin 本地开发行为
// ════════════════════════════════════════════════════════════════

describe('SF-04 A2 — 显式 opt-in + DEV_MODE + 无 JWT_SECRET 保留 dev-admin 行为', () => {
  it('A2a: next 调用，req.auth 为 dev-admin / admin，有 AUTH_DEV_MODE_GRANT 留痕', async () => {
    await withEnv(
      { DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'true', SYNOVA_ORG_ID: 'org-dev' },
      async () => {
        const mark = logCapture.calls.length;
        const req = makeReq();
        const res = makeRes();

        const nextCalled = await invoke(req, res);

        expect(nextCalled).toBe(true);
        expect(res.statusCode).toBeUndefined();
        expect(req.auth?.sub).toBe('dev-admin');
        expect(req.auth?.role).toBe('admin');
        expect(req.auth?.orgId).toBe('org-dev');
        expect(codesSince(mark)).toContain('AUTH_DEV_MODE_GRANT');
      },
    );
  });

  it('A2b: opt-in 下跨 org 声明仍被拒（403，且不产生 grant 记录）', async () => {
    await withEnv(
      { DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'true', SYNOVA_ORG_ID: 'org-a' },
      async () => {
        const mark = logCapture.calls.length;
        const req = makeReq({ 'x-org-id': 'org-b' });
        const res = makeRes();

        const nextCalled = await invoke(req, res);

        expect(nextCalled).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body).toMatchObject({ code: 'CROSS_ORG_FORBIDDEN' });
        expect(req.auth).toBeUndefined();
        expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
      },
    );
  });
});

// ════════════════════════════════════════════════════════════════
// A3 — opt-in 单独不能授予 admin
// ════════════════════════════════════════════════════════════════

describe('SF-04 A3 — opt-in 不能单独绕过认证', () => {
  it('A3a: DEV_MODE=false + opt-in=true + 无 JWT_SECRET → 401', async () => {
    await withEnv({ DEV_MODE: 'false', SYNOVA_ALLOW_DEV_ADMIN: 'true' }, async () => {
      const mark = logCapture.calls.length;
      const req = makeReq();
      const res = makeRes();

      const nextCalled = await invoke(req, res);

      expect(nextCalled).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(req.auth).toBeUndefined();
      expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
    });
  });

  it('A3b: DEV_MODE 未设 + opt-in=true → 401', async () => {
    await withEnv({ SYNOVA_ALLOW_DEV_ADMIN: 'true' }, async () => {
      const req = makeReq();
      const res = makeRes();

      const nextCalled = await invoke(req, res);

      expect(nextCalled).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(req.auth).toBeUndefined();
    });
  });
});

// ════════════════════════════════════════════════════════════════
// A4 — 有效 JWT 验签路径、白名单可达性与跨 org 判定不被误伤
// ════════════════════════════════════════════════════════════════

describe('SF-04 A4 — 有效 JWT / 白名单路径保持', () => {
  it('A4a: 有有效 JWT_SECRET 时验签路径不变（即便 DEV_MODE + opt-in 都为 true）', async () => {
    await withEnv(
      { JWT_SECRET: TEST_SECRET, DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'true' },
      async () => {
        const mark = logCapture.calls.length;
        const token = signJwtToken({ sub: 'jwt-user', role: 'manager', orgId: 'org-a' });
        expect(token).toBeTruthy();
        expect(verifyJwtToken(token ?? '').payload?.sub).toBe('jwt-user');

        const req = makeReq({ authorization: `Bearer ${token ?? ''}` });
        const res = makeRes();

        const nextCalled = await invoke(req, res);

        expect(nextCalled).toBe(true);
        expect(req.auth?.sub).toBe('jwt-user');
        expect(req.auth?.role).toBe('manager');
        expect(req.auth?.orgId).toBe('org-a');
        expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
      },
    );
  });

  it('A4b: 有有效 JWT_SECRET 时 opt-in 也不得把无 Bearer 的请求变成 admin → 401', async () => {
    await withEnv(
      { JWT_SECRET: TEST_SECRET, DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'true' },
      async () => {
        const mark = logCapture.calls.length;
        const req = makeReq();
        const res = makeRes();

        const nextCalled = await invoke(req, res);

        expect(nextCalled).toBe(false);
        expect(res.statusCode).toBe(401);
        expect(req.auth).toBeUndefined();
        expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
      },
    );
  });

  it('A4c: 有有效 JWT_SECRET 时无效 Bearer → 401', async () => {
    await withEnv({ JWT_SECRET: TEST_SECRET, DEV_MODE: 'false' }, async () => {
      const req = makeReq({ authorization: 'Bearer bad.token.value' });
      const res = makeRes();

      const nextCalled = await invoke(req, res);

      expect(nextCalled).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(req.auth).toBeUndefined();
    });
  });

  it('A4d: 白名单 + 无 opt-in + 无 JWT_SECRET → 仍可达但没有 admin 身份', async () => {
    await withEnv({ DEV_MODE: 'true', SYNOVA_ORG_ID: 'org-a' }, async () => {
      const mark = logCapture.calls.length;
      const req = makeReq({}, '/api/healthz');
      const res = makeRes();

      const nextCalled = await invoke(req, res);

      expect(nextCalled).toBe(true);
      expect(res.statusCode).toBeUndefined();
      expect(req.auth).toBeUndefined();
      expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
    });
  });

  it('A4e: 白名单 + opt-in + 同 org 声明 → 放行但仍不注入 dev-admin 身份', async () => {
    await withEnv(
      { DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'true', SYNOVA_ORG_ID: 'org-a' },
      async () => {
        const mark = logCapture.calls.length;
        const req = makeReq({ 'x-org-id': 'org-a' }, '/api/healthz');
        const res = makeRes();

        const nextCalled = await invoke(req, res);

        expect(nextCalled).toBe(true);
        expect(res.statusCode).toBeUndefined();
        expect(req.auth).toBeUndefined();
        expect(codesSince(mark)).not.toContain('AUTH_DEV_MODE_GRANT');
      },
    );
  });

  it('A4f: 白名单 + opt-in + 跨 org 声明 → 仍 403（跨 org 判定保留）', async () => {
    await withEnv(
      { DEV_MODE: 'true', SYNOVA_ALLOW_DEV_ADMIN: 'true', SYNOVA_ORG_ID: 'org-a' },
      async () => {
        const req = makeReq({ 'x-org-id': 'org-b' }, '/api/healthz');
        const res = makeRes();

        const nextCalled = await invoke(req, res);

        expect(nextCalled).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body).toMatchObject({ code: 'CROSS_ORG_FORBIDDEN' });
        expect(req.auth).toBeUndefined();
      },
    );
  });

  it('A4g: 白名单 + 有效 JWT → 仍注入验签身份', async () => {
    await withEnv({ JWT_SECRET: TEST_SECRET, DEV_MODE: 'false' }, async () => {
      const token = signJwtToken({ sub: 'wl-user', role: 'ga', orgId: 'org-wl' });
      expect(token).toBeTruthy();
      const req = makeReq({ authorization: `Bearer ${token ?? ''}` }, '/api/solutions');
      const res = makeRes();

      const nextCalled = await invoke(req, res);

      expect(nextCalled).toBe(true);
      expect(req.auth?.sub).toBe('wl-user');
      expect(req.auth?.role).toBe('ga');
    });
  });
});

// ════════════════════════════════════════════════════════════════
// A5 — 测试环境 opt-in 与文档 / 生产默认值守卫
// ════════════════════════════════════════════════════════════════

describe('SF-04 A5 — vitest env / docs / 无生产默认', () => {
  const repoRoot = path.resolve(__dirname, '../..');

  it('vitest.config.ts 的 test.env 含 SYNOVA_ALLOW_DEV_ADMIN=true（与既有 DEV_MODE 同层）', () => {
    const config = readFileSync(path.join(repoRoot, 'vitest.config.ts'), 'utf8');
    expect(config).toMatch(/DEV_MODE:\s*'true',\s*SYNOVA_ALLOW_DEV_ADMIN:\s*'true'/);
  });

  it('生产源码无 SYNOVA_ALLOW_DEV_ADMIN 默认 true（缺省为未开启）', () => {
    const authSource = readFileSync(path.join(repoRoot, 'src/middleware/auth.ts'), 'utf8');
    expect(authSource).not.toMatch(/process\.env\.SYNOVA_ALLOW_DEV_ADMIN\s*=\s*['"]?true/);
    expect(authSource).not.toMatch(/SYNOVA_ALLOW_DEV_ADMIN\s*:\s*['"]true['"]/);
    expect(isDevAdminOptIn({})).toBe(false);
  });

  it('README 与 docs 说明双开关、仅本地开发和其他 SF 仍 OPEN', () => {
    const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    expect(readme).toContain('SYNOVA_ALLOW_DEV_ADMIN');
    expect(readme).toContain('JWT_SECRET');

    const doc = readFileSync(path.join(repoRoot, 'docs/sf04-dev-admin-hardening.md'), 'utf8');
    expect(doc).toContain('SF-04');
    expect(doc).toContain('SYNOVA_ALLOW_DEV_ADMIN');
    expect(doc).toContain('本地开发');
    expect(doc).toContain('仍 OPEN');
  });
});
