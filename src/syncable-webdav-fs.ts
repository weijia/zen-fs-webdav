/**
 * SyncableWebDAVFS
 *
 * 将 `zen-fs-webdav` 的 `WebDAVFS` 适配为 `zen-fs-sync` 的 `SyncableFS` 接口，
 * 使 WebDAV 后端可直接接入 zen-fs-sync 同步引擎（单向 / 双向同步、watch 模式），
 * 并可作为 `zen-fs-config` 的同步副本使用。
 *
 * 设计原则：
 *  - 以 **适配器** 形式包装现有 `WebDAVFS`，不改动原有 API，向后兼容。
 *  - 处理类型差异：
 *      · `stat()` 返回 `Stats`，需补充 `mode` / `mtimeMs` 以满足 `isFile()` / `isDirectory()` 判断。
 *      · `writeFile` 接受 `Buffer | string`，`SyncableFS` 要求 `string | Uint8Array`。
 *      · `writeFile` 返回 `WebDAVResult`，`SyncableFS` 要求 `Promise<void>`。
 *  - WebDAV 为远程后端，额外实现：
 *      · `writeFileWithMtime` —— 用「每目录一个 `.mtime.json` 清单」保留精确 mtime
 *        （服务端会改写 Last-Modified）。清单由 `MtimeManifestStore` 维护。
 *      · `shouldSync` —— 基于根目录 PROPFIND 的 ETag 基准，避免每次全量扫描。
 *      · `createSnapshot` —— 基于 `readDir` 批量获取，构建高效快照。
 *  - 远程后端不支持文件系统事件，故 **不实现** `onChange`，由同步引擎回退到轮询。
 *  - 内部实现文件（清单 / 临时文件 / 旧 `.mtime` sidecar）必须对调用者隐藏：
 *    `readdir` 与 `createSnapshot` 都会过滤它们。
 *
 * 详细设计见 docs/design-sync-backend.md。
 */

import { WebDAVFS } from './webdav-fs';
import { WebDAVOptions, Stats } from './types';
import { normalizePath, getDirFromPath, getBasename } from './utils';
import { MtimeManifestStore, isInternalFile } from './mtime-manifest';
import { utf8Decode } from './utf8';

// zen-fs-sync 仅用于类型（import type），运行时不依赖。
import type { SyncableFS, FileStat, FileSnapshot, SyncFilter } from 'zen-fs-sync';

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/** 文件类型 mode（与 zen-fs-sync 的 isFile / isDirectory 判断保持一致）。 */
const S_IFREG = 0o100644; // 普通文件
const S_IFDIR = 0o040755; // 目录

// --------------------------------------------------------------------------
// 辅助函数
// --------------------------------------------------------------------------

/**
 * 将 `WebDAVFS` 的 `Stats` 转换为 `zen-fs-sync` 的 `FileStat`。
 *
 * 关键差异：
 *  - `Stats` 用 `isDirectory: boolean` 表达类型；`FileStat` 用 `mode`（由 `isFile()` / `isDirectory()` 判断）。
 *  - `Stats.lastModified` 是 `Date`；`FileStat.mtimeMs` 是毫秒时间戳（number）。
 */
function toFileStat(stat: Stats): FileStat {
  const isDirectory = stat.isDirectory;
  const mtimeMs = stat.lastModified ? stat.lastModified.getTime() : Date.now();

  return {
    mode: isDirectory ? S_IFDIR : S_IFREG,
    size: stat.size,
    mtimeMs,
  };
}

/** glob（仅匹配文件名）→ 正则。`*` 匹配任意字符，`?` 匹配单个字符。 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

/**
 * 按 `zen-fs-sync` 的 `SyncFilter` 判定路径是否参与快照。
 *
 * - `includePrefixes`：非空时，路径必须以其中之一开头。
 * - `excludePrefixes`：命中任一前缀即排除。
 * - `includeGlobs`：非空时，文件名须匹配任一 glob（仅匹配文件名部分）。
 */
function matchesFilter(path: string, filter?: SyncFilter): boolean {
  if (!filter) return true;
  const { includePrefixes, excludePrefixes, includeGlobs } = filter;
  if (excludePrefixes?.length && excludePrefixes.some(p => path.startsWith(p))) return false;
  if (includePrefixes?.length && !includePrefixes.some(p => path.startsWith(p))) return false;
  if (includeGlobs?.length) {
    const name = getBasename(path);
    if (!includeGlobs.some(g => globToRegExp(g).test(name))) return false;
  }
  return true;
}

/** 将 `string | Uint8Array` 转为 `WebDAVFS.writeFile` 接受的 `Buffer | string`。 */
function toWriteData(data: string | Uint8Array): Buffer | string {
  if (typeof data === 'string') {
    return data;
  }
  // 浏览器 / Node 兼容：优先用 Buffer，否则 Uint8Array
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(data);
  }
  return data as unknown as string;
}

// --------------------------------------------------------------------------
// 选项
// --------------------------------------------------------------------------

export interface SyncableWebDAVFSOptions extends WebDAVOptions {
  /**
   * 是否启用「每目录 mtime 清单」以保留精确 mtime。默认 true。
   * 关闭后 `stat` 直接使用服务端 `Last-Modified`。
   */
  preciseMtime?: boolean;
  /** 清单是否用「临时文件 + MOVE」原子写。默认 true（更安全，多 2 个请求）。 */
  atomicManifestWrites?: boolean;
  /** 清单文件名。默认 `.mtime.json`。 */
  manifestName?: string;
}

// --------------------------------------------------------------------------
// 适配器类
// --------------------------------------------------------------------------

export class SyncableWebDAVFS implements SyncableFS {
  readonly backendName = 'webdav';

  private readonly fs: WebDAVFS;
  private readonly manifest: MtimeManifestStore;

  // shouldSync 使用的远端基准快照（根 ETag，或根清单指纹）
  private rootBaseline: string | null = null;

  constructor(options: SyncableWebDAVFSOptions) {
    this.fs = new WebDAVFS(options);
    this.manifest = new MtimeManifestStore(this.fs, {
      preciseMtime: options.preciseMtime,
      manifestName: options.manifestName,
      atomicWrites: options.atomicManifestWrites,
    });
  }

  // ------------------------------------------------------------------------
  // 必需方法
  // ------------------------------------------------------------------------

  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  readFile(path: string): Promise<Buffer>;
  async readFile(path: string, encoding?: BufferEncoding): Promise<string | Buffer> {
    // 同步引擎始终以 'utf-8' 读取；带 encoding 时必须返回 string（SyncableFS 契约）
    if (encoding) {
      const text = await this.fs.readFile(path, encoding);
      return typeof text === 'string' ? text : utf8Decode(text as Uint8Array);
    }
    const data = await this.fs.readFile(path);
    if (typeof data === 'string') {
      return data;
    }
    // Buffer -> Uint8Array（浏览器安全）
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
      return data;
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(data);
    }
    return data as unknown as Buffer;
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    await this._writeFile(path, data, undefined);
  }

  /**
   * 内部写入。
   *
   * @param mtimeMs 提供时登记进目录清单；未提供时若清单已缓存并含该条目则摘除，
   *                让服务端 mtime 接管（避免陈旧的精确 mtime 误导同步引擎）。
   */
  private async _writeFile(
    path: string,
    data: string | Uint8Array,
    mtimeMs: number | undefined,
  ): Promise<void> {
    const result = await this.fs.writeFile(path, toWriteData(data));
    if (!result.success) {
      throw new Error(`WebDAV writeFile failed: ${path} (status ${result.statusCode})`);
    }
    try {
      if (mtimeMs !== undefined) {
        await this.manifest.setMtime(path, mtimeMs);
      } else {
        await this.manifest.dropMtimeIfCached(path);
      }
    } catch {
      // 清单维护失败不阻断文件内容写入
    }
  }

  async unlink(path: string): Promise<void> {
    await this.fs.unlink(path);
    try {
      await this.manifest.removeMtime(path);
    } catch {
      // 清单维护失败不阻断删除
    }
  }

  async readdir(path: string): Promise<string[]> {
    const entries = await this.fs.readDir(path, { includeHidden: true });
    // 递归列举时 entry.name 可能含 `/`，统一按 basename 判定
    return entries
      .filter(entry => !isInternalFile(getBasename(entry.path)))
      .map(entry => entry.name);
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    await this.fs.mkdir(path, { recursive: options?.recursive });
  }

  async stat(path: string): Promise<FileStat> {
    const s = await this.fs.stat(path);
    const stat = toFileStat(s);
    // 优先使用所在目录清单中登记的精确 mtime，覆盖服务端被改写的 Last-Modified
    try {
      const precise = await this.manifest.getMtime(path);
      if (precise !== undefined) {
        stat.mtimeMs = precise;
      }
    } catch {
      // 清单不可读 —— 使用服务端 stat 的 mtime
    }
    return stat;
  }

  async exists(path: string): Promise<boolean> {
    return this.fs.exists(path);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await this.fs.rename(oldPath, newPath);
    try {
      await this.manifest.moveMtime(oldPath, newPath);
    } catch {
      // 清单迁移失败不阻断主流程
    }
  }

  /**
   * 删除目录（WebDAV 的 DELETE 对目录同样适用）。
   *
   * 供 `zen-fs-config` 的 `BackendInstance` 接口使用；目录内文件一并删除。
   */
  async rmdir(path: string): Promise<void> {
    await this.fs.rmdir(path, { recursive: true, force: true } as any);
    this.manifest.invalidate(normalizePath(path));
  }

  // ------------------------------------------------------------------------
  // 可选方法（远程后端优化）
  // ------------------------------------------------------------------------

  /**
   * 写入文件内容并保留精确的 mtime。
   *
   * WebDAV 服务端的 Last-Modified 通常会被服务器自身改写，导致同步引擎
   * 每次都误判为「已修改」。这里把精确 mtime 写入所在目录的 `.mtime.json` 清单，
   * `stat()` 会优先读取它，从而保证 `FileSnapshot` 比较的准确性。
   */
  async writeFileWithMtime(
    path: string,
    data: string | Uint8Array,
    mtimeMs: number,
  ): Promise<void> {
    await this._writeFile(path, data, mtimeMs);
  }

  /**
   * 基于根目录 PROPFIND 的 ETag 判断是否发生了远端变更，避免每次全量扫描。
   *
   * 首次调用会建立基准（返回 true 触发初次全量同步）；后续仅在根目录 ETag
   * 变化时返回 true，并同时失效 mtime 清单缓存。
   */
  /**
   * 根目录指纹：根的直接子项 `name:size:mtime` 的有序拼接。
   *
   * 用它作为远端变更检测的基准，避免每次全量扫描。
   * 优先使用根自身的 ETag（更省一次请求），拿不到时退化为根指纹。
   */
  private async rootFingerprint(): Promise<string | null> {
    try {
      const rootStat = await this.fs.stat('/');
      if (rootStat.etag) return rootStat.etag;
    } catch {
      /* 根不可达 —— 继续尝试列举 */
    }
    try {
      const entries = await this.fs.readDir('/', { includeHidden: true });
      return entries
        .map(e => `${e.name}:${e.size ?? 0}:${e.lastModified ? e.lastModified.getTime() : 0}`)
        .sort()
        .join('|');
    } catch {
      return null;
    }
  }

  async shouldSync(): Promise<boolean> {
    try {
      const current = await this.rootFingerprint();
      if (current === null) {
        // 无法判定 —— 保守地同步
        return true;
      }
      if (this.rootBaseline === null) {
        // 首次调用：建立基准
        this.rootBaseline = current;
        return true;
      }
      if (current === this.rootBaseline) {
        return false;
      }

      // 基准变化 → 需要同步；清单缓存一并失效
      this.rootBaseline = current;
      this.manifest.invalidate();
      return true;
    } catch {
      // 任何异常都倾向于同步，保证数据安全
      return true;
    }
  }

  /**
   * 构建快照：一次 PROPFIND（Depth=infinity）拿到整棵树，
   * 再按目录加载 mtime 清单补全精确 mtime。
   *
   * 比逐个 stat 高效得多，适合远程后端。内部实现文件会被过滤掉。
   * 返回 Map<路径, FileSnapshot>（与 zen-fs-sync 的 createSnapshot 签名一致）。
   */
  async createSnapshot(
    rootPath = '/',
    filter?: SyncFilter,
  ): Promise<Map<string, FileSnapshot> | null> {
    try {
      const normalizedRoot = normalizePath(rootPath);
      const entries = await this.listAllEntries(normalizedRoot);

      const snapshot = new Map<string, FileSnapshot>();
      // 按父目录分组，每个目录只加载一次清单
      const byDir = new Map<string, Stats[]>();
      for (const entry of entries) {
        if (isInternalFile(getBasename(entry.path))) continue;
        if (!matchesFilter(entry.path, filter)) continue;
        const dir = getDirFromPath(entry.path);
        const list = byDir.get(dir);
        if (list) list.push(entry);
        else byDir.set(dir, [entry]);
      }

      for (const [dir, list] of byDir) {
        let manifestEntries: Record<string, number> = {};
        try {
          manifestEntries = (await this.manifest.loadManifest(dir)).entries;
        } catch {
          manifestEntries = {};
        }
        for (const entry of list) {
          const stat = toFileStat(entry);
          // 递归列举时 entry.name 可能含 `/`，清单的键始终是条目名
          const precise = manifestEntries[getBasename(entry.path)];
          snapshot.set(entry.path, {
            path: entry.path,
            size: stat.size,
            mtimeMs: precise ?? stat.mtimeMs,
          });
        }
      }
      return snapshot;
    } catch {
      return null;
    }
  }

  /**
   * 递归列举（含隐藏文件）。
   *
   * 优先 `Depth: infinity`；服务器不支持时退化为逐层 BFS（Depth: 1）。
   */
  private async listAllEntries(root: string): Promise<Stats[]> {
    try {
      return await this.fs.readDir(root, { recursive: true, includeHidden: true });
    } catch {
      /* 服务器不支持 infinity —— 走 BFS */
    }

    const out: Stats[] = [];
    const queue = [root];
    const seen = new Set<string>([root]);
    while (queue.length > 0) {
      const dir = queue.shift()!;
      let stats: Stats[];
      try {
        stats = await this.fs.readDir(dir, { includeHidden: true });
      } catch {
        continue;
      }
      for (const s of stats) {
        out.push(s);
        if (s.isDirectory && !seen.has(s.path)) {
          seen.add(s.path);
          queue.push(s.path);
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------------
  // 清理 / 迁移
  // ------------------------------------------------------------------------

  /**
   * 清理旧「每文件 `.mtime` sidecar」，默认把其值迁移进新的每目录清单。
   *
   * 供 `zen-fs-config` 在连接建立时调用一次，避免历史数据污染新方案。
   */
  async purgeLegacyMtimeSidecars(options?: {
    root?: string;
    migrate?: boolean;
    dryRun?: boolean;
  }): Promise<{
    scanned: number;
    migrated: string[];
    removed: string[];
    failed: string[];
  }> {
    return this.manifest.purgeLegacySidecars(options);
  }

  /** 失效 mtime 清单缓存（调用方已知外部变更时可主动调用）。 */
  invalidateMtimeCache(dir?: string): void {
    this.manifest.invalidate(dir);
  }
}

// --------------------------------------------------------------------------
// 独立导出的清理函数
// --------------------------------------------------------------------------

/**
 * 在任意 `WebDAVFileSystem` 上清理旧「每文件 `.mtime` sidecar」。
 *
 * 与 `SyncableWebDAVFS` 解耦，便于在尚未构造同步适配器时使用。
 */
export async function purgeLegacyMtimeSidecars(
  fs: import('./WebDAVFileSystem').WebDAVFileSystem,
  options?: { root?: string; migrate?: boolean; dryRun?: boolean },
): Promise<{
  scanned: number;
  migrated: string[];
  removed: string[];
  failed: string[];
}> {
  const store = new MtimeManifestStore(fs, {});
  return store.purgeLegacySidecars(options);
}

export { isInternalFile, getBasename };
