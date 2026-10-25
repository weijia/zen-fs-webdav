# zen-fs-webdav：实现 zen-fs-config 所需同步后端接口 + 改进 mtime

> 本文件是 `../todo.md` 中「项目 2」的详细分析。需求与状态以 `todo.md` 为准。

## 一、需求（Richard 澄清后）
- `zen-fs-webdav` 实现 `zen-fs-config` 文档所描述的「能作为同步后端」所需的接口（即 `zen-fs-sync` 的 `SyncableFS`，见 `zen-fs-sync/docs/SyncableFS.md`）。参考 `zen-fs-remotestoragejs` 的既有实现作为样板，但落脚点在 webdav。
- mtime 实现改进为「一个目录只需要一个 mtime 文件」（每目录一个 mtime 清单），替换现有「每文件 `.mtime` sidecar」。
- Richard 明确：仅改 zen-fs-webdav，zen-fs-remotestorage 保持原状。

## 二、现状分析（已确认事实，非假设）
- 同步后端接口 = `SyncableFS`（`zen-fs-sync/docs/SyncableFS.md`）：必需 8 方法（readdir/readFile/writeFile/unlink/stat/mkdir/exists + 重载）+ 可选 `writeFileWithMtime / shouldSync / createSnapshot / onChange`。
- `zen-fs-webdav` 已有适配器 `src/syncable-webdav-fs.ts`（`class SyncableWebDAVFS implements SyncableFS`）：
  - 已实现 `writeFileWithMtime`（每文件 `path+'.mtime'` sidecar）、`shouldSync`（根目录 ETag 基准）、`createSnapshot`（PROPFIND Depth=infinity）；
  - 不实现 `onChange`（远程后端回退轮询）——符合契约；
  - `src/index.ts` 已导出该适配器（类型仅 `import type` `zen-fs-sync`）。
- 现有 mtime 是「每文件一个 `.mtime` sidecar」，与 zen-fs-remotestorage 同款；本 TODO 要求改为「每目录一个 mtime 文件」——对 webdav 的设计改动，remotestorage 不动。
- `zen-fs-config` 核心（`backend-registry.ts`）当前只预注册 InMemory/IndexedDB/GitHub/Gitee/RemoteStorage，未预注册 WebDAV；本 TODO 重点在「webdav 实现该接口」，核心预注册不在强制范围内（见第四节）。

## 三、任务分解（可执行）
1. 需求/设计文档：在 webdav 新建 REQUIREMENTS.md（或并入 `docs/api.md` 增补一节），明确「作为 zen-fs-config 同步后端」要满足的 `SyncableFS` 契约与 mtime 方案；接口以 `zen-fs-config` / `zen-fs-sync/docs/SyncableFS.md` 为准。设计文档需敲定每目录 mtime 清单的具体格式（见第四节）。
2. 固化 `SyncableWebDAVFS` 为官方同步后端：在 `README.md` / `docs/api.md` 补一节说明其 `SyncableFS` 实现与用法（目前 README 未提及）；保留 `src/__tests__/syncable-fs-compat.test.ts`；自检必需 8 方法 + 可选方法是否齐全、类型与 `SyncableFS` 是否对齐。
2.5 在 zen-fs-config 核心预注册 WebDAV（Richard 确认需要）：
   - 在 `zen-fs-config/src/backend-registry.ts` 增加 WebDAV 的懒加载注册
     （`importOptionalBackend('WebDAV', () => import('zen-fs-webdav'))` 之类，
     具体以现有 GitHub/Gitee/RemoteStorage 注册写法为准），使
     `type:'WebDAV'` 在 zen-fs-config 中开箱即用。
   - 注意依赖关系：zen-fs-config 需能引用 `zen-fs-webdav`（workspace 依赖 /
     peerDependency），并复用其 `SyncableWebDAVFS`。
   - 在 `zen-fs-config` 的测试/文档中补充 WebDAV 作为同步后端的用例。
3. 改进 mtime = 改为「每目录一个 mtime 清单文件」，替换现有每文件 `.mtime` sidecar（仅限 zen-fs-webdav，remotestorage 不变）：
   - 定义清单文件：建议在**每个目录**下放一个隐藏清单（候选名 `.mtime.json`，具体以设计文档为准），内容为 `Map<条目名, mtimeMs>`。
   - `writeFileWithMtime(path, data, mtimeMs)`：写文件后，更新「path 所在目录」的清单中该条目的 mtime（清单不存在则创建）。
   - `stat(path)` / `createSnapshot(root)`：优先从所在目录清单读取精确 mtime，覆盖服务端被改写的 Last-Modified。
   - `unlink(path)` / `rename(old, new)`：同步维护对应目录清单（删除/迁移条目）。
   - 按 `SyncableFS` 契约隐藏清单文件：`readdir` 与 `createSnapshot` 必须过滤掉该清单（调用者不应看到/同步它），与现有 `.mtime` sidecar 的隐藏逻辑一致。
   - 迁移/兼容：旧数据可能残留每文件 `.mtime` sidecar，需在初始化或首次扫描时清理（参考 zen-fs-config 的 `purgeMtimeSidecars`）。
4. 测试：
   - 单元测试：扩展 `syncable-fs-compat.test.ts` 的 mtime 用例，断言「每目录清单」下 `writeFileWithMtime`/`stat`/`createSnapshot` 行为，以及 `readdir` 不泄漏清单文件。
   - 集成测试：对真实/可容器化 WebDAV 服务（如 Nextcloud / nginx WebDAV）验证「双向同步 + 精确 mtime + shouldSync 增量检测 + 无多余 sidecar 文件」。

## 四、验收标准
- [ ] `SyncableWebDAVFS` 被文档化并作为 zen-fs-webdav 的官方同步后端导出，完整实现 `SyncableFS`（必需 8 方法 + 需要的可选方法）。
- [ ] WebDAV 能作为 zen-fs-config 的同步副本参与双向同步；mtime 精确，`shouldSync` 能检测远端变更。
- [ ] mtime 改为「每目录一个清单文件」，并通过契约测试（清单文件对调用者隐藏，不进入快照/被同步）。
- [ ] 残留的旧每文件 `.mtime` sidecar 能被清理，不污染新方案。

## 五、已确认决策（Q&A 回填）
- Q1（mtime 清单格式）: **采用推荐方案**——每个目录一个隐藏 `.mtime.json`，
  内容为 `Map<条目名, mtimeMs>`；整目录读-改-写（read-modify-write）。
  设计文档需补齐：原子写（如先写临时文件再 rename）、清单损坏/缺失时的回退。
- Q2（核心预注册）: **需要预注册**——在 `zen-fs-config` 核心
  `backend-registry.ts` 预注册 WebDAV（参考 GitHub/Gitee/RemoteStorage 的
  `importOptionalBackend` 懒加载模式），使 `type:'WebDAV'` 开箱即用；
  适配器来自 `zen-fs-webdav` 包。本项需在 zen-fs-config 仓库内改动（见任务 2.5）。
- Q3（工程基线）: webdav 当前无 REQUIREMENTS.md，新建独立 `REQUIREMENTS.md`
  （或在 `docs/api.md` 增补）；测试框架以仓库现有为准（实现前核对 package.json
  的 test 脚本）。
