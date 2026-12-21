import { describe, expect, it } from 'vitest';
import {
  getDisableThinkingStrategy,
  isOpenAiReasoningModel,
  parseSseDataLine,
  resolveChatCompletionsUrl,
  shouldDisableThinkingByDefault
} from '../src/background/llm';

describe('OpenAI 兼容接口地址规范化与 SSE 解析', () => {
  it('智能补全各类常见 Base URL 格式', () => {
    expect(resolveChatCompletionsUrl('https://api.deepseek.com/v1')).toBe(
      'https://api.deepseek.com/v1/chat/completions'
    );
    expect(resolveChatCompletionsUrl('https://api.deepseek.com/v1/')).toBe(
      'https://api.deepseek.com/v1/chat/completions'
    );
    expect(resolveChatCompletionsUrl('https://api.deepseek.com')).toBe(
      'https://api.deepseek.com/v1/chat/completions'
    );
    expect(resolveChatCompletionsUrl('https://open.bigmodel.cn/api/paas/v4')).toBe(
      'https://open.bigmodel.cn/api/paas/v4/chat/completions'
    );
    expect(resolveChatCompletionsUrl('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
    );
    expect(resolveChatCompletionsUrl('https://my-proxy.dev/v1/chat/completions')).toBe(
      'https://my-proxy.dev/v1/chat/completions'
    );
  });

  it('正确解析 SSE 增量内容、Token 统计、错误与结束标记', () => {
    const chunk = parseSseDataLine(
      JSON.stringify({ choices: [{ delta: { content: '你好，世界' } }] })
    );
    expect(chunk.delta).toBe('你好，世界');

    const usageEvt = parseSseDataLine(
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 }
      })
    );
    expect(usageEvt.usage).toEqual({
      promptTokens: 120,
      completionTokens: 80,
      totalTokens: 200
    });

    expect(parseSseDataLine('[DONE]').done).toBe(true);
    expect(parseSseDataLine(JSON.stringify({ error: { message: 'rate limit' } })).error).toBe(
      'rate limit'
    );
  });

  it('正确识别推理模型名称与 reasoning_content 思考帧', () => {
    expect(isOpenAiReasoningModel('o1-mini')).toBe(true);
    expect(isOpenAiReasoningModel('o3')).toBe(true);
    expect(isOpenAiReasoningModel('o4-mini')).toBe(true);
    expect(isOpenAiReasoningModel('gpt-5-mini')).toBe(true);
    expect(isOpenAiReasoningModel('deepseek-chat')).toBe(false);
    expect(isOpenAiReasoningModel('gpt-4o-mini')).toBe(false);

    const thinkingEvt = parseSseDataLine(
      JSON.stringify({ choices: [{ delta: { reasoning_content: '正在推理视频结构…' } }] })
    );
    expect(thinkingEvt.thinking).toBe(true);
    expect(thinkingEvt.delta).toBeUndefined();
  });

  it('默认对混合思考模型关闭思考链以提速：硅基/百炼/魔搭 Qwen3 用 enable_thinking，DeepSeek 新模型用 thinking:disabled', () => {
    expect(getDisableThinkingStrategy('https://api.siliconflow.cn/v1', 'Qwen/Qwen3-8B')).toBe('enable_thinking');
    expect(shouldDisableThinkingByDefault('https://api.siliconflow.cn/v1', 'Qwen/Qwen3-8B')).toBe(true);
    expect(shouldDisableThinkingByDefault('https://api-inference.modelscope.cn/v1', 'Qwen/Qwen3-32B')).toBe(true);
    expect(shouldDisableThinkingByDefault('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-8b')).toBe(true);
    expect(shouldDisableThinkingByDefault('https://api.siliconflow.cn/v1', 'Qwen/Qwen2.5-7B-Instruct')).toBe(false);
    expect(shouldDisableThinkingByDefault('https://api.siliconflow.cn/v1', 'Qwen/Qwen3-32B-Thinking')).toBe(false);

    expect(getDisableThinkingStrategy('https://api.deepseek.com/v1', 'deepseek-flash')).toBe('deepseek_thinking');
    expect(getDisableThinkingStrategy('https://api.deepseek.com/v1', 'deepseek-v4-pro')).toBe('deepseek_thinking');
    expect(shouldDisableThinkingByDefault('https://api.deepseek.com/v1', 'deepseek-flash')).toBe(true);
    expect(shouldDisableThinkingByDefault('https://api.deepseek.com/v1', 'deepseek-chat')).toBe(false);
    expect(shouldDisableThinkingByDefault('https://api.deepseek.com/v1', 'deepseek-reasoner')).toBe(false);
    expect(shouldDisableThinkingByDefault('https://api.openai.com/v1', 'gpt-4o-mini')).toBe(false);
  });
});
