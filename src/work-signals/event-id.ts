import { createHash } from 'node:crypto';

/**
 * 稳定不透明 eventId：SHA-256(各部分以 NUL 分隔) → 64 位小写 hex。
 * 不含正文/地址/token，跨重启稳定；长度 64 ≤ 128，仅 [0-9a-f] 安全字符。
 */
export function deriveEventId(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part, 'utf8');
    hash.update('\u0000');
  }
  return hash.digest('hex');
}

/** 稳定不透明来源引用哈希（用于邮箱 messageRef，不返回 Message-ID 或地址原文）。 */
export function deriveOpaqueRef(kind: string, parts: readonly string[]): string {
  return deriveEventId([kind, ...parts]);
}
