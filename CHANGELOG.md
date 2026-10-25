# 更新日志

所有对该项目的重要更改都将记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)，
并且该项目遵循 [语义化版本](https://semver.org/lang/zh-CN/).

## [Unreleased]

### 新增

- `SyncableWebDAVFS`：`zen-fs-sync` 的 `SyncableFS` 官方实现，使 WebDAV 可作为
  `zen-fs-config` 的同步副本参与双向同步。
  - 必需方法：`readdir` / `readFile`（含 utf-8 重载）/ `writeFile` / `unlink` /
    `stat` / `mkdir` / `exists`（+ `rename` / `rmdir`）
  - 可选方法：`writeFileWithMtime` / `shouldSync` / `createSnapshot`
  - 不实现 `onChange`（远程后端由同步引擎回退轮询）
- 每目录 mtime 清单（`.mtime.json`），替换旧的每文件 `.mtime` sidecar：
  - 原子写（临时文件 + MOVE），损坏 / 缺失时静默回退服务端 `Last-Modified`
  - 清单对调用者隐藏（`readdir` / `createSnapshot` 过滤），永不进入同步集合
  - `purgeLegacyMtimeSidecars()` 清理（默认迁移）旧 sidecar
- `SyncableWebDAVFSOptions`：`preciseMtime` / `atomicManifestWrites` / `manifestName`
- 文档：`REQUIREMENTS.md`、`docs/design-sync-backend.md`、`docs/integration-test.md`
- 单元测试：内存 WebDAV 服务器桩（`src/__tests__/helpers/memory-webdav-server.ts`），
  无需真实服务器即可覆盖全部行为契约

### 修复

- `readFile(path, encoding)` 此前忽略 encoding 参数，始终返回 Buffer；
  现在传 encoding 时返回 string（同步引擎始终以 utf-8 读取）。
- `parseWebDAVXml` 现在回填 `Stats.etag`（此前恒为 undefined，
  导致依赖 ETag 的远端变更检测失效）。
- `shouldSync()` 在根 `stat()` 不可用时（根 PROPFIND 返回空条目）退化为
  根清单指纹，不再恒定返回 true。

### 变更（配套 zen-fs-config）

- `zen-fs-config` 核心预注册 `WebDAV` 后端（`type: 'WebDAV'` 开箱即用），
  适配器来自 `zen-fs-webdav` 的 `SyncableWebDAVFS`。

## [0.1.0] - 2023-11-15

### 新增

- 初始版本发布
- 基本的 WebDAV 文件系统操作:
  - 文件读写
  - 目录创建和列表
  - 文件和目录删除
  - 复制和移动操作
  - WebDAV 属性管理
- 完整的类型定义
- 浏览器和 Node.js 支持
- 基本的错误处理
- 示例代码
- API 文档