import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CUSTOM_PROMPT,
  buildSystemPrompt,
  createDefaultSettings,
  formatDefaultModeSummary,
  getSummaryModeVariantKey,
  normalizeCustomPromptPresetId,
  normalizeCustomTemplates,
  parseGeneratedCustomTemplateResponse,
  resolveCustomPromptFromTemplates
} from '../src/shared/presets';
import {
  HISTORY_STORAGE_KEY,
  findHistoryByVideoAndMode,
  normalizeHistoryEntry,
  normalizeSettings
} from '../src/shared/storage';
import type { CustomPromptTemplate } from '../src/shared/types';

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

const SAMPLE_TEMPLATES: CustomPromptTemplate[] = [
  {
    id: 'tpl_eli5',
    label: '通俗拆解',
    shortDesc: '用生活比喻讲清技术原理，附避坑清单',
    prompt: '请用通俗比喻拆解视频核心原理，并单独列出 3 条避坑点。',
    createdAt: 1,
    updatedAt: 1
  },
  {
    id: 'tpl_table',
    label: '对比表格',
    shortDesc: '提炼关键方案差异并整理 Markdown 表格',
    prompt: '请把视频中的不同方案整理成对比表格，标明优缺点与适用人群。',
    createdAt: 2,
    updatedAt: 2
  }
];

describe('用户自定义总结模板模型', () => {
  it('默认设置不再强加内置模板，初始列表为空', () => {
    const base = createDefaultSettings();
    expect(base.customTemplates).toEqual([]);
    expect(base.customPromptPresetId).toBe('');
    expect(base.customPrompt).toBe('');
  });

  it('sanitize / normalize 过滤非法模板 ID、去重并限制必填字段', () => {
    expect(normalizeCustomPromptPresetId('tpl_abc-123')).toBe('tpl_abc-123');
    expect(normalizeCustomPromptPresetId('bad id with spaces!')).toBe('');
    expect(normalizeCustomPromptPresetId(undefined)).toBe('');

    const cleaned = normalizeCustomTemplates([
      SAMPLE_TEMPLATES[0],
      { ...SAMPLE_TEMPLATES[0], label: '重复 ID 应丢弃' },
      { id: 'bad id', label: '非法 ID', shortDesc: 'x', prompt: 'p' },
      { id: 'tpl_empty', label: '缺正文', shortDesc: 'x', prompt: '   ' },
      { id: 'tpl_ok', label: '  简洁版  ', shortDesc: '', prompt: '  只写重点  ' }
    ]);
    expect(cleaned.map((t) => t.id)).toEqual(['tpl_eli5', 'tpl_ok']);
    expect(cleaned[1].label).toBe('简洁版');
    expect(cleaned[1].shortDesc).toBe('用户自定义总结模板');
    expect(cleaned[1].prompt).toBe('只写重点');
  });

  it('旧版设置迁移：未改过的旧默认值不强加，手写过的 customPrompt 自动迁为首个模板', () => {
    const base = createDefaultSettings();
    const unmodified = normalizeSettings({
      ...base,
      customTemplates: undefined,
      customPrompt: DEFAULT_CUSTOM_PROMPT
    });
    expect(unmodified.customTemplates).toEqual([]);
    expect(unmodified.customPromptPresetId).toBe('');

    const migrated = normalizeSettings({
      ...base,
      customTemplates: undefined,
      customPrompt: '请重点提炼 UP 主提到的所有书单和作者。'
    });
    expect(migrated.customTemplates).toHaveLength(1);
    expect(migrated.customTemplates[0].id).toBe('legacy-mine');
    expect(migrated.customTemplates[0].prompt).toBe('请重点提炼 UP 主提到的所有书单和作者。');
    expect(migrated.customPromptPresetId).toBe('legacy-mine');
  });

  it('buildSystemPrompt 按选中用户模板拼装提示词并附加时间戳与安全边界', () => {
    const prompt = buildSystemPrompt(
      'custom',
      'subtitle',
      '',
      { hasTimestamps: true },
      'tpl_table',
      SAMPLE_TEMPLATES
    );
    expect(prompt).toContain('对比表格');
    expect(prompt).toContain('【重要格式要求】');
    expect(prompt).toContain('[MM:SS]');
    expect(resolveCustomPromptFromTemplates([], 'missing', '')).toBe('');
    expect(resolveCustomPromptFromTemplates(SAMPLE_TEMPLATES, 'missing', '')).toBe(
      SAMPLE_TEMPLATES[0].prompt
    );
  });

  it('formatDefaultModeSummary 与缓存命名空间正确展示并隔离用户模板', () => {
    expect(
      formatDefaultModeSummary('browse', 'custom', 'tpl_eli5', SAMPLE_TEMPLATES)
    ).toBe('正常刷视频模式 · 自定义总结（通俗拆解）');
    expect(
      formatDefaultModeSummary('study', 'custom', 'tpl_table', SAMPLE_TEMPLATES)
    ).toBe('学习模式 · 自定义模式（对比表格）');
    expect(getSummaryModeVariantKey('custom', 'tpl_eli5', 'browse')).toBe('custom:tpl_eli5');
    expect(getSummaryModeVariantKey('custom', 'tpl_eli5', 'study')).toBe('study-custom:tpl_eli5');
  });

  it('解析 AI 生成的模板 JSON（支持代码块包裹并拒绝残缺输出）', () => {
    const plain = parseGeneratedCustomTemplateResponse(
      JSON.stringify({
        label: '避坑清单',
        shortDesc: '聚焦教程踩坑点与排查命令',
        prompt: '## 避坑清单\n列出视频中提到的所有错误与修复方法。'
      })
    );
    expect(plain?.label).toBe('避坑清单');

    const fenced = parseGeneratedCustomTemplateResponse(
      '好的，这是为你生成的模板：\n```json\n{"label":"读书笔记","shortDesc":"提炼观点与金句","prompt":"## 核心观点\\n列出核心论点。"}\n```'
    );
    expect(fenced?.label).toBe('读书笔记');
    expect(fenced?.prompt).toContain('核心观点');

    expect(parseGeneratedCustomTemplateResponse('这不是 JSON')).toBeNull();
    expect(parseGeneratedCustomTemplateResponse('{"label":"只有标题"}')).toBeNull();
  });

  it('历史记录为 custom 保留模板归属，并按视频+模式+模板精确匹配', async () => {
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
      normalizeHistoryEntry(entry('tpl_eli5', 'custom:tpl_eli5', '通俗版')),
      normalizeHistoryEntry(entry('tpl_table', 'custom:tpl_table', '表格版')),
      normalizeHistoryEntry(entry(undefined, 'custom', '旧版自定义摘要')),
      normalizeHistoryEntry({ ...entry('tpl_eli5', 'standard', '标准版'), mode: 'standard', customPromptPresetId: undefined })
    ].filter(Boolean);

    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom', 'tpl_eli5'))?.markdown).toBe('通俗版');
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom', 'tpl_table'))?.markdown).toBe('表格版');
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom'))?.markdown).toBe('旧版自定义摘要');
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'custom', 'tpl_missing'))).toBeNull();
    expect((await findHistoryByVideoAndMode('BV1same#p1', 'standard'))?.markdown).toBe('标准版');
  });
});
