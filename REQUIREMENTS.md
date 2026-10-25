# zen-fs-webdav 需求文档：作为 zen-fs-config 同步后端 + 每目录 mtime 清单

> 本文件是 `../todo.md`「项目 2」的**需求**部分。
> 设计见 [`docs/design-sync-backend.md`](./docs/design-sync-backend.md)，
> 集成测试见 [`docs/integration-test.md`](./docs/integration-test.md)。

## 1. 背景与目标

`zen-fs-config` 的同步能力由 `zen-fs-sync` 提供，它不直接依赖某个具体后端，
而是通过 `SyncableFS` 接口（见 `zen-fs-sync/docs/SyncableFS.md`）操作任何文件系统。
`zen-fs-remotestoragejs`、`zen-fs-gitee`、`zen-fs-github` 都已经可以作为同步后端参与
双向同步；**WebDAV** 是最常见的一类自建/网盘存储，却还没有被正式确立为同步后端。

本项目目标：

1. **G1 — 官方同步后端**：`SyncableWebDAVFS` 被确立为 `zen-fs-webdav` 的官方
   `SyncableFS` 实现，完整实现「必需 8 方法 + 需要的可选方法」，并在
   `README.md` / `docs/api.md` / `src/index.ts` 中正式对外暴露与文档化。
2. **G2 — 开箱即用**：在 `zen-fs-config` 核心 `backend-registry.ts` 中预注册
   `WebDAV` 后端，使 `type: 'WebDAV'` 无需应用侧手工注册即可使用。
3. **G3 — mtime 方案改造**：把 mtime 持久化从「每文件一个 `.mtime` sidecar」
   改为「**每目录一个 `.mtime.json` 清单**」，降低文件数量与请求数量，
   并清理历史残留的每文件 sidecar。
4. **G4 — 可验证**：提供不依赖真实服务器的单元测试（内存 WebDAV 服务器桩）
   + 面向真实 WebDAV 服务的集成测试文档与用例。

## 2. 范围

### 2.1 范围内

- `zen-fs-webdav/src/syncable-webdav-fs.ts`：`SyncableFS` 实现与 mtime 方案改造。
- `zen-fs-webdav` 文档（REQUIREMENTS / DESIGN / integration-test / README / api.md）。
- `zen-fs-webdav` 单元测试与（可选真实服务器的）集成测试用例。
- `zen-fs-config/src/backend-registry.ts`：新增 `WebDAV` 懒加载注册（任务 2.5）。

### 2.2 范围外

- `zen-fs-remotestoragejs` 的 mtime 实现**保持不变**（Richard 明确要求）。
- `zen-fs-sync` 同步引擎自身逻辑不变。
- 不实现目录占位文件（`.keep`）——WebDAV 原生支持空目录，无需占位。
- 不实现 `onChange`（WebDAV 无推送能力，同步引擎回退为轮询）。

## 3. 功能性需求

### FR1 — SyncableFS 契约完整性

| 编号 | 需求 | 验收方式 |
|------|------|----------|
| FR1.1 | 实现 8 个必需方法：`readdir`、`readFile`（含 `readFile(path, encoding)` 重载）、`writeFile`、`unlink`、`stat`、`mkdir`、`exists` | 静态结构断言 + 类型对齐 |
| FR1.2 | `readFile` 支持 `readFile(path)` → `Buffer`/`Uint8Array` 与 `readFile(path, 'utf-8')` → `string` 两种重载 | 单元测试 |
| FR1.3 | `stat` 返回的 `FileStat` 必须带 `mode`，使 `isFile()` / `isDirectory()` 判断成立 | 单元测试 |
| FR1.4 | 实现可选方法 `writeFileWithMtime`、`shouldSync`、`createSnapshot` | 静态结构断言 |
| FR1.5 | **不**实现 `onChange`（远程后端由同步引擎轮询） | 静态结构断言（`onChange === undefined`） |
| FR1.6 | 提供 `backendName`（`'webdav'`）用于日志 | 静态结构断言 |
| FR1.7 | 类型与 `zen-fs-sync` 的 `SyncableFS` 对齐（`import type`，运行时零依赖） | `tsc --noEmit` |

### FR2 — 内部实现对调用者隐藏

依据 `zen-fs-sync/docs/SyncableFS.md`《后端实现契约》§1：

| 编号 | 需求 | 验收方式 |
|------|------|----------|
| FR2.1 | `readdir` 返回的条目中**不得**出现 mtime 清单文件（`.mtime.json`） | 单元测试 |
| FR2.2 | `createSnapshot` 的快照中**不得**包含 mtime 清单文件 | 单元测试 |
| FR2.3 | 调用者不会、也不应直接 `stat`/`readFile`/`unlink` 清单文件 | 代码审查 |

### FR3 — 每目录 mtime 清单（替换每文件 sidecar）

| 编号 | 需求 | 验收方式 |
|------|------|----------|
| FR3.1 | 每个目录下最多一个隐藏清单文件 `.mtime.json`，内容为 `Map<条目名, mtimeMs>` 的 JSON 对象 | 单元测试：目录内清单文件数量 == 1 |
| FR3.2 | `writeFileWithMtime(path, data, mtimeMs)` 写入文件后，更新 `path` **所在目录**清单中该条目的 mtime（清单不存在则创建） | 单元测试 |
| FR3.3 | `stat(path)` 优先从所在目录清单读取精确 mtime，覆盖服务端被改写的 `Last-Modified` | 单元测试：`stat` 返回写入时的 `mtimeMs` |
| FR3.4 | `createSnapshot(root)` 批量构建快照时同样优先使用清单中的精确 mtime | 单元测试 |
| FR3.5 | `unlink(path)` 从所在目录清单中移除该条目 | 单元测试 |
| FR3.6 | `rename(old, new)` 把 mtime 条目从旧目录清单迁移到新目录清单（跨目录时） | 单元测试 |
| FR3.7 | 清单写入必须**原子**：先写临时文件再 `rename` 覆盖，避免半截 JSON | 设计文档 + 单元测试（损坏清单回退） |
| FR3.8 | 清单损坏（非法 JSON）或缺失时**回退**到服务端 `Last-Modified`，不得抛错阻断同步 | 单元测试 |
| FR3.9 | 清单只在需要时写：没有任何精确 mtime 的目录不应产生清单文件 | 单元测试 |

### FR4 — 历史残留清理

| 编号 | 需求 | 验收方式 |
|------|------|----------|
| FR4.1 | 提供 `purgeLegacyMtimeSidecars(root?)`，删除目录树中残留的每文件 `.mtime` sidecar | 单元测试 |
| FR4.2 | 扫描/列举时识别并报告残留 sidecar（不自动删除，避免误删他人数据），由调用方显式触发清理 | 单元测试 |
| FR4.3 | 清理只影响 WebDAV 后端自身目录下的 `.mtime` 后缀文件 | 代码审查 |

### FR5 — 远端变更检测

| 编号 | 需求 | 验收方式 |
|------|------|----------|
| FR5.1 | `shouldSync()` 首次调用建立基准并返回 `true` | 单元测试 |
| FR5.2 | 基准未变时返回 `false`；变化（或无法判定）时返回 `true` | 单元测试 |
| FR5.3 | 调用失败（网络/鉴权异常）时倾向于返回 `true`，保证数据安全 | 单元测试 |

### FR6 — zen-fs-config 核心预注册

| 编号 | 需求 | 验收方式 |
|------|------|----------|
| FR6.1 | `zen-fs-config/src/backend-registry.ts` 以 `importOptionalBackend('zen-fs-webdav')` 懒加载模式注册 `WebDAV` | 单元测试：`hasBackend('WebDAV')` |
| FR6.2 | 注册复用 `zen-fs-webdav` 的 `SyncableWebDAVFS` | 集成测试 |
| FR6.3 | 注册附带 `BackendMetadata`（`fields` / `defaultOptions` / `accountFields` / `identityFields`），供 UI 动态生成表单 | 单元测试：`getBackendMetadata('WebDAV')` |
| FR6.4 | `zen-fs-webdav` 缺失时给出清晰的安装提示，不影响其它后端 | 单元测试 |
| FR6.5 | `zen-fs-webdav` 声明为 `zen-fs-config` 的可选 peerDependency | `package.json` 审查 |

## 4. 非功能性需求

| 编号 | 需求 |
|------|------|
| NFR1 | 向后兼容：原有 `WebDAVFS` API 完全不变，`SyncableWebDAVFS` 只是适配器 |
| NFR2 | 运行时对 `zen-fs-sync` 零依赖（仅 `import type`） |
| NFR3 | 浏览器 + Node.js 双环境可用（不依赖 `Buffer` 之外的 Node 专有 API） |
| NFR4 | 请求数量显著低于「每文件 sidecar」方案：写 N 个同目录文件只需 1 次清单读 + 1 次清单写 |
| NFR5 | 所有改动通过 `npm run lint`、`tsc` 与 `npm test` |

## 5. 约束与假设

- **A1**：WebDAV 服务端会自行改写 `Last-Modified`，因此必须自行持久化精确 mtime。
- **A2**：WebDAV 原生支持空目录，不需要 `.keep` 占位文件。
- **A3**：`zen-fs-webdav` 的 `WebDAVFS.readDir(path, { recursive: true })` 基于
  `PROPFIND Depth: infinity`；部分服务器不开启 infinity，此时需回退到逐层递归。
- **A4**：同步只处理文本文件（`zen-fs-sync` 始终以 `utf-8` 读取）。

## 6. 验收标准（对应 todo.md）

- [ ] `SyncableWebDAVFS` 被文档化并作为官方同步后端导出，完整实现 `SyncableFS`
      （必需 8 方法 + 需要的可选方法）。
- [ ] WebDAV 能作为 `zen-fs-config` 的同步副本参与双向同步；mtime 精确，
      `shouldSync` 能检测远端变更。
- [ ] mtime 改为「每目录一个清单文件」，并通过契约测试（清单文件对调用者隐藏，
      不进入快照/被同步）。
- [ ] 残留的旧每文件 `.mtime` sidecar 能被清理，不污染新方案。
- [ ] `zen-fs-config` 中 `type: 'WebDAV'` 开箱即用（FR6）。
