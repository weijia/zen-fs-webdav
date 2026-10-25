# zen-fs-webdav

一个简单、现代的 WebDAV 客户端库，提供类似文件系统的 API。

## 特性

- 🚀 简单易用的 API，类似于 Node.js 的 fs 模块
- 🔄 支持所有基本的 WebDAV 操作（读取、写入、复制、移动等）
- 🔒 支持基本认证和令牌认证
- 📁 支持目录操作和递归操作
- 💪 完全使用 TypeScript 编写，提供完整的类型定义
- 🌐 同时支持浏览器和 Node.js 环境

## 安装

```bash
npm install zen-fs-webdav
```

或者使用 yarn：

```bash
yarn add zen-fs-webdav
```

## 快速开始

```typescript
import { WebDAVFileSystem } from 'zen-fs-webdav';

// 创建 WebDAV 客户端实例
const fs = createWebDAVFileSystem({
  baseUrl: 'https://example.com/webdav',
  username: 'user',
  password: 'pass',
});

// 读取文件
const content = await fs.readFile('/path/to/file.txt');
console.log(content);

// 写入文件
await fs.writeFile('/path/to/newfile.txt', 'Hello, WebDAV!');

// 列出目录内容
const files = await fs.readdir('/path/to/directory');
console.log(files);
```

## API 参考

### 创建实例

```typescript
const fs = new WebDAVFileSystem(options);
```

#### 选项

- `baseUrl`: WebDAV 服务器的基础 URL
- `username`: 用户名（可选，用于基本认证）
- `password`: 密码（可选，用于基本认证）
- `token`: 认证令牌（可选，用于令牌认证）
- `headers`: 自定义请求头（可选）
- `fetch`: 自定义 fetch 函数（可选）
- `debug`: 布尔值（可选）。为 `true` 时在实例化时立即开启内部 HTTP 调试；也可在实例化后通过 `setDebugEnabled('zen-fs-webdav', true)` 动态开启。缺省关闭。

#### 调试模式

内部调试打印复用 `@richard432/localstorage-logger`，所有 WebDAV 请求/响应（PROPFIND / GET / PUT / DELETE 等，Authorization 头已隐藏）会按模块 `zen-fs-webdav` 写入 `localStorage`。

```typescript
import { WebDAVFileSystem, setDebugEnabled, isDebugEnabled } from 'zen-fs-webdav';

// 方式 1：构造时开启
const fs = createWebDAVFileSystem({ baseUrl, username, password, debug: true });

// 方式 2：运行时动态开启 / 查询
setDebugEnabled('zen-fs-webdav', true);
console.log(isDebugEnabled('zen-fs-webdav')); // true
```

> 调试**缺省关闭**：模块加载时会把 `zen-fs-webdav` 的开关写入 `false`，即使 `localstorage-logger` 默认是开启的。只有显式传入 `debug: true` 或调用 `setDebugEnabled('zen-fs-webdav', true)` 才会输出。开关状态保存在 `localStorage` 的 `debug:zen-fs-webdav` 键，跨模块/跨页面共享。

### 文件操作

#### 检查文件是否存在

```typescript
const exists = await fs.exists('/path/to/file.txt');
```

#### 读取文件

```typescript
// 读取为文本
const text = await fs.readFile('/path/to/file.txt');

// 读取为二进制数据
const binary = await fs.readFile('/path/to/file.bin', { responseType: 'arraybuffer' });
```

#### 写入文件

```typescript
// 写入文本
await fs.writeFile('/path/to/file.txt', 'Hello, WebDAV!');

// 写入二进制数据
const buffer = new ArrayBuffer(10);
await fs.writeFile('/path/to/file.bin', buffer);

// 指定内容类型
await fs.writeFile('/path/to/file.json', '{"key": "value"}', { contentType: 'application/json' });
```

#### 删除文件

```typescript
await fs.unlink('/path/to/file.txt');
```

#### 获取文件信息

```typescript
const stats = await fs.stat('/path/to/file.txt');
console.log(stats.size);
console.log(stats.lastModified);
console.log(stats.isDirectory);
```

### 目录操作

#### 创建目录

```typescript
// 创建单个目录
await fs.mkdir('/path/to/directory');

// 递归创建目录
await fs.mkdir('/path/to/nested/directory', { recursive: true });
```

#### 列出目录内容

```typescript
// 列出顶层内容
const files = await fs.readdir('/path/to/directory');

// 递归列出所有内容
const allFiles = await fs.readdir('/path/to/directory', { depth: 'infinity' });
```

#### 删除目录

```typescript
// 删除空目录
await fs.rmdir('/path/to/directory');

// 递归删除目录及其内容
await fs.rmdir('/path/to/directory', { recursive: true });
```

### 复制和移动

#### 复制文件或目录

```typescript
// 复制文件
await fs.copy('/source/file.txt', '/destination/file.txt');

// 复制目录
await fs.copy('/source/directory', '/destination/directory', { recursive: true });
```

#### 移动文件或目录

```typescript
await fs.move('/source/file.txt', '/destination/file.txt');
```

#### 重命名文件或目录

```typescript
await fs.rename('/path/to/oldname.txt', 'newname.txt');
```

### 流操作

#### 创建可读流

```typescript
const readStream = await fs.createReadStream('/path/to/file.txt');
// 使用流...
```

#### 创建可写流

```typescript
const writeStream = fs.createWriteStream('/path/to/file.txt');
// 使用流...
writeStream.write('Hello');
writeStream.write(' WebDAV!');
await writeStream.close();
```

## 错误处理

所有方法在失败时都会抛出 `WebDAVError` 异常：

```typescript
try {
  await fs.readFile('/path/to/nonexistent.txt');
} catch (error) {
  if (error.name === 'WebDAVError') {
    console.error(`WebDAV 错误: ${error.message}, 状态码: ${error.status}`);
  } else {
    console.error(`其他错误: ${error}`);
  }
}
```

## 浏览器兼容性

该库使用现代 Web API，如 `fetch` 和 `ReadableStream`/`WritableStream`。确保你的目标浏览器支持这些 API，或者使用适当的 polyfill。

## 作为同步后端（zen-fs-sync / zen-fs-config）

`zen-fs-webdav` 提供 `SyncableWebDAVFS`——`zen-fs-sync` 的 `SyncableFS` 接口实现，
可让 WebDAV 直接作为双向同步的一端，也是 `zen-fs-config` 官方支持的同步副本类型。

```typescript
import { SyncableWebDAVFS } from 'zen-fs-webdav';

const fs = new SyncableWebDAVFS({
  baseUrl: 'https://dav.example.com/remote.php/dav/files/user/',
  username: 'user',
  password: 'pass',
});

await fs.writeFileWithMtime('/config.json', '{"a":1}', Date.now());
const stat = await fs.stat('/config.json'); // mtimeMs 精确
const snapshot = await fs.createSnapshot('/'); // Map<path, FileSnapshot>
```

在 `zen-fs-config` 中 `type: 'WebDAV'` 开箱即用（已预注册）：

```typescript
await repo.addBackend('dav-replica', 'WebDAV', {
  baseUrl: 'https://dav.example.com/remote.php/dav/files/user/',
  username: 'user',
  password: 'pass',
});
```

### 实现的 `SyncableFS` 方法

| 方法 | 说明 |
|------|------|
| `readFile` / `writeFile` / `unlink` / `readdir` / `stat` / `mkdir` / `exists` / `rename` | 必需方法（`rename` 额外提供） |
| `writeFileWithMtime` | 保留精确 mtime（见下） |
| `shouldSync` | 远端变更检测（根 ETag，退化为根指纹） |
| `createSnapshot` | 一次 PROPFIND 批量构建快照 |
| `onChange` | **不实现**（WebDAV 无推送，同步引擎回退轮询） |
| `rmdir` / `purgeLegacyMtimeSidecars` | 供 `zen-fs-config` 的 `BackendInstance` 使用 |

### 每目录 mtime 清单

WebDAV 服务端会改写 `Last-Modified`，因此精确 mtime 由客户端持久化在
**每个目录一个 `.mtime.json` 隐藏清单**中：

```
/app_data/.mtime.json  →  { "version": 1, "entries": { "config.json": 1761000000000 } }
```

- 清单是内部实现文件：`readdir` / `createSnapshot` 会过滤掉它，不会被同步。
- 原子写（临时文件 + `MOVE`），损坏或缺失时静默回退到服务端时间。
- 旧版本留下的「每文件 `<name>.mtime` sidecar」用
  `purgeLegacyMtimeSidecars()` 清理，默认会把其值迁移进新清单。

选项：`preciseMtime`（默认 true）、`atomicManifestWrites`（默认 true）、
`manifestName`（默认 `.mtime.json`）。

详见 [`REQUIREMENTS.md`](./REQUIREMENTS.md) 与
[`docs/design-sync-backend.md`](./docs/design-sync-backend.md)。

## 项目结构

```
├── .eslintrc.js - ESLint 配置文件
├── .eslintrc.json - ESLint 配置文件
├── .gitignore - Git 忽略规则
├── .npmignore - NPM 发布忽略规则
├── .prettierrc - Prettier 配置
├── .prettierrc.js - Prettier 配置文件
├── CHANGELOG.md - 变更日志
├── CONTRIBUTING.md - 贡献指南
├── coverage/ - 测试覆盖率报告
├── docs/ - 文档
│   └── api.md - API 文档
├── examples/ - 示例代码
│   ├── basic-usage.js - 基础使用示例(JS)
│   ├── basic-usage.ts - 基础使用示例(TS)
│   ├── browser-example.html - 浏览器示例
│   ├── browser-usage.ts - 浏览器使用示例
│   ├── node-example.js - Node.js 示例
│   ├── node-usage.ts - Node.js 使用示例
├── jest.config.js - Jest 配置
├── jest.setup.js - Jest 设置
├── LICENSE - 许可证文件
├── package.json - 项目配置
├── package-lock.json - 依赖锁定文件
├── prompt.md - 提示文档
├── README.md - 项目说明文档
├── rollup.config.js - Rollup 配置
├── src/ - 源代码目录
│   ├── constants.ts - 常量定义
│   ├── errors.ts - 错误处理
│   ├── index.ts - 主入口文件
│   ├── types.ts - 类型定义
│   ├── ui/ - UI 相关代码
│   ├── utils.ts - 工具函数
│   ├── webdav-fs.ts - WebDAV 文件系统实现
│   ├── webdav.ts - WebDAV 核心功能
│   ├── WebDAVFileSystem.ts - WebDAV 文件系统类
│   └── __tests__/ - 测试代码
│       ├── errors.test.ts - 错误测试
│       ├── integration.test.ts - 集成测试
│       ├── utils.test.ts - 工具函数测试
│       ├── webdav-fs.test.ts - 文件系统测试
│       └── WebDAVFileSystem.test.ts - 文件系统类测试
├── tsconfig.json - TypeScript 配置
├── tsup.config.ts - Tsup 构建配置
└── yarn.lock - Yarn 依赖锁定文件
```

## 许可证

MIT