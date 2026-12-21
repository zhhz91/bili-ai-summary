import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CUSTOM_PROMPT, createDefaultSettings } from '../src/shared/presets';
import {
  BOOKMARKS_STORAGE_KEY,
  HISTORY_STORAGE_KEY,
  MAX_BOOKMARK_ENTRIES,
  MAX_HISTORY_ENTRIES,
  MAX_PERSISTED_CLASSROOM_IMAGE_ENTRIES,
  SETTINGS_STORAGE_KEY,
  StorageCapacityError,
  addBookmarkItem,
  getDirtySettingsPatch,
  mergeImportedData,
  normalizeSettings,
  patchSettings,
  upsertHistoryEntry
} from '../src/shared/storage';
import type { ExtensionSettings, SavedHighlightItem, SummaryHistoryEntry } from '../src/shared/types';

let store: Record<string, unknown> = {};
let setCalls: Array<Record<string, unknown>> = [];
let failNextSet = false;

beforeAll(() => {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        get: async (key: string) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
        set: async (payload: Record<string, unknown>) => {
          if (failNextSet) {
            failNextSet = false;
            throw new Error('QUOTA_BYTES quota exceeded (simulated)');
          }
          setCalls.push(structuredClone(payload));
          for (const [key, value] of Object.entries(payload)) store[key] = structuredClone(value);
        }
      }
    }
  };
});
beforeEach(() => {
  store = {};
  setCalls = [];
  failNextSet = false;
});

function settings(): ExtensionSettings {
  const base = createDefaultSettings();
  base.activeProfileId = base.profiles[0].id;
  base.customPrompt = DEFAULT_CUSTOM_PROMPT;
  return normalizeSettings(base);
}

function hist(i: number, overrides: Partial<SummaryHistoryEntry> = {}): SummaryHistoryEntry {
  return {
    key: `BVkey${i}#p1::standard`,
    videoKey: `BVkey${i}#p1`,
    bvid: `BVkey${i}`,
    page: 1,
    title: `历史 ${i}`,
    partTitle: '',
    ownerName: 'UP',
    duration: 120,
    url: `https://www.bilibili.com/video/BVkey${i}/`,
    mode: 'standard',
    modelLabel: '模型',
    source: 'subtitle',
    markdown: `正文 ${i}`,
    durationMs: 100,
    updatedAt: 10 + i,
    ...overrides
  };
}

function bm(i: number, overrides: Partial<SavedHighlightItem> = {}): SavedHighlightItem {
  return {
    id: `bm${i}`,
    videoKey: 'BVshared#p1',
    bvid: 'BVshared',
    page: 1,
    title: '标题',
    ownerName: 'UP',
    url: 'https://www.bilibili.com/video/BVshared/',
    seconds: i,
    timeLabel: '00:01',
    text: `收藏正文 ${i}`,
    note: '',
    createdAt: 10 + i,
    ...overrides
  };
}

describe('容量上限明确拒绝，不静默淘汰新增', () => {
  it('历史满 120 条：新增拒绝且存储不变；覆盖同 key 允许；删除后可新增', async () => {
    const seed = Array.from({ length: MAX_HISTORY_ENTRIES }, (_, i) => hist(i));
    store[HISTORY_STORAGE_KEY] = seed;
    const before = JSON.stringify(store[HISTORY_STORAGE_KEY]);
    await expect(upsertHistoryEntry(hist(999, { updatedAt: 9999 }))).rejects.toMatchObject({
      name: 'StorageCapacityError',
      kind: 'history',
      capacity: MAX_HISTORY_ENTRIES
    });
    expect(JSON.stringify(store[HISTORY_STORAGE_KEY])).toBe(before);
    expect(setCalls).toHaveLength(0);
    await expect(upsertHistoryEntry(hist(999))).rejects.toBeInstanceOf(StorageCapacityError);

    const updated = await upsertHistoryEntry(hist(119, { title: '覆盖后标题', updatedAt: 5000 }));
    expect(updated).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(updated[0]).toMatchObject({ key: 'BVkey119#p1::standard', title: '覆盖后标题' });

    store[HISTORY_STORAGE_KEY] = seed.filter((h) => h.key !== 'BVkey0#p1::standard');
    const added = await upsertHistoryEntry(hist(1000));
    expect(added).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(added.some((h) => h.key === 'BVkey1000#p1::standard')).toBe(true);
  });

  it('收藏满 500 条：新增拒绝且存储不变；同视频同正文覆盖允许', async () => {
    const seed = Array.from({ length: MAX_BOOKMARK_ENTRIES }, (_, i) => bm(i));
    store[BOOKMARKS_STORAGE_KEY] = seed;
    const before = JSON.stringify(store[BOOKMARKS_STORAGE_KEY]);
    await expect(addBookmarkItem(bm(2000))).rejects.toMatchObject({
      name: 'StorageCapacityError',
      kind: 'bookmarks',
      capacity: MAX_BOOKMARK_ENTRIES
    });
    expect(JSON.stringify(store[BOOKMARKS_STORAGE_KEY])).toBe(before);
    expect(setCalls).toHaveLength(0);

    const overwritten = await addBookmarkItem(bm(0, { id: 'new-id', note: '更新批注' }));
    expect(overwritten).toHaveLength(MAX_BOOKMARK_ENTRIES);
    expect(overwritten.some((b) => b.id === 'new-id' && b.note === '更新批注')).toBe(true);
    expect(overwritten.some((b) => b.id === 'bm0')).toBe(false);
  });

  it('真实 storage.set 失败会 reject，写入不生效，返回不冒充成功', async () => {
    failNextSet = true;
    await expect(upsertHistoryEntry(hist(1))).rejects.toThrow(/QUOTA_BYTES/);
    expect(store[HISTORY_STORAGE_KEY]).toBeUndefined();
    failNextSet = true;
    await expect(addBookmarkItem(bm(1))).rejects.toThrow(/QUOTA_BYTES/);
    expect(store[BOOKMARKS_STORAGE_KEY]).toBeUndefined();
  });

  it('课程总结内联截图按最近 6 条滚动保留，更早课程自动剥离 base64 防存储膨胀且保留时间戳', async () => {
    const makeCourseMd = (n: number) =>
      JSON.stringify({
        title: `高数第${n}讲`,
        bvid: `BVc${n}`,
        cid: n,
        sections: [
          {
            title: `第${n}章`,
            time: { start: '00:00', end: '05:00' },
            level: 1,
            blocks: [
              {
                type: 'video_frame',
                src: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
                frameQuality: 'hd',
                timestampMs: 180000 + n * 1000,
                alt: `第${n}章板书`,
                annotations: []
              }
            ]
          }
        ]
      });

    for (let i = 1; i <= MAX_PERSISTED_CLASSROOM_IMAGE_ENTRIES + 2; i++) {
      await upsertHistoryEntry(
        hist(i, {
          key: `BVc${i}#p1::classroom`,
          videoKey: `BVc${i}#p1`,
          bvid: `BVc${i}`,
          mode: 'classroom',
          modeGroup: 'study',
          markdown: makeCourseMd(i),
          updatedAt: i * 1000
        })
      );
    }

    const stored = store[HISTORY_STORAGE_KEY] as SummaryHistoryEntry[];
    expect(stored).toHaveLength(MAX_PERSISTED_CLASSROOM_IMAGE_ENTRIES + 2);
    // 最新的 6 篇完整保留 base64 高清截帧
    for (let i = 0; i < MAX_PERSISTED_CLASSROOM_IMAGE_ENTRIES; i++) {
      expect(stored[i].markdown).toContain('data:image/jpeg;base64,');
    }
    // 更早的 2 篇自动剥离 base64，但保留 timestampMs 与章节结构
    for (let i = MAX_PERSISTED_CLASSROOM_IMAGE_ENTRIES; i < stored.length; i++) {
      expect(stored[i].markdown).not.toContain('data:image/');
      expect(stored[i].markdown).toContain('"timestampMs"');
    }
  });
});

describe('导入合并：最终保留计数、淘汰原因与单次原子写入', () => {
  it('满容量导入准确报告已恢复/忽略/拒绝/容量淘汰（含导入项未恢复数）', async () => {
    const existingH = Array.from({ length: MAX_HISTORY_ENTRIES }, (_, i) => hist(i));
    const existingB = Array.from({ length: MAX_BOOKMARK_ENTRIES }, (_, i) => bm(i));
    store[HISTORY_STORAGE_KEY] = existingH;
    store[BOOKMARKS_STORAGE_KEY] = existingB;
    const incomingH: SummaryHistoryEntry[] = [
      hist(5000, { updatedAt: 1000 }),
      hist(0, { updatedAt: 1 }),
      hist(6000, { updatedAt: 50000, mode: 'evil' as SummaryHistoryEntry['mode'] })
    ];
    const incomingB: SavedHighlightItem[] = [
      bm(5000, { id: 'bm-new1', createdAt: 2000, text: '导入新收藏1' }),
      bm(5001, { id: 'bm-new2', createdAt: 1999, text: '导入新收藏2' }),
      bm(0, { id: 'bm-dup', createdAt: 9999 }),
      bm(5002, { id: '', createdAt: 9999, text: '坏条目' })
    ];
    const report = await mergeImportedData({ history: incomingH, bookmarks: incomingB });
    expect(report).toMatchObject({
      historyAdded: 1,
      historyUpdated: 0,
      historyRestored: 1,
      historyRejected: 1,
      historyDuplicatesIgnored: 1,
      historyKept: 120,
      historyEvicted: 1,
      historyImportedEvicted: 0,
      bookmarksAdded: 2,
      bookmarksRestored: 2,
      bookmarksRejected: 1,
      bookmarksDuplicatesIgnored: 1,
      bookmarksKept: 500,
      bookmarksEvicted: 2,
      bookmarksImportedEvicted: 0
    });
    expect(store[HISTORY_STORAGE_KEY]).toHaveLength(120);
    expect((store[BOOKMARKS_STORAGE_KEY] as SavedHighlightItem[]).some((b) => b.id === 'bm-new1')).toBe(true);
    expect((store[BOOKMARKS_STORAGE_KEY] as SavedHighlightItem[]).some((b) => b.id === 'bm0')).toBe(false);
  });

  it('导入条数本身超过剩余容量时报告 importedEvicted/restored 与最终保留数', async () => {
    store[HISTORY_STORAGE_KEY] = Array.from({ length: MAX_HISTORY_ENTRIES - 1 }, (_, i) => hist(i, { updatedAt: 100 + i }));
    const incoming = [
      hist(9001, { updatedAt: 5000 }),
      hist(9002, { updatedAt: 6000 }),
      hist(9003, { updatedAt: 50 })
    ];
    const report = await mergeImportedData({ history: incoming });
    // 119 本地 + 3 导入 = 122 条；保留较新的 2 条导入 + 118 条本地。
    // 最旧的 1 条本地与最旧的 1 条导入被容量淘汰 → 实际恢复 2 条，其中 1 条导入未恢复。
    expect(report).toMatchObject({
      historyRestored: 2,
      historyAdded: 2,
      historyKept: MAX_HISTORY_ENTRIES,
      historyEvicted: 2,
      historyImportedEvicted: 1
    });
    expect(store[HISTORY_STORAGE_KEY]).toHaveLength(MAX_HISTORY_ENTRIES);
    expect((store[HISTORY_STORAGE_KEY] as SummaryHistoryEntry[]).some((h) => h.key === 'BVkey9003#p1::standard')).toBe(false);
    expect((store[HISTORY_STORAGE_KEY] as SummaryHistoryEntry[]).some((h) => h.key === 'BVkey9001#p1::standard')).toBe(true);
  });

  it('导入设置+历史+收藏在同一后台操作只发一次 set；保留后台最新 drawerWidth；set 失败三者均不变', async () => {
    const base = settings();
    const latest = normalizeSettings({ ...base, drawerWidth: 432, customPrompt: '后台最新提示词' });
    store[SETTINGS_STORAGE_KEY] = latest;
    const imported = normalizeSettings({ ...base, drawerWidth: 777, customPrompt: '导入提示词' });
    const payload = {
      history: [hist(42)],
      bookmarks: [bm(42)],
      importedSettings: imported,
      preserveKeys: ['drawerWidth'] as Array<'drawerWidth'>
    };

    const result = await mergeImportedData(payload);
    expect(setCalls).toHaveLength(1);
    expect(Object.keys(setCalls[0]).sort()).toEqual([BOOKMARKS_STORAGE_KEY, HISTORY_STORAGE_KEY, SETTINGS_STORAGE_KEY].sort());
    expect(result.settings).toMatchObject({ drawerWidth: 432, customPrompt: '导入提示词' });
    expect(store[SETTINGS_STORAGE_KEY]).toMatchObject({ drawerWidth: 432, customPrompt: '导入提示词' });
    expect(store[HISTORY_STORAGE_KEY]).toEqual([hist(42)]);
    expect(store[BOOKMARKS_STORAGE_KEY]).toEqual([bm(42)]);

    const snapshot = JSON.stringify(store);
    setCalls = [];
    failNextSet = true;
    await expect(
      mergeImportedData({
        history: [hist(43)],
        bookmarks: [bm(43)],
        importedSettings: normalizeSettings({ ...base, customPrompt: '不应落盘的导入配置' }),
        preserveKeys: ['drawerWidth']
      })
    ).rejects.toThrow(/QUOTA_BYTES/);
    expect(setCalls).toHaveLength(0);
    expect(JSON.stringify(store)).toBe(snapshot);
  });
});

describe('设置补丁与过期整份快照防护', () => {
  it('getDirtySettingsPatch 只含相对基线变化的顶层字段', () => {
    const baseline = settings();
    const candidate = normalizeSettings({ ...baseline, customPrompt: '只改提示词', drawerWidth: 999 });
    expect(getDirtySettingsPatch(baseline, candidate)).toEqual({ customPrompt: '只改提示词', drawerWidth: 999 });
    expect(getDirtySettingsPatch(baseline, normalizeSettings(baseline))).toEqual({});
  });

  it('过期整快照候选改一个字段只提交脏补丁，不覆盖存储中最新的 activeProfileId/drawerWidth', async () => {
    const baseline = settings();
    const second = { ...baseline.profiles[0], id: 'profile-latest', name: '另一标签新建并激活' };
    const latest = normalizeSettings({ ...baseline, profiles: [...baseline.profiles, second], activeProfileId: 'profile-latest', drawerWidth: 515 });
    store[SETTINGS_STORAGE_KEY] = latest;

    // 标签页 B 仍持有旧整份 settings；只改 customPrompt。
    const staleCandidate = normalizeSettings({ ...baseline, customPrompt: '后台最新提示词X' });
    const patch = getDirtySettingsPatch(baseline, staleCandidate);
    expect(patch).toEqual({ customPrompt: '后台最新提示词X' });
    const merged = await patchSettings(patch);
    expect(merged.activeProfileId).toBe('profile-latest');
    expect(merged.profiles.some((p) => p.id === 'profile-latest')).toBe(true);
    expect(merged.drawerWidth).toBe(515);
    expect(merged.customPrompt).toBe('后台最新提示词X');
    expect(store[SETTINGS_STORAGE_KEY]).toEqual(merged);
  });

  it('patchSettings 持久化失败 reject 且不改变存储', async () => {
    const before = settings();
    store[SETTINGS_STORAGE_KEY] = before;
    failNextSet = true;
    await expect(patchSettings({ customPrompt: '失败不应写' })).rejects.toThrow(/QUOTA_BYTES/);
    expect(store[SETTINGS_STORAGE_KEY]).toEqual(before);
  });
});
