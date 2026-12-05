/**
 * UTF-8 编解码的小工具。
 *
 * jsdom / 老式浏览器没有全局 `TextEncoder` / `TextDecoder`，而 Node.js 的
 * `Buffer` 又不一定存在于浏览器里。这里统一按
 * `TextEncoder → Buffer → 手写回退` 的顺序降级，保证浏览器与 Node 双环境可用。
 */

/** 把 UTF-8 字节（或已是字符串的内容）解码为字符串。 */
export function utf8Decode(data: string | Uint8Array | ArrayBuffer): string {
  if (typeof data === 'string') return data;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder().decode(bytes);
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    ).toString('utf-8');
  }
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** 把字符串编码为 UTF-8 字节。 */
export function utf8Encode(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(text, 'utf-8'));
  }
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}
