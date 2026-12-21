import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CUSTOM_PROMPT, createDefaultSettings } from '../src/shared/presets';
import {
  BOOKMARKS_STORAGE_KEY,
  HISTORY_STORAGE_KEY,
  loadBookmarks,
  loadHistory,
  normalizeHistoryEntry,
  normalizeHighlightItem,
  normalizeSettings,
  parseImportedBackup,
  serializeSettingsForExport
} from '../src/shared/storage';
import { retrieveRelevantHistoryAndBookmarks } from '../src/shared/history-rag';
import type { ExtensionSettings, SavedHighlightItem, SummaryHistoryEntry } from '../src/shared/types';

let store: Record<string, unknown> = {};
beforeAll(() => {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        get: async (key: string) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
        set: async (payload: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(payload)) store[key] = structuredClone(value);
        }
      }
    }
  };
});
beforeEach(() => {
  store = {};
});

function settings(): ExtensionSettings {
  const base = createDefaultSettings();
  base.activeProfileId = base.profiles[0].id;
  base.customPrompt = DEFAULT_CUSTOM_PROMPT;
  return normalizeSettings(base);
}

function history(overrides: Record<string, unknown> = {}): SummaryHistoryEntry {
  return {
    key: 'BV1good#p1::standard',
    videoKey: 'BV1good#p1',
    bvid: 'BV1good',
    page: 1,
    title: '合法历史标题',
    partTitle: '',
    ownerName: 'UP 主',
    duration: 300,
    url: 'https://www.bilibili.com/video/BV1good/',
    mode: 'standard',
    modelLabel: '测试模型',
    source: 'subtitle',
    markdown: '这是正常的笔记正文。',
    durationMs: 900,
    updatedAt: 1000,
    ...overrides
  } as SummaryHistoryEntry;
}

function bookmark(overrides: Record<string, unknown> = {}): SavedHighlightItem {
  return {
    id: 'bm-good',
    videoKey: 'BV1good#p1',
    bvid: 'BV1good',
    page: 1,
    title: '合法收藏标题',
    ownerName: 'UP 主',
    url: 'https://www.bilibili.com/video/BV1good/',
    seconds: 12,
    timeLabel: '00:12',
    text: '收藏要点',
    note: '个人批注',
    createdAt: 1000,
    ...overrides
  } as SavedHighlightItem;
}

function exportWith(extra: { history?: unknown[]; bookmarks?: unknown[] } = {}, s = settings()): string {
  return serializeSettingsForExport(s, true, extra as never);
}

describe('导入备份严格版本化 schema 与危险字段拒绝', () => {
  it('v1 合法备份（含旧版可缺省 whisperMirror）可完整恢复且保留中文与密钥', () => {
    const s = settings();
    s.profiles[0].apiKey = 'sk-keep-me';
    s.activeProfileId = s.profiles[0].id;
    const legacyAsr = { ...s.asr };
    delete (legacyAsr as Partial<typeof legacyAsr>).whisperMirror;
    const raw = JSON.stringify({
      schema: 'bili-ai-summary-config-v1',
      settings: { ...s, asr: legacyAsr },
      history: [history({ title: '中文标题 <b>按文本处理</b>' })],
      bookmarks: [bookmark()]
    });
    const parsed = parseImportedBackup(raw);
    expect(parsed.settings.profiles[0].apiKey).toBe('sk-keep-me');
    expect(parsed.settings.asr.whisperMirror).toBe('mirror');
    expect(parsed.history).toHaveLength(1);
    expect(parsed.history[0].title).toContain('<b>');
    expect(parsed.bookmarks).toHaveLength(1);
    expect(parsed.report).toMatchObject({ historyAccepted: 1, historyRejected: 0, bookmarksAccepted: 1, bookmarksRejected: 0 });
    expect(() => retrieveRelevantHistoryAndBookmarks('中文标题', parsed.history, parsed.bookmarks)).not.toThrow();
  });

  it('历史 mode/source/用量/必填字段非法时逐条跳过并准确报告', () => {
    const raw = JSON.stringify({
      schema: 'bili-ai-summary-config-v1',
      settings: settings(),
      history: [
        history(),
        history({ key: 'x1', mode: 'admin" onclick="alert(1)' }),
        history({ key: 'x2', mode: 'STANDARD' }),
        history({ key: 'x3', source: 'comments' }),
        history({ key: 'x4', usage: { promptTokens: '1' } }),
        history({ key: 'x5', usage: { totalTokens: -1 } }),
        history({ key: 'x6', title: 42 }),
        history({ key: 'x7', page: 0 }),
        history({ key: 'x8', updatedAt: Number.NaN }),
        history({ key: 'x9', duration: null }),
        history({ key: 'x10', epId: -1 }),
        history({ key: 'x11', epId: 1.5 }),
        history({ key: 'x12', usage: null })
      ]
    });
    const parsed = parseImportedBackup(raw);
    expect(parsed.history.map((h) => h.key)).toEqual(['BV1good#p1::standard']);
    expect(parsed.report.historyTotal).toBe(13);
    expect(parsed.report.historyAccepted).toBe(1);
    expect(parsed.report.historyRejected).toBe(12);
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//evil.example/x',
    '/relative/path',
    'not a url'
  ])('历史/收藏与 jumpUrl 都拒绝危险或非绝对 http(s) 地址：%s', (badUrl) => {
    const parsed = parseImportedBackup(
      JSON.stringify({
        schema: 'bili-ai-summary-config-v1',
        settings: settings(),
        history: [history({ url: badUrl })],
        bookmarks: [
          bookmark({ url: badUrl }),
          bookmark({ id: 'bad-jump', url: 'https://www.bilibili.com/video/BV1good/', jumpUrl: badUrl })
        ]
      })
    );
    expect(parsed.history).toEqual([]);
    expect(parsed.bookmarks).toEqual([]);
    expect(parsed.report.historyRejected).toBe(1);
    expect(parsed.report.bookmarksRejected).toBe(2);
    expect(normalizeHistoryEntry(history({ url: badUrl }))).toBeNull();
    expect(normalizeHighlightItem(bookmark({ jumpUrl: badUrl }))).toBeNull();
    // 可选 jumpUrl 合法 http(s) 时仍兼容；返回对象不回显未知/未校验字段。
    const ok = normalizeHighlightItem(bookmark({ jumpUrl: 'https://www.bilibili.com/video/BV1good/?t=12', unknown: '<img>' }));
    expect(ok?.url).toContain('https://www.bilibili.com/');
    expect(ok && 'unknown' in ok).toBe(false);
    expect(ok && 'jumpUrl' in ok).toBe(false);
  });

  it('收藏必填字段/类型错误逐条跳过并准确报告', () => {
    const raw = JSON.stringify({
      schema: 'bili-ai-summary-config-v1',
      settings: settings(),
      bookmarks: [
        bookmark(),
        bookmark({ id: 'b1', note: 123 }),
        bookmark({ id: 'b2', text: null }),
        bookmark({ id: 'b3', createdAt: '2020' }),
        bookmark({ id: 'b4', seconds: Number.POSITIVE_INFINITY }),
        bookmark({ id: 'b5', timeLabel: {} }),
        bookmark({ id: 'b6', page: 2.5 }),
        bookmark({ id: '', text: '空 id' }),
        bookmark({ id: 'b8', jumpUrl: 'data:text/html,boom' }),
        null
      ]
    });
    const parsed = parseImportedBackup(raw);
    expect(parsed.bookmarks.map((b) => b.id)).toEqual(['bm-good']);
    expect(parsed.report.bookmarksAccepted).toBe(1);
    expect(parsed.report.bookmarksRejected).toBe(9);
  });

  it.each([
    ['缺失 settings', { schema: 'bili-ai-summary-config-v1' }],
    ['settings 为数组', { schema: 'bili-ai-summary-config-v1', settings: [] }],
    ['profiles 为空', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), profiles: [] } }],
    ['profile apiKey 非字符串', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), profiles: [{ ...settings().profiles[0], apiKey: 7 }] } }],
    ['未知 providerId', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), profiles: [{ ...settings().profiles[0], providerId: 'evil' }] } }],
    ['defaultMode 非枚举', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), defaultMode: 'think-hard' } }],
    ['theme 非枚举', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), theme: 'neon' } }],
    ['布尔字段缺失', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), enableCommentCrossCheck: 'yes' } }],
    ['asr preset 非枚举', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), asr: { ...settings().asr, presetId: 'evil' } } }],
    ['asr 字段类型错误', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), asr: { ...settings().asr, enabled: 'true' } } }],
    ['asr mirror 非法', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), asr: { ...settings().asr, whisperMirror: 'evil' } } }],
    ['activeProfileId 缺失', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), activeProfileId: '' } }],
    ['temperature 非数字', { schema: 'bili-ai-summary-config-v1', settings: { ...settings(), profiles: [{ ...settings().profiles[0], temperature: '0.3' }] } }],
    ['history 非数组', { schema: 'bili-ai-summary-config-v1', settings: settings(), history: {} }],
    ['bookmarks 非数组', { schema: 'bili-ai-summary-config-v1', settings: settings(), bookmarks: 'x' }]
  ])('v1 设置结构校验拒绝：%s', (_name, payload) => {
    expect(() => parseImportedBackup(JSON.stringify(payload))).toThrow(/设置|history|bookmarks|备份/);
  });

  it('版本/JSON/结构错误整份拒绝；合法旧版 profiles-only 备份兼容', () => {
    expect(() => parseImportedBackup('{bad')).toThrow(/JSON/);
    expect(() => parseImportedBackup('null')).toThrow(/格式/);
    expect(() => parseImportedBackup('[]')).toThrow(/无法识别/);
    expect(() => parseImportedBackup(JSON.stringify({ schema: 'v2', settings: settings() }))).toThrow(/不支持/);
    const s = settings();
    const legacy = parseImportedBackup(JSON.stringify({ ...s, schema: undefined }));
    expect(legacy.report.schema).toBe('legacy-settings');
    expect(legacy.history).toEqual([]);
    expect(legacy.settings.profiles[0].baseUrl).toBe(s.profiles[0].baseUrl);
  });

  it('loadHistory/loadBookmarks 对已污染存储做入口防御，非法项丢弃且不抛 TypeError', async () => {
    store[HISTORY_STORAGE_KEY] = [history(), { ...history(), key: 'bad', mode: '<img onerror=alert(1)>' }, null];
    store[BOOKMARKS_STORAGE_KEY] = [bookmark(), { ...bookmark(), id: 'bad', url: 'javascript:alert(1)' }, 9];
    const h = await loadHistory();
    const b = await loadBookmarks();
    expect(h.map((item) => item.key)).toEqual(['BV1good#p1::standard']);
    expect(b.map((item) => item.id)).toEqual(['bm-good']);
    const res = retrieveRelevantHistoryAndBookmarks('合法历史', h, b);
    expect(res.contextPrompt).toContain('合法历史标题');
    expect(res.contextPrompt).not.toContain('onerror');
    expect(res.contextPrompt).not.toContain('javascript:');
  });

  it('导出再导入往返不丢合法数据', () => {
    const raw = exportWith({ history: [history()], bookmarks: [bookmark()] });
    const parsed = parseImportedBackup(raw);
    expect(parsed.report).toMatchObject({ historyTotal: 1, historyAccepted: 1, bookmarksTotal: 1, bookmarksAccepted: 1 });
    expect(parsed.history[0].key).toBe('BV1good#p1::standard');
    expect(parsed.bookmarks[0].note).toBe('个人批注');
  });
});
