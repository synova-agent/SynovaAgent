import { afterEach, describe, expect, it } from 'vitest';
import { encodeCursor } from '../../src/work-signals/cursor';
import { startWorkSignalServer } from '../../src/work-signals/service';
import type { RunningWorkSignalServer, SafeLogEntry } from '../../src/work-signals/service';
import { mutateSourceState } from '../../src/work-signals/state';
import {
  TEST_163_CODE,
  TEST_163_USER,
  TEST_GITEA_TOKEN,
  TEST_QQ_CODE,
  TEST_QQ_USER,
  TEST_TOKEN,
  baseEnvContent,
  createTempWorkspace,
  initAndAuthorize,
  loadTestEnv,
} from './helpers/fixtures';
import type { TempWorkspace } from './helpers/fixtures';
import { startFakeGiteaServer } from './helpers/fake-gitea';
import type { FakeGiteaReply, FakeGiteaServer } from './helpers/fake-gitea';
import { startFakeImapServer } from './helpers/fake-imap';
import type { FakeImapServer } from './helpers/fake-imap';

interface HttpResult {
  status: number;
  body: any;
  text: string;
}

interface Context {
  workspace: TempWorkspace;
  service: RunningWorkSignalServer;
  logs: SafeLogEntry[];
  get: (path: string) => Promise<HttpResult>;
  cleanup: () => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function pr(number: number) {
  return { number, state: 'open', base: { repo: { full_name: 'synova-agent/COS' } } };
}

function comment(id: number, login: string, body: string, createdAt: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    user: { login },
    body,
    created_at: createdAt,
    updated_at: createdAt,
    ...extra,
  };
}

async function startService(options: {
  envContent?: string;
  authorize?: string[];
  giteaReply?: FakeGiteaReply;
  giteaHandler?: (req: { method: string; url: string }) => FakeGiteaReply | undefined;
  imapQq?: FakeImapServer;
  imap163?: FakeImapServer;
}): Promise<Context & { gitea?: FakeGiteaServer }> {
  let gitea: FakeGiteaServer | undefined;
  if (options.giteaHandler || options.giteaReply) {
    const handler = options.giteaHandler ?? (() => options.giteaReply);
    gitea = await startFakeGiteaServer((req) => handler(req));
    cleanups.push(() => gitea!.close());
  }
  const workspace = createTempWorkspace(
    options.envContent ?? baseEnvContent({ giteaBaseUrl: gitea?.baseUrl }),
  );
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
  const get: Context['get'] = async (path) => {
    const res = await fetch(`${service.url}${path}`, { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body, text };
  };
  return {
    workspace,
    service,
    logs,
    get,
    gitea,
    cleanup: async () => {
      await service.close();
    },
  };
}

const EVENTS = '/api/work-signals/v0.1/events?instanceId=gitea-cos-pr-comments';

describe('Gitea events 端到端：排序/去重/游标/分页/窗口降级 (A2)', () => {
  it('按 (occurredAt,eventId) 升序、最小字段、observedAt 统一、无原文/URL/凭据', async () => {
    const fixture = {
      pulls: [pr(9)],
      conversation: new Map<number, unknown[]>([
        [9, [
          comment(1, 'alice', 'first comment', '2026-12-30T01:00:00Z'),
          comment(2, 'bob', '<p>same time B</p>', '2026-12-30T02:00:00Z'),
          comment(3, 'carol', 'same time C', '2026-12-30T02:00:00Z'),
          comment(4, 'dave', 'earliest comment', '2026-12-30T00:30:00Z'),
        ]],
      ]),
      review: new Map<number, unknown[]>([
        [9, [comment(5, 'erin', `${'R'.repeat(260)}`, '2026-12-30T02:00:00Z', { pull_number: 9 })]],
      ]),
    };
    // 简单闭包路由：按 URL 精确匹配
    const handler = (req: { method: string; url: string }): FakeGiteaReply | undefined => {
      if (req.method !== 'GET') return { status: 405, body: {} };
      if (req.url === '/api/v1/repos/synova-agent/COS/pulls?state=all&sort=updated&limit=20&page=1') {
        return { status: 200, body: fixture.pulls };
      }
      if (req.url === '/api/v1/repos/synova-agent/COS/issues/9/comments?limit=50&page=1') {
        return { status: 200, body: fixture.conversation.get(9) };
      }
      if (req.url === '/api/v1/repos/synova-agent/COS/pulls/9/comments?limit=50&page=1') {
        return { status: 200, body: fixture.review.get(9) };
      }
      return { status: 404, body: {} };
    };
    const ctx = await startService({ authorize: ['gitea-cos-pr-comments'], giteaHandler: handler });
    const res = await ctx.get(EVENTS);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.degraded).toBe(false);
    expect(res.body.degradedCode).toBeUndefined();
    expect(res.body.hasMore).toBe(false);
    expect(res.body.nextCursor).toEqual(expect.any(String));
    expect(res.body.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(res.body.events).toHaveLength(5);

    const events = res.body.events;
    for (let i = 1; i < events.length; i += 1) {
      const prev = events[i - 1];
      const cur = events[i];
      const ordered = prev.occurredAt < cur.occurredAt || (prev.occurredAt === cur.occurredAt && prev.eventId <= cur.eventId);
      expect(ordered).toBe(true);
    }
    expect(events[0].sourceRef.commentId).toBe('4');
    expect(events[1].sourceRef.commentId).toBe('1');
    expect(events[0].occurredAt).toBe('2026-12-30T00:30:00.000Z');
    const sameTime = events.filter((e: any) => e.occurredAt === '2026-12-30T02:00:00.000Z');
    expect(sameTime.map((e: any) => e.eventId)).toEqual([...sameTime.map((e: any) => e.eventId)].sort());
    for (const event of events) {
      expect(event.eventId).toMatch(/^[0-9a-f]{64}$/);
      expect(event.observedAt).toBe(res.body.observedAt);
      expect(event.sourceType).toBe('gitea_pr_comment');
      expect(event.sourceInstanceRef).toBe('gitea-cos-pr-comments');
      expect(event.kind).toMatch(/^gitea\.pr\.(conversation|review)_comment$/);
      expect(Object.keys(event).sort()).toEqual([
        'content',
        'eventId',
        'kind',
        'observedAt',
        'occurredAt',
        'sourceInstanceRef',
        'sourceRef',
        'sourceType',
      ]);
      expect(Array.from(event.content.excerpt ?? '').length).toBeLessThanOrEqual(200);
    }
    const reviewEvent = events.find((e: any) => e.sourceRef.commentId === '5');
    expect(reviewEvent.content.excerpt).toBe('R'.repeat(200));
    const text = res.text;
    expect(text).not.toContain(TEST_GITEA_TOKEN);
    expect(text).not.toContain(TEST_TOKEN);
    expect(text).not.toContain('http://');
    expect(text).not.toContain('pull_request_url');
    expect(text).not.toContain('R'.repeat(201));

    // 分页：limit=2 → 2+2+1，无重复，末页后 cursor 保留
    const page1 = await ctx.get(`${EVENTS}&limit=2`);
    expect(page1.body.events).toHaveLength(2);
    expect(page1.body.hasMore).toBe(true);
    const c1 = page1.body.nextCursor;
    expect(c1.length).toBeLessThanOrEqual(512);
    const page2 = await ctx.get(`${EVENTS}&limit=2&cursor=${encodeURIComponent(c1)}`);
    expect(page2.body.events).toHaveLength(2);
    expect(page2.body.hasMore).toBe(true);
    const c2 = page2.body.nextCursor;
    const page3 = await ctx.get(`${EVENTS}&limit=2&cursor=${encodeURIComponent(c2)}`);
    expect(page3.body.events).toHaveLength(1);
    expect(page3.body.hasMore).toBe(false);
    const c3 = page3.body.nextCursor;
    const allIds = [...page1.body.events, ...page2.body.events, ...page3.body.events].map((e: any) => e.eventId);
    expect(new Set(allIds).size).toBe(5);
    expect(allIds).toEqual(events.map((e: any) => e.eventId));

    const page4 = await ctx.get(`${EVENTS}&limit=2&cursor=${encodeURIComponent(c3)}`);
    expect(page4.status).toBe(200);
    expect(page4.body.events).toEqual([]);
    expect(page4.body.hasMore).toBe(false);
    expect(page4.body.nextCursor).toBe(c3);
    expect(page4.body.degraded).toBe(false);

    // 新评论出现后旧 cursor 只返回新事件一次
    fixture.conversation.get(9)?.push(comment(6, 'frank', 'brand new comment', '2026-12-30T03:00:00Z'));
    const withNew = await ctx.get(`${EVENTS}&limit=2&cursor=${encodeURIComponent(c3)}`);
    expect(withNew.body.events).toHaveLength(1);
    expect(withNew.body.events[0].sourceRef.commentId).toBe('6');
    expect(withNew.body.hasMore).toBe(false);
    const c4 = withNew.body.nextCursor;
    const afterNew = await ctx.get(`${EVENTS}&limit=2&cursor=${encodeURIComponent(c4)}`);
    expect(afterNew.body.events).toEqual([]);
    expect(afterNew.body.nextCursor).toBe(c4);

    // limit 边界值 1..50 合法
    const minLimit = await ctx.get(`${EVENTS}&limit=1`);
    expect(minLimit.status).toBe(200);
    expect(minLimit.body.events).toHaveLength(1);
    const maxLimit = await ctx.get(`${EVENTS}&limit=50`);
    expect(maxLimit.status).toBe(200);
    expect(maxLimit.body.events).toHaveLength(6);
  });

  it('cursor 早于窗口最早 key → 200 cursor_window_exceeded，只返回窗口内事件；跨实例 cursor 400', async () => {
    const handler = (req: { method: string; url: string }): FakeGiteaReply | undefined => {
      if (req.method !== 'GET') return { status: 405, body: {} };
      if (req.url.includes('/pulls?')) return { status: 200, body: [pr(2)] };
      if (req.url.includes('/issues/2/comments?')) {
        return {
          status: 200,
          body: [comment(1, 'u1', 'within window', '2026-12-30T05:00:00Z')],
        };
      }
      if (req.url.includes('/pulls/2/comments?')) return { status: 200, body: [] };
      return { status: 404, body: {} };
    };
    const imap = await startFakeImapServer({
      user: TEST_QQ_USER,
      authCode: TEST_QQ_CODE,
      messages: [
        {
          uid: 1,
          headers: 'From: "Q" <q@qq.com>\r\nSubject: Hi\r\nDate: Tue, 30 Dec 2026 06:00:00 +0000\r\nMessage-ID: <a@b>\r\n\r\n',
          body: 'mail body',
        },
      ],
    });
    cleanups.push(() => imap.close());
    const ctx = await startService({ authorize: ['gitea-cos-pr-comments', 'qq-email'], giteaHandler: handler, imapQq: imap });

    const oldCursor = encodeCursor('gitea-cos-pr-comments', {
      occurredAt: '2026-12-30T00:00:00.000Z',
      eventId: 'a'.repeat(64),
    });
    const res = await ctx.get(`${EVENTS}&cursor=${encodeURIComponent(oldCursor)}`);
    expect(res.status).toBe(200);
    expect(res.body.degraded).toBe(true);
    expect(res.body.degradedCode).toBe('cursor_window_exceeded');
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0].sourceRef.commentId).toBe('1');
    expect(res.body.nextCursor).not.toBe(oldCursor);

    // 跨实例 cursor 400
    const cross = await ctx.get(
      `/api/work-signals/v0.1/events?instanceId=qq-email&cursor=${encodeURIComponent(oldCursor)}`,
    );
    expect(cross.status).toBe(400);
    expect(cross.body).toEqual({ ok: false, error: 'cursor_invalid' });

    // QQ events 正常
    const qq = await ctx.get('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(qq.status).toBe(200);
    expect(qq.body.events).toHaveLength(1);
    expect(qq.body.events[0].sourceRef.provider).toBe('qq');
  });

  it('Gitea 429/5xx/部分失败：固定安全错误/degraded；状态 backoff→ready 复位', async () => {
    let mode: 'rate' | 'error' | 'partial' | 'ok' = 'rate';
    const handler = (req: { method: string; url: string }): FakeGiteaReply | undefined => {
      if (req.url.includes('/pulls?')) {
        return { status: 200, body: [pr(1)] };
      }
      if (req.url.includes('/issues/1/comments?')) {
        if (mode === 'rate') return { status: 429, body: { message: 'raw rate secret' } };
        if (mode === 'error') return { status: 500, body: { message: 'raw stack secret' } };
        if (mode === 'partial') return { status: 200, body: [comment(1, 'u', 'partial ok', '2026-12-30T00:00:00Z')] };
        return { status: 200, body: [comment(1, 'u', 'recovered', '2026-12-30T00:00:00Z')] };
      }
      if (req.url.includes('/pulls/1/comments?')) {
        if (mode === 'error') return { status: 500, body: { message: 'raw stack secret' } };
        return mode === 'partial' ? { status: 503, body: { message: 'raw partial secret' } } : { status: 200, body: [] };
      }
      return { status: 404, body: {} };
    };
    const ctx = await startService({ authorize: ['gitea-cos-pr-comments'], giteaHandler: handler });

    const rate = await ctx.get(EVENTS);
    expect(rate.status).toBe(503);
    expect(rate.body).toEqual({ ok: false, error: 'source_rate_limited' });
    expect(rate.text).not.toContain('raw rate secret');
    expect(rate.text).not.toContain('127.0.0.1');
    expect(rate.text).not.toContain(TEST_GITEA_TOKEN);

    mode = 'error';
    const error = await ctx.get(EVENTS);
    expect(error.status).toBe(503);
    expect(error.body).toEqual({ ok: false, error: 'source_unavailable' });
    expect(error.text).not.toContain('raw stack secret');

    const backoff = await ctx.get('/api/work-signals/v0.1/sources');
    const backoffView = backoff.body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments');
    expect(backoffView.status).toBe('backoff');
    expect(backoffView.lastOutcome).toBe('source_unavailable');
    expect(backoffView.consecutiveFailures).toBe(2);
    expect(backoffView.lastAttemptAt).not.toBeNull();
    expect(backoffView.lastSuccessAt).toBeNull();

    mode = 'ok';
    const recovered = await ctx.get(EVENTS);
    expect(recovered.status).toBe(200);
    expect(recovered.body.events).toHaveLength(1);
    expect(recovered.body.events[0].content.excerpt).toBe('recovered');
    const ready = await ctx.get('/api/work-signals/v0.1/sources');
    const readyView = ready.body.sources.find((s: any) => s.instanceId === 'gitea-cos-pr-comments');
    expect(readyView.status).toBe('ready');
    expect(readyView.consecutiveFailures).toBe(0);
    expect(readyView.lastOutcome).toBe('success');

    mode = 'partial';
    const partial = await ctx.get(EVENTS);
    expect(partial.status).toBe(200);
    expect(partial.body.degraded).toBe(true);
    expect(partial.body.degradedCode).toBe('partial_content_unavailable');
    expect(partial.body.events).toHaveLength(1);
    const degradedView = (await ctx.get('/api/work-signals/v0.1/sources')).body.sources.find(
      (s: any) => s.instanceId === 'gitea-cos-pr-comments',
    );
    expect(degradedView.status).toBe('degraded');
    expect(degradedView.lastOutcome).toBe('degraded');
    expect(degradedView.consecutiveFailures).toBe(1);
    expect(partial.text).not.toContain('raw partial secret');
  });

  it('并发相同请求单飞（single-flight）只触发一次上游抓取', async () => {
    let pullsCalls = 0;
    const handler = (req: { method: string; url: string }): FakeGiteaReply | undefined => {
      if (req.url.includes('/pulls?')) {
        pullsCalls += 1;
        return { status: 200, body: [pr(1)], delayMs: 120 };
      }
      if (req.url.includes('/issues/1/comments?')) {
        return { status: 200, body: [comment(1, 'u', 'hello', '2026-12-30T00:00:00Z')] };
      }
      if (req.url.includes('/pulls/1/comments?')) return { status: 200, body: [] };
      return { status: 404, body: {} };
    };
    const ctx = await startService({ authorize: ['gitea-cos-pr-comments'], giteaHandler: handler });
    const [a, b] = await Promise.all([ctx.get(EVENTS), ctx.get(EVENTS)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.events[0].eventId).toBe(b.body.events[0].eventId);
    expect(pullsCalls).toBe(1);
    expect(ctx.gitea?.requests.filter((r) => r.url.includes('/pulls?')).length).toBe(1);
  });
});

describe('QQ/163 events 端到端 + 重启稳定 (A3/A4)', () => {
  async function emailContext(extra: { qqFailAuth?: boolean; qqBodyMissing?: boolean } = {}) {
    const qqServer = await startFakeImapServer({
      user: TEST_QQ_USER,
      authCode: TEST_QQ_CODE,
      failAuth: extra.qqFailAuth ?? false,
      messages: [
        {
          uid: 11,
          headers: 'From: "QQ Alice" <alice@qq.com>\r\nSubject: First mail\r\nDate: Tue, 30 Dec 2026 01:00:00 +0000\r\nMessage-ID: <qq-11@example>\r\n\r\n',
          body: '<p>Mail <b>one</b> body</p>',
        },
        {
          uid: 12,
          headers: 'From: bob@qq.com\r\nSubject: Second mail\r\nDate: Wed, 31 Dec 2026 02:00:00 +0800\r\nMessage-ID: <qq-12@example>\r\n\r\n',
          body: extra.qqBodyMissing ? null : 'Mail two body',
        },
      ],
    });
    const server163 = await startFakeImapServer({
      user: TEST_163_USER,
      authCode: TEST_163_CODE,
      requireIdBeforeSelect: true,
      messages: [
        {
          uid: 21,
          headers: 'From: "Mail 163" <m@163.com>\r\nSubject: Mail from 163\r\nDate: Tue, 30 Dec 2026 03:00:00 +0000\r\nMessage-ID: <net-21@example>\r\n\r\n',
          body: 'Body from 163 server',
        },
      ],
    });
    cleanups.push(() => qqServer.close());
    cleanups.push(() => server163.close());
    return { qqServer, server163 };
  }

  it('QQ/163 真实 HTTP：最小字段、无地址/凭据/Message-ID、稳定 eventId、分页游标', async () => {
    const { qqServer, server163 } = await emailContext();
    const ctx = await startService({
      authorize: ['qq-email', 'netease-163-email'],
      imapQq: qqServer,
      imap163: server163,
    });
    const qq = await ctx.get('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(qq.status).toBe(200);
    expect(qq.body.ok).toBe(true);
    expect(qq.body.degraded).toBe(false);
    expect(qq.body.events).toHaveLength(2);
    // 按 occurredAt 升序
    expect(qq.body.events[0].occurredAt).toBe('2026-12-30T01:00:00.000Z');
    expect(qq.body.events[1].occurredAt).toBe('2026-12-30T18:00:00.000Z');
    const first = qq.body.events[0];
    expect(first).toMatchObject({
      sourceType: 'email',
      sourceInstanceRef: 'qq-email',
      kind: 'email.received',
      occurredAt: '2026-12-30T01:00:00.000Z',
      observedAt: qq.body.observedAt,
      sourceRef: { provider: 'qq', folder: 'INBOX' },
      content: { senderName: 'QQ Alice', subject: 'First mail', excerpt: 'Mail one body' },
    });
    expect(first.eventId).toMatch(/^[0-9a-f]{64}$/);
    expect(first.sourceRef.messageRef).toMatch(/^[0-9a-f]{64}$/);
    expect(qq.body.events[1].content.senderName).toBeUndefined();
    expect(qq.body.events[1].content.excerpt).toBe('Mail two body');
    for (const res of [qq]) {
      expect(res.text).not.toContain('alice@qq.com');
      expect(res.text).not.toContain('bob@qq.com');
      expect(res.text).not.toContain('qq-11@example');
      expect(res.text).not.toContain(TEST_QQ_CODE);
      expect(res.text).not.toContain(TEST_QQ_USER);
      expect(res.text).not.toContain(TEST_QQ_USER);
      expect(res.text).not.toContain('Message-ID');
    }

    // QQ 只读命令断言
    const qqCommands = qqServer.commands.join('\n');
    expect(qqCommands).toContain('EXAMINE INBOX');
    expect(qqCommands).toContain('BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)]');
    expect(qqCommands).toContain('BODY.PEEK[TEXT]<0.2048>');
    expect(qqCommands).not.toMatch(/\b(SELECT|STORE|APPEND|EXPUNGE|COPY|MOVE)\b/i);
    expect(qqCommands).not.toMatch(/BODY\[\]/);
    expect(qqCommands).not.toMatch(/BODY\.PEEK\[\]/);

    // 163：ID 在 EXAMINE 之前
    const net = await ctx.get('/api/work-signals/v0.1/events?instanceId=netease-163-email');
    expect(net.status).toBe(200);
    expect(net.body.events).toHaveLength(1);
    expect(net.body.events[0].sourceInstanceRef).toBe('netease-163-email');
    expect(net.body.events[0].sourceRef.provider).toBe('163');
    expect(net.body.events[0].content).toEqual({
      senderName: 'Mail 163',
      subject: 'Mail from 163',
      excerpt: 'Body from 163 server',
    });
    const netCommands = server163.commands;
    const idIndex = netCommands.findIndex((line) => /\bID \(/.test(line));
    const examineIndex = netCommands.findIndex((line) => line.includes('EXAMINE INBOX'));
    expect(idIndex).toBeGreaterThanOrEqual(0);
    expect(examineIndex).toBeGreaterThan(idIndex);
    const netText = JSON.stringify(net.body);
    expect(netText).not.toContain('m@163.com');
    expect(netText).not.toContain('net-21@example');
    expect(netText).not.toContain(TEST_163_CODE);

    // QQ/163 eventId 相同来源不同实例需区分
    expect(net.body.events[0].eventId).not.toBe(first.eventId);

    // 邮箱分页：limit=1
    const p1 = await ctx.get('/api/work-signals/v0.1/events?instanceId=qq-email&limit=1');
    expect(p1.body.events).toHaveLength(1);
    expect(p1.body.hasMore).toBe(true);
    const c1 = p1.body.nextCursor;
    const p2 = await ctx.get(`/api/work-signals/v0.1/events?instanceId=qq-email&limit=1&cursor=${encodeURIComponent(c1)}`);
    expect(p2.body.events).toHaveLength(1);
    expect(p2.body.hasMore).toBe(false);
    expect(p2.body.events[0].eventId).toBe(qq.body.events[1].eventId);
    const p3 = await ctx.get(
      `/api/work-signals/v0.1/events?instanceId=qq-email&limit=1&cursor=${encodeURIComponent(p2.body.nextCursor)}`,
    );
    expect(p3.body.events).toEqual([]);
    expect(p3.body.nextCursor).toBe(p2.body.nextCursor);

    // 重启后 eventId / messageRef 稳定（同一 state + 同一邮箱夹具）
    const beforeIds = qq.body.events.map((e: any) => e.eventId);
    const beforeRefs = qq.body.events.map((e: any) => e.sourceRef.messageRef);
    await ctx.service.close();
    const restarted = await startWorkSignalServer({
      dataDir: ctx.workspace.dataDir,
      env: loadTestEnv(ctx.workspace.envFile),
      port: 0,
      logger: () => undefined,
      emailOptions: {
        'qq-email': {
          endpoint: { host: '127.0.0.1', port: qqServer.port },
          tls: { ca: qqServer.ca, servername: 'localhost' },
          timeoutMs: 1500,
        },
      },
    });
    cleanups.push(() => restarted.close());
    const res2 = await fetch(`${restarted.url}/api/work-signals/v0.1/events?instanceId=qq-email`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    const body2 = await res2.json();
    expect(body2.events.map((e: any) => e.eventId)).toEqual(beforeIds);
    expect(body2.events.map((e: any) => e.sourceRef.messageRef)).toEqual(beforeRefs);
    expect(body2.events).toHaveLength(2);
  });

  it('凭据不匹配/认证失败 → 503 source_unavailable 且不回显凭据/原文/原始错误', async () => {
    const { qqServer, server163 } = await emailContext({ qqFailAuth: true });
    const ctx = await startService({
      authorize: ['qq-email', 'netease-163-email'],
      imapQq: qqServer,
      imap163: server163,
    });
    const res = await ctx.get('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, error: 'source_unavailable' });
    expect(res.text).not.toContain(TEST_QQ_USER);
    expect(res.text).not.toContain(TEST_QQ_CODE);
    expect(res.text).not.toContain('invalid credentials');
    expect(res.text).not.toContain('imap.');
    const logsText = JSON.stringify(ctx.logs);
    expect(logsText).not.toContain(TEST_QQ_USER);
    expect(logsText).not.toContain(TEST_QQ_CODE);
    expect(logsText).not.toContain('invalid credentials');
    const sources = await ctx.get('/api/work-signals/v0.1/sources');
    const qqView = sources.body.sources.find((s: any) => s.instanceId === 'qq-email');
    expect(qqView.status).toBe('degraded');
    expect(qqView.lastOutcome).toBe('source_unavailable');
    expect(qqView.consecutiveFailures).toBe(1);
  });

  it('正文缺失部分降级 → 200 degraded partial_content_unavailable，无虚假 excerpt', async () => {
    const { qqServer, server163 } = await emailContext({ qqBodyMissing: true });
    const ctx = await startService({
      authorize: ['qq-email', 'netease-163-email'],
      imapQq: qqServer,
      imap163: server163,
    });
    const res = await ctx.get('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(res.status).toBe(200);
    expect(res.body.degraded).toBe(true);
    expect(res.body.degradedCode).toBe('partial_content_unavailable');
    expect(res.body.events).toHaveLength(2);
    const withoutBody = res.body.events.find((e: any) => e.content.subject === 'Second mail');
    expect(withoutBody.content.excerpt).toBeUndefined();
    const sources = await ctx.get('/api/work-signals/v0.1/sources');
    const qqView = sources.body.sources.find((s: any) => s.instanceId === 'qq-email');
    expect(qqView.status).toBe('degraded');
    expect(qqView.lastOutcome).toBe('degraded');
  });

  it('撤销后 QQ/163 零上游调用（不发新连接）', async () => {
    const { qqServer, server163 } = await emailContext();
    const ctx = await startService({
      authorize: ['qq-email', 'netease-163-email'],
      imapQq: qqServer,
      imap163: server163,
    });
    const ok = await ctx.get('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(ok.status).toBe(200);
    const before = qqServer.connections();
    expect(before).toBe(1);
    mutateSourceState(ctx.workspace.dataDir, 'qq-email', 'revoke', new Date().toISOString());
    const revoked = await ctx.get('/api/work-signals/v0.1/events?instanceId=qq-email');
    expect(revoked.status).toBe(403);
    expect(revoked.body).toEqual({ ok: false, error: 'source_revoked' });
    expect(qqServer.connections()).toBe(before);
    expect(server163.connections()).toBe(0);
  });
});
