/**
 * 内存 WebDAV 服务器（测试桩）
 *
 * 通过 `WebDAVOptions.httpClient` 注入，使单元测试无需真实 WebDAV 服务即可
 * 覆盖 `SyncableWebDAVFS` 的全部行为契约。
 *
 * 关键特性：
 *  - 支持 GET / PUT / DELETE / MKCOL / PROPFIND（Depth 0、1、infinity）/ MOVE。
 *  - **故意改写 Last-Modified**：每次 PUT 都把 mtime 设为服务器当前时间，
 *    复现真实 WebDAV 服务端「mtime 不可信」这一约束 —— 这正是每目录 mtime
 *    清单要解决的问题。
 *  - 根目录 ETag 由根的直接子项列表派生：只有根层发生变化才会变，
 *    与真实服务器（Nextcloud 等）行为一致。
 */

import { utf8Encode, utf8Decode } from '../../utf8';

export interface MemoryNode {
  type: 'file' | 'dir';
  data?: Uint8Array;
  mtimeMs: number;
}

export interface MemoryRequestOptions {
  headers?: Record<string, string>;
  body?: any;
  responseType?: 'text' | 'arraybuffer' | 'blob' | 'json';
  timeout?: number;
}

export interface MemoryResponse {
  data: any;
  status: number;
  headers: Record<string, string>;
}

function normalize(p: string): string {
  let path = p.startsWith('/') ? p : `/${p}`;
  path = path.replace(/\/+/g, '/');
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function toBytes(body: any): Uint8Array {
  if (body == null) return new Uint8Array(0);
  if (typeof body === 'string') return utf8Encode(body);
  if (body instanceof Uint8Array) return body;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return utf8Encode(String(body));
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function httpDate(ms: number): string {
  return new Date(ms).toUTCString();
}

export class MemoryWebDAVServer {
  /** 规范化路径 → 节点。仅用于测试断言。 */
  readonly nodes = new Map<string, MemoryNode>();

  /** 计数器，用于让每次写入的服务器时间都不同（模拟服务端改写 mtime）。 */
  private clock = 1_700_000_000_000;

  /** 记录请求次数，便于断言请求数量。 */
  readonly requestLog: { method: string; path: string }[] = [];

  constructor() {
    this.nodes.set('/', { type: 'dir', mtimeMs: this.clock });
  }

  // ------------------------------------------------------------------------
  // 测试辅助
  // ------------------------------------------------------------------------

  /** 预置一个文件（不经过 HTTP），用于构造历史数据场景。 */
  seedFile(path: string, content: string | Uint8Array, mtimeMs?: number): void {
    const p = normalize(path);
    this.ensureParents(p);
    this.nodes.set(p, {
      type: 'file',
      data: typeof content === 'string' ? utf8Encode(content) : content,
      mtimeMs: mtimeMs ?? this.nextTick(),
    });
  }

  /** 预置一个目录。 */
  seedDir(path: string): void {
    const p = normalize(path);
    this.ensureParents(p);
    this.nodes.set(p, { type: 'dir', mtimeMs: this.nextTick() });
  }

  /** 直接读原始节点（绕过 HTTP），用于断言清单内容。 */
  readRaw(path: string): MemoryNode | undefined {
    return this.nodes.get(normalize(path));
  }

  /** 列出某目录下的原始条目名（含隐藏文件与内部文件）。 */
  rawChildren(dir: string): string[] {
    const d = normalize(dir);
    const prefix = d === '/' ? '/' : `${d}/`;
    const out: string[] = [];
    for (const key of this.nodes.keys()) {
      if (key === '/' || key === d) continue;
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      out.push(rest);
    }
    return out.sort();
  }

  /** 手动让根 ETag 变化，模拟「外部改动了远端」。 */
  touchRoot(): void {
    this.nodes.set('/', { type: 'dir', mtimeMs: this.nextTick() });
    this.seedFile(`/.external-${this.clock}.txt`, 'x');
  }

  private nextTick(): number {
    this.clock += 1000;
    return this.clock;
  }

  /**
   * 根 ETag 由根的直接子项列表派生。
   * 只有根层发生变化才会变 —— 与真实 WebDAV 服务器一致。
   */
  private rootEtag(): string {
    return `"d-/-${this.childrenOf('/').join('|')}"`;
  }

  // ------------------------------------------------------------------------
  // HTTP 入口
  // ------------------------------------------------------------------------

  request(method: string, url: string, options: MemoryRequestOptions = {}): MemoryResponse {
    const path = normalize(this.pathOf(url));
    this.requestLog.push({ method, path });
    const m = method.toUpperCase();

    switch (m) {
      case 'PROPFIND':
        return this.propfind(path, options.headers ?? {});
      case 'GET':
        return this.get(path, options.responseType);
      case 'PUT':
        return this.put(path, options.body);
      case 'DELETE':
        return this.del(path);
      case 'MKCOL':
        return this.mkcol(path);
      case 'MOVE':
        return this.move(path, options.headers ?? {});
      case 'COPY':
        return this.copy(path, options.headers ?? {});
      default:
        return { data: '', status: 405, headers: {} };
    }
  }

  private pathOf(url: string): string {
    try {
      return new URL(url).pathname || '/';
    } catch {
      return url;
    }
  }

  // ------------------------------------------------------------------------
  // 方法实现
  // ------------------------------------------------------------------------

  private ensureParents(path: string): void {
    const parts = path.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += `/${parts[i]}`;
      if (!this.nodes.has(cur)) {
        this.nodes.set(cur, { type: 'dir', mtimeMs: this.nextTick() });
      }
    }
  }

  private propfind(path: string, headers: Record<string, string>): MemoryResponse {
    const target = this.nodes.get(path);
    if (!target) return { data: '', status: 404, headers: {} };

    const depth = (headers['Depth'] ?? headers['depth'] ?? '1').toLowerCase();
    const wanted: string[] = [path];
    if (depth === '1') {
      for (const child of this.childrenOf(path)) wanted.push(child);
    } else if (depth === 'infinity') {
      for (const key of this.nodes.keys()) {
        if (key === path) continue;
        if (path === '/' || key.startsWith(`${path}/`)) wanted.push(key);
      }
    }

    const body = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<D:multistatus xmlns:D="DAV:">',
      ...wanted.map(p => this.responseXml(p)),
      '</D:multistatus>',
    ].join('');

    return { data: body, status: 207, headers: { 'content-type': 'application/xml' } };
  }

  private childrenOf(dir: string): string[] {
    const prefix = dir === '/' ? '/' : `${dir}/`;
    const out: string[] = [];
    for (const key of this.nodes.keys()) {
      if (key === dir || key === '/') continue;
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      out.push(key);
    }
    return out.sort();
  }

  private responseXml(path: string): string {
    const node = this.nodes.get(path)!;
    const href = path === '/' ? '/' : path;
    const isDir = node.type === 'dir';
    const size = isDir ? 0 : (node.data?.byteLength ?? 0);
    const etag = isDir
      ? `"d-${path}-${this.childrenOf(path).join('|')}"`
      : `"${path}-${node.mtimeMs}"`;
    return [
      '<D:response>',
      `<D:href>${xmlEscape(href)}</D:href>`,
      '<D:propstat>',
      '<D:prop>',
      isDir
        ? '<D:resourcetype><D:collection/></D:resourcetype>'
        : '<D:resourcetype/>',
      `<D:getlastmodified>${httpDate(node.mtimeMs)}</D:getlastmodified>`,
      isDir
        ? ''
        : `<D:getcontentlength>${size}</D:getcontentlength>`,
      `<D:getetag>${xmlEscape(etag)}</D:getetag>`,
      '</D:prop>',
      '<D:status>HTTP/1.1 200 OK</D:status>',
      '</D:propstat>',
      '</D:response>',
    ].join('');
  }

  private get(path: string, responseType?: string): MemoryResponse {
    const node = this.nodes.get(path);
    if (!node || node.type !== 'file') return { data: '', status: 404, headers: {} };
    const bytes = node.data ?? new Uint8Array(0);
    if (responseType === 'arraybuffer') {
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      return { data: buf, status: 200, headers: {} };
    }
    return { data: utf8Decode(bytes), status: 200, headers: {} };
  }

  private put(path: string, body: any): MemoryResponse {
    this.ensureParents(path);
    const parent = path.substring(0, path.lastIndexOf('/')) || '/';
    if (!this.nodes.has(parent)) {
      // 父级不存在（非递归创建场景）
      return { data: '', status: 409, headers: {} };
    }
    // 服务端改写 mtime —— 这正是清单方案要绕过的行为
    this.nodes.set(path, { type: 'file', data: toBytes(body), mtimeMs: this.nextTick() });
    return { data: '', status: 201, headers: {} };
  }

  private del(path: string): MemoryResponse {
    if (!this.nodes.has(path)) return { data: '', status: 404, headers: {} };
    const prefix = `${path}/`;
    for (const key of Array.from(this.nodes.keys())) {
      if (key === path || key.startsWith(prefix)) this.nodes.delete(key);
    }
    return { data: '', status: 204, headers: {} };
  }

  private mkcol(path: string): MemoryResponse {
    if (this.nodes.has(path)) return { data: '', status: 405, headers: {} };
    const parent = path.substring(0, path.lastIndexOf('/')) || '/';
    if (!this.nodes.has(parent)) return { data: '', status: 409, headers: {} };
    this.nodes.set(path, { type: 'dir', mtimeMs: this.nextTick() });
    return { data: '', status: 201, headers: {} };
  }

  private move(path: string, headers: Record<string, string>): MemoryResponse {
    const destRaw = headers['Destination'] ?? headers['destination'] ?? '';
    const dest = normalize(this.pathOf(destRaw));
    const node = this.nodes.get(path);
    if (!node) return { data: '', status: 404, headers: {} };
    this.ensureParents(dest);

    const entries = Array.from(this.nodes.entries())
      .filter(([k]) => k === path || k.startsWith(`${path}/`))
      .map(([k, v]) => [k, v] as [string, MemoryNode]);

    for (const [k] of entries) this.nodes.delete(k);
    for (const [k, v] of entries) {
      const suffix = k.slice(path.length);
      this.nodes.set(`${dest}${suffix}`, v);
    }
    return { data: '', status: 201, headers: {} };
  }

  private copy(path: string, headers: Record<string, string>): MemoryResponse {
    const destRaw = headers['Destination'] ?? headers['destination'] ?? '';
    const dest = normalize(this.pathOf(destRaw));
    const node = this.nodes.get(path);
    if (!node) return { data: '', status: 404, headers: {} };
    this.ensureParents(dest);
    for (const [k, v] of Array.from(this.nodes.entries())) {
      if (k !== path && !k.startsWith(`${path}/`)) continue;
      const suffix = k.slice(path.length);
      this.nodes.set(`${dest}${suffix}`, { ...v, data: v.data ? v.data.slice() : undefined });
    }
    return { data: '', status: 201, headers: {} };
  }
}

/** 构造可注入 `WebDAVOptions.httpClient` 的适配器。 */
export function createMemoryHttpClient(server: MemoryWebDAVServer) {
  return {
    request: (method: string, url: string, options?: MemoryRequestOptions) =>
      Promise.resolve(server.request(method, url, options ?? {})),
  };
}
