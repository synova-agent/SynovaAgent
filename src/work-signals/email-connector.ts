import net from 'node:net';
import tls from 'node:tls';
import { CredentialsError, UpstreamError, WorkSignalError } from './errors';
import { deriveEventId, deriveOpaqueRef } from './event-id';
import { sanitizeText } from './sanitize';
import type { ConnectorResult, EmailContent, EmailProvider, EventDraft } from './types';

/**
 * QQ/163 邮箱只读连接器（Node 内置 tls，无新依赖）。
 *
 * 只读语义：
 * - TLS 993 + 证书校验（rejectUnauthorized=true）
 * - LOGIN → （163 发 ID）→ EXAMINE INBOX（只读选择，不改变状态）
 * - UID SEARCH 取有界候选（最多 20 条，最新）
 * - 每个候选仅 UID FETCH BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)]
 *   与 BODY.PEEK[TEXT]<0.2048>（仅最小 headers + 文本前缀）
 * - 绝不 SELECT/STORE/APPEND/EXPUNGE/COPY/MOVE、绝不 FETCH BODY[]/附件
 * - 凭据/地址/原始响应/原始错误不进入事件/错误文案/日志
 *
 * @input  source {instanceId, provider}、凭据 {user, authCode}（入口侧内存）
 * @output 规范化最小事件 drafts（无 observedAt，由服务统一盖章）+ degraded 标志
 * @degraded 单条消息/正文前缀不可用 → degraded=true, degradedCode=partial_content_unavailable
 * @error   CredentialsError(credentials_unavailable) / UpstreamError(source_unavailable)
 * @authority 来源所属层只读入口；不是经营事实，不写回来源
 * @not-here 不发送/不回复/不标已读/不下载附件/不送模型/不持久化
 */

export const EMAIL_ENDPOINTS: Record<EmailProvider, { host: string; port: number; folder: 'INBOX' }> = {
  qq: { host: 'imap.qq.com', port: 993, folder: 'INBOX' },
  '163': { host: 'imap.163.com', port: 993, folder: 'INBOX' },
};

export const EMAIL_MAX_CANDIDATES = 20;
export const BODY_PREFIX_MAX_BYTES = 2048;
const HEADER_LITERAL_MAX_BYTES = 16 * 1024;
const LITERAL_MAX_BYTES = 64 * 1024;
const LINE_MAX_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface EmailConnectorOptions {
  /** 仅测试注入：覆盖 IMAP endpoint（生产固定 EMAIL_ENDPOINTS）。 */
  endpoint?: { host: string; port: number };
  /** 仅测试注入：信任的自签 CA 与 SNI；rejectUnauthorized 始终为 true。 */
  tls?: { ca?: string | Buffer; servername?: string };
  timeoutMs?: number;
  maxCandidates?: number;
}

export interface EmailCredentials {
  user: string;
  authCode: string;
}

export interface EmailSourceIdentity {
  instanceId: 'qq-email' | 'netease-163-email';
  provider: EmailProvider;
}

interface ImapLogicalLine {
  text: string;
  literals: Buffer[];
}

interface ImapCommandResult {
  status: 'OK' | 'NO' | 'BAD' | 'UNKNOWN';
  lines: ImapLogicalLine[];
}

function hasUnsafeCredentialChars(value: string): boolean {
  return /[\r\n\u0000]/.test(value) || value.length === 0 || value.length > 512;
}

function quoteImapString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

class ImapWire {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private waiters: Array<() => void> = [];
  private tagCounter = 1;
  private dataHandler: (chunk: Buffer) => void;
  private closeHandler: () => void;

  constructor(private readonly socket: tls.TLSSocket) {
    this.dataHandler = (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.wake();
    };
    this.closeHandler = () => {
      this.closed = true;
      this.wake();
    };
    socket.on('data', this.dataHandler);
    socket.on('error', this.closeHandler);
    socket.on('close', this.closeHandler);
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  private async waitUntil(condition: () => boolean): Promise<void> {
    while (!condition()) {
      if (this.closed) throw new Error('imap_closed');
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  private async readPhysicalLine(): Promise<string> {
    await this.waitUntil(() => this.buffer.indexOf(0x0a) >= 0 || this.closed);
    const newlineIndex = this.buffer.indexOf(0x0a);
    if (newlineIndex < 0) throw new Error('imap_closed');
    if (newlineIndex > LINE_MAX_BYTES) throw new Error('imap_line_too_long');
    let line = this.buffer.subarray(0, newlineIndex).toString('utf8');
    this.buffer = this.buffer.subarray(newlineIndex + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    return line;
  }

  private async readBytes(length: number): Promise<Buffer> {
    await this.waitUntil(() => this.buffer.length >= length || this.closed);
    if (this.buffer.length < length) throw new Error('imap_closed');
    const out = Buffer.from(this.buffer.subarray(0, length));
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  private async readLogicalLine(): Promise<ImapLogicalLine> {
    const literals: Buffer[] = [];
    let text = '';
    for (;;) {
      const physical = await this.readPhysicalLine();
      const literalMatch = /\{(\d+)\}$/.exec(physical);
      if (literalMatch) {
        const size = Number.parseInt(literalMatch[1], 10);
        if (!Number.isSafeInteger(size) || size > LITERAL_MAX_BYTES) throw new Error('imap_literal_too_large');
        text += physical.slice(0, physical.length - literalMatch[0].length);
        const literal = await this.readBytes(size);
        literals.push(literal);
        continue;
      }
      text += physical;
      if (literals.length === 0) return { text, literals };
      return { text, literals };
    }
  }

  async readGreeting(): Promise<void> {
    const line = await this.readLogicalLine();
    if (!/^\* OK\b/i.test(line.text)) throw new Error('imap_bad_greeting');
  }

  async command(command: string): Promise<ImapCommandResult> {
    const tag = `W${this.tagCounter++}`;
    this.socket.write(`${tag} ${command}\r\n`);
    const lines: ImapLogicalLine[] = [];
    for (;;) {
      const line = await this.readLogicalLine();
      if (line.text.startsWith(`${tag} `)) {
        const statusToken = line.text.slice(tag.length + 1).split(' ')[0]?.toUpperCase();
        const status = statusToken === 'OK' || statusToken === 'NO' || statusToken === 'BAD' ? statusToken : 'UNKNOWN';
        return { status, lines };
      }
      if (line.text.startsWith('+')) throw new Error('imap_unexpected_continuation');
      lines.push(line);
    }
  }

  async logoutQuietly(): Promise<void> {
    try {
      this.socket.write(`W${this.tagCounter++} LOGOUT\r\n`);
      this.socket.end();
    } catch {
      // 清理阶段失败不影响已取得结果；socket 最终 destroy
    }
  }

  destroy(): void {
    this.socket.removeListener('data', this.dataHandler);
    this.socket.removeListener('error', this.closeHandler);
    this.socket.removeListener('close', this.closeHandler);
    this.socket.destroy();
  }
}

function connectTls(
  host: string,
  port: number,
  servername: string | undefined,
  ca: string | Buffer | undefined,
  timeoutMs: number,
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      ...(servername !== undefined ? { servername } : {}),
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(ca !== undefined ? { ca } : {}),
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('imap_connect_timeout'));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(new Error('imap_connect_failed'));
    });
  });
}

function decodeQuotedPrintable(input: string): string {
  const withoutSoftBreaks = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < withoutSoftBreaks.length; i += 1) {
    const ch = withoutSoftBreaks[i];
    if (ch === '=' && i + 2 < withoutSoftBreaks.length) {
      const hex = withoutSoftBreaks.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const encoded = Buffer.from(ch, 'utf8');
    for (const byte of encoded) bytes.push(byte);
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeBase64Tolerant(input: string): string | null {
  const cleaned = input.replace(/[^A-Za-z0-9+/=]/g, '');
  if (cleaned.length === 0) return null;
  const unpadded = cleaned.replace(/=+$/, '');
  const multiple = unpadded.slice(0, unpadded.length - (unpadded.length % 4));
  if (multiple.length < 4) return null;
  try {
    const decoded = Buffer.from(multiple, 'base64').toString('utf8');
    if (decoded.length === 0) return null;
    return decoded;
  } catch {
    return null;
  }
}

function decodeCharset(bytes: Buffer, charset: string): string {
  const normalized = charset.trim().toLowerCase();
  if (normalized === '' || normalized === 'utf-8' || normalized === 'utf8' || normalized === 'us-ascii') {
    return bytes.toString('utf8');
  }
  if (normalized === 'iso-8859-1' || normalized === 'latin1') return bytes.toString('latin1');
  try {
    return new TextDecoder(normalized).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

/** RFC 2047 encoded-word 解码（B/Q），未知编码返回原样以免伪造内容。 */
export function decodeRfc2047(input: string): string {
  return input.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (match, charset: string, encoding: string, payload: string) => {
    try {
      if (encoding.toLowerCase() === 'b') {
        const bytes = Buffer.from(payload, 'base64');
        return decodeCharset(bytes, charset);
      }
      const bytes: number[] = [];
      for (let i = 0; i < payload.length; i += 1) {
        const ch = payload[i];
        if (ch === '_') {
          bytes.push(0x20);
        } else if (ch === '=' && i + 2 < payload.length) {
          const hex = payload.slice(i + 1, i + 3);
          if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
            bytes.push(Number.parseInt(hex, 16));
            i += 2;
          } else {
            bytes.push(ch.charCodeAt(0));
          }
        } else {
          const encoded = Buffer.from(ch, 'utf8');
          for (const byte of encoded) bytes.push(byte);
        }
      }
      return decodeCharset(Buffer.from(bytes), charset);
    } catch {
      return match;
    }
  });
}

function foldEncodedWords(input: string): string {
  // RFC 2047: 相邻 encoded-word 之间的空白折叠掉，避免插入多余空格
  return decodeRfc2047(input.replace(/\?=\s+=\?/g, '?==?'));
}

/** 抽取 From 显示名（绝不回退为完整邮箱地址）。 */
export function extractSenderName(fromHeader: string | undefined): string | undefined {
  if (!fromHeader) return undefined;
  const unfolded = fromHeader.replace(/\r?\n[ \t]+/g, ' ').trim();
  if (unfolded.length === 0) return undefined;
  const angleMatch = /^(.*)<([^<>]*)>\s*$/.exec(unfolded);
  let display = '';
  if (angleMatch) {
    display = angleMatch[1].trim();
  } else if (unfolded.includes('@')) {
    // 裸邮箱地址：不返回地址，也不把它当显示名
    return undefined;
  } else {
    display = unfolded;
  }
  if (display.length >= 2 && display.startsWith('"') && display.endsWith('"')) {
    display = display.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  const decoded = foldEncodedWords(display);
  const sanitized = sanitizeText(decoded, 100);
  if (sanitized === undefined) return undefined;
  // 显示名恰好是邮箱地址形态时不返回（不泄漏完整发件地址）
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sanitized)) return undefined;
  return sanitized;
}

/** 解析最小 headers（仅 FROM/SUBJECT/DATE/MESSAGE-ID，折叠续行）。 */
export function parseMinimalHeaders(raw: string): {
  from?: string;
  subject?: string;
  date?: string;
  messageId?: string;
} {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const unfolded: string[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += ` ${line.trim()}`;
    } else {
      unfolded.push(line);
    }
  }
  const fields: Record<string, string> = {};
  for (const line of unfolded) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toUpperCase();
    if (name !== 'FROM' && name !== 'SUBJECT' && name !== 'DATE' && name !== 'MESSAGE-ID') continue;
    if (Object.prototype.hasOwnProperty.call(fields, name)) continue;
    fields[name] = line.slice(colon + 1).trim();
  }
  return {
    ...(fields.FROM !== undefined ? { from: fields.FROM } : {}),
    ...(fields.SUBJECT !== undefined ? { subject: fields.SUBJECT } : {}),
    ...(fields.DATE !== undefined ? { date: fields.DATE } : {}),
    ...(fields['MESSAGE-ID'] !== undefined ? { messageId: fields['MESSAGE-ID'] } : {}),
  };
}

function decodeTransferEncoding(body: string, encoding: string): string | null {
  const normalized = encoding.trim().toLowerCase();
  if (normalized === '' || normalized === '7bit' || normalized === '8bit' || normalized === 'binary') return body;
  if (normalized === 'base64') return decodeBase64Tolerant(body);
  if (normalized === 'quoted-printable') return decodeQuotedPrintable(body);
  return null;
}

/** 从 multipart 文本前缀中取第一个可读文本段（text/plain 优先，其次 text/html）。 */
function extractFromMultipart(prefix: string, boundary: string): string | undefined {
  const marker = `--${boundary}`;
  const firstMarker = prefix.indexOf(marker);
  if (firstMarker < 0) return undefined;
  let rest = prefix.slice(firstMarker + marker.length).replace(/^[\r\n]+/, '');
  const parts: Array<{ contentType: string; encoding: string; body: string }> = [];
  for (;;) {
    const nextMarker = rest.indexOf(marker);
    const chunk = nextMarker >= 0 ? rest.slice(0, nextMarker) : rest;
    const afterMarker = nextMarker >= 0 ? rest.slice(nextMarker + marker.length) : '';
    const isClosingBoundary = nextMarker >= 0 && afterMarker.startsWith('--');
    if (nextMarker >= 0 && !isClosingBoundary) {
      rest = afterMarker.replace(/^[\r\n]+/, '');
    } else {
      rest = '';
    }
    if (chunk.trim().length > 0) {
      const separator = /\r?\n\r?\n/.exec(chunk);
      let headers = '';
      let body = chunk;
      if (separator && separator.index !== undefined) {
        headers = chunk.slice(0, separator.index);
        body = chunk.slice(separator.index + separator[0].length);
      }
      const typeMatch = /content-type\s*:\s*([^;\r\n]+)/i.exec(headers);
      const encodingMatch = /content-transfer-encoding\s*:\s*([^;\r\n]+)/i.exec(headers);
      parts.push({
        contentType: (typeMatch ? typeMatch[1] : 'text/plain').trim().toLowerCase(),
        encoding: encodingMatch ? encodingMatch[1] : '',
        body,
      });
    }
    if (nextMarker < 0 || isClosingBoundary) break;
    if (parts.length >= 32) break;
  }
  const ordered = [
    ...parts.filter((p) => p.contentType === 'text/plain'),
    ...parts.filter((p) => p.contentType === 'text/html'),
  ];
  for (const part of ordered) {
    const decoded = decodeTransferEncoding(part.body, part.encoding);
    if (decoded === null) continue;
    const cleaned = sanitizeText(decoded, 200);
    if (cleaned !== undefined) return cleaned;
  }
  return undefined;
}

function looksLikeBase64Blob(prefix: string): boolean {
  const trimmed = prefix.trim();
  if (trimmed.length < 64) return false;
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length < 64) return false;
  if (!/^[A-Za-z0-9+/=]+$/.test(compact)) return false;
  // 正常无空白英文文本通常有空格/标点；纯 base64 长块才解码
  const whitespace = trimmed.length - compact.length;
  const hasLineBreaks = /\r?\n/.test(trimmed);
  return hasLineBreaks || whitespace === 0;
}

function detectMultipartBoundary(text: string): string | undefined {
  const headerMatch = /content-type\s*:\s*multipart\/[^;\r\n]+;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i.exec(text);
  if (headerMatch) {
    const boundary = (headerMatch[1] ?? headerMatch[2] ?? '').trim();
    if (boundary.length > 0) return boundary;
  }
  // BODY[TEXT] 前缀不含顶层 MIME headers：从首行 `--<boundary>` 推断；
  // 仅当边界出现 ≥2 次或前缀内含分段 Content-Type 时认定 multipart，避免把 `-- ` 签名行误判。
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('--') && line.length >= 5) {
      const candidate = line.slice(2).replace(/--$/, '');
      if (!/^[A-Za-z0-9'()+_,\-./:=?]{3,70}$/.test(candidate)) continue;
      const marker = `--${candidate}`;
      const occurrences = text.split(marker).length - 1;
      if (occurrences >= 2 || /content-type\s*:\s*text\//i.test(text)) return candidate;
    }
  }
  return undefined;
}

/** 从 BODY.PEEK[TEXT] 前缀抽取清洗后的短摘录（≤200 码点），失败返回 undefined。 */
export function extractExcerptFromBodyPrefix(prefix: Buffer): string | undefined {
  const hardLimited = prefix.subarray(0, BODY_PREFIX_MAX_BYTES);
  const text = hardLimited.toString('utf8').replace(/^\uFEFF/, '');
  if (text.trim().length === 0) return undefined;

  const boundary = detectMultipartBoundary(text);
  if (boundary !== undefined) {
    const multipart = extractFromMultipart(text, boundary);
    return multipart;
  }

  if (looksLikeBase64Blob(text)) {
    const decoded = decodeBase64Tolerant(text);
    if (decoded !== null) {
      const printable = Array.from(decoded).filter((ch) => {
        const code = ch.codePointAt(0) ?? 0;
        return code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f);
      }).length;
      if (decoded.length > 0 && printable / Array.from(decoded).length >= 0.75) {
        const cleaned = sanitizeText(decoded, 200);
        if (cleaned !== undefined) return cleaned;
      }
    }
  }
  return sanitizeText(text, 200);
}

async function fetchHeaderLiteral(wire: ImapWire, uid: number): Promise<Buffer | null> {
  const result = await wire.command(`UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])`);
  if (result.status !== 'OK') return null;
  for (const line of result.lines) {
    const uidMatch = /\bUID (\d+)\b/.exec(line.text);
    if (uidMatch && Number.parseInt(uidMatch[1], 10) === uid && line.literals.length > 0) {
      return line.literals[0].subarray(0, HEADER_LITERAL_MAX_BYTES);
    }
  }
  return null;
}

async function fetchBodyPrefixLiteral(wire: ImapWire, uid: number): Promise<Buffer | null> {
  const result = await wire.command(`UID FETCH ${uid} (BODY.PEEK[TEXT]<0.${BODY_PREFIX_MAX_BYTES}>)`);
  if (result.status !== 'OK') return null;
  for (const line of result.lines) {
    const uidMatch = /\bUID (\d+)\b/.exec(line.text);
    if (uidMatch && Number.parseInt(uidMatch[1], 10) === uid && line.literals.length > 0) {
      return line.literals[0].subarray(0, BODY_PREFIX_MAX_BYTES);
    }
  }
  return null;
}

function parseUidSearchResult(lines: ImapLogicalLine[]): number[] {
  const uids: number[] = [];
  for (const line of lines) {
    if (!/^\* SEARCH\b/i.test(line.text)) continue;
    const tokens = line.text.split(/\s+/).slice(2);
    for (const token of tokens) {
      if (/^\d+$/.test(token)) {
        const value = Number.parseInt(token, 10);
        if (Number.isSafeInteger(value) && value > 0) uids.push(value);
      }
    }
  }
  return uids;
}

function extractResponseCode(lines: ImapLogicalLine[], code: string): number | undefined {
  const re = new RegExp(`\\[${code} (\\d+)\\]`, 'i');
  for (const line of lines) {
    const match = re.exec(line.text);
    if (match) {
      const value = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(value)) return value;
    }
  }
  return undefined;
}

export async function fetchEmailEvents(
  source: EmailSourceIdentity,
  credentials: EmailCredentials,
  options: EmailConnectorOptions = {},
): Promise<ConnectorResult> {
  if (!credentials || hasUnsafeCredentialChars(credentials.user) || hasUnsafeCredentialChars(credentials.authCode)) {
    throw new CredentialsError();
  }
  const endpointDefault = EMAIL_ENDPOINTS[source.provider];
  const host = options.endpoint?.host ?? endpointDefault.host;
  const port = options.endpoint?.port ?? endpointDefault.port;
  const servername = options.tls?.servername ?? (net.isIP(host) === 0 ? host : undefined);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxCandidates = Math.min(Math.max(options.maxCandidates ?? EMAIL_MAX_CANDIDATES, 1), EMAIL_MAX_CANDIDATES);

  let socket: tls.TLSSocket | null = null;
  let wire: ImapWire | null = null;
  let timer: NodeJS.Timeout | null = null;
  try {
    socket = await connectTls(host, port, servername, options.tls?.ca, timeoutMs);
    wire = new ImapWire(socket);
    socket.setTimeout(timeoutMs, () => {
      socket?.destroy(new Error('imap_timeout'));
    });
    timer = setTimeout(() => socket?.destroy(new Error('imap_timeout')), timeoutMs * 2);

    await wire.readGreeting();

    const login = await wire.command(`LOGIN ${quoteImapString(credentials.user)} ${quoteImapString(credentials.authCode)}`);
    if (login.status !== 'OK') throw new Error('imap_login_failed');

    if (source.provider === '163') {
      const idResult = await wire.command('ID ("name" "synova-work-signals" "version" "0.1")');
      if (idResult.status !== 'OK') throw new Error('imap_id_failed');
    }

    const examine = await wire.command('EXAMINE INBOX');
    if (examine.status !== 'OK') throw new Error('imap_examine_failed');
    const uidNext = extractResponseCode(examine.lines, 'UIDNEXT');
    const uidValidity = extractResponseCode(examine.lines, 'UIDVALIDITY');

    const searchCommand =
      uidNext !== undefined && uidNext > 1
        ? `UID SEARCH UID ${Math.max(1, uidNext - maxCandidates)}:*`
        : 'UID SEARCH ALL';
    const search = await wire.command(searchCommand);
    if (search.status !== 'OK') throw new Error('imap_search_failed');
    let candidateUids = parseUidSearchResult(search.lines);
    candidateUids = candidateUids.filter((uid) => uidNext === undefined || uid < uidNext);
    candidateUids.sort((a, b) => a - b);
    candidateUids = candidateUids.slice(-maxCandidates);

    const events: EventDraft[] = [];
    let degraded = false;
    const fallbackOccurredAt = '1970-01-01T00:00:00.000Z';

    for (const uid of candidateUids) {
      const headerLiteral = await fetchHeaderLiteral(wire, uid);
      if (headerLiteral === null) {
        degraded = true;
        continue;
      }
      const headers = parseMinimalHeaders(headerLiteral.toString('utf8'));

      let occurredAt = fallbackOccurredAt;
      if (headers.date !== undefined) {
        const parsed = new Date(headers.date);
        if (Number.isFinite(parsed.getTime())) {
          occurredAt = parsed.toISOString();
        } else {
          degraded = true;
        }
      } else {
        degraded = true;
      }

      const messageKey =
        headers.messageId !== undefined && headers.messageId.length > 0
          ? `message-id:${headers.messageId.replace(/\s+/g, ' ').trim()}`
          : `uid:${uidValidity ?? 0}:${uid}`;
      const messageRef = deriveOpaqueRef('email-message-ref', [source.provider, messageKey]);
      const eventId = deriveEventId(['email', source.instanceId, messageRef, occurredAt]);

      const senderName = extractSenderName(headers.from);
      const subject = headers.subject !== undefined ? sanitizeText(foldEncodedWords(headers.subject), 200) : undefined;

      let excerpt: string | undefined;
      const bodyPrefix = await fetchBodyPrefixLiteral(wire, uid);
      if (bodyPrefix === null) {
        degraded = true;
      } else {
        excerpt = extractExcerptFromBodyPrefix(bodyPrefix);
        if (excerpt === undefined) degraded = true;
      }

      const content: EmailContent = {};
      if (senderName !== undefined) content.senderName = senderName;
      if (subject !== undefined) content.subject = subject;
      if (excerpt !== undefined) content.excerpt = excerpt;

      events.push({
        eventId,
        sourceType: 'email',
        sourceInstanceRef: source.instanceId,
        kind: 'email.received',
        occurredAt,
        sourceRef: { provider: source.provider, folder: 'INBOX', messageRef },
        content,
      });
    }

    return {
      events,
      degraded,
      ...(degraded ? { degradedCode: 'partial_content_unavailable' as const } : {}),
    };
  } catch (error) {
    if (error instanceof WorkSignalError) throw error;
    throw new UpstreamError('source_unavailable');
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (wire !== null) {
      await wire.logoutQuietly();
      wire.destroy();
    } else if (socket !== null) {
      socket.destroy();
    }
  }
}
