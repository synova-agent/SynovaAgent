import { WorkSignalError } from './errors';

/**
 * 不透明 cursor：base64url(JSON{v,i,t,e})，≤512 字符。
 * 仅含版本、instanceId、最后 key（occurredAt + eventId）；无内容/凭据。
 */

export const CURSOR_MAX_LENGTH = 512;
const CURSOR_VERSION = 1;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const EVENT_ID_RE = /^[0-9a-f]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface CursorKey {
  occurredAt: string;
  eventId: string;
}

export interface DecodedCursor {
  instanceId: string;
  key: CursorKey;
}

export class CursorInvalidError extends WorkSignalError {
  constructor() {
    super('cursor_invalid');
    this.name = 'CursorInvalidError';
  }
}

export function encodeCursor(instanceId: string, key: CursorKey): string {
  if (!ISO_TIMESTAMP_RE.test(key.occurredAt) || !EVENT_ID_RE.test(key.eventId)) {
    throw new CursorInvalidError();
  }
  const payload = JSON.stringify({ v: CURSOR_VERSION, i: instanceId, t: key.occurredAt, e: key.eventId });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  if (encoded.length > CURSOR_MAX_LENGTH) throw new CursorInvalidError();
  return encoded;
}

export function decodeCursor(raw: string, expectedInstanceId: string): DecodedCursor {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > CURSOR_MAX_LENGTH) {
    throw new CursorInvalidError();
  }
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new CursorInvalidError();
  // 拒绝非规范 base64url（例如多余填充或尾随位）
  const buf = Buffer.from(raw, 'base64url');
  if (buf.toString('base64url') !== raw) throw new CursorInvalidError();
  if (buf.length > 400) throw new CursorInvalidError();

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new CursorInvalidError();
  }
  if (!isPlainRecord(parsed)) {
    throw new CursorInvalidError();
  }
  const record = parsed;
  const keys = Object.keys(record);
  if (keys.length !== 4 || !keys.every((k) => k === 'v' || k === 'i' || k === 't' || k === 'e')) {
    throw new CursorInvalidError();
  }
  if (record.v !== CURSOR_VERSION) throw new CursorInvalidError();
  if (typeof record.i !== 'string' || record.i !== expectedInstanceId) throw new CursorInvalidError();
  if (typeof record.t !== 'string' || !ISO_TIMESTAMP_RE.test(record.t)) throw new CursorInvalidError();
  if (typeof record.e !== 'string' || !EVENT_ID_RE.test(record.e)) throw new CursorInvalidError();
  return { instanceId: record.i, key: { occurredAt: record.t, eventId: record.e } };
}

/** 比较排序 key：(occurredAt, eventId) 字典序。返回 <0 / 0 / >0。 */
export function compareCursorKey(a: CursorKey, b: CursorKey): number {
  if (a.occurredAt < b.occurredAt) return -1;
  if (a.occurredAt > b.occurredAt) return 1;
  if (a.eventId < b.eventId) return -1;
  if (a.eventId > b.eventId) return 1;
  return 0;
}
