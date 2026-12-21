import type {
  ContinuationMode,
  CustomPromptPresetId,
  ExtensionSettings,
  SummaryMode
} from './types';

/**
 * “输出预算”是模型单次回答最多能写多少 token，不是视频字幕提交给模型的字符上限。
 * 这些推荐值只用于设置页提示和首次向导的初始值；真正请求时始终使用用户方案里的 maxTokens。
 */
export const OUTPUT_BUDGET_RECOMMENDATIONS: Record<
  SummaryMode,
  { label: string; tokens: number; reason: string }
> = {
  brief: { label: '省流总结', tokens: 1536, reason: '只写结论与要点，短预算即可' },
  standard: { label: '标准总结', tokens: 3072, reason: '常规结构化总结的均衡起点' },
  detailed: { label: '深度总结', tokens: 4096, reason: '逐节展开，需要为细节留出空间' },
  classroom: { label: '学习标准模式', tokens: 6144, reason: '概念、推导、例题与自测较长' },
  custom: { label: '自定义模式', tokens: 4096, reason: '按你的提示词长度调整' }
};

export const DEFAULT_CONTINUATION_LIMIT = 2;
export const MAX_CONTINUATION_LIMIT = 4;

export function getRecommendedOutputTokens(
  mode: SummaryMode,
  customPromptPresetId?: CustomPromptPresetId | string
): number {
  if (mode === 'custom' && (customPromptPresetId === 'study' || customPromptPresetId === 'action')) {
    return 6144;
  }
  return OUTPUT_BUDGET_RECOMMENDATIONS[mode]?.tokens ?? 4096;
}

export function getOutputBudgetTier(maxTokens: number): {
  id: 'tight' | 'standard' | 'ample' | 'deep';
  label: string;
  description: string;
} {
  if (maxTokens < 2048) {
    return { id: 'tight', label: '偏紧', description: '只适合短答，长总结容易到上限' };
  }
  if (maxTokens < 4096) {
    return { id: 'standard', label: '标准', description: '适合标准总结；学习/深度内容建议提高' };
  }
  if (maxTokens < 6144) {
    return { id: 'ample', label: '充裕', description: '适合大多数深度总结' };
  }
  return { id: 'deep', label: '深度', description: '适合长课堂、长推导与教程' };
}

export function getBudgetGuidance(
  settings: Pick<
    ExtensionSettings,
    'defaultMode' | 'customPromptPresetId' | 'continuationMode' | 'maxContinuations'
  >,
  maxTokens: number
): { recommended: number; belowRecommended: boolean; text: string } {
  const recommended = getRecommendedOutputTokens(settings.defaultMode, settings.customPromptPresetId);
  const below = maxTokens < recommended;
  const modeLabel =
    settings.defaultMode === 'custom'
      ? '自定义模式'
      : OUTPUT_BUDGET_RECOMMENDATIONS[settings.defaultMode].label;
  const continuationText =
    settings.continuationMode === 'auto'
      ? `开启自动续写（最多 ${settings.maxContinuations} 次）后，单段到上限会接着写；预算越紧，分段越多。`
      : '自动续写关闭时，到上限只保留截断提示；可调高预算后重试。';
  return {
    recommended,
    belowRecommended: below,
    text: below
      ? `当前 ${maxTokens} tokens 低于「${modeLabel}」推荐值 ${recommended}。${continuationText}`
      : `当前 ${maxTokens} tokens 不低于「${modeLabel}」推荐值 ${recommended}。${continuationText}`
  };
}

export function getRecommendedContinuationLimit(mode: SummaryMode): number {
  return mode === 'classroom' || mode === 'detailed' ? 2 : 1;
}

export function normalizeContinuationMode(value: unknown): ContinuationMode {
  return value === 'auto' ? 'auto' : 'off';
}

export const AUTO_CONTINUATION_MODE: ContinuationMode = 'auto';
