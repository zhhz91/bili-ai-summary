import type { ModelProfile, TokenUsage } from '../shared/types';
import {
  CONTINUATION_USER_PROMPT,
  addTokenUsage,
  buildContinuationNotice,
  mergeContinuationText,
  shouldContinueGeneration
} from '../shared/continuation';
import {
  streamChatMessages,
  type ChatMessageParam,
  type StreamMessagesOptions,
  type StreamSummaryResult
} from './llm';

export interface StreamWithContinuationOptions {
  profile: ModelProfile;
  messages: ChatMessageParam[];
  signal: AbortSignal;
  onDelta: (chunk: string) => void;
  onThinking?: () => void;
  autoEnabled: boolean;
  maxContinuations: number;
  onContinuationStart?: (index: number, max: number) => void;
  /** 单测可替换传输层；默认走真实流式请求。 */
  streamFn?: (options: StreamMessagesOptions) => Promise<StreamSummaryResult>;
}

export interface StreamWithContinuationResult extends StreamSummaryResult {
  text: string;
  continued: boolean;
  continuations: number;
  continuationNotice?: string;
}

/**
 * 仅输出被服务商明确判为 length/max_tokens 时续写，最多 N 次。
 * 首段实时流式输出；后续段先收齐再按去重后的增量推送，保证不把“〈完〉”或
 * 重复前文写进正文/复制/导出。续写失败保留已得内容并返回温和说明，而不是丢弃整篇。
 */
export async function streamWithContinuation(
  options: StreamWithContinuationOptions
): Promise<StreamWithContinuationResult> {
  const streamFn = options.streamFn ?? streamChatMessages;
  const max = Math.max(0, Math.min(4, Math.round(options.maxContinuations)));
  let messages = options.messages;
  let text = '';
  let usage: TokenUsage | undefined;
  let durationMs = 0;
  let lastResult: StreamSummaryResult | undefined;
  let continuations = 0;
  let continuationNotice: string | undefined;
  let failedAfterPartial = false;

  for (let segment = 0; segment <= max; segment++) {
    if (segment > 0) {
      if (
        !lastResult ||
        !shouldContinueGeneration({
          truncated: lastResult.truncated,
          incomplete: lastResult.incomplete,
          continuations,
          maxContinuations: max,
          autoEnabled: options.autoEnabled,
          hasContent: text.trim().length > 0
        })
      ) {
        break;
      }
      continuations++;
      options.onContinuationStart?.(continuations, max);
      messages = [
        ...options.messages,
        { role: 'assistant', content: text },
        { role: 'user', content: CONTINUATION_USER_PROMPT }
      ];
    }

    let segmentText = '';
    let result: StreamSummaryResult;
    try {
      result = await streamFn({
        profile: options.profile,
        messages,
        signal: options.signal,
        onDelta:
          segment === 0
            ? (chunk) => {
                segmentText += chunk;
                options.onDelta(chunk);
              }
            : (chunk) => {
                segmentText += chunk;
              },
        onThinking: options.onThinking
      });
    } catch (err) {
      if (segment === 0 || options.signal.aborted) throw err;
      failedAfterPartial = true;
      continuationNotice = `\n\n> **说明：**回答达到单次输出上限后已自动续写 ${continuations - 1} 次；第 ${continuations} 次续写失败：${err instanceof Error ? err.message : String(err)}。已保留目前内容，可稍后重试或继续追问。\n`;
      break;
    }

    durationMs += result.durationMs;
    usage = addTokenUsage(usage, result.usage);
    lastResult = result;
    if (segment === 0) {
      text = segmentText;
    } else {
      const merged = mergeContinuationText(text, segmentText);
      const addition = merged.slice(text.length);
      if (addition) options.onDelta(addition);
      text = merged;
    }
  }

  if (!lastResult) throw new Error('模型未返回任何内容。');
  if (!failedAfterPartial) {
    continuationNotice = buildContinuationNotice(
      lastResult.truncated,
      continuations,
      max
    );
  }
  return {
    ...lastResult,
    usage,
    durationMs,
    text,
    continued: continuations > 0,
    continuations,
    ...(continuationNotice ? { continuationNotice } : {})
  };
}

