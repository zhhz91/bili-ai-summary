import { describe, expect, it, vi } from 'vitest';
import { streamWithContinuation } from '../src/background/continuation';
import type { StreamMessagesOptions, StreamSummaryResult } from '../src/background/llm';
import {
  CONTINUATION_USER_PROMPT,
  addTokenUsage,
  buildContinuationNotice,
  isContinuationCompletionMarker,
  mergeContinuationText,
  shouldContinueGeneration
} from '../src/shared/continuation';
import type { ModelProfile, TokenUsage } from '../src/shared/types';

interface FakeSegment {
  chunk: string;
  finishReason?: string;
  truncated?: boolean;
  incomplete?: boolean;
  durationMs?: number;
  usage?: TokenUsage;
  fail?: Error;
  abort?: () => void;
}

function makeProfile(): ModelProfile {
  return {
    id: 'p1',
    name: 'test',
    providerId: 'custom',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'test-key',
    model: 'deepseek-chat',
    temperature: 0.3,
    maxTokens: 2048
  };
}

function segmentStream(segments: FakeSegment[]) {
  const calls: StreamMessagesOptions[] = [];
  const streamFn = vi.fn(async (options: StreamMessagesOptions): Promise<StreamSummaryResult> => {
    const segment = segments[calls.length];
    calls.push(options);
    if (!segment) throw new Error('unexpected extra stream call');
    if (segment.chunk) options.onDelta(segment.chunk);
    if (segment.abort) segment.abort();
    if (segment.fail) throw segment.fail;
    return {
      usage: segment.usage,
      durationMs: segment.durationMs ?? 1,
      ...(segment.finishReason ? { finishReason: segment.finishReason } : {}),
      truncated: segment.truncated ?? false,
      incomplete: segment.incomplete ?? false
    };
  });
  return { calls, streamFn };
}

const baseMessages = [
  { role: 'system' as const, content: 'system prompt' },
  { role: 'user' as const, content: 'user prompt' }
];

describe('continuation shared helpers', () => {
  it('recognizes only explicit completion markers', () => {
    for (const marker of ['〈完〉', '〈完〉。', '<完>', '[完]', '(完)', '（完）.']) {
      expect(isContinuationCompletionMarker(marker)).toBe(true);
    }
    for (const normal of ['完', '完成', '这是正文〈完〉', '']) {
      expect(isContinuationCompletionMarker(normal)).toBe(false);
    }
  });

  it('merges continuations while stripping prefaces, markers and the longest overlap', () => {
    expect(mergeContinuationText('前文内容ABCDEFGH', '好的，我继续为你输出如下：ABCDEFGH新内容')).toBe(
      '前文内容ABCDEFGH新内容'
    );
    expect(mergeContinuationText('前文', '以下是续写：后文')).toBe('前文后文');
    expect(mergeContinuationText('已有内容', '〈完〉')).toBe('已有内容');
    expect(mergeContinuationText('已有内容', '')).toBe('已有内容');
    expect(mergeContinuationText('前文', '后文〈完〉')).toBe('前文后文');
    // 重叠少于 6 字符时不做猜测性裁剪，避免误删正常续句。
    expect(mergeContinuationText('abcde', 'efgh')).toBe('abcdeefgh');
  });

  it('adds token usage only from the fields actually reported', () => {
    expect(addTokenUsage(undefined, { totalTokens: 3 })).toEqual({ totalTokens: 3 });
    expect(addTokenUsage({ promptTokens: 2 }, undefined)).toEqual({ promptTokens: 2 });
    expect(
      addTokenUsage(
        { promptTokens: 5, completionTokens: 4, totalTokens: 9 },
        { promptTokens: 8, completionTokens: 3, totalTokens: 11 }
      )
    ).toEqual({ promptTokens: 13, completionTokens: 7, totalTokens: 20 });
    expect(addTokenUsage({ promptTokens: 5, completionTokens: 4 }, { promptTokens: 8 })).toEqual({
      promptTokens: 13,
      completionTokens: 4,
      totalTokens: undefined
    });
  });

  it('only continues on provider-confirmed truncation with a remaining budget', () => {
    const base = {
      truncated: true,
      incomplete: false,
      continuations: 0,
      maxContinuations: 2,
      autoEnabled: true,
      hasContent: true
    };
    expect(shouldContinueGeneration(base)).toBe(true);
    expect(shouldContinueGeneration({ ...base, incomplete: true })).toBe(true);
    expect(shouldContinueGeneration({ ...base, truncated: false, incomplete: true })).toBe(false);
    expect(shouldContinueGeneration({ ...base, autoEnabled: false })).toBe(false);
    expect(shouldContinueGeneration({ ...base, hasContent: false })).toBe(false);
    expect(shouldContinueGeneration({ ...base, continuations: 2 })).toBe(false);
    expect(buildContinuationNotice(true, 2, 2)).toContain('已自动续写 2 次，但仍可能未写完');
    expect(buildContinuationNotice(false, 2, 2)).toBe('');
    expect(buildContinuationNotice(true, 0, 2)).toBe('');
  });
});

describe('streamWithContinuation', () => {
  it('streams the first segment live, then emits only the deduplicated addition and sums usage', async () => {
    const { calls, streamFn } = segmentStream([
      {
        chunk: '第一段',
        finishReason: 'length',
        truncated: true,
        durationMs: 10,
        usage: { promptTokens: 5, completionTokens: 4, totalTokens: 9 }
      },
      {
        chunk: '第二段',
        finishReason: 'stop',
        durationMs: 7,
        usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 }
      }
    ]);
    const deltas: string[] = [];
    const started: Array<[number, number]> = [];
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: (chunk) => deltas.push(chunk),
      autoEnabled: true,
      maxContinuations: 2,
      onContinuationStart: (index, max) => started.push([index, max]),
      streamFn
    });

    expect(deltas).toEqual(['第一段', '第二段']);
    expect(started).toEqual([[1, 2]]);
    expect(result.text).toBe('第一段第二段');
    expect(result.continued).toBe(true);
    expect(result.continuations).toBe(1);
    expect(result.finishReason).toBe('stop');
    expect(result.truncated).toBe(false);
    expect(result.usage).toEqual({ promptTokens: 13, completionTokens: 7, totalTokens: 20 });
    expect(result.durationMs).toBe(17);
    expect(result.continuationNotice).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1].messages).toEqual([
      ...baseMessages,
      { role: 'assistant', content: '第一段' },
      { role: 'user', content: CONTINUATION_USER_PROMPT }
    ]);
    expect(baseMessages).toHaveLength(2);
  });

  it('does not issue another request when the first answer ends normally', async () => {
    const { calls, streamFn } = segmentStream([{ chunk: '完整回答', finishReason: 'stop' }]);
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      autoEnabled: true,
      maxContinuations: 2,
      streamFn
    });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({
      text: '完整回答',
      continued: false,
      continuations: 0,
      truncated: false
    });
    expect(result.continuationNotice).toBeUndefined();
  });

  it('leaves a truncated answer untouched when automatic continuation is off', async () => {
    const { calls, streamFn } = segmentStream([{ chunk: '被截断', finishReason: 'length', truncated: true }]);
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      autoEnabled: false,
      maxContinuations: 2,
      streamFn
    });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ text: '被截断', continued: false, continuations: 0, truncated: true });
    expect(result.continuationNotice).toBeUndefined();
  });

  it('does not guess truncation from an incomplete stream without a finish_reason', async () => {
    const { calls, streamFn } = segmentStream([
      { chunk: '网关提前断流的内容', incomplete: true, truncated: false }
    ]);
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      autoEnabled: true,
      maxContinuations: 2,
      streamFn
    });
    expect(calls).toHaveLength(1);
    expect(result.incomplete).toBe(true);
    expect(result.continuations).toBe(0);
    expect(result.continuationNotice).toBeUndefined();
  });

  it('stops at the configured limit and explains that the answer may still be unfinished', async () => {
    const { calls, streamFn } = segmentStream([
      { chunk: 'A', finishReason: 'max_tokens', truncated: true },
      { chunk: 'B', finishReason: 'max_tokens', truncated: true },
      { chunk: 'C', finishReason: 'max_tokens', truncated: true }
    ]);
    const deltas: string[] = [];
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: (chunk) => deltas.push(chunk),
      autoEnabled: true,
      maxContinuations: 2,
      streamFn
    });
    expect(calls).toHaveLength(3);
    expect(deltas).toEqual(['A', 'B', 'C']);
    expect(result.text).toBe('ABC');
    expect(result.continuations).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.continuationNotice).toContain('已自动续写 2 次，但仍可能未写完');
  });

  it('caps the continuation count at four even if a larger value is passed', async () => {
    const { calls, streamFn } = segmentStream([
      { chunk: '1', truncated: true },
      { chunk: '2', truncated: true },
      { chunk: '3', truncated: true },
      { chunk: '4', truncated: true },
      { chunk: '5', truncated: true },
      { chunk: 'unexpected', truncated: true }
    ]);
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: vi.fn(),
      autoEnabled: true,
      maxContinuations: 99,
      streamFn
    });
    expect(calls).toHaveLength(5);
    expect(result.continuations).toBe(4);
    expect(result.text).toBe('12345');
  });

  it('keeps the completion marker and repeated prefix out of text and delta', async () => {
    const { streamFn } = segmentStream([{ chunk: '已有正文ABCDEFGH', truncated: true }]);
    const deltas: string[] = [];
    let call = 0;
    const wrapped = vi.fn(async (options: StreamMessagesOptions) => {
      call++;
      if (call === 1) return streamFn(options);
      options.onDelta('好的，我继续为你输出如下：ABCDEFGH〈完〉');
      return { durationMs: 2, truncated: false, incomplete: false, finishReason: 'stop' };
    });
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: (chunk) => deltas.push(chunk),
      autoEnabled: true,
      maxContinuations: 1,
      streamFn: wrapped
    });
    expect(deltas).toEqual(['已有正文ABCDEFGH']);
    expect(result.text).toBe('已有正文ABCDEFGH');
    expect(result.finishReason).toBe('stop');
    expect(result.continuationNotice).toBeUndefined();
  });

  it('keeps partial text and explains the failure when a follow-up request fails', async () => {
    const { calls, streamFn } = segmentStream([
      {
        chunk: '第一段已经得到',
        truncated: true,
        durationMs: 5,
        usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 }
      },
      { chunk: '', fail: new Error('gateway down') }
    ]);
    const deltas: string[] = [];
    const result = await streamWithContinuation({
      profile: makeProfile(),
      messages: baseMessages,
      signal: new AbortController().signal,
      onDelta: (chunk) => deltas.push(chunk),
      autoEnabled: true,
      maxContinuations: 2,
      streamFn
    });
    expect(calls).toHaveLength(2);
    expect(deltas).toEqual(['第一段已经得到']);
    expect(result.text).toBe('第一段已经得到');
    expect(result.usage).toEqual({ promptTokens: 2, completionTokens: 3, totalTokens: 5 });
    expect(result.durationMs).toBe(5);
    expect(result.continued).toBe(true);
    expect(result.continuations).toBe(1);
    expect(result.continuationNotice).toContain('已自动续写 0 次；第 1 次续写失败：gateway down');
    expect(result.continuationNotice).toContain('已保留目前内容');
  });

  it('propagates an abort instead of masking it as a continuation failure', async () => {
    const controller = new AbortController();
    const { streamFn } = segmentStream([
      { chunk: '首段', truncated: true },
      { chunk: '', abort: () => controller.abort(), fail: new Error('Aborted') }
    ]);
    await expect(
      streamWithContinuation({
        profile: makeProfile(),
        messages: baseMessages,
        signal: controller.signal,
        onDelta: vi.fn(),
        autoEnabled: true,
        maxContinuations: 2,
        streamFn
      })
    ).rejects.toThrow('Aborted');
  });

  it('propagates a failure in the first request unchanged', async () => {
    const { streamFn } = segmentStream([{ chunk: '', fail: new Error('first request failed') }]);
    await expect(
      streamWithContinuation({
        profile: makeProfile(),
        messages: baseMessages,
        signal: new AbortController().signal,
        onDelta: vi.fn(),
        autoEnabled: true,
        maxContinuations: 2,
        streamFn
      })
    ).rejects.toThrow('first request failed');
  });
});
