# 集成测试文档：SyncableWebDAVFS 同步后端

> 需求 [`../REQUIREMENTS.md`](../REQUIREMENTS.md) ·
> 设计 [`./design-sync-backend.md`](./design-sync-backend.md)

## 1. 测试分层

| 层 | 位置 | 是否需要真实服务器 | 覆盖 |
|----|------|--------------------|------|
| 单元（离线） | `src/__tests__/mtime-manifest.test.ts`<br>`src/__tests__/syncable-fs-compat.test.ts`（结构部分） | 否（内存 WebDAV 服务器桩） | FR1.1–1.7、FR2、FR3、FR4、FR5 |
| 集成（在线） | `src/__tests__/syncable-fs-compat.test.ts`（live 部分）<br>`src/__tests__/webdav-sync-integration.test.ts` | 是 | 端到端双向同步、真实 PROPFIND/MOVE 语义 |
| 核心注册（离线） | `zen-fs-config` 侧测试 | 否 | FR6 |

## 2. 内存 WebDAV 服务器桩

单元测试通过 `WebDAVOptions.httpClient` 注入一个**内存 WebDAV 服务器**
（`src/__tests__/helpers/memory-webdav-server.ts`），它实现：

| 方法 | 行为 |
|------|------|
| `GET` | 返回文件内容（目录返回 404） |
| `PUT` | 写入文件（父目录不存在时自动 MKCOL 逐级创建） |
| `DELETE` | 删除文件或非空目录（递归） |
| `PROPFIND` | `Depth: 0` / `1` / `infinity`，返回 207 Multi-Status XML |
| `MKCOL` | 创建目录 |
| `MOVE` | 移动/重命名，支持 `Overwrite: T` |

实现要点：

- 内部用 `Map<path, {type:'file'|'dir', data?:Uint8Array, mtimeMs:number}>`
  表示文件系统；目录永远存在（WebDAV 原生支持空目录）。
- `PROPFIND` 生成的 XML 必须能被 `src/utils.ts` 的 `parseWebDAVXml` 正确解析
  ——即包含 `D:href`、`D:getlastmodified`、`D:getcontentlength`、
  `D:resourcetype`/`D:collection`、`D:getetag` 等常见字段（命名空间前缀用 `D:`）。
- 服务器自身**故意改写** `Last-Modified`（返回 PUT 时刻的时间），以复现
  「服务端 mtime 不可信」这一真实约束——这正是清单方案要解决的问题。

## 3. 单元测试用例（离线，必须全绿）

### 3.1 接口结构（`syncable-fs-compat.test.ts`）

- `backendName === 'webdav'`
- 8 个必需方法均为 function
- `writeFileWithMtime` / `shouldSync` / `createSnapshot` 均为 function
- `onChange === undefined`

### 3.2 每目录清单（`mtime-manifest.test.ts`）

| # | 用例 | 断言 |
|---|------|------|
| U1 | `writeFileWithMtime('/d/a.txt', 'x', T)` | `stat('/d/a.txt').mtimeMs === T` |
| U2 | 同目录写 3 个文件 | 服务器上 `/d` 下清单文件**只有 1 个**（`entries` 含 3 项） |
| U3 | `readdir('/d')` | 不含 `.mtime.json`，也不含任何 `.mtime` |
| U4 | `createSnapshot('/')` | 快照内无 `.mtime.json` / `.mtime`；`a.txt` 的 `mtimeMs === T` |
| U5 | `stat` 在清单缺失时 | 回退到服务端 `Last-Modified`，不抛错 |
| U6 | 清单内容被写坏（写入 `'{not json'`） | `stat` 不抛错，回退服务端 mtime；`readdir` 仍正常 |
| U7 | `unlink('/d/a.txt')` | 清单中不再有 `a.txt`；`readdir('/d')` 不含 `a.txt` |
| U8 | `rename('/d/a.txt', '/e/a.txt')`（跨目录） | `/e` 清单含 `a.txt` 且 mtime 与原来一致；`/d` 清单不再含它 |
| U9 | 删除目录中最后一个带 mtime 的文件 | 空 entries → 清单文件被删除（FR3.9） |
| U10 | `writeFile`（不带 mtime）覆盖已有条目 | 该条目从清单移除，后续 `stat` 用服务端时间 |
| U11 | 原子写：临时文件 `.mtime.json.*.tmp` | 写完成后服务器上不存在任何 tmp 文件 |
| U12 | `atomicManifestWrites: false` | 清单仍能正确写入（直接 PUT 路径） |
| U13 | 并发：并行 `writeFileWithMtime` 同目录 5 个文件 | 5 个条目全部存在于清单（串行化有效） |

### 3.3 残留清理（`mtime-manifest.test.ts`）

| # | 用例 | 断言 |
|---|------|------|
| U14 | 预置 `a.txt` + `a.txt.mtime`（旧方案） | `readdir` 不含 `a.txt.mtime` |
| U15 | `purgeLegacyMtimeSidecars({ migrate: true })` | `a.txt.mtime` 被删除；`stat('a.txt').mtimeMs` == 旧 sidecar 的值 |
| U16 | `purgeLegacyMtimeSidecars({ dryRun: true })` | 文件仍在，`result.removed` 列出它 |
| U17 | 目录中没有 `.mtime` 时 | `removed` 为空，不产生副作用 |

### 3.4 shouldSync（`syncable-fs-compat.test.ts`）

| # | 用例 | 断言 |
|---|------|------|
| U18 | 首次调用 | `true` |
| U19 | 无变更再调用 | `false` |
| U20 | 外部改动根 ETag 后再调用 | `true`，且 mtime 缓存被清空 |
| U21 | 服务器异常 | `true` |

### 3.5 zen-fs-config 注册（zen-fs-config 仓库）

| # | 用例 | 断言 |
|---|------|------|
| U22 | 导入 zen-fs-config 后 `hasBackend('WebDAV')` | `true` |
| U23 | `getBackendMetadata('WebDAV')` | 含 `fields`（baseUrl/username/password/token）与 `identityFields` |
| U24 | `zen-fs-webdav` 不存在时 `createBackend({type:'WebDAV'})` | 抛错且错误信息含安装提示 |

## 4. 集成测试用例（需真实 WebDAV 服务）

### 4.1 环境准备

```bash
# 任选其一
export WEBDAV_TEST_URL="https://dav.example.com/remote.php/dav/files/user/"
export WEBDAV_TEST_USERNAME="..."
export WEBDAV_TEST_PASSWORD="..."
# 或
export WEBDAV_TEST_TOKEN="..."
```

未设置 `WEBDAV_TEST_URL` 时，集成用例整体 `describe.skip`。

推荐本地服务：

```bash
docker run -d -p 8080:80 -e USERNAME=admin -e PASSWORD=admin \
  --name webdav-test ugeek/webdav
export WEBDAV_TEST_URL="http://localhost:8080/"
```

### 4.2 用例

| # | 场景 | 步骤 | 断言 |
|---|------|------|------|
| I1 | 基础往返 | `writeFileWithMtime(p,'hello',T)` → `readFile(p,'utf-8')` | 内容一致，`stat(p).mtimeMs === T` |
| I2 | 服务端 mtime 不可信 | PUT 后服务器改写 Last-Modified，再 `stat` | 仍返回 `T`（清单覆盖生效） |
| I3 | 目录清单唯一性 | 同目录写 3 文件后 `PROPFIND` 直接看原始列表 | 仅有 1 个 `.mtime.json`，无 `.mtime` |
| I4 | 快照完整性 | `createSnapshot(root)` | 无内部文件；每个文件 `mtimeMs` 与写入时一致 |
| I5 | 增量检测 | `shouldSync()` → 外部手动改一个文件 → `shouldSync()` | false → true |
| I6 | 删除与迁移 | `unlink` / `rename` 后 `createSnapshot` | 条目消失 / 迁移且 mtime 保持 |
| I7 | 旧数据迁移 | 手工放 `x.txt` + `x.txt.mtime` → `purgeLegacyMtimeSidecars()` | sidecar 消失，mtime 保留 |
| I8 | 与 zen-fs-sync 双向同步 | 用 `zen-fs-sync` 建 `InMemory ↔ SyncableWebDAVFS` 双向 pair：<br>① 源写 3 文件 → `syncAll()`<br>② 外部改 WebDAV 上 1 个文件<br>③ `syncAll()` | ① 3 文件出现在 WebDAV 且 mtime 精确<br>② `shouldSync()` 为 true<br>③ 变更回流到 InMemory，且**无** `.mtime.json` 被当作用户文件同步 |
| I9 | 空目录保留 | `mkdir('/empty')` → `syncAll()` → 列举 | `/empty` 仍存在（不依赖 `.keep`） |

### 4.3 清理

每个集成用例在独立的随机根目录（`/syncable-compat-<ts>-<rand>/`）下操作，
`afterAll` 递归删除该根目录，避免污染真实存储。

## 5. 运行

```bash
cd zen-fs-webdav
npm install
npm test                    # 单元（离线）全跑；集成自动跳过
WEBDAV_TEST_URL=... npm test # 单元 + 集成全跑
npm run lint
npx tsc --noEmit
```

## 6. 验收对照

| todo.md 验收项 | 覆盖用例 |
|----------------|----------|
| 官方同步后端导出 + 完整实现 SyncableFS | 3.1（U1–U7）、I1、I8 |
| 双向同步可用、mtime 精确、shouldSync 能检测远端变更 | I2、I5、I8、U18–U21 |
| mtime 改为每目录清单且对调用者隐藏 | U1–U13、I3、I4 |
| 旧每文件 sidecar 可清理 | U14–U17、I7 |
| zen-fs-config 中 `type:'WebDAV'` 开箱即用 | U22–U24 |
