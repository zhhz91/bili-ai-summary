import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScreenshotNote } from '../src/shared/types';

const KEY = 'vc:errors';
const shot = (id: string, overrides: Partial<ScreenshotNote> = {}): ScreenshotNote => ({
  id,
  dataUrl: `data:image/jpeg;base64,${id}`,
  label: `截图 ${id}`,
  seconds: 12,
  ...overrides
});

interface FakeOptions {
  failOpen?: unknown;
  failGet?: 'error' | 'quota' | 'transaction-error' | 'no-result' | 'abort';
  failGetAll?: 'error' | 'quota' | 'transaction-error';
  failPut?: 'quota' | 'error';
  failDelete?: 'error';
}

interface FakeEnv {
  records: Map<string, any>;
  opts: FakeOptions;
  original: unknown;
}

function installFakeIDB(initial: Record<string, any>, opts: FakeOptions = {}): FakeEnv {
  const records = new Map<string, any>(Object.entries(initial));
  const original = (globalThis as any).indexedDB;
  const clone = (v: any) => (v === undefined ? undefined : structuredClone(v));
  const errOf = (kind: 'error' | 'quota' | 'transaction-error' | 'no-result' | 'abort' | undefined) => {
    if (kind === 'quota') return new DOMException('Quota exceeded', 'QuotaExceededError');
    return new Error(kind === 'no-result' ? 'no result' : `${kind ?? 'request'} boom`);
  };
  const factory = {
    open(_name: string, _version?: number) {
      const req: any = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        if (opts.failOpen) {
          const error = opts.failOpen instanceof Error || opts.failOpen instanceof DOMException ? opts.failOpen : new Error(String(opts.failOpen));
          req.error = error;
          req.onerror?.();
          return;
        }
        const db: any = {
          onversionchange: null,
          close() {},
          createObjectStore() {},
          objectStoreNames: { contains: () => true },
          transaction() {
            let remaining = 0;
            let pendingWrites = 0;
            let completed = false;
            let finished = false;
            const tx: any = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() {
                if (finished) return;
                finished = true;
                tx.error = tx.error ?? new DOMException('Aborted', 'AbortError');
                queueMicrotask(() => tx.onabort?.());
              },
              objectStore() {
                const finish = () => {
                  remaining--;
                  queueMicrotask(() => {
                    if (!finished && !completed && remaining === 0 && pendingWrites === 0) {
                      completed = true;
                      tx.oncomplete?.();
                    }
                  });
                };
                const schedule = (req: any) => {
                  remaining++;
                  queueMicrotask(() => {
                    if (finished) return;
                    const failure = opts.failGet;
                    if (failure) {
                      const error = errOf(failure);
                      if (failure === 'transaction-error') {
                        tx.error = error;
                        finished = true;
                        tx.onerror?.();
                        return;
                      }
                      if (failure === 'abort') {
                        tx.error = error;
                        finished = true;
                        tx.onabort?.();
                        return;
                      }
                      if (failure === 'no-result') {
                        finish();
                        return;
                      }
                      req.error = error;
                      tx.error = error;
                      req.onerror?.();
                      return;
                    }
                    req.result = clone(records.get(req.__key));
                    req.onsuccess?.();
                    finish();
                  });
                };
                return {
                  get(key: string) {
                    const req: any = { result: undefined, error: null, onsuccess: null, onerror: null, __key: key };
                    schedule(req);
                    return req;
                  },
                  getAll() {
                    const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
                    remaining++;
                    queueMicrotask(() => {
                      if (finished) return;
                      if (opts.failGetAll) {
                        const error = errOf(opts.failGetAll);
                        if (opts.failGetAll === 'transaction-error') {
                          tx.error = error;
                          finished = true;
                          tx.onerror?.();
                          return;
                        }
                        req.error = error;
                        tx.error = error;
                        req.onerror?.();
                        return;
                      }
                      req.result = clone([...records.values()]);
                      req.onsuccess?.();
                      remaining--;
                      queueMicrotask(() => {
                        if (!finished && !completed && remaining === 0) {
                          completed = true;
                          tx.oncomplete?.();
                        }
                      });
                    });
                    return req;
                  },
                  put(value: any) {
                    const req: any = { result: value, error: null, onsuccess: null, onerror: null };
                    if (opts.failPut) {
                      const error = errOf(opts.failPut === 'quota' ? 'quota' : 'error');
                      pendingWrites++;
                      queueMicrotask(() => {
                        if (finished) return;
                        pendingWrites--;
                        req.error = error;
                        tx.error = error;
                        finished = true;
                        tx.onerror?.();
                        tx.onabort?.();
                      });
                      return req;
                    }
                    records.set(value.videoKey, clone(value));
                    return req;
                  },
                  delete(key: string) {
                    const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
                    if (opts.failDelete) {
                      const error = errOf('error');
                      pendingWrites++;
                      queueMicrotask(() => {
                        if (finished) return;
                        pendingWrites--;
                        req.error = error;
                        tx.error = error;
                        finished = true;
                        tx.onerror?.();
                        tx.onabort?.();
                      });
                      return req;
                    }
                    records.delete(key);
                    return req;
                  }
                };
              }
            };
            return tx;
          }
        };
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    }
  };
  (globalThis as any).indexedDB = factory;
  return { records, opts, original };
}

const envs: FakeEnv[] = [];
afterEach(() => {
  for (const env of envs.splice(0)) (globalThis as any).indexedDB = env.original;
  vi.resetModules();
});

async function fresh(initial: Record<string, any> = {}, opts: FakeOptions = {}) {
  vi.resetModules();
  const env = installFakeIDB(initial, opts);
  envs.push(env);
  const mod = await import('../src/content/screenshot-store');
  return { mod, ...env };
}
const record = (shots: unknown) => ({ videoKey: KEY, shots, updatedAt: 1, bytes: 10 });

describe('loadScreenshots 失败必须 reject（不返回空成功、不标记已加载）', () => {
  it('数据库打开失败 reject；后续重试恢复正常并能读到原有记录', async () => {
    const { mod, opts } = await fresh({ [KEY]: record([shot('old')]) }, { failOpen: new Error('open boom') });
    await expect(mod.loadScreenshots(KEY)).rejects.toThrow('open boom');
    await expect(mod.saveScreenshots(KEY, [shot('x')])).rejects.toThrow('open boom');
    opts.failOpen = undefined;
    expect((await mod.loadScreenshots(KEY)).map((s: ScreenshotNote) => s.id)).toEqual(['old']);
  });

  it('读取请求 error reject；失败后不缓存 loaded/空基线，legacy 整组保存仍执行替换', async () => {
    const { mod, opts, records } = await fresh({ [KEY]: record([shot('old')]) }, { failGet: 'error' });
    await expect(mod.loadScreenshots(KEY)).rejects.toThrow('error boom');
    expect(records.get(KEY).shots.map((s: ScreenshotNote) => s.id)).toEqual(['old']);
    // 若失败时误把基线标成 []，无 options 的 legacy save 会被当 merge，old 会被保留；正确行为是仍按 replace。
    opts.failGet = undefined;
    const saved = await mod.saveScreenshots(KEY, [shot('new')]);
    expect(saved.shots.map((s: ScreenshotNote) => s.id)).toEqual(['new']);
    expect(records.get(KEY).shots.map((s: ScreenshotNote) => s.id)).toEqual(['new']);
  });

  it('读取事务 error / 事务中止 / 未返回结果均 reject', async () => {
    let ctx = await fresh({ [KEY]: record([shot('old')]) }, { failGet: 'transaction-error' });
    await expect(ctx.mod.loadScreenshots(KEY)).rejects.toThrow(/transaction-error|读取截图/);
    ctx = await fresh({ [KEY]: record([shot('old')]) }, { failGet: 'no-result' });
    await expect(ctx.mod.loadScreenshots(KEY)).rejects.toThrow(/未返回结果/);
    ctx = await fresh({ [KEY]: record([shot('old')]) }, { failGet: 'abort' });
    await expect(ctx.mod.loadScreenshots(KEY)).rejects.toThrow(/abort boom/);
    ctx = await fresh({ [KEY]: record([shot('old')]) }, { failGet: 'quota' });
    await expect(ctx.mod.loadScreenshots(KEY)).rejects.toThrow(/Quota|读取截图失败/);
  });

  it('只有事务成功完成且记录确实不存在才返回 []（不能把损坏记录当首次不存在）', async () => {
    const missing = await fresh({});
    expect(await missing.mod.loadScreenshots(KEY)).toEqual([]);
    for (const corrupt of [record('not-array'), record([{ id: 'x', dataUrl: 123 }]), null, { videoKey: KEY, shots: [null] }]) {
      const { mod, records } = await fresh({ [KEY]: corrupt });
      const before = JSON.stringify(records.get(KEY));
      await expect(mod.loadScreenshots(KEY)).rejects.toThrow(/损坏/);
      await expect(mod.saveScreenshots(KEY, [shot('new')], { mode: 'replace' })).rejects.toThrow(/损坏/);
      await expect(mod.updateScreenshot(KEY, 'x', { caption: 'c' })).rejects.toThrow(/损坏/);
      await expect(mod.deleteScreenshot(KEY, 'x')).rejects.toThrow(/损坏/);
      expect(JSON.stringify(records.get(KEY))).toBe(before);
    }
  });
});

describe('保存失败不假成功：quota/事务错误/单条超限/损坏均 reject 且不污染快照', () => {
  it('put 抛 QuotaExceededError 映射为清晰中文错误，存储不变', async () => {
    const { mod, opts, records } = await fresh({}, { failPut: 'quota' });
    await expect(mod.addScreenshot(KEY, shot('a'))).rejects.toThrow(/存储空间不足/);
    await expect(mod.saveScreenshots(KEY, [shot('a')])).rejects.toThrow(/存储空间不足/);
    expect(records.has(KEY)).toBe(false);
    opts.failPut = undefined;
    const ok = await mod.addScreenshot(KEY, shot('a'));
    expect(ok.shots.map((s: ScreenshotNote) => s.id)).toEqual(['a']);
  });

  it('put 普通事务错误与 delete 事务错误原样 reject，数据库不变', async () => {
    const initial = record([shot('old')]);
    const { mod, opts, records } = await fresh({ [KEY]: initial }, { failPut: 'error' });
    const loaded = await mod.loadScreenshots(KEY);
    expect(loaded.map((s: ScreenshotNote) => s.id)).toEqual(['old']);
    await expect(mod.addScreenshot(KEY, shot('new'))).rejects.toThrow(/error boom/);
    expect(records.get(KEY).shots.map((s: ScreenshotNote) => s.id)).toEqual(['old']);
    opts.failPut = undefined;
    opts.failDelete = 'error';
    await expect(mod.deleteScreenshot(KEY, 'old')).rejects.toThrow(/error boom/);
    expect(records.get(KEY).shots.map((s: ScreenshotNote) => s.id)).toEqual(['old']);
    opts.failDelete = undefined;
    const deleted = await mod.deleteScreenshot(KEY, 'old');
    expect(deleted.shots).toEqual([]);
    expect(records.has(KEY)).toBe(false);
  });

  it('getAll 失败、保存事务异常均 reject 且不写入半成品', async () => {
    const { mod, records } = await fresh({ [KEY]: record([shot('old')]) }, { failGetAll: 'error' });
    await expect(mod.addScreenshot(KEY, shot('new'))).rejects.toThrow(/error boom/);
    expect(records.get(KEY).shots.map((s: ScreenshotNote) => s.id)).toEqual(['old']);
  });

  it('单条截图超过 80MB 拒绝且不更新本页已确认基线；之后旧基线保存仍能增量删除旧图', async () => {
    const { mod, records } = await fresh({ [KEY]: record([shot('old')]) });
    const baseline = await mod.loadScreenshots(KEY);
    expect(baseline).toHaveLength(1);
    const huge = shot('huge', { dataUrl: 'A'.repeat(60_000_000) });
    await expect(mod.saveScreenshots(KEY, [huge])).rejects.toThrow(/80MB/);
    expect(records.get(KEY).shots.map((s: ScreenshotNote) => s.id)).toEqual(['old']);
    // 失败前的基线是 [old]：这次 legacy save 相对基线删 old、加 fresh。若失败把基线污染成 [] 则 old 会被错误保留。
    const saved = await mod.saveScreenshots(KEY, [shot('fresh')]);
    expect(saved.shots.map((s: ScreenshotNote) => s.id)).toEqual(['fresh']);
    expect(saved).toMatchObject({ added: 1, deleted: 1, updated: 0 });
  });
});
