# 设计文档：SyncableWebDAVFS 同步后端与每目录 mtime 清单

> 需求见 [`../REQUIREMENTS.md`](../REQUIREMENTS.md)，
> 集成测试见 [`./integration-test.md`](./integration-test.md)。

## 1. 总体结构

```
                       ┌────────────────────────────────────────┐
   zen-fs-sync  ──────▶│  SyncableFS (接口)                      │
   (同步引擎)           └────────────────────────────────────────┘
                                        ▲ implements
                       ┌────────────────────────────────────────┐
                       │  SyncableWebDAVFS  (适配器, 本设计)      │
                       │  ├─ 8 个必需方法                        │
                       │  ├─ writeFileWithMtime / shouldSync /   │
                       │  │  createSnapshot                     │
                       │  └─ MtimeManifestStore（每目录清单）     │
                       └────────────────────────────────────────┘
                                        │ wraps
                       ┌────────────────────────────────────────┐
                       │  WebDAVFS  (既有实现, 不改动)            │
                       └────────────────────────────────────────┘
```

- **不改动** `WebDAVFS`：保持向后兼容（NFR1）。
- `SyncableWebDAVFS` 只做两件事：把 `WebDAVFS` 的 API 形状适配到 `SyncableFS`，
  以及维护「每目录 mtime 清单」这一内部实现细节。

## 2. 每目录 mtime 清单（核心设计）

### 2.1 为什么改

| 方案 | 文件数 | 写 1 个文件的请求数 | 列举污染 |
|------|--------|--------------------|----------|
| 每文件 `.mtime` sidecar（旧） | 2N | 2（PUT 数据 + PUT sidecar） | 每个目录 2N 个条目要过滤 |
| **每目录 `.mtime.json` 清单（新）** | N + D | 2（PUT 数据 + 更新清单） | 每个目录 1 个条目要过滤 |

虽然写单个文件的请求数相同，但新方案：

- **文件数减半**，网盘/自建 WebDAV 目录列表更干净；
- 目录的 mtime 信息集中在一处，`createSnapshot` 可以用 **D 次读取**拿到全部精确
  mtime（旧方案要 N 次读取），快照构建的请求数从 `O(N)` 降到 `O(D)`；
- 删除/迁移一个条目只需改 1 个文件，而不是删除/移动 1 个 sidecar。

### 2.2 清单格式

- **文件名**：固定 `.mtime.json`（隐藏文件）。
- **位置**：**每个目录**下最多一个，记录该目录**直接子条目**的精确 mtime。
- **内容**（UTF-8 JSON 对象，`Map<条目名, mtimeMs>`）：

```json
{
  "version": 1,
  "entries": {
    "config.json": 1761000000000,
    "subdir": 1761000000123
  }
}
```

- `version`：清单格式版本，便于将来演进；解析时未知版本按「损坏」处理并回退。
- `entries`：键为**条目名**（不含路径），值为毫秒时间戳。目录也可以有条目
  （WebDAV 原生支持空目录，目录 mtime 用于提高快照对比精度）。
- **空 entries 的目录不写清单**：`{}` 的清单没有意义，写操作会把它删掉（FR3.9）。

### 2.3 读-改-写（read-modify-write）

```
readManifest(dir):
  1. 命中内存缓存 → 直接返回（无请求）
  2. GET <dir>/.mtime.json  → 解析 JSON
  3. 404 / 非法 JSON / 版本不符 → 返回空清单（不抛错，FR3.8）
  4. 写入缓存并返回

updateManifestEntry(dir, name, mtimeMs | null):
  1. m = await readManifest(dir)
  2. mtimeMs === null ? delete m.entries[name] : m.entries[name] = mtimeMs
  3. m.entries 为空 → 删除清单文件（DELETE），清缓存，返回
  4. writeManifestAtomic(dir, m)     ← 见 2.4
  5. 更新缓存
```

### 2.4 原子写

清单是**共享可变状态**（多设备可能同时写），半截 JSON 会让整目录的 mtime 精度
回退到服务端时间，进而引发同步引擎误判。因此默认采用「临时文件 + MOVE」：

```
writeManifestAtomic(dir, m):
  tmp = <dir>/.mtime.json.<rand>.tmp
  1. PUT  tmp            （内容 = JSON.stringify(m)）
  2. MOVE tmp -> .mtime.json  （Overwrite: T）
  3. 任一步失败 → 回退：PUT 直接写 .mtime.json（最坏情况是服务端原子替换）
  4. 清理：MOVE 成功后 tmp 已不存在；失败时尽力 DELETE tmp（失败也忽略）
```

- 临时文件名形如 `.mtime.json.a1b2c3.tmp`，由 `_tempName()` 生成。
- 临时文件与清单文件**都必须**在 `readdir` / `createSnapshot` 中被过滤（FR2）。
- 可通过构造选项 `atomicManifestWrites: false` 关闭（退化为直接 PUT，省 2 个请求）。

### 2.5 缓存与失效

内存缓存 `Map<dir, { entries, loaded }>`：

| 触发 | 动作 |
|------|------|
| 本实例写入/删除/迁移条目 | 只更新该目录 |
| `shouldSync()` 返回 `true`（远端有变更） | **清空整张缓存表** |
| `writeFile()`（无 mtime 的普通写） | 若该目录清单已缓存且含该条目 → 移除条目（服务端 mtime 接管） |

理由：同步引擎在 `shouldSync()` 之后一定会重新构建快照并可能拉取远端数据，
此时缓存必须失效，否则会读到上一代的清单。

`invalidateMtimeCache(dir?)` 对外暴露，便于调用方在已知外部变更后主动失效。

### 2.6 并发

同一目录的 read-modify-write 通过**串行化队列**保护：

```ts
private manifestLocks = new Map<string, Promise<unknown>>();
```

`updateManifestEntry` 把自身 promise 挂到该目录的链尾，避免两个并发写互相覆盖。

## 3. 方法级设计

### 3.1 隐藏规则（FR2）

```ts
const MTIME_MANIFEST = '.mtime.json';
const MTIME_TEMP_RE  = /^\.mtime\.json\.[A-Za-z0-9_-]+\.tmp$/;

isMtimeManifest(name)        = name === MTIME_MANIFEST
isMtimeTemp(name)            = MTIME_TEMP_RE.test(name)
isLegacyMtimeSidecar(name)   = name.endsWith('.mtime')   // 旧方案残留
isInternalFile(name)         = 以上三者之一
```

`readdir`、`createSnapshot`、`purgeLegacyMtimeSidecars` 统一用 `isInternalFile`
过滤；`isLegacyMtimeSidecar` 单独用于迁移/清理。

> 注意 `.mtime.json` **不**以 `.mtime` 结尾，因此两个方案的过滤规则互不干扰。

### 3.2 必需方法

| 方法 | 设计要点 |
|------|----------|
| `readFile(path, enc?)` | 透传 `WebDAVFS.readFile`；`enc` 存在时返回 string，否则 Buffer/Uint8Array |
| `writeFile(path, data)` | 透传；`result.success === false` 时抛错。若目录清单已缓存且含该条目 → 移除条目（见 2.5） |
| `unlink(path)` | `WebDAVFS.unlink` 后，从父目录清单移除条目（失败不阻断） |
| `readdir(path)` | `readDir(path, { includeHidden: true })` → 过滤内部文件 → 取 `name` |
| `mkdir(path, {recursive})` | 透传。WebDAV 原生支持空目录，**不写 `.keep`** |
| `stat(path)` | `toFileStat(webdavStat)`；再以父目录清单中的条目覆盖 `mtimeMs` |
| `exists(path)` | 透传 |
| `rename(old, new)` | `WebDAVFS.rename` 后：旧目录移除条目、新目录写入**同一 mtime**（跨目录时） |

### 3.3 可选方法

**`writeFileWithMtime(path, data, mtimeMs)`**

```
1. await writeFile(path, data)            // 但跳过 3.2 中的“移除条目”
2. updateManifestEntry(dirOf(path), baseOf(path), mtimeMs)
```

> 实现细节：`writeFile` 与 `writeFileWithMtime` 共用一个内部 `_writeFile`，
> 通过参数区分是否随后登记 mtime，避免互相抵消。

**`shouldSync()`**

```
1. stat('/')，取 etag（无 etag 则退化：总是 true）
2. 无基准 → 记录基准，返回 true
3. etag 与基准相同 → 返回 false
4. etag 变化 → invalidateMtimeCache()（全清），更新基准，返回 true
5. 异常 → 返回 true（保守，FR5.3）
```

**`createSnapshot(root, filter?)`**

```
1. readDir(root, { recursive: true, includeHidden: true })
   —— 失败（服务器不支持 Depth: infinity）→ 退化为逐层 BFS（Depth: 1）
2. 过滤内部文件
3. 按父目录分组；对**每个出现过的目录**加载一次清单（缓存命中则不发请求）
4. mtimeMs = 清单[name] ?? 服务端 lastModified
5. 支持可选 filter（SyncFilter）：路径不允许则跳过
6. 返回 Map<path, {path, size, mtimeMs}>；不可达返回 null
```

请求数：递归成功时 `1 + D`（D = 目录数，且清单缓存命中会进一步减少），
显著优于每文件 sidecar 的 `1 + N`。

### 3.4 历史残留清理与迁移

```ts
export interface PurgeLegacyOptions {
  root?: string;              // 默认 '/'
  migrate?: boolean;          // 默认 true：把旧 sidecar 的 mtime 迁入新清单
  dryRun?: boolean;           // 默认 false：只报告不删除
}
export interface PurgeLegacyResult {
  scanned: number;            // 访问过的条目数
  migrated: string[];         // 已迁入清单的 sidecar 路径
  removed: string[];          // 已删除的 sidecar 路径
  failed: string[];           // 删除失败的 sidecar 路径
}
export function purgeLegacyMtimeSidecars(fs, options?): Promise<PurgeLegacyResult>
```

流程：递归列举 → 遇到 `.mtime` 结尾的文件 → 读取其值（数字）→
`updateManifestEntry(父目录, 去掉 .mtime 后缀后的名字, 值)`（当 `migrate`）→
`DELETE` 该 sidecar。

> 独立于 `SyncableWebDAVFS` 导出，便于按需一次性迁移。
>
> **在 `zen-fs-config` 的 WebDAV 注册里默认是关闭的**（`purgeLegacyMtime` 选项，
> 默认 `false`）：它会递归扫描整棵树，每次连接都跑代价太高。
> 需要迁移历史数据时显式传 `purgeLegacyMtime: true` 即可。

## 4. zen-fs-config 侧：预注册 WebDAV（FR6）

在 `zen-fs-config/src/backend-registry.ts` 末尾追加：

```ts
registerBackend('WebDAV', async (options) => {
  const mod = await importOptionalBackend('zen-fs-webdav');
  const SyncableWebDAVFS = mod?.SyncableWebDAVFS;
  if (typeof SyncableWebDAVFS !== 'function') { throw new Error(...); }
  return new SyncableWebDAVFS({
    baseUrl: options.baseUrl,
    username: options.username,
    password: options.password,
    token: options.token,
    headers: options.headers,
  });
}, { /* BackendMetadata：fields / defaultOptions / accountFields / identityFields */ });
```

要点：

1. **懒加载**：与 GitHub/Gitee/RemoteStorage 一致走 `importOptionalBackend`，
   未安装 `zen-fs-webdav` 时只在 `createBackend('WebDAV')` 时给出安装提示，
   不影响其它后端（FR6.4）。
2. **UMD 全局兜底**：在 `OPTIONAL_BACKEND_GLOBALS` 中补
   `'zen-fs-webdav': ['ZenFSWebDAV']`，保证 `<script>` 免打包场景可用。
3. **元数据**：`identityFields: ['baseUrl']`——同一个 WebDAV 端点即同一个副本，
   用户名/口令属于凭证而非位置（与 GitHub 的 `identityFields` 取舍一致）。
4. **依赖声明**：`zen-fs-config/package.json` 的 `peerDependencies` 与
   `peerDependenciesMeta` 增加 `zen-fs-webdav`（optional）。
5. `SyncableWebDAVFS` 本身已满足 `BackendInstance` 所需的读写/列举/stat/
   exists/mkdir/unlink 方法，直接返回即可；`rmdir` 缺失时用 `unlink` 兜底——
   因此适配器上补一个 `rmdir`（删除目录等同 `unlink`，WebDAV DELETE 对目录同样适用）。

## 5. 兼容性与风险

| 风险 | 缓解 |
|------|------|
| 服务器不支持 `PROPFIND Depth: infinity` | `createSnapshot` 退化为逐层 BFS |
| 服务器不支持 `MOVE`（罕见） | 清单原子写回退为直接 `PUT` |
| 清单被外部程序写坏 | 解析失败 → 视为空清单 → 回退服务端 mtime，不抛错 |
| 多设备并发写同一目录清单 | 原子写 + 串行化队列；最坏情况丢失一次 mtime 登记，不影响文件内容 |
| 旧数据残留 `.mtime` | `readdir`/`createSnapshot` 过滤 + `purgeLegacyMtimeSidecars` 迁移清理 |
| 清单文件被同步到另一端 | 已被 `readdir`/`createSnapshot` 过滤，永不进入同步集合 |

## 6. 不做的事

- 不实现 `onChange`（WebDAV 无推送，同步引擎回退轮询）。
- 不写 `.keep` 占位（WebDAV 原生支持空目录）。
- 不改动 `zen-fs-remotestoragejs` 的 mtime 方案。
