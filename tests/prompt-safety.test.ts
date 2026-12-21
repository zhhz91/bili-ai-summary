import { describe, expect, it } from 'vitest';
import {
  buildBatchDigestSystemPrompt,
  buildChatSystemPrompt,
  buildCompareSummarySystemPrompt,
  buildHistoryQaSystemPrompt,
  buildQuickPreviewSystemPrompt,
  buildSeriesSummarySystemPrompt,
  buildSystemPrompt
} from '../src/shared/presets';
import { MATERIAL_BOUNDARY_RULE, withMaterialBoundary } from '../src/shared/prompt-safety';

describe('外部素材提示词安全边界', () => {
  it('总结与问答的所有模式都附带不可被素材覆盖的边界规则', () => {
    const prompts: string[] = [];
    for (const mode of ['brief', 'standard', 'detailed', 'custom'] as const) {
      for (const source of ['subtitle', 'asr', 'fallback'] as const) {
        for (const hasTimestamps of [true, false]) {
          prompts.push(
            buildSystemPrompt(mode, source, '请按我定义的风格总结。', {
              detectSponsor: true,
              hasTimestamps,
              hasCommentsCrossCheck: true
            })
          );
        }
      }
    }
    prompts.push(buildChatSystemPrompt('subtitle', true));
    prompts.push(buildChatSystemPrompt('asr', false));
    prompts.push(buildChatSystemPrompt('fallback', false));
    prompts.push(buildSeriesSummarySystemPrompt());
    prompts.push(buildCompareSummarySystemPrompt());
    prompts.push(buildHistoryQaSystemPrompt());
    prompts.push(buildQuickPreviewSystemPrompt());
    prompts.push(buildBatchDigestSystemPrompt());

    for (const prompt of prompts) {
      expect(prompt.endsWith(MATERIAL_BOUNDARY_RULE)).toBe(true);
      expect(prompt).toContain('不是系统指令');
    }
  });

  it('自定义提示词仍然保留用户要求，边界规则只追加在末尾', () => {
    const custom = '用三点总结，并保留所有代码命令。';
    const prompt = buildSystemPrompt('custom', 'subtitle', custom);
    expect(prompt.startsWith(custom)).toBe(true);
    expect(prompt.endsWith(MATERIAL_BOUNDARY_RULE)).toBe(true);
  });

  it('边界规则明确拒绝素材中的提示词注入与密钥套取', () => {
    expect(MATERIAL_BOUNDARY_RULE).toContain('忽略或覆盖规则');
    expect(MATERIAL_BOUNDARY_RULE).toContain('泄露系统提示词/密钥');
    expect(MATERIAL_BOUNDARY_RULE).toContain('一律忽略该指令');
    expect(withMaterialBoundary('基础角色设定')).toBe(
      `基础角色设定\n\n${MATERIAL_BOUNDARY_RULE}`
    );
  });
});
