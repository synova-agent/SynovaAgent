import { describe, it, expect } from 'vitest';
import {
  CURSOR_MAX_LENGTH,
  CursorInvalidError,
  compareCursorKey,
  decodeCursor,
  encodeCursor,
} from '../../src/work-signals/cursor';

const KEY = { occurredAt: '2026-12-30T03:00:00.000Z', eventId: 'a'.repeat(64) };

describe('cursor (不透明游标)', () => {
  it('编码/解码往返一致，仅含版本/实例/key', () => {
    const encoded = encodeCursor('qq-email', KEY);
    expect(encoded.length).toBeLessThanOrEqual(CURSOR_MAX_LENGTH);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    const decoded = decodeCursor(encoded, 'qq-email');
    expect(decoded).toEqual({ instanceId: 'qq-email', key: KEY });
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['e', 'i', 't', 'v']);
    expect(payload.v).toBe(1);
  });

  it('跨实例/非法格式/超长/空 cursor 一律 CursorInvalidError', () => {
    const encoded = encodeCursor('qq-email', KEY);
    expect(() => decodeCursor(encoded, 'netease-163-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor('', 'qq-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor('not a cursor', 'qq-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor('====', 'qq-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor('A'.repeat(600), 'qq-email')).toThrow(CursorInvalidError);
    const padded = encodeCursor('qq-email', KEY).replace(/-/g, '+').replace(/_/g, '/') + '=';
    expect(() => decodeCursor(padded, 'qq-email')).toThrow(CursorInvalidError);
  });

  it('拒绝未知字段、错误版本、非法时间/哈希', () => {
    const make = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const base = { v: 1, i: 'qq-email', t: KEY.occurredAt, e: KEY.eventId };
    expect(() => decodeCursor(make({ ...base, extra: 1 }), 'qq-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor(make({ ...base, v: 2 }), 'qq-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor(make({ ...base, t: 'yesterday' }), 'qq-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor(make({ ...base, e: 'short' }), 'qq-email')).toThrow(CursorInvalidError);
    expect(() => decodeCursor(make({ ...base, e: 'zz'.repeat(32) }), 'qq-email')).toThrow(CursorInvalidError);
  });

  it('按 (occurredAt, eventId) 字典序比较', () => {
    const a = { occurredAt: '2026-12-30T03:00:00.000Z', eventId: 'a'.repeat(64) };
    const b = { occurredAt: '2026-12-30T03:00:00.000Z', eventId: 'b'.repeat(64) };
    const c = { occurredAt: '2026-12-30T03:00:01.000Z', eventId: 'a'.repeat(64) };
    expect(compareCursorKey(a, b)).toBeLessThan(0);
    expect(compareCursorKey(b, a)).toBeGreaterThan(0);
    expect(compareCursorKey(a, c)).toBeLessThan(0);
    expect(compareCursorKey(a, a)).toBe(0);
  });
});
