/** @jest-environment node */
// SPDX-License-Identifier: MIT
/**
 * 后端契约验收（zen-fs-config 的 `CONTRACT.zh-CN.md` §3.1 / §3.5 / §6）。
 *
 * 用 `MemoryWebDAVServer` 当远端桩：走的是真实的 `SyncableWebDAVFS` 代码路径
 * （PROPFIND / GET / PUT / DELETE），只有"网络"这一层被替换掉。所以这些用例
 * 验的是后端自己的语义，不是 mock 的语义。
 *
 * 环境说明：这里显式用 node 环境。jsdom 没有全局 `TextDecoder`，`webdav-fs.ts`
 * 会退到按字节 `String.fromCharCode` 的 ASCII 回退，UTF-8 内容会读成乱码
 * （"中文" → "ä¸­æ–‡"）。那是环境缺件，不是后端缺陷，所以不在这里断言。
 *
 * 不在这里做的：§6.4（写入进行中的并发读）与 §6.9（size > 0 读回 0 字节）。
 * 这两条针对的是 B 类「unlink → createFile → write」路径；本后端单次 PUT 全量，
 * 不存在中间态，由 `zen-fs-config` 的适配器用例覆盖。
 */

import { SyncableWebDAVFS } from '../syncable-webdav-fs';
import { MemoryWebDAVServer, createMemoryHttpClient } from './helpers/memory-webdav-server';

function makeFs(server: MemoryWebDAVServer): SyncableWebDAVFS {
  return new SyncableWebDAVFS({
    baseUrl: 'http://memory.test/',
    httpClient: createMemoryHttpClient(server),
  } as any);
}

describe('contract §3.1：writeFile 是整份替换（变短必须变短）', () => {
  it('148 字节 → 90 字节，读回 90 字节且远端无旧尾巴', async () => {
    const server = new MemoryWebDAVServer();
    const fs = makeFs(server);
    await fs.mkdir('/c');

    await fs.writeFile('/c/doc.json', 'A'.repeat(148));
    await fs.writeFile('/c/doc.json', 'B'.repeat(90));

    const text = await fs.readFile('/c/doc.json', 'utf-8');
    expect(text).toHaveLength(90);
    expect(text).toBe('B'.repeat(90));

    const st = await fs.stat('/c/doc.json');
    expect(st.size).toBe(90);

    // 远端真实落下来的字节
    const raw = server.readRaw('/c/doc.json');
    expect(raw?.data?.byteLength).toBe(90);
  });
});

describe('contract §3.5 / §6.2：0 字节文件', () => {
  it('写空内容 → stat.size = 0，读回空', async () => {
    const server = new MemoryWebDAVServer();
    const fs = makeFs(server);
    await fs.mkdir('/c');

    await fs.writeFile('/c/empty.txt', '');

    const st = await fs.stat('/c/empty.txt');
    expect(st.size).toBe(0);
    expect(await fs.readFile('/c/empty.txt', 'utf-8')).toBe('');
  });

  it('先写有内容再写空 → 长度归零，不留旧内容', async () => {
    const server = new MemoryWebDAVServer();
    const fs = makeFs(server);
    await fs.mkdir('/c');

    await fs.writeFile('/c/x.txt', 'hello world');
    await fs.writeFile('/c/x.txt', '');

    expect((await fs.stat('/c/x.txt')).size).toBe(0);
    expect(await fs.readFile('/c/x.txt', 'utf-8')).toBe('');
  });
});

describe('contract §6.5：readFile 的 encoding 形态', () => {
  it("'utf8' 与 'utf-8' 都返回 string", async () => {
    const server = new MemoryWebDAVServer();
    const fs = makeFs(server);
    await fs.mkdir('/c');
    await fs.writeFile('/c/e.txt', '中文abc');

    const a = await fs.readFile('/c/e.txt', 'utf8' as any);
    const b = await fs.readFile('/c/e.txt', 'utf-8' as any);

    expect(typeof a).toBe('string');
    expect(typeof b).toBe('string');
    expect(a).toBe('中文abc');
    expect(b).toBe('中文abc');
  });

  it('不传 encoding 时返回字节（Buffer / Uint8Array），不是 string', async () => {
    const server = new MemoryWebDAVServer();
    const fs = makeFs(server);
    await fs.mkdir('/c');
    await fs.writeFile('/c/e.txt', 'abc');

    const raw = await fs.readFile('/c/e.txt');
    expect(typeof raw).not.toBe('string');
    expect((raw as any).byteLength ?? (raw as any).length).toBe(3);
  });
});

describe('contract §6.6：readdir 只给名字', () => {
  it('不含 . / .. / 路径前缀，且隐藏内部清单文件', async () => {
    const server = new MemoryWebDAVServer();
    const fs = makeFs(server);
    await fs.mkdir('/c');
    await fs.writeFile('/c/a.txt', 'a');
    await fs.writeFile('/c/b.txt', 'b');

    const names = await fs.readdir('/c');

    expect(names.sort()).toEqual(['a.txt', 'b.txt']);
    expect(names).not.toContain('.');
    expect(names).not.toContain('..');
    expect(names.some((n) => n.includes('/'))).toBe(false);
  });
});

describe('contract §6.10：stat.size 与 readFile 字节数一致', () => {
  it('多字节内容也一致（按字节，不按字符）', async () => {
    const server = new MemoryWebDAVServer();
    const fs = makeFs(server);
    await fs.mkdir('/c');

    const payload = '中文内容-'.repeat(11); // 每个汉字 3 字节
    await fs.writeFile('/c/u.txt', payload);

    const st = await fs.stat('/c/u.txt');
    const text = await fs.readFile('/c/u.txt', 'utf-8');
    expect(new TextEncoder().encode(text).byteLength).toBe(st.size);
    expect(st.size).toBe(new TextEncoder().encode(payload).byteLength);
  });
});