import fs from 'node:fs';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

export interface FakeImapMessage {
  uid: number;
  headers?: string;
  body?: string | Buffer | null;
}

export interface FakeImapOptions {
  messages: FakeImapMessage[];
  user: string;
  authCode: string;
  uidValidity?: number;
  uidNext?: number;
  requireIdBeforeSelect?: boolean;
  failAuth?: boolean;
  silent?: boolean;
  dropOnConnect?: boolean;
  failFetchUids?: number[];
}

export interface FakeImapServer {
  port: number;
  ca: string;
  commands: string[];
  connections: () => number;
  close: () => Promise<void>;
}

const fixturesDir = fileURLToPath(new URL('../fixtures/', import.meta.url));

export function readTestCert(): { cert: string; key: string } {
  return {
    cert: fs.readFileSync(`${fixturesDir}imap-test-cert.pem`, 'utf8'),
    key: fs.readFileSync(`${fixturesDir}imap-test-key.pem`, 'utf8'),
  };
}

function quoteImapString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function parseLoginArgs(rest: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let match = re.exec(rest);
  while (match) {
    out.push(match[1].replace(/\\(.)/g, '$1'));
    match = re.exec(rest);
  }
  return out;
}

/**
 * 测试用 fake IMAP TLS 服务器（只实现本连接器会用到的只读命令 + 拒绝写命令）。
 */
export async function startFakeImapServer(options: FakeImapOptions): Promise<FakeImapServer> {
  const { cert, key } = readTestCert();
  const commands: string[] = [];
  let connectionCount = 0;

  const server = tls.createServer({ key, cert }, (socket) => {
    connectionCount += 1;
    if (options.dropOnConnect) {
      socket.destroy();
      return;
    }
    if (options.silent) {
      // 保持连接但不发任何数据（用于超时测试）
      return;
    }
    socket.write('* OK [CAPABILITY IMAP4rev1 ID] fake ready\r\n');
    let buffer = '';
    let sentId = false;
    let authenticated = false;

    const send = (line: string) => socket.write(line);

    const handle = (line: string): boolean => {
      commands.push(line);
      const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
      if (!match) return true;
      const tag = match[1];
      const command = match[2].toUpperCase();
      const rest = match[3] ?? '';

      if (command === 'LOGOUT') {
        send('* BYE fake logging out\r\n');
        send(`${tag} OK LOGOUT completed\r\n`);
        socket.end();
        return false;
      }
      if (command === 'LOGIN') {
        const args = parseLoginArgs(rest);
        if (options.failAuth || args.length !== 2 || args[0] !== options.user || args[1] !== options.authCode) {
          send(`${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n`);
          return true;
        }
        authenticated = true;
        send(`${tag} OK LOGIN completed\r\n`);
        return true;
      }
      if (command === 'ID') {
        sentId = true;
        send('* ID ("name" "fake-imap")\r\n');
        send(`${tag} OK ID completed\r\n`);
        return true;
      }
      if (!authenticated) {
        send(`${tag} NO not authenticated\r\n`);
        return true;
      }
      if (command === 'EXAMINE' || command === 'SELECT') {
        if (command === 'SELECT') {
          send(`${tag} NO SELECT is not read-only\r\n`);
          return true;
        }
        if (options.requireIdBeforeSelect && !sentId) {
          send(`${tag} NO ID required\r\n`);
          return true;
        }
        const maxUid = options.messages.reduce((max, message) => Math.max(max, message.uid), 0);
        const uidNext = options.uidNext ?? maxUid + 1;
        const uidValidity = options.uidValidity ?? 4242;
        send(`* ${options.messages.length} EXISTS\r\n`);
        send(`* OK [UIDVALIDITY ${uidValidity}] UIDs valid\r\n`);
        send(`* OK [UIDNEXT ${uidNext}] Predicted next UID\r\n`);
        send(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        return true;
      }
      if (command === 'UID') {
        const sub = /^(\S+)(?:\s+(.*))?$/.exec(rest);
        const subCommand = (sub?.[1] ?? '').toUpperCase();
        const subRest = sub?.[2] ?? '';
        if (subCommand === 'SEARCH') {
          let uids = options.messages.map((m) => m.uid).sort((a, b) => a - b);
          const rangeMatch = /^UID SEARCH UID (\d+):\*$/i.exec(`UID SEARCH ${subRest}`);
          if (rangeMatch) {
            const start = Number.parseInt(rangeMatch[1], 10);
            uids = uids.filter((uid) => uid >= start);
          }
          send(`* SEARCH${uids.length > 0 ? ` ${uids.join(' ')}` : ''}\r\n`);
          send(`${tag} OK SEARCH completed\r\n`);
          return true;
        }
        if (subCommand === 'FETCH') {
          const fetchMatch = /^(\d+)\s+(.*)$/.exec(subRest);
          if (!fetchMatch) {
            send(`${tag} BAD invalid fetch\r\n`);
            return true;
          }
          const uid = Number.parseInt(fetchMatch[1], 10);
          const spec = fetchMatch[2];
          const message = options.messages.find((m) => m.uid === uid);
          if (!message || (options.failFetchUids ?? []).includes(uid)) {
            send(`${tag} OK FETCH completed\r\n`);
            return true;
          }
          if (/HEADER\.FIELDS/i.test(spec)) {
            const data = Buffer.from(message.headers ?? '', 'utf8').subarray(0, 16 * 1024);
            send(`* 1 FETCH (UID ${uid} BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)] {${data.length}}\r\n`);
            socket.write(data);
            send(')\r\n');
            send(`${tag} OK FETCH completed\r\n`);
            return true;
          }
          if (/BODY\.PEEK\[TEXT\]/i.test(spec)) {
            if (message.body === null || message.body === undefined) {
              send(`* 1 FETCH (UID ${uid})\r\n`);
              send(`${tag} OK FETCH completed\r\n`);
              return true;
            }
            const raw = Buffer.isBuffer(message.body) ? message.body : Buffer.from(message.body, 'utf8');
            const data = raw.subarray(0, 2048);
            send(`* 1 FETCH (UID ${uid} BODY[TEXT]<0> {${data.length}}\r\n`);
            socket.write(data);
            send(')\r\n');
            send(`${tag} OK FETCH completed\r\n`);
            return true;
          }
          send(`${tag} BAD unsupported fetch\r\n`);
          return true;
        }
        send(`${tag} BAD unsupported uid command\r\n`);
        return true;
      }
      // 写操作/其它未实现命令一律拒绝并记录
      send(`${tag} BAD unsupported command\r\n`);
      return true;
    };

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!handle(line)) return;
      }
    });
    socket.on('error', () => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake imap listen failed');
  return {
    port: address.port,
    ca: cert,
    commands,
    connections: () => connectionCount,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

export { quoteImapString };
