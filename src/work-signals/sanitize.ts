/**
 * 最小内容清洗：
 * - 去 HTML 标签（script/style 整块移除，实体解码）
 * - 去控制字符 / 零宽与双向覆盖不可见字符
 * - 压缩空白（跨行折叠为单空格）
 * - 按 Unicode 码点截断到上限（不截断代理对）
 * 空结果返回 undefined，调用方省略该字段（不伪造 excerpt）。
 */

const INVISIBLE_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      return safeCodePoint(codePoint) ?? match;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      return safeCodePoint(codePoint) ?? match;
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()];
    return named ?? match;
  });
}

function safeCodePoint(codePoint: number): string | undefined {
  if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return undefined;
  // 排除代理区与不可见控制类码点
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return undefined;
  if (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) return undefined;
  if (codePoint >= 0x7f && codePoint <= 0x9f) return undefined;
  return String.fromCodePoint(codePoint);
}

export function stripHtml(input: string): string {
  let text = input;
  // 去掉注释、脚本、样式（含内容）
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  // 未闭合的 script/style（正文前缀被截断时）
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*$/gi, ' ');
  // 块级标签/换行标签替换为空格，避免词粘连
  text = text.replace(/<\/?(?:br|p|div|li|ul|ol|tr|td|th|table|h[1-6]|blockquote|pre|hr)\b[^>]*>/gi, ' ');
  // 其余标签（含未闭合残留的尾部标签片段）
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  text = text.replace(/<[^>]*$/, '');
  return decodeHtmlEntities(text);
}

export function normalizeWhitespace(input: string): string {
  return input.replace(INVISIBLE_CHARS, '').replace(/\s+/g, ' ').trim();
}

/** 截断到最多 maxCodePoints 个 Unicode 码点。 */
export function truncateUnicode(input: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  const points = Array.from(input);
  if (points.length <= maxCodePoints) return input;
  return points.slice(0, maxCodePoints).join('').trimEnd();
}

/**
 * @input 任意外部文本（html 或纯文本）
 * @output 清洗后的安全短文本；空字符串返回 undefined
 * @degraded 不产生降级；调用方在源字段缺失时自行决定降级
 */
export function sanitizeText(input: unknown, maxCodePoints: number): string | undefined {
  if (typeof input !== 'string') return undefined;
  if (input.length === 0) return undefined;
  const noTags = stripHtml(input);
  const normalized = normalizeWhitespace(noTags);
  if (normalized.length === 0) return undefined;
  const truncated = truncateUnicode(normalized, maxCodePoints);
  return truncated.length > 0 ? truncated : undefined;
}
