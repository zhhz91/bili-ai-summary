import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  MAX_SHOTS_PER_VIDEO,
  addScreenshot,
  deleteScreenshot,
  listStoredScreenshotBytes,
  loadScreenshots,
  saveScreenshots,
  updateScreenshot
} from '../src/content/screenshot-store';
import type { ScreenshotNote } from '../src/shared/types';

const shot = (id: string, overrides: Partial<ScreenshotNote> = {}): ScreenshotNote => ({
  id,
  dataUrl: `data:image/jpeg;base64,${id}`,
  label: `截图 ${id}`,
  seconds: 12,
  ...overrides
});

describe('截图存储多标签并发与增量语义（真实 IndexedDB 事务）', () => {
  it('同视频：标签 A 新增，标签 B 用过时整组基线保存批注不覆盖 A 新图', async () => {
    const key = 'vc:concurrent-save-add';
    await saveScreenshots(key, [shot('s1'), shot('s2')], { mode: 'replace' });
    const baseA = await loadScreenshots(key);
    const baseB = await loadScreenshots(key);

    const aAdd = await addScreenshot(key, shot('sA'));
    expect(aAdd.shots.map((s) => s.id)).toEqual(['s1', 's2', 'sA']);
    expect(aAdd).toMatchObject({ added: 1, updated: 0, deleted: 0, trimmed: 0, droppedShotIds: [], evictedVideoKeys: [] });

    const bSaved = await saveScreenshots(key, [{ ...baseB[0], caption: 'B 的批注' }, baseB[1]], { base: baseB });
    expect(bSaved.shots.map((s) => s.id).sort()).toEqual(['s1', 's2', 'sA']);
    expect(bSaved.shots.find((s) => s.id === 's1')?.caption).toBe('B 的批注');
    expect(bSaved.shots.find((s) => s.id === 'sA')).toBeDefined();
    expect(bSaved).toMatchObject({ added: 0, updated: 1, deleted: 0 });
    expect((await loadScreenshots(key)).map((s) => s.id).sort()).toEqual(['s1', 's2', 'sA']);
    expect(baseA).toHaveLength(2);
  });

  it('并发新增（同一视频）全部保留且无重复；删除后旧批注保存不复活已删项', async () => {
    const key = 'vc:concurrent-adds';
    await saveScreenshots(key, [shot('s1'), shot('s2')], { mode: 'replace' });
    const baseB = await loadScreenshots(key);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => addScreenshot(key, shot(`new-${i}`))));
    const last = results[results.length - 1];
    expect(last.shots).toHaveLength(10);
    expect(new Set(last.shots.map((s) => s.id)).size).toBe(10);
    expect((await loadScreenshots(key)).map((s) => s.id).sort()).toEqual(['new-0', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5', 'new-6', 'new-7', 's1', 's2']);

    const del = await deleteScreenshot(key, 's1');
    expect(del).toMatchObject({ deleted: 1, added: 0, updated: 0 });
    expect(del.shots.some((s) => s.id === 's1')).toBe(false);
    // B 仍拿包含 s1 的旧基线保存修改：不复活 s1，但更新 s2，并保留别的标签新图。
    const staleSave = await saveScreenshots(key, [{ ...baseB[0], caption: '过期编辑' }, { ...baseB[1], caption: 's2 新批注' }], { base: baseB });
    expect(staleSave.shots.some((s) => s.id === 's1')).toBe(false);
    expect(staleSave.shots.find((s) => s.id === 's2')?.caption).toBe('s2 新批注');
    expect(staleSave.shots.some((s) => s.id === 'new-7')).toBe(true);
    expect(staleSave).toMatchObject({ updated: 1, deleted: 0, added: 0 });
    await expect(updateScreenshot(key, 's1', { caption: '复活' })).rejects.toThrow(/不存在|已被/);
    await expect(deleteScreenshot(key, 's1')).rejects.toThrow(/不存在|已被/);
  });

  it('同视频不同字段/不同截图并发 update 都保留；并发 delete 与 add 不同项互不覆盖', async () => {
    const key = 'vc:concurrent-patches';
    await saveScreenshots(key, [shot('x'), shot('y')], { mode: 'replace' });
    await Promise.all([
      updateScreenshot(key, 'x', { caption: '批注来自 A' }),
      updateScreenshot(key, 'y', { caption: '批注来自 B' }),
      updateScreenshot(key, 'x', { dataUrl: 'data:image/jpeg;base64,newX', originalDataUrl: 'data:image/png;base64,origX' })
    ]);
    const afterPatch = await loadScreenshots(key);
    const x = afterPatch.find((s) => s.id === 'x')!;
    expect(x.caption).toBe('批注来自 A');
    expect(x.dataUrl).toBe('data:image/jpeg;base64,newX');
    expect(x.originalDataUrl).toBe('data:image/png;base64,origX');
    expect(x.seconds).toBe(12);
    expect(x.label).toBe('截图 x');
    expect(afterPatch.find((s) => s.id === 'y')?.caption).toBe('批注来自 B');

    await Promise.all([deleteScreenshot(key, 'x'), addScreenshot(key, shot('z'))]);
    const final = await loadScreenshots(key);
    expect(final.map((s) => s.id).sort()).toEqual(['y', 'z']);
    expect(final.find((s) => s.id === 'y')?.caption).toBe('批注来自 B');
  });

  it('重复 id 的新增被拒绝不覆盖；事务返回 updated 等新增字段；无基线/显式 replace 保持整组替换', async () => {
    const key = 'vc:meta-replace';
    await saveScreenshots(key, [shot('a')], { mode: 'replace' });
    await expect(addScreenshot(key, shot('a', { caption: '试图覆盖' }))).rejects.toThrow(/已存在/);
    expect((await loadScreenshots(key))[0].caption).toBeUndefined();

    const trackedMerge = await saveScreenshots(key, [shot('a', { caption: '修改' }), shot('b')]);
    expect(trackedMerge).toMatchObject({ added: 1, updated: 1, deleted: 0 });
    expect(trackedMerge.shots.map((s) => s.id)).toEqual(['a', 'b']);
    expect(trackedMerge.shots[0].caption).toBe('修改');

    const replaced = await saveScreenshots(key, [shot('c')], { mode: 'replace' });
    expect(replaced.shots.map((s) => s.id)).toEqual(['c']);
    expect(replaced).toMatchObject({ added: 1, updated: 0, deleted: 0, trimmed: 0 });
    expect((await loadScreenshots(key)).map((s) => s.id)).toEqual(['c']);
  });

  it('超过单视频 24 张时通过 droppedShotIds/trimmed 明确报告，不静默', async () => {
    const key = 'vc:trim-report';
    await saveScreenshots(key, [], { mode: 'replace' });
    const dropped: string[] = [];
    let lastTrimmed = 0;
    for (let i = 0; i < MAX_SHOTS_PER_VIDEO + 2; i++) {
      const r = await addScreenshot(key, shot(`t${i}`));
      expect(r.shots.length).toBeLessThanOrEqual(MAX_SHOTS_PER_VIDEO);
      dropped.push(...r.droppedShotIds);
      lastTrimmed = r.trimmed;
    }
    expect(dropped).toEqual(['t0', 't1']);
    expect(lastTrimmed).toBe(1);
    const stored = await loadScreenshots(key);
    expect(stored).toHaveLength(MAX_SHOTS_PER_VIDEO);
    expect(stored[0].id).toBe('t2');
  });

  it('跨视频超 80MB 时 LRU 淘汰并在结果的 evictedVideoKeys 报出旧视频键', async () => {
    const big = 'A'.repeat(20_000_000);
    const oldKey = 'vc:lru-old';
    const midKey = 'vc:lru-mid';
    const newKey = 'vc:lru-new';
    await saveScreenshots(oldKey, [shot('old', { dataUrl: big })], { mode: 'replace' });
    await new Promise((r) => setTimeout(r, 3));
    await saveScreenshots(midKey, [shot('mid', { dataUrl: big })], { mode: 'replace' });
    await new Promise((r) => setTimeout(r, 3));
    const res = await saveScreenshots(newKey, [shot('new', { dataUrl: big })], { mode: 'replace' });
    expect(res.evictedVideoKeys).toContain(oldKey);
    const remaining = (await listStoredScreenshotBytes()).map((r) => r.videoKey);
    expect(remaining).not.toContain(oldKey);
    expect(remaining).toEqual(expect.arrayContaining([midKey, newKey]));
    for (const evicted of res.evictedVideoKeys) expect(remaining).not.toContain(evicted);
    expect(await loadScreenshots(oldKey)).toEqual([]);
  });
});
