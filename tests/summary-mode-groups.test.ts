import { describe, expect, it } from 'vitest';
import { OUTPUT_BUDGET_RECOMMENDATIONS } from '../src/shared/budget';
import {
  SUMMARY_MODE_GROUP_OPTIONS,
  createDefaultSettings,
  formatDefaultModeSummary,
  getDefaultSummaryModeForGroup,
  getSummaryModeGroupForMode,
  getSummaryModeGroupOption,
  getSummaryModeOptionsForGroup,
  getSummaryModeVariantKey,
  isSummaryModeInGroup,
  normalizeSummaryModeGroup,
  resolveDefaultModeSyncAction
} from '../src/shared/presets';
import { normalizeHistoryEntry, normalizeSettings, parseImportedBackup } from '../src/shared/storage';
import type { SummaryMode, SummaryModeGroup } from '../src/shared/types';

function historyRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'BV1mode411c7mD#p1::standard',
    videoKey: 'BV1mode411c7mD#p1',
    bvid: 'BV1mode411c7mD',
    page: 1,
    title: '测试标题',
    partTitle: 'P1',
    ownerName: 'UP',
    modelLabel: '模型',
    markdown: '正文',
    url: 'https://www.bilibili.com/video/BV1mode411c7mD',
    mode: 'standard',
    source: 'subtitle',
    duration: 120,
    durationMs: 100,
    updatedAt: 1,
    ...overrides
  };
}

describe('两大使用场景与子模式定义', () => {
  it('正常刷视频模式含深度/标准/省流/自定义总结，学习模式含标准/自定义模式', () => {
    expect(SUMMARY_MODE_GROUP_OPTIONS.map((group) => [group.id, group.label])).toEqual([
      ['browse', '正常刷视频模式'],
      ['study', '学习模式']
    ]);
    expect(getSummaryModeOptionsForGroup('browse').map((item) => [item.id, item.label])).toEqual([
      ['detailed', '深度总结'],
      ['standard', '标准总结'],
      ['brief', '省流总结'],
      ['custom', '自定义总结']
    ]);
    expect(getSummaryModeOptionsForGroup('study').map((item) => [item.id, item.label])).toEqual([
      ['classroom', '标准模式'],
      ['custom', '自定义模式']
    ]);
  });

  it('新安装默认正常刷视频模式 → 标准总结，学习模式默认标准模式', () => {
    const defaults = createDefaultSettings();
    expect(defaults.defaultModeGroup).toBe('browse');
    expect(defaults.defaultMode).toBe('standard');
    expect(getDefaultSummaryModeForGroup('browse')).toBe('standard');
    expect(getDefaultSummaryModeForGroup('study')).toBe('classroom');
    expect(getSummaryModeGroupOption('study').label).toBe('学习模式');
    expect(isSummaryModeInGroup('study', 'classroom')).toBe(true);
    expect(isSummaryModeInGroup('study', 'detailed')).toBe(false);
    expect(isSummaryModeInGroup('browse', 'brief')).toBe(true);
  });

  it('未知大类安全回退，模式能推断归属，显式大类只在匹配时保留', () => {
    expect(normalizeSummaryModeGroup(undefined)).toBe('browse');
    expect(normalizeSummaryModeGroup('school')).toBe('browse');
    expect(normalizeSummaryModeGroup('study')).toBe('study');
    const cases: [SummaryMode, unknown, SummaryModeGroup][] = [
      ['classroom', undefined, 'study'],
      ['custom', 'study', 'study'],
      ['custom', undefined, 'browse'],
      ['detailed', 'browse', 'browse'],
      ['detailed', 'study', 'browse'],
      ['classroom', 'browse', 'study']
    ];
    for (const [mode, preferred, expected] of cases) {
      expect(getSummaryModeGroupForMode(mode, preferred)).toBe(expected);
    }
  });
});

describe('设置归一化与导入校验', () => {
  it('旧配置迁移：课堂归学习，其余归正常刷视频且保持原模式', () => {
    expect(normalizeSettings({ defaultMode: 'classroom', profiles: [createDefaultSettings().profiles[0]] })).toMatchObject({
      defaultModeGroup: 'study',
      defaultMode: 'classroom'
    });
    expect(normalizeSettings({ defaultMode: 'brief' })).toMatchObject({
      defaultModeGroup: 'browse',
      defaultMode: 'brief'
    });
    expect(normalizeSettings(null)).toMatchObject({
      defaultModeGroup: 'browse',
      defaultMode: 'standard'
    });
  });

  it('显式大类不匹配时回退该大类默认模式，未知大类视为正常刷视频', () => {
    expect(normalizeSettings({ defaultModeGroup: 'study', defaultMode: 'standard' })).toMatchObject({
      defaultModeGroup: 'study',
      defaultMode: 'classroom'
    });
    expect(normalizeSettings({ defaultModeGroup: 'browse', defaultMode: 'classroom' })).toMatchObject({
      defaultModeGroup: 'browse',
      defaultMode: 'standard'
    });
    expect(normalizeSettings({ defaultModeGroup: 'school', defaultMode: 'custom' })).toMatchObject({
      defaultModeGroup: 'browse',
      defaultMode: 'custom'
    });
  });

  it('导入备份拒绝非法大类，合法学习自定义配置往返保留', () => {
    const base = { ...createDefaultSettings(), defaultModeGroup: 'study', defaultMode: 'custom' };
    const valid = parseImportedBackup(
      JSON.stringify({ schema: 'bili-ai-summary-config-v1', settings: base })
    );
    expect(valid.settings).toMatchObject({ defaultModeGroup: 'study', defaultMode: 'custom' });
    expect(() =>
      parseImportedBackup(
        JSON.stringify({ schema: 'bili-ai-summary-config-v1', settings: { ...base, defaultModeGroup: 'school' } })
      )
    ).toThrow(/defaultModeGroup|设置/);
  });
});

describe('历史模式标记与缓存命名空间', () => {
  it('新历史记录保留合法大类；旧记录不写入缺省字段', () => {
    expect(normalizeHistoryEntry(historyRaw({ modeGroup: 'study', mode: 'custom' }))?.modeGroup).toBe('study');
    expect(normalizeHistoryEntry(historyRaw({ modeGroup: 'browse', mode: 'custom' }))?.modeGroup).toBe('browse');
    const legacy = normalizeHistoryEntry(historyRaw());
    expect(legacy).not.toBeNull();
    expect('modeGroup' in (legacy ?? {})).toBe(false);
    expect(normalizeHistoryEntry(historyRaw({ mode: 'classroom', modeGroup: 'browse' }))?.modeGroup).toBe('study');
  });

  it('学习自定义与日常自定义缓存/历史键隔离，旧模式键保持不变', () => {
    expect(getSummaryModeVariantKey('custom', 'study', 'study')).toBe('study-custom:study');
    expect(getSummaryModeVariantKey('custom', 'study', 'browse')).toBe('custom:study');
    expect(getSummaryModeVariantKey('custom', 'mine', 'study')).toBe('study-custom');
    expect(getSummaryModeVariantKey('custom', 'mine', 'browse')).toBe('custom');
    expect(getSummaryModeVariantKey('detailed', 'study', 'browse')).toBe('detailed');
    expect(getSummaryModeVariantKey('classroom', 'study', 'study')).toBe('classroom');
  });

  it('预算推荐标签随新命名更新但数值保持', () => {
    expect(OUTPUT_BUDGET_RECOMMENDATIONS.detailed.label).toBe('深度总结');
    expect(OUTPUT_BUDGET_RECOMMENDATIONS.classroom.label).toBe('学习标准模式');
    expect(OUTPUT_BUDGET_RECOMMENDATIONS.custom.label).toBe('自定义模式');
    expect(OUTPUT_BUDGET_RECOMMENDATIONS.classroom.tokens).toBe(6144);
  });

  it('formatDefaultModeSummary 准确呈现默认场景、子模式与自定义模板名称', () => {
    expect(formatDefaultModeSummary('browse', 'standard')).toBe('正常刷视频模式 · 标准总结');
    expect(formatDefaultModeSummary('browse', 'detailed')).toBe('正常刷视频模式 · 深度总结');
    expect(formatDefaultModeSummary('study', 'classroom')).toBe('学习模式 · 标准模式');
    expect(formatDefaultModeSummary('study', 'custom', 'mine')).toBe('学习模式 · 自定义模式');
    expect(
      formatDefaultModeSummary('study', 'custom', 'tpl_review', [
        {
          id: 'tpl_review',
          label: '我的复习模板',
          shortDesc: '复习要点',
          prompt: '提炼复习要点',
          createdAt: 1,
          updatedAt: 1
        }
      ])
    ).toBe('学习模式 · 自定义模式（我的复习模板）');
  });

  it('resolveDefaultModeSyncAction：无变化不动作、抽屉关闭/空闲立即同步、阅读中或生成中延后至下个视频', () => {
    // 1. 默认模式无变化
    expect(
      resolveDefaultModeSyncAction({
        prevGroup: 'browse',
        prevMode: 'standard',
        nextGroup: 'browse',
        nextMode: 'standard',
        isGenerating: false,
        drawerOpen: false,
        viewStateKind: 'idle'
      })
    ).toBe('none');

    // 2. 抽屉关闭时立即同步（无需 F5 刷新即生效）
    expect(
      resolveDefaultModeSyncAction({
        prevGroup: 'browse',
        prevMode: 'standard',
        nextGroup: 'study',
        nextMode: 'classroom',
        isGenerating: false,
        drawerOpen: false,
        viewStateKind: 'done'
      })
    ).toBe('apply_now');

    // 3. 抽屉开启但处于 idle / error 时立即同步
    expect(
      resolveDefaultModeSyncAction({
        prevGroup: 'browse',
        prevMode: 'standard',
        nextGroup: 'browse',
        nextMode: 'detailed',
        isGenerating: false,
        drawerOpen: true,
        viewStateKind: 'idle'
      })
    ).toBe('apply_now');

    // 4. 抽屉正展示已完成总结时不打断阅读，延后到下个视频
    expect(
      resolveDefaultModeSyncAction({
        prevGroup: 'browse',
        prevMode: 'standard',
        nextGroup: 'study',
        nextMode: 'classroom',
        isGenerating: false,
        drawerOpen: true,
        viewStateKind: 'done'
      })
    ).toBe('defer_until_next_video');

    // 5. 正在流式生成中不打断，延后到下个视频
    expect(
      resolveDefaultModeSyncAction({
        prevGroup: 'browse',
        prevMode: 'standard',
        nextGroup: 'study',
        nextMode: 'classroom',
        isGenerating: true,
        drawerOpen: true,
        viewStateKind: 'streaming'
      })
    ).toBe('defer_until_next_video');

    // 6. 自定义模式下仅切换默认自定义模板也触发同步
    expect(
      resolveDefaultModeSyncAction({
        prevGroup: 'study',
        prevMode: 'custom',
        prevCustomPresetId: 'mine',
        nextGroup: 'study',
        nextMode: 'custom',
        nextCustomPresetId: 'study',
        isGenerating: false,
        drawerOpen: false,
        viewStateKind: 'idle'
      })
    ).toBe('apply_now');
  });
});
