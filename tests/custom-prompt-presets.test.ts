import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CUSTOM_PROMPT_PRESETS,
  DEFAULT_CUSTOM_PROMPT,
  buildSystemPrompt,
  createDefaultSettings,
  getCustomPromptPresetById,
  normalizeCustomPromptPresetId,
  resolveCustomPrompt
} from '../src/shared/presets';
import {
  HISTORY_STORAGE_KEY,
  findHistoryByVideoAndMode,
  normalizeHistoryEntry,
  normalizeSettings
} from '../src/shared/storage';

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

describe('自定义模式的模板选项', () => {
  it('提供 4 个可用选项，内置模板各有独立提示词', () => {
    expect(CUSTOM_PROMPT_PRESETS.map((p) => p.id)).toEqual(['mine', 'study', 'action', 'opinion']);
    for (const preset of CUSTOM_PROMPT_PRESETS) {
      expect(preset.label.trim().length).toBeGreaterThan(1);
      expect(preset.shortDesc.trim().length).toBeGreaterThan(8);
      if (preset.id === 'mine') expect(preset.prompt).toBeNull();
      else expect((preset.prompt ?? '').length).toBeGreaterThan(80);
    }
    expect(new Set(CUSTOM_PROMPT_PRESETS.map((p) => p.prompt).filter(Boolean)).size).toBe(3);
  });

  it('非法或旧版缺失的模板 id 回退为我的提示词', () => {
    expect(normalizeCustomPromptPresetId('study')).toBe('study');
    expect(normalizeCustomPromptPresetId(undefined)).toBe('mine');
    expect(normalizeCustomPromptPresetId('not-a-template')).toBe('mine');
    expect(getCustomPromptPresetById(123).id).toBe('mine');
  });

  it('mine 使用设置页内容，内置模板忽略用户自定义文本', () => {
    expect(resolveCustomPrompt('mine', 'MY_CUSTOM_PROMPT')).toBe('MY_CUSTOM_PROMPT');
    expect(resolveCustomPrompt('study', 'MY_CUSTOM_PROMPT')).not.toBe('MY_CUSTOM_PROMPT');
    expect(resolveCustomPrompt('study', 'MY_CUSTOM_PROMPT')).toContain('学习提纲');
    expect(resolveCustomPrompt('action', 'x')).toContain('行动清单');
    expect(resolveCustomPrompt('opinion', 'x')).toContain('观点');
  });

  it('buildSystemPrompt 按模板选择提示词，并照常附加时间戳和素材边界约束', () => {
    const study = buildSystemPrompt('custom', 'subtitle', 'MY_CUSTOM_PROMPT', { hasTimestamps: true }, 'study');
    expect(study).toContain('擅长备课');
    expect(study).not.toContain('MY_CUSTOM_PROMPT');
    expect(study).toContain('【重要格式要求】');
    expect(study).toContain('[MM:SS]');

    const mine = buildSystemPrompt('custom', 'subtitle', 'MY_CUSTOM_PROMPT', { hasTimestamps: true }, 'mine');
    expect(mine).toContain('MY_CUSTOM_PROMPT');
    expect(mine).not.toContain('擅长备课');

    const legacy = buildSystemPrompt('custom', 'subtitle', 'MY_CUSTOM_PROMPT');
    expect(legacy).toContain('MY_CUSTOM_PROMPT');
  });

  it('设置归一化保留合法模板，旧版/非法值回退 mine；默认设置自带字段', () => {
    const base = createDefaultSettings();
    expect(base.customPromptPresetId).toBe('mine');
    expect(base.customPrompt).toBe(DEFAULT_CUSTOM_PROMPT);

    const { customPromptPresetId: _ignored, ...legacy } = base;
    expect(normalizeSettings(legacy).customPromptPresetId).toBe('mine');
    expect(normalizeSettings({ ...base, customPromptPresetId: 'action' }).customPromptPresetId).toBe('action');
    expect(normalizeSettings({ ...base, customPromptPresetId: 'evil' }).customPromptPresetId).toBe('mine');
  });

  it('历史记录为 custom 保留模板归属；旧 custom 历史迁移为 mine；其他模式不携带', () => {
    const settings = createDefaultSettings();
    const raw = {
      key: 'BV1test#p1::custom:study',
      videoKey: 'BV1test#p1',
      bvid: 'BV1test',
      page: 1,
      title: 't',
      partTitle: 'p',
      ownerName: 'up',
      duration: 60,
      url: 'https://www.bilibili.com/video/BV1test',
      mode: 'custom',
      modelLabel: 'm',
      source: 'subtitle',
      markdown: '# ok',
      durationMs: 100,
      updatedAt: 1
    };
    expect(normalizeHistoryEntry({ ...raw, customPromptPresetId: 'study' })?.customPromptPresetId).toBe('study');
    expect(normalizeHistoryEntry(raw)?.customPromptPresetId).toBe('mine');
    expect(normalizeHistoryEntry({ ...raw, customPromptPresetId: 'bogus' })?.customPromptPresetId).toBe('mine');
    const standard = normalizeHistoryEntry({ ...raw, mode: 'standard', customPromptPresetId: 'study' });
    expect(standard?.customPromptPresetId).toBeUndefined();
    expect(settings.customPromptPresetId).toBe('mine');
  });

  it('按视频+模式找回历史时，自定义模式按模板归属精确匹配', async () => {
    const entry = (preset: string | undefined, keySuffix: string, markdown: string) => ({
      key: `BV1same#p1::${keySuffix}`,
      videoKey: 'BV1same#p1',
      bvid: 'BV1same',
      page: 1,
      title: '同一个视频',
      partTitle: 'p',
      ownerName: 'up',
      duration: 60,
      url: 'https://www.bilibili.com/video/BV1same',
      mode: 'custom',
      modelLabel: 'm',
      source: 'subtitle',
      markdown,
      durationMs: 100,
      updatedAt: 1,
      ...(preset === undefined ? {} : { customPromptPresetId: preset })
    });
    store[HISTORY_STORAGE_KEY] = [
      normalizeHistoryEntry(entry('action', 'custom:action', '行动版')),
      normalizeHistoryEntry(entry('study', 'custom:study', '学习版')),
      normalizeHistoryEntry(entry(undefined, 'custom', '旧版自定义摘要')),
      normalizeHistoryEntry({ ...entry('study', 'standard', '标准版'), mode: 'standard', customPromptPresetId: undefined })
    ].filter(Boolean);

    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom', 'study'))?.markdown).toBe('学习版');
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom', 'action'))?.markdown).toBe('行动版');
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom'))?.markdown).toBe('旧版自定义摘要');
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom', 'opinion'))).toBeNull();
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'standard'))?.markdown).toBe('标准版');
  });
});
