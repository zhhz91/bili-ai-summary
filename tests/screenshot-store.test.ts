import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SHOTS_PER_VIDEO,
  deleteScreenshots,
  estimateShotsBytes,
  listStoredScreenshotBytes,
  loadScreenshots,
  saveScreenshots
} from '../src/content/screenshot-store';
import type { ScreenshotNote } from '../src/shared/types';

function shot(id: string, dataUrl = `data:image/png;base64,${id}`): ScreenshotNote {
  return {
    id,
    seconds: 1,
    label: '00:01',
    dataUrl,
    originalDataUrl: dataUrl,
    caption: ''
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('截图 IndexedDB 持久化', () => {
  it('保存后可重新读取，并按每个视频上限裁剪最旧截图', async () => {
    const videoKey = 'BV-test-persist';
    const shots = Array.from({ length: MAX_SHOTS_PER_VIDEO + 2 }, (_, i) => shot(`s${i}`));
    const saved = await saveScreenshots(videoKey, shots);
    expect(saved.trimmed).toBe(2);
    expect(saved.shots).toHaveLength(MAX_SHOTS_PER_VIDEO);
    expect(saved.shots[0].id).toBe('s2');
    expect(saved.shots.at(-1)?.id).toBe(`s${MAX_SHOTS_PER_VIDEO + 1}`);

    const loaded = await loadScreenshots(videoKey);
    expect(loaded.map((s) => s.id)).toEqual(saved.shots.map((s) => s.id));

    await deleteScreenshots(videoKey);
    expect(await loadScreenshots(videoKey)).toEqual([]);
    await deleteScreenshots(videoKey); // 幂等删除不报错
  });

  it('更新时保留原批注字段，保存空列表等同删除', async () => {
    const videoKey = 'BV-test-update';
    await saveScreenshots(videoKey, [{ ...shot('a'), caption: '重点：先看这里' }]);
    const loaded = await loadScreenshots(videoKey);
    expect(loaded[0].caption).toBe('重点：先看这里');

    const result = await saveScreenshots(videoKey, []);
    expect(result.shots).toEqual([]);
    expect(await loadScreenshots(videoKey)).toEqual([]);
  });

  it('全局容量超限时淘汰最久未更新的其他视频，当前视频永远保留', async () => {
    const MB = 1024 * 1024;
    const large = 'x'.repeat(8 * MB);
    // 每张图 dataUrl + originalDataUrl 估算约 24MiB；3 个视频 ≈72MiB 不淘汰，第 4 个触发 LRU。
    expect(estimateShotsBytes([shot('big', large)])).toBeGreaterThan(20 * MB);
    const keys = [1, 2, 3, 4, 5].map((n) => `BV-test-lru-${n}`);
    const now = vi.spyOn(Date, 'now');
    for (let i = 0; i < keys.length; i++) {
      now.mockReturnValue(1000 + i * 1000);
      await saveScreenshots(keys[i], [shot(`big-${i}`, large)]);
      if (i === 2) {
        const before = await listStoredScreenshotBytes();
        const ours = before.filter((v) => keys.includes(v.videoKey));
        expect(ours).toHaveLength(3);
        expect(ours.some((v) => v.videoKey === keys[0])).toBe(true);
      }
    }
    const remaining = await listStoredScreenshotBytes();
    const ours = remaining.filter((v) => keys.includes(v.videoKey));
    expect(ours.map((v) => v.videoKey).sort()).toEqual(keys.slice(2).sort());
    expect(await loadScreenshots(keys[0])).toEqual([]);
    expect(await loadScreenshots(keys[1])).toEqual([]);
    expect(await loadScreenshots(keys[4])).toHaveLength(1);
    for (const key of keys) await deleteScreenshots(key);
  });
});
