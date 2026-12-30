import { afterEach, describe, expect, it } from 'vitest';
import { CredentialsError, UpstreamError } from '../../src/work-signals/errors';
import {
  extractExcerptFromBodyPrefix,
  extractSenderName,
  fetchEmailEvents,
  parseMinimalHeaders,
} from '../../src/work-signals/email-connector';
import { startFakeImapServer } from './helpers/fake-imap';
import type { FakeImapServer } from './helpers/fake-imap';

const QQ_USER = 'qq-tester@qq.com';
const QQ_CODE = 'qq-secret-code-abc';
const NET_USER = 'mail-tester@163.com';
const NET_CODE = 'netease-secret-code-xyz';

const servers: FakeImapServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

function makeMessages(count: number) {
  const messages = [];
  for (let i = 1; i <= count; i += 1) {
    const uid = 80 + i;
    messages.push({
      uid,
      headers: [
        `From: "Sender ${i}" <sender${i}@qq.com>`,
        `Subject: Subject ${i}`,
        `Date: Tue, 30 Dec 2026 0${Math.floor(i / 10)}:${String(i % 60).padStart(2, '0')}:00 +0000`,
        `Message-ID: <msg-${uid}@example.invalid>`,
        '',
      ].join('\r\n'),
      body: `Body number ${i} with some text for excerpt`,
    });
  }
  return messages;
}

async function startServer(options: Parameters<typeof startFakeImapServer>[0]): Promise<FakeImapServer> {
  const server = await startFakeImapServer(options);
  servers.push(server);
  return server;
}

describe('email 连接器只读语义 (A3)', () => {
  it('QQ：只读 EXAMINE/PEEK 最小 headers + 文本前缀，事件最小字段且无地址/Message-ID 原文', async () => {
    const subjectEncoded = `=?UTF-8?B?${b64('季度复盘 Q4')}?=`;
    const server = await startServer({
      user: QQ_USER,
      authCode: QQ_CODE,
      messages: [
        {
          uid: 81,
          headers: [
            'From: "Alice Example" <alice@qq.com>',
            `Subject: ${subjectEncoded}`,
            'Date: Tue, 30 Dec 2026 01:00:00 +0800',
            'Message-ID: <m81.raw@qq.com>',
            '',
          ].join('\r\n'),
          body: 'Hello <b>World</b> &amp; more\r\nsecond line',
        },
        {
          uid: 82,
          headers: [
            'From: bob@qq.com',
            `Subject: ${'S'.repeat(260)}`,
            'Date: Wed, 31 Dec 2026 02:00:00 +0800',
            'Message-ID: <m82.raw@qq.com>',
            '',
          ].join('\r\n'),
          body: `<html><body><style>.x{color:red}</style><script>evil()</script><p>${'长'.repeat(260)}</p></body></html>`,
        },
        {
          uid: 83,
          headers: [
            'From: =?UTF-8?Q?=E5=BC=A0=E4=B8=89?= <zhangsan@qq.com>',
            'Subject: =?UTF-8?Q?Report_=26_Summary?=',
            'Date: invalid-date-value',
            'Message-ID: <m83.raw@qq.com>',
            '',
          ].join('\r\n'),
          body: b64('Hello base64 decoded body text that should be extracted cleanly'),
        },
      ],
    });

    const result = await fetchEmailEvents(
      { instanceId: 'qq-email', provider: 'qq' },
      { user: QQ_USER, authCode: QQ_CODE },
      { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 2000 },
    );

    expect(result.events).toHaveLength(3);
    expect(result.degraded).toBe(true);
    expect(result.degradedCode).toBe('partial_content_unavailable');

    const first = result.events[0];
    expect(first.eventId).toMatch(/^[0-9a-f]{64}$/);
    expect(first.sourceType).toBe('email');
    expect(first.sourceInstanceRef).toBe('qq-email');
    expect(first.kind).toBe('email.received');
    expect(first.occurredAt).toBe('2026-12-29T17:00:00.000Z');
    expect(first.sourceRef).toEqual({
      provider: 'qq',
      folder: 'INBOX',
      messageRef: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(first.content).toEqual({
      senderName: 'Alice Example',
      subject: '季度复盘 Q4',
      excerpt: 'Hello World & more second line',
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('alice@qq.com');
    expect(serialized).not.toContain('bob@qq.com');
    expect(serialized).not.toContain('zhangsan@qq.com');
    expect(serialized).not.toContain('m81.raw@qq.com');
    expect(serialized).not.toContain('Message-ID');
    expect(serialized).not.toContain('evil()');
    expect(serialized).not.toContain('color:red');

    const second = result.events[1];
    expect(second.content.senderName).toBeUndefined();
    expect(second.content.subject).toBe('S'.repeat(200));
    expect(Array.from(second.content.excerpt ?? '')).toHaveLength(200);
    expect(second.content.excerpt).toBe('长'.repeat(200));

    const third = result.events[2];
    expect(third.occurredAt).toBe('1970-01-01T00:00:00.000Z');
    expect(third.content.senderName).toBe('张三');
    expect(third.content.subject).toBe('Report & Summary');
    expect(third.content.excerpt).toBe('Hello base64 decoded body text that should be extracted cleanly');

    // 只读命令断言
    const allCommands = server.commands.join('\n');
    expect(allCommands).toContain('EXAMINE INBOX');
    expect(allCommands).toContain('UID SEARCH');
    expect(allCommands).toContain('BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)]');
    expect(allCommands).toContain('BODY.PEEK[TEXT]<0.2048>');
    expect(allCommands).not.toMatch(/\bSELECT\b/i);
    expect(allCommands).not.toMatch(/\bSTORE\b/i);
    expect(allCommands).not.toMatch(/\bAPPEND\b/i);
    expect(allCommands).not.toMatch(/\bEXPUNGE\b/i);
    expect(allCommands).not.toMatch(/\bCOPY\b/i);
    expect(allCommands).not.toMatch(/\bMOVE\b/i);
    expect(allCommands).not.toMatch(/\bSEARCH ALL\b/i);
    expect(allCommands).not.toMatch(/BODY\[\]/);
    expect(allCommands).not.toMatch(/BODY\.PEEK\[\]/);
    // QQ 不发 ID
    expect(allCommands).not.toMatch(/\bID \(/);
    // 每个 UID 仅 2 次 PEEK 取（headers + 文本前缀）
    const fetchCommands = server.commands.filter((line) => /UID FETCH/i.test(line));
    expect(fetchCommands).toHaveLength(6);
    for (const command of fetchCommands) {
      expect(command).toMatch(/^W\d+ UID FETCH \d+ \((BODY\.PEEK\[HEADER\.FIELDS \(FROM SUBJECT DATE MESSAGE-ID\)\]|BODY\.PEEK\[TEXT\]<0\.2048>)\)$/);
    }
    // 凭据不出现在命令记录之外（此处仅内存断言不泄漏到结果）
    expect(serialized).not.toContain(QQ_CODE);
    expect(serialized).not.toContain(QQ_USER);
  });

  it('候选最多 20 条且只取最新（UIDNEXT 窗口）', async () => {
    const server = await startServer({ user: QQ_USER, authCode: QQ_CODE, messages: makeMessages(25) });
    const result = await fetchEmailEvents(
      { instanceId: 'qq-email', provider: 'qq' },
      { user: QQ_USER, authCode: QQ_CODE },
      { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 2000 },
    );
    expect(result.events).toHaveLength(20);
    expect(server.commands.some((line) => line.includes('UID SEARCH UID 86:*'))).toBe(true);
    const fetchUids = server.commands
      .map((line) => /UID FETCH (\d+)/.exec(line)?.[1])
      .filter((uid): uid is string => uid !== undefined)
      .map((uid) => Number.parseInt(uid, 10));
    expect(new Set(fetchUids)).toEqual(new Set(Array.from({ length: 20 }, (_, i) => 86 + i)));
    // 按 occurredAt 排序后最新在最后；不依赖返回顺序（服务层排序）
    expect(result.events).toHaveLength(20);
  });

  it('163 在 EXAMINE 前发送 ID；provider=163；事件 eventId 与 QQ 稳定区分', async () => {
    const messages = [
      {
        uid: 7,
        headers: 'From: Lisi <lisi@163.com>\r\nSubject: Hi\r\nDate: Tue, 30 Dec 2026 00:00:00 +0000\r\nMessage-ID: <same@example>\r\n\r\n',
        body: 'Body text',
      },
    ];
    const server = await startServer({
      user: NET_USER,
      authCode: NET_CODE,
      messages,
      requireIdBeforeSelect: true,
    });
    const result = await fetchEmailEvents(
      { instanceId: 'netease-163-email', provider: '163' },
      { user: NET_USER, authCode: NET_CODE },
      { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 2000 },
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].sourceInstanceRef).toBe('netease-163-email');
    expect(result.events[0].sourceRef.provider).toBe('163');
    const idIndex = server.commands.findIndex((line) => /\bID \(/.test(line));
    const examineIndex = server.commands.findIndex((line) => line.includes('EXAMINE INBOX'));
    expect(idIndex).toBeGreaterThanOrEqual(0);
    expect(examineIndex).toBeGreaterThan(idIndex);

    const qqResult = await fetchEmailEvents(
      { instanceId: 'qq-email', provider: 'qq' },
      { user: QQ_USER, authCode: QQ_CODE },
      {
        endpoint: { host: '127.0.0.1', port: server.port },
        tls: { ca: server.ca, servername: 'localhost' },
        timeoutMs: 2000,
      },
    ).catch((error: unknown) => error);
    // 同一个 fake server 配置的 163 凭据不匹配 QQ 登录 → fail closed 安全错误
    expect(qqResult).toBeInstanceOf(UpstreamError);
    expect((qqResult as UpstreamError).code).toBe('source_unavailable');
  });

  it('重复调用 eventId / messageRef 跨重启稳定（同一邮箱快照）', async () => {
    const server = await startServer({ user: QQ_USER, authCode: QQ_CODE, messages: makeMessages(2) });
    const options = {
      endpoint: { host: '127.0.0.1', port: server.port },
      tls: { ca: server.ca, servername: 'localhost' },
      timeoutMs: 2000,
    };
    const first = await fetchEmailEvents({ instanceId: 'qq-email', provider: 'qq' }, { user: QQ_USER, authCode: QQ_CODE }, options);
    const second = await fetchEmailEvents({ instanceId: 'qq-email', provider: 'qq' }, { user: QQ_USER, authCode: QQ_CODE }, options);
    expect(second.events.map((e) => e.eventId)).toEqual(first.events.map((e) => e.eventId));
    expect(second.events.map((e) => e.sourceRef.messageRef)).toEqual(first.events.map((e) => e.sourceRef.messageRef));
  });

  it('正文缺失时不给虚假 excerpt 并显式 degraded', async () => {
    const server = await startServer({
      user: QQ_USER,
      authCode: QQ_CODE,
      messages: [
        {
          uid: 5,
          headers: 'From: "Only Header" <only@qq.com>\r\nSubject: No body\r\nDate: Tue, 30 Dec 2026 00:00:00 +0000\r\nMessage-ID: <nobody@example>\r\n\r\n',
          body: null,
        },
      ],
    });
    const result = await fetchEmailEvents(
      { instanceId: 'qq-email', provider: 'qq' },
      { user: QQ_USER, authCode: QQ_CODE },
      { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 2000 },
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].content.excerpt).toBeUndefined();
    expect(result.degraded).toBe(true);
    expect(result.degradedCode).toBe('partial_content_unavailable');
  });

  it('空邮箱合法返回空数组且不降级', async () => {
    const server = await startServer({ user: QQ_USER, authCode: QQ_CODE, messages: [] });
    const result = await fetchEmailEvents(
      { instanceId: 'qq-email', provider: 'qq' },
      { user: QQ_USER, authCode: QQ_CODE },
      { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 2000 },
    );
    expect(result.events).toEqual([]);
    expect(result.degraded).toBe(false);
  });
});

describe('email 凭据/TLS/超时 fail closed (A3 负例)', () => {
  it('缺失凭据在连接前失败且不泄漏', async () => {
    let called = false;
    const server = await startServer({ user: QQ_USER, authCode: QQ_CODE, messages: [] });
    server.commands.push('should-not-be-used');
    called = server.connections() === 1;
    expect(called).toBe(false);
    for (const credentials of [
      { user: '', authCode: QQ_CODE },
      { user: QQ_USER, authCode: '' },
      { user: 'bad\r\nuser', authCode: QQ_CODE },
    ]) {
      await expect(
        fetchEmailEvents(
          { instanceId: 'qq-email', provider: 'qq' },
          credentials,
          { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 1000 },
        ),
      ).rejects.toBeInstanceOf(CredentialsError);
    }
    expect(server.connections()).toBe(0);
  });

  it('认证失败/TLS 校验失败/连接失败统一固定安全码，不回显凭据/原始错误', async () => {
    const server = await startServer({ user: QQ_USER, authCode: QQ_CODE, failAuth: true, messages: [] });
    try {
      await fetchEmailEvents(
        { instanceId: 'qq-email', provider: 'qq' },
        { user: QQ_USER, authCode: 'wrong-secret-code' },
        { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 1000 },
      );
      expect.unreachable('expected UpstreamError');
    } catch (error) {
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as UpstreamError).code).toBe('source_unavailable');
      expect((error as Error).message).toBe('source_unavailable');
      expect((error as Error).message).not.toContain('wrong-secret-code');
      expect((error as Error).message).not.toContain(QQ_USER);
    }

    // 不信任自签证书（不传 ca）→ TLS 校验失败 → source_unavailable
    const tlsFail = await startServer({ user: QQ_USER, authCode: QQ_CODE, messages: [] });
    await expect(
      fetchEmailEvents(
        { instanceId: 'qq-email', provider: 'qq' },
        { user: QQ_USER, authCode: QQ_CODE },
        { endpoint: { host: '127.0.0.1', port: tlsFail.port }, tls: { servername: 'localhost' }, timeoutMs: 1000 },
      ),
    ).rejects.toMatchObject({ code: 'source_unavailable', message: 'source_unavailable' });

    // 连接被拒绝
    await expect(
      fetchEmailEvents(
        { instanceId: 'qq-email', provider: 'qq' },
        { user: QQ_USER, authCode: QQ_CODE },
        { endpoint: { host: '127.0.0.1', port: 1 }, timeoutMs: 300 },
      ),
    ).rejects.toMatchObject({ code: 'source_unavailable' });
  });

  it('静默服务器/超时 fail closed 为安全码', async () => {
    const server = await startServer({ user: QQ_USER, authCode: QQ_CODE, messages: [], silent: true });
    const startedAt = Date.now();
    await expect(
      fetchEmailEvents(
        { instanceId: 'qq-email', provider: 'qq' },
        { user: QQ_USER, authCode: QQ_CODE },
        { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 150 },
      ),
    ).rejects.toMatchObject({ code: 'source_unavailable', message: 'source_unavailable' });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('单条消息 fetch 失败 → 部分不可用 degraded，不伪造内容', async () => {
    const messages = makeMessages(2);
    const server = await startServer({ user: QQ_USER, authCode: QQ_CODE, messages, failFetchUids: [messages[0].uid] });
    const result = await fetchEmailEvents(
      { instanceId: 'qq-email', provider: 'qq' },
      { user: QQ_USER, authCode: QQ_CODE },
      { endpoint: { host: '127.0.0.1', port: server.port }, tls: { ca: server.ca, servername: 'localhost' }, timeoutMs: 2000 },
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0].sourceRef.messageRef).toBeTruthy();
    expect(result.degraded).toBe(true);
    expect(result.degradedCode).toBe('partial_content_unavailable');
  });
});

describe('email MIME/headers 解析单元', () => {
  it('extractExcerptFromBodyPrefix 处理 multipart/HTML/base64/QP/长文本', () => {
    const multipart = [
      'This is a multi-part message in MIME format.',
      '--boundary-1',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hello =E4=B8=96=E7=95=8C=20from=20QP',
      '--boundary-1',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>html fallback</p>',
      '--boundary-1--',
    ].join('\r\n');
    expect(extractExcerptFromBodyPrefix(Buffer.from(multipart, 'utf8'))).toBe('Hello 世界 from QP');

    const htmlPart = [
      '--bnd',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('<div>Hello <b>HTML</b></div>', 'utf8').toString('base64'),
      '--bnd--',
    ].join('\r\n');
    expect(extractExcerptFromBodyPrefix(Buffer.from(htmlPart, 'utf8'))).toBe('Hello HTML');

    expect(extractExcerptFromBodyPrefix(Buffer.from('', 'utf8'))).toBeUndefined();
    expect(extractExcerptFromBodyPrefix(Buffer.from('   \r\n ', 'utf8'))).toBeUndefined();
    expect(extractExcerptFromBodyPrefix(Buffer.from('<br><br>', 'utf8'))).toBeUndefined();

    const long = extractExcerptFromBodyPrefix(Buffer.from('x'.repeat(5000), 'utf8'));
    expect(long).toBe('x'.repeat(200));

    // 前缀被截断在 HTML/多字节字符中也要安全
    const truncated = extractExcerptFromBodyPrefix(Buffer.from('<p>Hello 世界 <a href="https://exa', 'utf8'));
    expect(truncated).toBe('Hello 世界');

    expect(
      extractExcerptFromBodyPrefix(Buffer.from(Buffer.from('base64 text body '.repeat(20), 'utf8').toString('base64'), 'utf8')),
    ).toContain('base64 text body');
  });

  it('extractSenderName 解码 RFC2047 显示名且绝不返回裸邮箱地址', () => {
    expect(extractSenderName('"Alice Example" <alice@qq.com>')).toBe('Alice Example');
    expect(extractSenderName('Alice <alice@qq.com>')).toBe('Alice');
    expect(extractSenderName('=?UTF-8?B?5byg5LiJ?= <zhangsan@163.com>')).toBe('张三');
    expect(extractSenderName('=?UTF-8?Q?A_B?= <a@b.com>')).toBe('A B');
    expect(extractSenderName('<alice@qq.com>')).toBeUndefined();
    expect(extractSenderName('alice@qq.com')).toBeUndefined();
    expect(extractSenderName('"alice@qq.com" <alice@qq.com>')).toBeUndefined();
    expect(extractSenderName('=?UTF-8?B?' + Buffer.from('alice@qq.com').toString('base64') + '?= <a@qq.com>')).toBeUndefined();
    expect(extractSenderName(undefined)).toBeUndefined();
    expect(extractSenderName('"<script>x</script>Name" <a@b.com>')).toBe('Name');
  });

  it('parseMinimalHeaders 只提取白名单字段并折叠续行', () => {
    const headers = parseMinimalHeaders(
      [
        'From: "A"',
        ' <a@x.com>',
        'Subject: Hello',
        ' long subject',
        'Date: Tue, 30 Dec 2026 00:00:00 +0000',
        'Message-ID: <id@x>',
        'X-Secret: hidden',
        '',
      ].join('\r\n'),
    );
    expect(headers.from).toBe('"A" <a@x.com>');
    expect(headers.subject).toBe('Hello long subject');
    expect(headers.date).toBe('Tue, 30 Dec 2026 00:00:00 +0000');
    expect(headers.messageId).toBe('<id@x>');
    expect(JSON.stringify(headers)).not.toContain('X-Secret');
    expect(JSON.stringify(headers)).not.toContain('hidden');
  });
});
