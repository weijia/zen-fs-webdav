/**
 * 每目录 mtime 清单（Per-directory mtime manifest）
 *
 * WebDAV 服务端会自行改写 `Last-Modified`，因此精确 mtime 必须由客户端持久化。
 * 旧方案是「每个文件一个 `<path>.mtime` sidecar」；本模块改为
 * 「**每个目录一个 `.mtime.json` 清单**」，把该目录直接子条目的精确 mtime
 * 集中在一个隐藏文件里：
 *
 *   /app_data/.mtime.json   →   { "version": 1, "entries": { "config.json": 1761..., "sub": 1761... } }
 *
 * 设计要点（详见 docs/design-sync-backend.md）：
 *  - 清单是**内部实现文件**，必须在 readdir / createSnapshot 中过滤掉，
 *    永远不进入同步集合（zen-fs-sync 的《后端实现契约》§1）。
 *  - 读-改-写：先 GET 清单 → 改 entries → 原子写回（临时文件 + MOVE）。
 *  - 清单缺失/损坏/版本不符 → 回退到服务端 mtime，**不抛错**。
 *  - 同一目录的并发更新通过串行化队列保护，避免互相覆盖。
 *  - 旧方案残留的每文件 `.mtime` sidecar 由 `purgeLegacyMtimeSidecars()` 清理，
 *    默认会把其值**迁移**进新清单，避免丢失已有的精确 mtime。
 */

import type { WebDAVFileSystem } from './WebDAVFileSystem';
import { normalizePath, getDirFromPath, getBasename } from './utils';
import { utf8Decode } from './utf8';

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/** 清单文件名（每目录一个）。 */
export const MTIME_MANIFEST_NAME = '.mtime.json';

/** 清单格式版本。解析到未知版本时视为损坏并回退。 */
export const MTIME_MANIFEST_VERSION = 1;

/** 旧的「每文件 sidecar」后缀。 */
export const LEGACY_MTIME_SUFFIX = '.mtime';

/** 原子写使用的临时文件名：`.mtime.json.<rand>.tmp`。 */
const MTIME_TEMP_RE = /^\.mtime\.json\.[A-Za-z0-9_-]+\.tmp$/;

// --------------------------------------------------------------------------
// 名称判定（隐藏规则）
// --------------------------------------------------------------------------

/** 是否为清单文件本身。 */
export function isMtimeManifest(fileName: string): boolean {
  return fileName === MTIME_MANIFEST_NAME;
}

/** 是否为原子写过程中产生的临时文件。 */
export function isMtimeTempFile(fileName: string): boolean {
  return MTIME_TEMP_RE.test(fileName);
}

/** 是否为旧方案残留的每文件 sidecar。 */
export function isLegacyMtimeSidecar(fileName: string): boolean {
  return fileName.endsWith(LEGACY_MTIME_SUFFIX);
}

/**
 * 是否为本后端的内部实现文件。
 *
 * `readdir` / `createSnapshot` 必须用它过滤，调用者不应看到任何内部文件。
 */
export function isInternalFile(fileName: string): boolean {
  return isMtimeManifest(fileName) || isMtimeTempFile(fileName) || isLegacyMtimeSidecar(fileName);
}

/** 过滤掉内部实现文件，保留 `name` 字段兼容的各种条目形状。 */
export function filterInternalEntries<T extends { name: string }>(entries: T[]): T[] {
  return entries.filter(e => !isInternalFile(e.name));
}

// --------------------------------------------------------------------------
// 类型
// --------------------------------------------------------------------------

export interface MtimeManifestOptions {
  /** 是否启用精确 mtime（清单）。默认 true；false 时所有操作退化为空操作。 */
  preciseMtime?: boolean;
  /** 清单文件名。默认 `.mtime.json`。 */
  manifestName?: string;
  /** 是否用「临时文件 + MOVE」原子写清单。默认 true。 */
  atomicWrites?: boolean;
}

export interface PurgeLegacyOptions {
  /** 扫描根路径。默认 `/`。 */
  root?: string;
  /** 是否把旧 sidecar 的值迁移进新清单。默认 true。 */
  migrate?: boolean;
  /** 只报告不删除。默认 false。 */
  dryRun?: boolean;
}

export interface PurgeLegacyResult {
  /** 扫描过的条目总数（含内部文件）。 */
  scanned: number;
  /** 已迁移进清单的 sidecar 路径。 */
  migrated: string[];
  /** 已删除（或 dryRun 下将要删除）的 sidecar 路径。 */
  removed: string[];
  /** 删除失败的 sidecar 路径。 */
  failed: string[];
}

interface ManifestData {
  version: number;
  entries: Record<string, number>;
}

// --------------------------------------------------------------------------
// 工具函数
// --------------------------------------------------------------------------

function manifestPathFor(dir: string, manifestName: string): string {
  const d = normalizePath(dir);
  return d === '/' ? `/${manifestName}` : `${d}/${manifestName}`;
}

function tempPathFor(dir: string, manifestName: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const d = normalizePath(dir);
  return d === '/' ? `/${manifestName}.${rand}.tmp` : `${d}/${manifestName}.${rand}.tmp`;
}

function emptyManifest(): ManifestData {
  return { version: MTIME_MANIFEST_VERSION, entries: {} };
}

/** 解析清单 JSON；任何异常都返回 null（调用方按「损坏」处理）。 */
function parseManifest(text: string): ManifestData | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as { version?: unknown; entries?: unknown };
    if (obj.version !== MTIME_MANIFEST_VERSION) return null;
    if (!obj.entries || typeof obj.entries !== 'object') return null;
    const entries: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj.entries as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        entries[k] = v;
      }
    }
    return { version: MTIME_MANIFEST_VERSION, entries };
  } catch {
    return null;
  }
}

function encode(data: string | Uint8Array): Buffer | string {
  if (typeof Buffer !== 'undefined') return Buffer.from(data);
  return data as unknown as string;
}

// --------------------------------------------------------------------------
// MtimeManifestStore
// --------------------------------------------------------------------------

/**
 * 维护「每目录一个 mtime 清单」的读写。
 *
 * 所有写操作都遵循 read-modify-write；清单按目录缓存在内存中，
 * 由 `invalidate()`（或 shouldSync 检测到远端变更时）主动失效。
 */
export class MtimeManifestStore {
  private readonly fs: WebDAVFileSystem;
  private readonly manifestName: string;
  private readonly preciseMtime: boolean;
  private readonly atomicWrites: boolean;

  /** dir(规范化) → 清单内容。未加载的目录不在表中。 */
  private cache = new Map<string, ManifestData>();

  /** dir(规范化) → 串行化队列尾 promise。 */
  private locks = new Map<string, Promise<unknown>>();

  constructor(fs: WebDAVFileSystem, options: MtimeManifestOptions = {}) {
    this.fs = fs;
    this.manifestName = options.manifestName ?? MTIME_MANIFEST_NAME;
    this.preciseMtime = options.preciseMtime !== false;
    this.atomicWrites = options.atomicWrites !== false;
  }

  // ------------------------------------------------------------------------
  // 缓存管理
  // ------------------------------------------------------------------------

  /** 失效缓存。不传 dir 则全清。 */
  invalidate(dir?: string): void {
    if (dir === undefined) {
      this.cache.clear();
      return;
    }
    this.cache.delete(normalizePath(dir));
  }

  // ------------------------------------------------------------------------
  // 读取
  // ------------------------------------------------------------------------

  /** 加载目录清单（带缓存）。清单缺失/损坏时返回空清单，不抛错。 */
  async loadManifest(dir: string): Promise<ManifestData> {
    if (!this.preciseMtime) return emptyManifest();
    const d = normalizePath(dir);
    const cached = this.cache.get(d);
    if (cached) return cached;

    let data = emptyManifest();
    try {
      const raw = await this.fs.readFile(manifestPathFor(d, this.manifestName), {
        encoding: 'utf-8',
      } as any);
      const text = typeof raw === 'string' ? raw : utf8Decode(raw as Uint8Array);
      const parsed = parseManifest(text);
      if (parsed) data = parsed;
    } catch {
      // 404 / 网络异常 / 损坏 —— 一律回退为空清单
      data = emptyManifest();
    }
    this.cache.set(d, data);
    return data;
  }

  /** 取某个路径在清单中登记的精确 mtime；不存在返回 undefined。 */
  async getMtime(path: string): Promise<number | undefined> {
    if (!this.preciseMtime) return undefined;
    const dir = getDirFromPath(normalizePath(path));
    const name = getBasename(normalizePath(path));
    if (!name) return undefined;
    const manifest = await this.loadManifest(dir);
    return manifest.entries[name];
  }

  // ------------------------------------------------------------------------
  // 写入
  // ------------------------------------------------------------------------

  /** 登记/更新条目的精确 mtime。 */
  async setMtime(path: string, mtimeMs: number): Promise<void> {
    if (!this.preciseMtime) return;
    if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return;
    return this.updateEntry(path, mtimeMs);
  }

  /** 移除条目的 mtime 登记（删除文件、或普通 writeFile 覆盖后）。 */
  async removeMtime(path: string): Promise<void> {
    if (!this.preciseMtime) return;
    return this.updateEntry(path, null);
  }

  /**
   * 仅在清单**已缓存**时移除条目登记。
   *
   * 用于普通 `writeFile()`（未提供 mtime）之后：若该目录清单尚未加载过，
   * 就不为「可能存在的陈旧条目」额外发一次 GET，保持 writeFile 的单请求开销。
   */
  async dropMtimeIfCached(path: string): Promise<void> {
    if (!this.preciseMtime) return;
    const normalized = normalizePath(path);
    const dir = getDirFromPath(normalized);
    const name = getBasename(normalized);
    if (!name) return;
    const cached = this.cache.get(dir);
    if (!cached || !(name in cached.entries)) return;
    return this.updateEntry(normalized, null);
  }

  /**
   * 移动条目：从旧目录清单摘除，在新目录清单里登记同一个 mtime。
   * 同目录重命名时退化为一次改名。
   */
  async moveMtime(oldPath: string, newPath: string): Promise<void> {
    if (!this.preciseMtime) return;
    const oldNorm = normalizePath(oldPath);
    const newNorm = normalizePath(newPath);
    if (!getBasename(oldNorm) || !getBasename(newNorm)) return;
    if (oldNorm === newNorm) return;

    // 先把旧值取出来（可能尚未缓存），再从旧目录清单摘除
    let previous: number | undefined;
    try {
      previous = await this.getMtime(oldNorm);
    } catch {
      previous = undefined;
    }
    try {
      await this.updateEntry(oldNorm, null);
    } catch {
      /* 旧清单清理失败不阻断 */
    }
    if (previous === undefined) return;
    try {
      await this.updateEntry(newNorm, previous);
    } catch {
      /* 新清单写入失败不阻断 */
    }
  }

  /** read-modify-write 单个条目。`mtimeMs === null` 表示删除条目。 */
  private async updateEntry(path: string, mtimeMs: number | null): Promise<void> {
    const normalized = normalizePath(path);
    const dir = getDirFromPath(normalized);
    const name = getBasename(normalized);
    if (!name) return;

    return this.withLock(dir, async () => {
      const manifest = await this.loadManifest(dir);
      if (mtimeMs === null) {
        if (!(name in manifest.entries)) return;
        delete manifest.entries[name];
      } else {
        if (manifest.entries[name] === mtimeMs) return;
        manifest.entries[name] = mtimeMs;
      }
      await this.writeManifest(dir, manifest);
    });
  }

  // ------------------------------------------------------------------------
  // 落盘
  // ------------------------------------------------------------------------

  /** 写回清单。entries 为空则删除清单文件（避免留下无意义的空文件）。 */
  private async writeManifest(dir: string, manifest: ManifestData): Promise<void> {
    const d = normalizePath(dir);
    const target = manifestPathFor(d, this.manifestName);

    if (Object.keys(manifest.entries).length === 0) {
      try {
        const exists = await this.fs.exists(target);
        if (exists) await this.fs.deleteFile(target);
      } catch {
        /* 删除失败不影响主流程 */
      }
      this.cache.set(d, emptyManifest());
      return;
    }

    const payload = JSON.stringify({
      version: MTIME_MANIFEST_VERSION,
      entries: manifest.entries,
    });

    let written = false;
    if (this.atomicWrites) {
      written = await this.writeManifestAtomic(d, target, payload);
    }
    if (!written) {
      const res = await this.fs.writeFile(target, encode(payload));
      if (res && res.success === false) {
        throw new Error(`WebDAV mtime manifest write failed: ${target} (status ${res.statusCode})`);
      }
    }
    this.cache.set(d, manifest);
  }

  /** 临时文件 + MOVE 的原子写；任一步失败返回 false 由调用方回退。 */
  private async writeManifestAtomic(
    dir: string,
    target: string,
    payload: string,
  ): Promise<boolean> {
    const tmp = tempPathFor(dir, this.manifestName);
    try {
      const put = await this.fs.writeFile(tmp, encode(payload));
      if (put && put.success === false) return false;
      await this.fs.move(tmp, target, true);
      return true;
    } catch {
      // 清理临时文件（尽力而为）
      try {
        if (await this.fs.exists(tmp)) await this.fs.deleteFile(tmp);
      } catch {
        /* ignore */
      }
      return false;
    }
  }

  // ------------------------------------------------------------------------
  // 并发串行化
  // ------------------------------------------------------------------------

  private async withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const d = normalizePath(dir);
    const prev = this.locks.get(d) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // 无论成功失败都把队列推进下去
    this.locks.set(
      d,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  // ------------------------------------------------------------------------
  // 旧 sidecar 清理 / 迁移
  // ------------------------------------------------------------------------

  /**
   * 清理旧「每文件 `.mtime` sidecar」，默认把其值迁移进新的每目录清单。
   *
   * 只读扫描 + 显式删除，不隐式改动用户文件。
   */
  async purgeLegacySidecars(options: PurgeLegacyOptions = {}): Promise<PurgeLegacyResult> {
    const root = normalizePath(options.root ?? '/');
    const migrate = options.migrate !== false;
    const dryRun = options.dryRun === true;

    const result: PurgeLegacyResult = { scanned: 0, migrated: [], removed: [], failed: [] };

    const entries = await this.listAll(root);
    // 递归列举时 e.name 可能含 `/`，统一按 basename 判定
    const sidecars = entries.filter(e => isLegacyMtimeSidecar(getBasename(e.path)));
    result.scanned = entries.length;

    for (const sidecar of sidecars) {
      const dataPath = sidecar.path.slice(0, -LEGACY_MTIME_SUFFIX.length);
      if (!dataPath || dataPath === '/') continue;

      if (migrate) {
        try {
          const raw = await this.fs.readFile(sidecar.path, { encoding: 'utf-8' });
          const text = typeof raw === 'string' ? raw : utf8Decode(raw as Uint8Array);
          const value = Number(text.trim());
          if (Number.isFinite(value) && value > 0) {
            if (!dryRun) await this.setMtime(dataPath, value);
            result.migrated.push(sidecar.path);
          }
        } catch {
          /* 读不到值 —— 只做删除 */
        }
      }

      if (dryRun) {
        result.removed.push(sidecar.path);
        continue;
      }
      try {
        await this.fs.deleteFile(sidecar.path);
        result.removed.push(sidecar.path);
      } catch {
        result.failed.push(sidecar.path);
      }
    }

    return result;
  }

  /**
   * 递归列举（含隐藏文件）。
   * 优先 `Depth: infinity`，失败则退化为逐层 BFS。
   */
  private async listAll(
    root: string,
  ): Promise<{ name: string; path: string; isDirectory: boolean }[]> {
    const out: { name: string; path: string; isDirectory: boolean }[] = [];
    try {
      const all = await this.fs.readDir(root, { recursive: true, includeHidden: true });
      for (const e of all) {
        out.push({ name: e.name, path: e.path, isDirectory: !!e.isDirectory });
      }
      return out;
    } catch {
      /* 服务器不支持 infinity —— 走 BFS */
    }

    const queue = [root];
    const seen = new Set<string>([root]);
    while (queue.length > 0) {
      const dir = queue.shift()!;
      let stats: { name: string; path: string; isDirectory: boolean }[];
      try {
        stats = (await this.fs.readDir(dir, { includeHidden: true })).map(e => ({
          name: e.name,
          path: e.path,
          isDirectory: !!e.isDirectory,
        }));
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
}
