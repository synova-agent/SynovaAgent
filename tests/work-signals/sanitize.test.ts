import { describe, it, expect } from 'vitest';
import {
  decodeHtmlEntities,
  normalizeWhitespace,
  sanitizeText,
  stripHtml,
  truncateUnicode,
} from '../../src/work-signals/sanitize';

describe('sanitize (最小内容清洗)', () => {
  it('剥离 HTML 标签、脚本与注释，并解码常见实体', () => {
    const input = '<p>Hello&nbsp;<b>World</b></p><script>alert(1)</script><!-- secret --><div>A &amp; B &lt;ok&gt; &#39;x&#39;</div>';
    const out = sanitizeText(input, 200);
    expect(out).toBe("Hello World A & B <ok> 'x'");
    expect(out).not.toContain('alert');
    expect(out).not.toContain('secret');
  });

  it('去除控制字符/零宽/双向覆盖并压缩空白', () => {
    const input = '  line1\r\n\tline2\u0000\u0007\u202Eevil\u200B  end  ';
    expect(normalizeWhitespace(input)).toBe('line1 line2evil end');
    expect(sanitizeText(input, 200)).toBe('line1 line2evil end');
  });

  it('按 Unicode 码点截断且不截断代理对', () => {
    const cjk = '汉'.repeat(250);
    const truncatedCjk = truncateUnicode(cjk, 200);
    expect(Array.from(truncatedCjk)).toHaveLength(200);
    const emoji = '😀'.repeat(201);
    const truncatedEmoji = truncateUnicode(emoji, 200);
    expect(Array.from(truncatedEmoji)).toHaveLength(200);
    expect(truncatedEmoji).not.toContain('\uFFFD');
    expect(sanitizeText(cjk, 200)).toHaveLength(200);
  });

  it('空/非字符串/纯标签返回 undefined，不伪造内容', () => {
    expect(sanitizeText(undefined, 200)).toBeUndefined();
    expect(sanitizeText(123, 200)).toBeUndefined();
    expect(sanitizeText('', 200)).toBeUndefined();
    expect(sanitizeText('   \n\t ', 200)).toBeUndefined();
    expect(sanitizeText('<div><script>x</script></div>', 200)).toBeUndefined();
  });

  it('支持独立 stripHtml / decodeHtmlEntities', () => {
    expect(stripHtml('<b>bold</b> text')).toBe('bold text');
    expect(decodeHtmlEntities('&amp;&lt;&gt;&quot;&#x41;&#66;')).toBe('&<>"AB');
  });

  it('限制 senderName 100 / subject 200 / author 64 的长度上限', () => {
    expect(sanitizeText('a'.repeat(300), 100)).toHaveLength(100);
    expect(sanitizeText('b'.repeat(300), 200)).toHaveLength(200);
    expect(sanitizeText('c'.repeat(300), 64)).toHaveLength(64);
  });
});
