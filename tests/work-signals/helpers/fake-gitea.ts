import http from 'node:http';

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

export interface FakeGiteaReply {
  status?: number;
  body?: unknown;
  rawBody?: string;
  delayMs?: number;
  hang?: boolean;
}

export type FakeGiteaHandler = (req: RecordedRequest) => FakeGiteaReply | undefined;

export interface FakeGiteaServer {
  baseUrl: string;
  port: number;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** 测试用 fake Gitea HTTP 服务（loopback），记录所有请求方法/URL。 */
export async function startFakeGiteaServer(handler: FakeGiteaHandler): Promise<FakeGiteaServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const recorded: RecordedRequest = {
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
    };
    requests.push(recorded);
    const reply = handler(recorded);
    if (reply?.hang) {
      // 不响应，用于超时测试
      return;
    }
    const respond = () => {
      const status = reply?.status ?? 404;
      const raw = reply?.rawBody ?? JSON.stringify(reply?.body ?? { error: 'not found' });
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(raw);
    };
    if (reply?.delayMs !== undefined && reply.delayMs > 0) {
      setTimeout(respond, reply.delayMs);
    } else {
      respond();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake gitea listen failed');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
