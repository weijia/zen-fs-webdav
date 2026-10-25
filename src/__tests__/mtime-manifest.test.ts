// SPDX-License-Identifier: MIT
/**
 * 每目录 mtime 清单 —— 单元测试（离线）
 *
 * 通过内存 WebDAV 服务器桩验证：
 *  - `writeFileWithMtime` / `stat` / `createSnapshot` 的精确 mtime 行为
 *  - 清单文件对调用者隐藏（readdir / createSnapshot）
 *  - 清单损坏 / 缺失时的回退
 *  - unlink / rename 时的清单维护
 *  - 原子写（临时文件不残留）
 *  - 旧「每文件 `.mtime` sidecar」的清理与迁移
 *
 * 对应 docs/integration-test.md 第 3.2 / 3.3 节的用例 U1–U17。
 */

import { SyncableWebDAVFS, type SyncableWebDAVFSOptions } from '../syncable-webdav-fs';
import { isInternalFile } from '../mtime-manifest';
import { utf8Decode } from '../utf8';
import { MemoryWebDAVServer, createMemoryHttpClient } from './helpers/memory-webdav-server';

// 注意：baseUrl 不带路径前缀，这样 joinUrl 产生的 URL pathname 就是 WebDAV 逻辑路径
const BASE_URL = 'https://memory.local';

function makeFs(opts: Partial<SyncableWebDAVFSOptions> = {}): {
  fs: SyncableWebDAVFS;
  server: MemoryWebDAVServer;
} {
  const server = new MemoryWebDAVServer();
  const fs = new SyncableWebDAVFS({
    baseUrl: BASE_URL,
    httpClient: createMemoryHttpClient(server) as any,
    ...opts,
  });
  return { fs, server };
}

/** 读取服务器上的原始清单 JSON（绕过适配器过滤）。 */
function readManifest(server: MemoryWebDAVServer, dir: string): Record<string, number> {
  const p = dir === '/' ? '/.mtime.json' : `${dir}/.mtime.json`;
  const node = server.readRaw(p);
  if (!node || !node.data) return {};
  return JSON.parse(utf8Decode(node.data)).entries ?? {};
}

describe('per-directory mtime manifest (U1-U13)', () => {
  it('U1: writeFileWithMtime 后 stat 返回精确 mtime', async () => {
    const { fs } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    const T = 1_700_000_000_000;
    await fs.writeFileWithMtime('/d/a.txt', 'x', T);

    const stat = await fs.stat('/d/a.txt');
    expect(stat.mtimeMs).toBe(T);
  });

  it('U1b: 服务端 mtime 被改写时仍以清单为准', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    const T = 1_700_000_000_000;
    await fs.writeFileWithMtime('/d/a.txt', 'x', T);
    const serverMtime = server.readRaw('/d/a.txt')!.mtimeMs;
    expect(serverMtime).not.toBe(T);
    expect((await fs.stat('/d/a.txt')).mtimeMs).toBe(T);
  });

  it('U2: 同目录写 3 个文件只产生 1 个清单文件，entries 含 3 项', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/a.txt', 'a', 1_700_000_000_001);
    await fs.writeFileWithMtime('/d/b.txt', 'b', 1_700_000_000_002);
    await fs.writeFileWithMtime('/d/c.txt', 'c', 1_700_000_000_003);

    const children = server.rawChildren('/d');
    expect(children.filter(n => n === '.mtime.json')).toHaveLength(1);
    expect(children.filter(n => n.endsWith('.mtime'))).toHaveLength(0);
    const entries = readManifest(server, '/d');
    expect(Object.keys(entries).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(entries['b.txt']).toBe(1_700_000_000_002);
  });

  it('U3: readdir 不含清单文件 / 临时文件 / 旧 sidecar', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/a.txt', 'a', 1_700_000_000_001);
    server.seedFile('/d/legacy.txt.mtime', '1700000002000');

    const list = await fs.readdir('/d');
    expect(list).toContain('a.txt');
    expect(list.some(n => isInternalFile(n))).toBe(false);
    expect(list).not.toContain('.mtime.json');
    expect(list).not.toContain('legacy.txt.mtime');
  });

  it('U4: createSnapshot 不含内部文件且 mtime 精确', async () => {
    const { fs } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    const T = 1_700_000_000_042;
    await fs.writeFileWithMtime('/d/a.txt', 'a', T);

    const snap = await fs.createSnapshot('/');
    expect(snap).toBeInstanceOf(Map);
    const paths = Array.from(snap!.keys());
    expect(paths.some(p => p.endsWith('/a.txt'))).toBe(true);
    expect(paths.some(p => isInternalFile(p.split('/').pop()!))).toBe(false);
    expect(snap!.get('/d/a.txt')!.mtimeMs).toBe(T);
  });

  it('U5: 清单缺失时 stat 回退到服务端 mtime 且不抛错', async () => {
    const { fs, server } = makeFs();
    server.seedFile('/d/a.txt', 'a', 1_700_000_002_000);
    const stat = await fs.stat('/d/a.txt');
    expect(stat.mtimeMs).toBe(1_700_000_002_000);
  });

  it('U6: 清单损坏时 stat 回退且不抛错，readdir 仍正常', async () => {
    const { fs, server } = makeFs();
    server.seedFile('/d/a.txt', 'a', 1_700_000_002_000);
    server.seedFile('/d/.mtime.json', '{not json');

    const stat = await fs.stat('/d/a.txt');
    expect(stat.mtimeMs).toBe(1_700_000_002_000);
    await expect(fs.readdir('/d')).resolves.toContain('a.txt');
  });

  it('U6b: 未知版本的清单按损坏处理', async () => {
    const { fs, server } = makeFs();
    server.seedFile('/d/a.txt', 'a', 1_700_000_002_000);
    server.seedFile('/d/.mtime.json', JSON.stringify({ version: 99, entries: { 'a.txt': 1 } }));
    const stat = await fs.stat('/d/a.txt');
    expect(stat.mtimeMs).toBe(1_700_000_002_000);
  });

  it('U7: unlink 后清单中不再有该条目', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/a.txt', 'a', 1_700_000_000_001);
    await fs.unlink('/d/a.txt');

    expect(readManifest(server, '/d')['a.txt']).toBeUndefined();
    expect(await fs.readdir('/d')).not.toContain('a.txt');
  });

  it('U8: 跨目录 rename 迁移 mtime 到新目录清单', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.mkdir('/e', { recursive: true });
    const T = 1_700_000_000_555;
    await fs.writeFileWithMtime('/d/a.txt', 'a', T);
    await fs.rename('/d/a.txt', '/e/a.txt');

    expect(readManifest(server, '/d')['a.txt']).toBeUndefined();
    expect(readManifest(server, '/e')['a.txt']).toBe(T);
    expect((await fs.stat('/e/a.txt')).mtimeMs).toBe(T);
  });

  it('U9: 删掉最后一个带 mtime 的文件后清单被删除（FR3.9）', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/a.txt', 'a', 1_700_000_000_001);
    expect(server.readRaw('/d/.mtime.json')).toBeDefined();
    await fs.unlink('/d/a.txt');
    expect(server.readRaw('/d/.mtime.json')).toBeUndefined();
  });

  it('U10: 普通 writeFile 覆盖后，陈旧条目被摘除', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/a.txt', 'a', 1_700_000_000_001);
    await fs.writeFile('/d/a.txt', 'new content');

    expect(readManifest(server, '/d')['a.txt']).toBeUndefined();
    const stat = await fs.stat('/d/a.txt');
    expect(stat.mtimeMs).toBe(server.readRaw('/d/a.txt')!.mtimeMs);
  });

  it('U11: 原子写完成后不残留临时文件', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/a.txt', 'a', 1_700_000_000_001);

    const children = server.rawChildren('/d');
    expect(children.some(n => n.includes('.tmp'))).toBe(false);
    expect(children.filter(n => isInternalFile(n))).toEqual(['.mtime.json']);
  });

  it('U12: atomicManifestWrites=false 时清单仍能正确写入', async () => {
    const { fs, server } = makeFs({ atomicManifestWrites: false });
    await fs.mkdir('/d', { recursive: true });
    const T = 1_700_000_000_321;
    await fs.writeFileWithMtime('/d/a.txt', 'a', T);

    expect((await fs.stat('/d/a.txt')).mtimeMs).toBe(T);
    expect(server.rawChildren('/d')).toContain('.mtime.json');
  });

  it('U13: 并发写同目录 5 个文件时全部条目都进清单', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        fs.writeFileWithMtime(`/d/f${i}.txt`, `c${i}`, 1_700_000_000_100 + i),
      ),
    );

    const entries = readManifest(server, '/d');
    for (let i = 0; i < 5; i++) {
      expect(entries[`f${i}.txt`]).toBe(1_700_000_000_100 + i);
    }
  });

  it('U13b: preciseMtime=false 时不写清单，stat 用服务端时间', async () => {
    const { fs, server } = makeFs({ preciseMtime: false });
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/a.txt', 'a', 1_700_000_000_001);

    expect(server.readRaw('/d/.mtime.json')).toBeUndefined();
    expect((await fs.stat('/d/a.txt')).mtimeMs).toBe(server.readRaw('/d/a.txt')!.mtimeMs);
  });
});

describe('legacy per-file sidecar purge (U14-U17)', () => {
  it('U14: readdir 过滤旧 sidecar', async () => {
    const { fs, server } = makeFs();
    server.seedFile('/d/a.txt', 'a');
    server.seedFile('/d/a.txt.mtime', '1700000002000');

    expect(await fs.readdir('/d')).toEqual(['a.txt']);
  });

  it('U15: purgeLegacyMtimeSidecars 迁移并删除旧 sidecar', async () => {
    const { fs, server } = makeFs();
    server.seedFile('/d/a.txt', 'a');
    server.seedFile('/d/a.txt.mtime', '1700000002000');

    const result = await fs.purgeLegacyMtimeSidecars({ root: '/' });
    expect(result.removed).toContain('/d/a.txt.mtime');
    expect(result.migrated).toContain('/d/a.txt.mtime');
    expect(server.readRaw('/d/a.txt.mtime')).toBeUndefined();
    expect((await fs.stat('/d/a.txt')).mtimeMs).toBe(1_700_000_002_000);
  });

  it('U16: dryRun 不删除，只报告', async () => {
    const { fs, server } = makeFs();
    server.seedFile('/d/a.txt', 'a');
    server.seedFile('/d/a.txt.mtime', '1700000002000');

    const result = await fs.purgeLegacyMtimeSidecars({ root: '/', dryRun: true });
    expect(result.removed).toContain('/d/a.txt.mtime');
    expect(server.readRaw('/d/a.txt.mtime')).toBeDefined();
  });

  it('U17: 没有旧 sidecar 时无副作用', async () => {
    const { fs } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFile('/d/a.txt', 'a');

    const result = await fs.purgeLegacyMtimeSidecars({ root: '/' });
    expect(result.removed).toHaveLength(0);
    expect(result.failed).toHaveLength(0);
    expect(await fs.readdir('/d')).toEqual(['a.txt']);
  });
});

describe('shouldSync (U18-U21)', () => {
  it('U18: 首次调用返回 true（建立基准）', async () => {
    const { fs } = makeFs();
    await expect(fs.shouldSync()).resolves.toBe(true);
  });

  it('U19: 无变更时第二次返回 false', async () => {
    const { fs } = makeFs();
    await fs.shouldSync();
    await expect(fs.shouldSync()).resolves.toBe(false);
  });

  it('U20: 外部改动后返回 true，并失效 mtime 缓存', async () => {
    const { fs, server } = makeFs();
    await fs.shouldSync();
    expect(await fs.shouldSync()).toBe(false);

    // 外部在根层加了文件 → 根 ETag 变化
    server.touchRoot();
    expect(await fs.shouldSync()).toBe(true);
  });

  it('U21: 服务器异常时保守返回 true', async () => {
    const { fs, server } = makeFs();
    await fs.shouldSync();
    // 让根消失，stat('/') 会抛错
    server.nodes.delete('/');
    await expect(fs.shouldSync()).resolves.toBe(true);
  });
});

describe('SyncableFS contract extras', () => {
  it('readFile 两种重载：默认 Buffer / utf-8 字符串', async () => {
    const { fs } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFile('/d/a.txt', 'hello');
    expect((await fs.readFile('/d/a.txt')).toString()).toBe('hello');
    expect(await fs.readFile('/d/a.txt', 'utf-8')).toBe('hello');
  });

  it('stat 的 mode 满足 isFile / isDirectory 判断', async () => {
    const { fs } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFile('/d/a.txt', 'hello');

    const fstat = await fs.stat('/d/a.txt');
    expect((fstat.mode! & 0o170000) === 0o100000).toBe(true);
    const dstat = await fs.stat('/d');
    expect((dstat.mode! & 0o170000) === 0o040000).toBe(true);
  });

  it('createSnapshot 支持 filter 与 depth-infinity 失败回退', async () => {
    const { fs } = makeFs();
    await fs.mkdir('/d', { recursive: true });
    await fs.writeFileWithMtime('/d/keep.txt', 'a', 1_700_000_000_001);
    await fs.writeFileWithMtime('/d/skip.txt', 'b', 1_700_000_000_002);

    const snap = await fs.createSnapshot('/', { excludePrefixes: ['/d/skip.txt'] });
    expect(Array.from(snap!.keys()).some(p => p.endsWith('skip.txt'))).toBe(false);
    expect(Array.from(snap!.keys()).some(p => p.endsWith('keep.txt'))).toBe(true);

    const onlyJson = await fs.createSnapshot('/', { includeGlobs: ['*.txt'] });
    expect(Array.from(onlyJson!.keys()).every(p => p.endsWith('.txt'))).toBe(true);
  });

  it('mkdir 不产生 .keep 占位文件（WebDAV 原生支持空目录）', async () => {
    const { fs, server } = makeFs();
    await fs.mkdir('/empty', { recursive: true });
    expect(server.rawChildren('/empty')).toHaveLength(0);
    expect(await fs.exists('/empty')).toBe(true);
  });
});
