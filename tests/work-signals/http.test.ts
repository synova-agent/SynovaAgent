import { afterEach, describe, expect, it } from 'vitest';
import { startWorkSignalServer } from '../../src/work-signals/service';
import type { RunningWorkSignalServer, SafeLogEntry } from '../../src/work-signals/service';
import { mutateSourceState } from '../../src/work-signals/state';
import {
  TEST_163_CODE,
  TEST_163_USER,
  TEST_GITEA_TOKEN,
  TEST_QQ_CODE,
  TEST_QQ_USER,
  TEST_TENANT,
  TEST_TOKEN,
  baseEnvContent,
  createTempWorkspace,
  initAndAuthorize,
  loadTestEnv,
} from './helpers/fixtures';
import type { TempWorkspace } from './helpers/fixtures';
import { startFakeGiteaServer } from './helpers/fake-gitea';
import type { FakeGiteaServer, FakeGiteaReply } from './helpers/fake-gitea';
import { startFakeImapServer } from './helpers/fake-imap';
import type { FakeImapServer } from './helpers/fake-imap';

interface HttpResult {
  status: number;
  headers: Headers;
  body: any;
  text: string;
}

interface Context {
  workspace: TempWorkspace;
  service: RunningWorkSignalServer;
  logs: SafeLogEntry[];
  request: (
    path: string,
    options?: { method?: string; token?: string | null; tenant?: string | null; headers?: Record<string, string> },
  ) => Promise<HttpResult>;
  cleanup: () => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function createContext(options: {
  envContent?: string;
  authorize?: string[];
  gitea?: FakeGiteaServer;
  imapQq?: FakeImapServer;
  imap163?: FakeImapServer;
}): Promise<Context> {
  const workspace = createTempWorkspace(options.envContent ?? baseEnvContent({ giteaBaseUrl: options.gitea?.baseUrl }));
  cleanups.push(() => workspace.cleanup());
  initAndAuthorize(workspace.dataDir, options.authorize ?? []);
  const env = loadTestEnv(workspace.envFile);
  const logs: SafeLogEntry[] = [];
  const service = await startWorkSignalServer({
    dataDir: workspace.dataDir,
    env,
    port: 0,
    logger: (entry) => logs.push(entry),
    emailOptions: {
      ...(options.imapQq
        ? { 'qq-email': { endpoint: { host: '127.0.0.1', port: options.imapQq.port }, tls: { ca: options.imapQq.ca, servername: 'localhost' }, timeoutMs: 1500 } }
        : {}),
      ...(options.imap163
        ? { 'netease-163-email': { endpoint: { host: '127.0.0.1', port: options.imap163.port }, tls: { ca: options.imap163.ca, servername: 'localhost' }, timeoutMs: 1500 } }
        : {}),
    },
  });
  cleanups.push(() => service.close());

  const request: Context['request'] = async (path, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? TEST_TOKEN}`;
    if (opts.tenant !== undefined && opts.tenant !== null) headers['X-Synova-Org-Id'] = opts.tenant;
    const res = await fetch(`${service.url}${path}`, { method: opts.method ?? 'GET', headers, redirect: 'manual' });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, headers: res.headers, body, text };
  };

  return {
    workspace,
    service,
    logs,
    request,
    cleanup: async () => {
      await service.close();
    },
  };
}

async function startGitea(reply: FakeGiteaReply = { status: 200, body: [] }): Promise<FakeGiteaServer> {
  const server = await startFakeGiteaServer(() => reply);
  cleanups.push(() => server.close());
  return server;
}

async function startImap(): Promise<FakeImapServer> {
  const server = await startFakeImapServer({ user: TEST_QQ_USER, authCode: TEST_QQ_CODE, messages: [] });
  cleanups.push(() => server.close());
  return server;
}

describe('loopback HTTP 认证/租户/只读 (A1)', () => {
  it('仅绑定 127.0.0.1，且响应无 CORS 通配/安全头正确', async () => {
    const ctx = await createContext({});
    const address = ctx.service.server.address();
    expect(typeof address).toBe('object');
    if (address !== null && typeof address === 'object') {
      expect(address.address).toBe('127.0.0.1');
    }
    expect(ctx.service.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await ctx.request('/api/work-signals/v0.1/sources');
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('缺失/错误 token 401；租户头不匹配 403；匹配通过', async () => {
    const ctx = await createContext({});
    for (const token of [null, '', 'wrong-token']) {
      const res = await ctx.request('/api/work-signals/v0.1/sources', { token });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ ok: false, error: 'unauthorized' });
    }
    const basic = await ctx.request('/api/work-signals/v0.1/sources', {
      token: null,
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(basic.status).toBe(401);
    const wrongTenant = await ctx.request('/api/work-signals/v0.1/sources', { tenant: 'other-tenant' });
    expect(wrongTenant.status).toBe(403);
    expect(wrongTenant.body).toEqual({ ok: false, error: 'tenant_mismatch' });
    const rightTenant = await ctx.request('/api/work-signals/v0.1/sources', { tenant: TEST_TENANT });
    expect(rightTenant.status).toBe(200);
    for (const res of [wrongTenant, rightTenant]) {
      expect(res.text).not.toContain(TEST_TOKEN);
      expect(res.text).not.toContain(TEST_TENANT);
    }
  });

  it('POST/PUT/PATCH/DELETE/HEAD/OPTIONS → 405 且零上游调用', async () => {
    const gitea = await startGitea({ status: 200, body: [] });
    const imap = await startImap();
    const ctx = await createContext({ gitea, authorize: ['gitea-cos-pr-comments', 'qq-email'], imapQq: imap });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      for (const path of ['/api/work-signals/v0.1/sources', '/api/work-signals/v0.1/events?instanceId=gitea-cos-pr-comments']) {
        const res = await ctx.request(path, { method });
        expect(res.status).toBe(405);
        if (method !== 'HEAD') {
          expect(res.body).toEqual({ ok: false, error: 'method_not_allowed' });
        }
        expect(res.headers.get('allow')).toBe('GET');
      }
    }
    expect(gitea.requests).toHaveLength(0);
    expect(imap.connections()).toBe(0);
  });

  it('未知路由 404；未知/缺失 instance、非法参数、非法 cursor/limit 均 fail closed', async () => {
    const ctx = await createContext({});
    const unknownRoute = await ctx.request('/api/work-signals/v0.1/unknown');
    expect(unknownRoute.status).toBe(404);
    expect(unknownRoute.body).toEqual({ ok: false, error: 'not_found' });

    const cases: Array<{ path: string; status: number; error: string }> = [
      { path: '/api/work-signals/v0.1/events', status: 400, error: 'invalid_query' },
      { path: '/api/work-signals/v0.1/events?instanceId=', status: 400, error: 'invalid_query' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&extra=1', status: 400, error: 'invalid_query' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&instanceId=qq-email', status: 400, error: 'invalid_query' },
      { path: '/api/work-signals/v0.1/sources?x=1', status: 400, error: 'invalid_query' },
      { path: '/api/work-signals/v0.1/events?instanceId=unknown-source', status: 404, error: 'instance_not_found' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&limit=0', status: 400, error: 'invalid_limit' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&limit=51', status: 400, error: 'invalid_limit' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&limit=abc', status: 400, error: 'invalid_limit' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&limit=1.5', status: 400, error: 'invalid_limit' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&limit=01', status: 400, error: 'invalid_limit' },
      { path: '/api/work-signals/v0.1/events?instanceId=qq-email&cursor=garbage', status: 400, error: 'cursor_invalid' },
      { path: `/api/work-signals/v0.1/events?instanceId=qq-email&cursor=${'A'.repeat(600)}`, status: 400, error: 'cursor_invalid' },
    ];
    for (const testCase of cases) {
      const res = await ctx.request(testCase.path);
      expect(res.status).toBe(testCase.status);
      expect(res.body).toEqual({ ok: false, error: testCase.error });
    }
  });
});

describe('sources 视图与授权状态 (A1/A4)', () => {
  it('/sources 仅返回安全字段与 canonical 三条；未配置凭据显示 not_configured', async () => {
    const ctx = await createContext({
      envContent: baseEnvContent({ includeQq: false, includeGitea: false }),
      authorize: ['qq-email', 'gitea-cos-pr-comments'],
    });
    const res = await ctx.request('/api/work-signals/v0.1/sources');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.sources.map((s: any) => s.instanceId)).toEqual([
      'qq-email',
      'netease-163-email',
      'gitea-cos-pr-comments',
    ]);
    const qq = res.body.sources[0];
    expect(Object.keys(qq).sort()).toEqual([
      'authorization',
      'authorized',
      'consecutiveFailures',
      'enabled',
      'instanceId',
      'label',
      'lastAttemptAt',
      'lastOutcome',
      'lastSuccessAt',
      'sourceType',
      'status',
    ]);
    expect(qq).toEqual({
      instanceId: 'qq-email',
      sourceType: 'email',
      label: 'QQ 邮箱',
      enabled: true,
      authorized: true,
      authorization: 'authorized',
      status: 'not_configured',
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastOutcome: null,
      consecutiveFailures: 0,
    });
    expect(res.body.sources[1].status).toBe('unauthorized');
    expect(res.body.sources[2].status).toBe('not_configured');

    const text = res.text;
    expect(text).not.toContain(TEST_TOKEN);
    expect(text).not.toContain(TEST_TENANT);
    expect(text).not.toContain('imap.');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('http://');
    expect(text).not.toMatch(/"(token|password|authCode|folder|repo|config|path|url)"/i);
  });

  it('未授权/暂停/撤销/恢复：403/409/403 且零上游调用；revoke 后不调用上游', async () => {
    const gitea = await startGitea({ status: 200, body: [] });
    const ctx = await createContext({ gitea, authorize: ['gitea-cos-pr-comments'] });
    const eventsPath = '/api/work-signals/v0.1/events?instanceId=gitea-cos-pr-comments';

    // 未授权
    const unauthorized = await ctx.request('/api/work-signals/v0.1/events?instanceId=netease-163-email');
    expect(unauthorized.status).toBe(403);
    expect(unauthorized.body).toEqual({ ok: false, error: 'source_unauthorized' });

    // 正常可读
    const ok = await ctx.request(eventsPath);
    expect(ok.status).toBe(200);
    expect(gitea.requests).toHaveLength(1);

    // 暂停
    mutateSourceState(ctx.workspace.dataDir, 'gitea-cos-pr-comments', 'pause', new Date().toISOString());
    const paused = await ctx.request(eventsPath);
    expect(paused.status).toBe(409);
    expect(paused.body).toEqual({ ok: false, error: 'source_paused' });
    expect(gitea.requests).toHaveLength(1);
    const sourcesPaused = await ctx.request('/api/work-signals/v0.1/sources');
    const pausedView = sourcesPaused.body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments');
    expect(pausedView.enabled).toBe(false);
    expect(pausedView.authorized).toBe(true);
    expect(pausedView.status).toBe('paused');

    // 恢复
    mutateSourceState(ctx.workspace.dataDir, 'gitea-cos-pr-comments', 'resume', new Date().toISOString());
    const resumed = await ctx.request(eventsPath);
    expect(resumed.status).toBe(200);
    expect(gitea.requests).toHaveLength(2);

    // 撤销后零上游调用
    mutateSourceState(ctx.workspace.dataDir, 'gitea-cos-pr-comments', 'revoke', new Date().toISOString());
    const revoked = await ctx.request(eventsPath);
    expect(revoked.status).toBe(403);
    expect(revoked.body).toEqual({ ok: false, error: 'source_revoked' });
    expect(gitea.requests).toHaveLength(2);
    const sourcesRevoked = await ctx.request('/api/work-signals/v0.1/sources');
    const revokedView = sourcesRevoked.body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments');
    expect(revokedView.authorized).toBe(false);
    expect(revokedView.authorization).toBe('revoked');
    expect(revokedView.status).toBe('revoked');

    // 显式重新授权恢复
    mutateSourceState(ctx.workspace.dataDir, 'gitea-cos-pr-comments', 'authorize', new Date().toISOString());
    const reAuthorized = await ctx.request(eventsPath);
    expect(reAuthorized.status).toBe(200);
    expect(gitea.requests).toHaveLength(3);
  });

  it('无凭据 503 credentials_unavailable 且零上游调用；/sources 状态 not_configured', async () => {
    const gitea = await startGitea({ status: 200, body: [] });
    const imap = await startImap();
    const ctx = await createContext({
      gitea,
      imapQq: imap,
      authorize: ['gitea-cos-pr-comments', 'qq-email'],
      envContent: baseEnvContent({ includeGitea: false, includeQq: false }),
    });
    const giteaRes = await ctx.request('/api/work-signals/v0.1/events?instanceId=gitea-cos-pr-comments');
    expect(giteaRes.status).toBe(503);
    expect(giteaRes.body).toEqual({ ok: false, error: 'credentials_unavailable' });
    expect(gitea.requests).toHaveLength(0);
    const qqRes = await ctx.request('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(qqRes.status).toBe(503);
    expect(qqRes.body).toEqual({ ok: false, error: 'credentials_unavailable' });
    expect(imap.connections()).toBe(0);
    const sources = await ctx.request('/api/work-signals/v0.1/sources');
    expect(sources.body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments').status).toBe('not_configured');
    const logsText = JSON.stringify(ctx.logs);
    expect(logsText).not.toContain(TEST_TOKEN);
    expect(logsText).not.toContain('imap.');
    expect(logsText).not.toContain('127.0.0.1');
  });

  it('state 缺失/损坏时 503 state_unavailable（fail closed）', async () => {
    const ctx = await createContext({});
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.writeFileSync(path.join(ctx.workspace.dataDir, 'sources.json'), '{broken', { mode: 0o600 });
    const res = await ctx.request('/api/work-signals/v0.1/sources');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, error: 'state_unavailable' });
    const eventsRes = await ctx.request('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(eventsRes.status).toBe(503);
    expect(eventsRes.body).toEqual({ ok: false, error: 'state_unavailable' });
  });
});

describe('日志安全（无凭据/原文/PII/原始错误/URL）', () => {
  it('成功/失败日志仅安全字段', async () => {
    const gitea = await startGitea({ status: 500, body: { message: 'raw-secret-message alice@example.com' } });
    const ctx = await createContext({ gitea, authorize: ['gitea-cos-pr-comments'] });
    await ctx.request('/api/work-signals/v0.1/events?instanceId=gitea-cos-pr-comments');
    expect(ctx.logs.length).toBeGreaterThan(0);
    for (const entry of ctx.logs) {
      for (const key of Object.keys(entry)) {
        expect(['event', 'route', 'status', 'instanceId', 'outcome', 'count', 'hasMore', 'degraded']).toContain(key);
      }
    }
    const serialized = JSON.stringify(ctx.logs);
    expect(serialized).not.toContain(TEST_TOKEN);
    expect(serialized).not.toContain(TEST_GITEA_TOKEN);
    expect(serialized).not.toContain('raw-secret-message');
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('127.0.0.1');
    // 失败后状态 degraded
    const sources = await ctx.request('/api/work-signals/v0.1/sources');
    expect(sources.body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments').status).toBe('degraded');
    expect(sources.body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments').lastOutcome).toBe('source_unavailable');
  });
});
