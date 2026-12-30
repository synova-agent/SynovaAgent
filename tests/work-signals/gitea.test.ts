import { afterEach, describe, expect, it } from 'vitest';
import { CredentialsError, UpstreamError } from '../../src/work-signals/errors';
import { fetchGiteaPrComments } from '../../src/work-signals/gitea-connector';
import { startFakeGiteaServer } from './helpers/fake-gitea';
import type { FakeGiteaServer, RecordedRequest } from './helpers/fake-gitea';

const TOKEN = 'test-gitea-token-0123456789';
const REPO = 'synova-agent/COS' as const;

const servers: FakeGiteaServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

function connection(baseUrl: string) {
  return {
    baseUrl,
    repo: REPO,
    token: TOKEN,
    instanceId: 'gitea-cos-pr-comments' as const,
  };
}

function pr(number: number, extra: Record<string, unknown> = {}) {
  return {
    number,
    state: 'open',
    base: { repo: { full_name: REPO } },
    ...extra,
  };
}

function comment(id: number, login: string, body: string | null, createdAt: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    user: { login, id: 999, email: 'hidden@example.com' },
    body,
    created_at: createdAt,
    updated_at: createdAt,
    html_url: 'https://should-not-return.example/pr/1#c',
    ...extra,
  };
}

interface Fixture {
  pulls?: unknown[];
  conversation?: Record<number, unknown[]>;
  review?: Record<number, unknown[]>;
  override?: (req: RecordedRequest) => { status?: number; body?: unknown; rawBody?: string; hang?: boolean; delayMs?: number } | undefined;
}

async function startFixture(fixture: Fixture): Promise<FakeGiteaServer> {
  const server = await startFakeGiteaServer((req) => {
    const override = fixture.override?.(req);
    if (override) return override;
    if (req.method !== 'GET') return { status: 405, body: { message: 'no writes' } };
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const path = parsed.pathname;
    const expectedPrefix = `/api/v1/repos/${REPO}`;
    if (!path.startsWith(expectedPrefix)) return { status: 404, body: { message: 'wrong repo' } };
    if (path === `${expectedPrefix}/pulls`) {
      return { status: 200, body: fixture.pulls ?? [] };
    }
    const issueComments = new RegExp(`^${expectedPrefix}/issues/(\\d+)/comments$`).exec(path);
    if (issueComments) {
      const prNumber = Number.parseInt(issueComments[1], 10);
      return { status: 200, body: fixture.conversation?.[prNumber] ?? [] };
    }
    const reviewComments = new RegExp(`^${expectedPrefix}/pulls/(\\d+)/comments$`).exec(path);
    if (reviewComments) {
      const prNumber = Number.parseInt(reviewComments[1], 10);
      return { status: 200, body: fixture.review?.[prNumber] ?? [] };
    }
    return { status: 404, body: { message: 'not found' } };
  });
  servers.push(server);
  return server;
}

describe('gitea 只读连接器 (A2)', () => {
  it('规范化 PR 对话/review 评论：字段/顺序键/清洗/短摘录≤200/无全文与 URL', async () => {
    const longBody = `<div>${'正文'.repeat(150)}<script>evil()</script><a href="https://secret.example/x">link</a></div>`;
    const server = await startFixture({
      pulls: [pr(12), pr(11)],
      conversation: {
        12: [comment(1001, 'alice', longBody, '2026-12-30T02:00:00Z'), comment(1002, 'bob', 'plain comment', '2026-12-30T01:00:00Z')],
        11: [comment(1003, 'carol', 'older PR comment', '2026-12-29T10:00:00Z')],
      },
      review: {
        12: [comment(2001, 'dave', '<b>review</b> note &amp; more', '2026-12-30T03:00:00Z', { pull_number: 12 })],
        11: [comment(2002, 'erin', 'old review', '2026-12-29T11:00:00Z', { pull_number: 11 })],
      },
    });

    const result = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    expect(result.degraded).toBe(false);
    expect(result.events).toHaveLength(5);

    const kinds = new Map(result.events.map((e) => [e.sourceRef instanceof Object ? (e.sourceRef as { commentId: string }).commentId : '', e]));
    const longEvent = kinds.get('1001');
    expect(longEvent).toBeDefined();
    expect(longEvent?.eventId).toMatch(/^[0-9a-f]{64}$/);
    expect(longEvent?.sourceType).toBe('gitea_pr_comment');
    expect(longEvent?.sourceInstanceRef).toBe('gitea-cos-pr-comments');
    expect(longEvent?.kind).toBe('gitea.pr.conversation_comment');
    expect(longEvent?.occurredAt).toBe('2026-12-30T02:00:00.000Z');
    expect(longEvent?.sourceRef).toEqual({
      provider: 'gitea',
      repo: REPO,
      pullNumber: 12,
      commentType: 'conversation',
      commentId: '1001',
    });
    expect(longEvent?.content.author).toBe('alice');
    expect(Array.from(longEvent?.content.excerpt ?? '')).toHaveLength(200);
    expect(longEvent?.content.excerpt).toBe('正文'.repeat(100));

    const reviewEvent = kinds.get('2001');
    expect(reviewEvent?.kind).toBe('gitea.pr.review_comment');
    expect(reviewEvent?.sourceRef).toEqual({
      provider: 'gitea',
      repo: REPO,
      pullNumber: 12,
      commentType: 'review',
      commentId: '2001',
    });
    expect(reviewEvent?.content).toEqual({ author: 'dave', excerpt: 'review note & more' });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('evil()');
    expect(serialized).not.toContain('secret.example');
    expect(serialized).not.toContain('hidden@example.com');
    expect(serialized).not.toContain('should-not-return');
    expect(serialized).not.toContain('html_url');
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(REPO.replace('/', '%2F'));

    // 仅 GET、仅 synova-agent/COS、有界参数
    expect(server.requests.every((r) => r.method === 'GET')).toBe(true);
    for (const req of server.requests) {
      expect(req.url).toMatch(/^\/api\/v1\/repos\/synova-agent\/COS\//);
      expect(req.headers.authorization).toBe(`token ${TOKEN}`);
    }
    expect(server.requests.some((r) => r.url === `/api/v1/repos/${REPO}/pulls?state=all&sort=updated&limit=20&page=1`)).toBe(true);
    expect(server.requests.some((r) => r.url === `/api/v1/repos/${REPO}/issues/12/comments?limit=50&page=1`)).toBe(true);
    expect(server.requests.some((r) => r.url === `/api/v1/repos/${REPO}/pulls/12/comments?limit=50&page=1`)).toBe(true);
    // 每个声明 PR 恰好 2 次评论请求
    expect(server.requests.filter((r) => r.url.includes('/comments')).length).toBe(4);
  });

  it('重复调用 eventId 稳定；新增评论产生新事件且旧事件不重复', async () => {
    const fixture: Fixture = {
      pulls: [pr(5)],
      conversation: { 5: [comment(1, 'u1', 'first', '2026-12-30T00:00:00Z')] },
      review: { 5: [] },
    };
    const server = await startFixture(fixture);
    const first = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    const second = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    expect(second.events.map((e) => e.eventId)).toEqual(first.events.map((e) => e.eventId));

    fixture.conversation = {
      5: [comment(1, 'u1', 'first', '2026-12-30T00:00:00Z'), comment(2, 'u2', 'second', '2026-12-30T00:01:00Z')],
    };
    const third = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    expect(third.events).toHaveLength(2);
    expect(new Set(third.events.map((e) => e.eventId)).size).toBe(2);
    expect(third.events.map((e) => e.content.excerpt).sort()).toEqual(['first', 'second']);
  });

  it('有界窗口：最多 20 个 PR、总评论 ≤200、每类每 PR limit=50', async () => {
    const pulls = Array.from({ length: 30 }, (_, i) => pr(100 - i));
    const conversation: Record<number, unknown[]> = {};
    const review: Record<number, unknown[]> = {};
    for (const item of pulls) {
      const n = item.number;
      conversation[n] = Array.from({ length: 12 }, (_, i) =>
        comment(n * 1000 + i, `user${i}`, `conversation ${n}-${i}`, '2026-12-30T00:00:00Z'),
      );
      review[n] = Array.from({ length: 12 }, (_, i) =>
        comment(n * 1000 + 500 + i, `reviewer${i}`, `review ${n}-${i}`, '2026-12-30T00:00:00Z', { pull_number: n }),
      );
    }
    const server = await startFixture({ pulls, conversation, review });
    const result = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    expect(result.events).toHaveLength(200);
    const pullsRequest = server.requests.find((r) => r.url.includes('/pulls?'));
    expect(pullsRequest?.url).toContain('limit=20');
    // 达到 200 评论上限后停止请求后续 PR 评论
    expect(server.requests.length).toBeLessThan(30);
    for (const req of server.requests) {
      if (req.url.includes('/comments')) expect(req.url).toContain('limit=50');
    }
  });

  it('过滤其他仓库 PR（base.repo 不匹配）并显式 degraded', async () => {
    const server = await startFixture({
      pulls: [pr(1), pr(2, { base: { repo: { full_name: 'synova-agent/Other' } } })],
      conversation: { 1: [], 2: [comment(9, 'u', 'must not appear', '2026-12-30T00:00:00Z')] },
      review: { 1: [], 2: [] },
    });
    const result = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    expect(result.events).toEqual([]);
    expect(result.degraded).toBe(true);
    expect(result.degradedCode).toBe('partial_content_unavailable');
    expect(server.requests.some((r) => r.url.includes('/issues/2/'))).toBe(false);
  });

  it('评论 body/author 缺失时不伪造内容并 degraded', async () => {
    const server = await startFixture({
      pulls: [pr(3)],
      conversation: {
        3: [
          { id: 7, user: { login: 'ok-user' }, body: null, created_at: '2026-12-30T00:00:00Z' },
          { id: 8, body: 'no user field', created_at: '2026-12-30T00:01:00Z' },
          { id: 9, user: { login: 'x'.repeat(100) }, body: '', created_at: 'not-a-date' },
          { id: 10, user: { login: 'malformed-date' }, body: 'ok', created_at: 'bad', updated_at: 'bad' },
        ],
      },
      review: { 3: [{ id: 'uuid-1' }] },
    });
    const result = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    expect(result.degraded).toBe(true);
    expect(result.degradedCode).toBe('partial_content_unavailable');
    const byId = new Map(result.events.map((e) => [e.sourceRef.commentId, e]));
    expect(byId.get('7')?.content.excerpt).toBeUndefined();
    expect(byId.get('7')?.content.author).toBe('ok-user');
    expect(byId.get('8')?.content.author).toBeUndefined();
    expect(byId.get('9')?.content.author).toBe('x'.repeat(64));
    expect(byId.get('9')?.content.excerpt).toBeUndefined();
    expect(byId.get('9')?.occurredAt).toBe('1970-01-01T00:00:00.000Z');
    expect(byId.get('10')?.occurredAt).toBe('1970-01-01T00:00:00.000Z');
    expect(byId.get('uuid-1')?.kind).toBe('gitea.pr.review_comment');
  });
});

describe('gitea 失败/降级安全码 (A2 负例)', () => {
  it('429 → source_rate_limited；5xx/非法 JSON/重定向 → source_unavailable；不泄漏原始响应', async () => {
    const cases: Array<{ override: Fixture['override']; code: string }> = [
      { override: () => ({ status: 429, body: { message: 'rate limited raw secret' } }), code: 'source_rate_limited' },
      { override: () => ({ status: 500, body: { message: 'stack trace secret' } }), code: 'source_unavailable' },
      { override: () => ({ status: 401, body: { message: 'bad token raw' } }), code: 'source_unavailable' },
      { override: () => ({ status: 200, rawBody: '{not json' }), code: 'source_unavailable' },
      { override: () => ({ status: 200, body: { not: 'array' } }), code: 'source_unavailable' },
      { override: () => ({ status: 302, body: { message: 'redirected' } }), code: 'source_unavailable' },
    ];
    for (const testCase of cases) {
      const server = await startFixture({ override: testCase.override });
      try {
        await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 1000 });
        expect.unreachable('expected UpstreamError');
      } catch (error) {
        expect(error).toBeInstanceOf(UpstreamError);
        expect((error as UpstreamError).code).toBe(testCase.code);
        expect((error as Error).message).toBe(testCase.code);
        expect((error as Error).message).not.toContain('secret');
        expect((error as Error).message).not.toContain(TOKEN);
      }
    }
  });

  it('超时 → source_unavailable，且不打印/返回 URL 或原始错误', async () => {
    const server = await startFixture({ override: () => ({ hang: true }) });
    const startedAt = Date.now();
    try {
      await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 120 });
      expect.unreachable('expected UpstreamError');
    } catch (error) {
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as UpstreamError).code).toBe('source_unavailable');
      expect((error as Error).message).toBe('source_unavailable');
    }
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('部分 PR 评论请求失败 → 200 degraded，保留已取得的安全事件', async () => {
    const server = await startFixture({
      pulls: [pr(1), pr(2)],
      conversation: { 1: [comment(11, 'u1', 'ok', '2026-12-30T00:00:00Z')], 2: [] },
      review: { 1: [], 2: [] },
      override: (req) => (req.url.includes('/issues/2/comments') ? { status: 500, body: { message: 'boom' } } : undefined),
    });
    const result = await fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 });
    expect(result.events).toHaveLength(1);
    expect(result.degraded).toBe(true);
    expect(result.degradedCode).toBe('partial_content_unavailable');
  });

  it('全部评论请求失败 → source_unavailable（不假成功空 200）', async () => {
    const server = await startFixture({
      pulls: [pr(1)],
      conversation: { 1: [] },
      review: { 1: [] },
      override: (req) => (req.url.includes('/comments') ? { status: 500, body: {} } : undefined),
    });
    await expect(fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 })).rejects.toMatchObject({
      code: 'source_unavailable',
    });
  });

  it('评论请求中任一 429 → source_rate_limited', async () => {
    const server = await startFixture({
      pulls: [pr(1)],
      conversation: { 1: [comment(1, 'u', 'ok', '2026-12-30T00:00:00Z')] },
      review: { 1: [] },
      override: (req) => (req.url.includes('/pulls/1/comments?') ? { status: 429, body: { message: 'slow down' } } : undefined),
    });
    await expect(fetchGiteaPrComments(connection(server.baseUrl), { timeoutMs: 2000 })).rejects.toMatchObject({
      code: 'source_rate_limited',
    });
  });

  it('凭据缺失/非法 token/repo/baseUrl 在请求前 fail closed', async () => {
    const server = await startFixture({ pulls: [] });
    await expect(
      fetchGiteaPrComments({ ...connection(server.baseUrl), token: '' }, { timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(CredentialsError);
    await expect(
      fetchGiteaPrComments({ ...connection(server.baseUrl), token: 'bad\r\ntoken' }, { timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(CredentialsError);
    await expect(
      fetchGiteaPrComments({ ...connection(server.baseUrl), repo: 'synova-agent/Other' as typeof REPO }, { timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(CredentialsError);
    await expect(
      fetchGiteaPrComments(connection('http://example.com:3000'), { timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'source_unavailable' });
    expect(server.requests).toHaveLength(0);
  });
});
