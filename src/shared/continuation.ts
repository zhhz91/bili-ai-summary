import type { TokenUsage } from './types';

export const CONTINUATION_USER_PROMPT =
  '你的上一条回答因达到单次输出上限而被截断。请紧接上一条的最后一个字继续写：直接从断点输出后续内容，不要重复已经写过的句子，不要重新开头或复述标题，不要解释中断，不要输出任何前言。保持原有格式、语气与证据纪律。如果上一条其实已经完整结束，只回复：〈完〉';

/** 续写完时模型按约定只回标记；该标记不进入正文。 */
export function isContinuationCompletionMarker(text: string): boolean {
  return /^\s*(?:〈完〉|<完>|\[完\]|\(完\)|（完）)\s*[。.]?\s*$/.test(text);
}

/**
 * 拼接两段流式正文。只削掉明确的续写前言、完成标记和最长重复前后缀，
 * 不自动改写断句，避免模型“礼貌性开场”破坏正文。
 */
export function mergeContinuationText(previous: string, next: string): string {
  if (!next) return previous;
  if (isContinuationCompletionMarker(next)) return previous;
  let piece = next.replace(/^\s+/, '');
  piece = piece.replace(
    /^(?:好的[，,]?\s*)?(?:我(?:会)?(?:接着|继续)(?:为你)?(?:写|输出|补全)?(?:如下|下去)?[：:]\s*|以下是续写[：:]\s*)/,
    ''
  );
  // 模型有时在正常续写末尾附上完成标记；它不是正文的一部分。
  piece = piece.replace(/\s*(?:〈完〉|<完>|\[完\]|\(完\)|（完）)\s*[。.]?\s*$/, '');
  if (isContinuationCompletionMarker(piece)) return previous;
  let maxOverlap = Math.min(previous.length, piece.length, 300);
  while (maxOverlap >= 6) {
    if (previous.slice(-maxOverlap) === piece.slice(0, maxOverlap)) {
      piece = piece.slice(maxOverlap);
      break;
    }
    maxOverlap--;
  }
  return previous + piece;
}

export function addTokenUsage(
  left: TokenUsage | undefined,
  right: TokenUsage | undefined
): TokenUsage | undefined {
  if (!left) return right;
  if (!right) return left;
  const sum = (a: number | undefined, b: number | undefined) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  return {
    promptTokens: sum(left.promptTokens, right.promptTokens),
    completionTokens: sum(left.completionTokens, right.completionTokens),
    totalTokens: sum(left.totalTokens, right.totalTokens)
  };
}

export function buildContinuationNotice(remainingTruncated: boolean, continuations: number, max: number): string {
  if (remainingTruncated) {
    return continuations >= max
      ? `\n\n> **说明：**回答达到单次输出上限后已自动续写 ${continuations} 次，但仍可能未写完。可在设置中提高输出预算，或把问题拆小后继续追问。\n`
      : '';
  }
  return '';
}

export interface ContinuationPlanInput {
  truncated: boolean;
  incomplete: boolean;
  continuations: number;
  maxContinuations: number;
  autoEnabled: boolean;
  hasContent: boolean;
}

/** 仅服务商明确报告 length/max_tokens 时续写；无 finish_reason 的“可能不完整”不猜。 */
export function shouldContinueGeneration(input: ContinuationPlanInput): boolean {
  return (
    input.autoEnabled &&
    input.truncated &&
    input.hasContent &&
    input.continuations < input.maxContinuations
  );
}
