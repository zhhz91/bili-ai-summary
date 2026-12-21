import type { SummaryMode, VideoContext, VisualEvidenceItem } from './types';

export interface StoryboardFrame {
  id: string;
  seconds: number;
  spriteIndex: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * OCR 与字幕/评论做的是“字面交叉标注”，不把词重合冒充事实核验。
 * 状态只说明有无旁证：both > subtitle/comment > unverified（画面独有线索）。
 */
const STOP_TERMS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'http', 'https', 'www', 'com', 'you', 'are',
  'not', 'but', 'can', 'will', 'was', 'were', 'have', 'has', '一个', '这个', '我们', '可以', '就是',
  '什么', '没有', '不是', '以及', '然后', '因为', '所以', '如果', '还有', '一下', '这里', '大家',
  '老师', '对吧', '那么', '时候', '这样', '这些', '那个', '知道', '看到', '进行', '通过', '或者'
]);

function normalizeForTerms(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/** 提取对 OCR 噪声相对稳健的字面特征：英文词/数字 + 中文二元组。 */
export function extractEvidenceTerms(text: string): Set<string> {
  const normalized = normalizeForTerms(text);
  const terms = new Set<string>();
  for (const token of normalized.match(/[a-z][a-z0-9_.-]{1,}|[0-9]+(?:\.[0-9]+)?/g) ?? []) {
    const clean = token.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length >= 2 && !STOP_TERMS.has(clean)) terms.add(clean);
  }
  for (const chunk of normalized.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    if (chunk.length <= 4 && !STOP_TERMS.has(chunk)) terms.add(chunk);
    for (let i = 0; i + 1 < chunk.length; i++) {
      const bg = chunk.slice(i, i + 2);
      if (!STOP_TERMS.has(bg)) terms.add(bg);
    }
  }
  return terms;
}

export function cleanOcrText(raw: string): string {
  const lines = String(raw || '')
    .normalize('NFKC')
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .map((line) => line.replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1'))
    .filter((line) => {
      if (!line) return false;
      const meaningful = line.match(/[\u3400-\u9fffA-Za-z0-9]/g)?.length ?? 0;
      return meaningful >= 2;
    });
  const unique = [...new Set(lines)];
  return unique.join('\n').slice(0, 900);
}

function subtitleTextNear(context: VideoContext, seconds: number): string {
  const windowSec = 25;
  return context.subtitles
    .filter((seg) => seg.from <= seconds + windowSec && seg.to >= seconds - windowSec)
    .map((seg) => `${seg.content}${seg.translated ? ` ${seg.translated}` : ''}`)
    .join('\n');
}

export function crossCheckVisualText(
  seconds: number,
  rawText: string,
  context: Pick<VideoContext, 'subtitles' | 'comments'>,
  confidence?: number
): VisualEvidenceItem {
  const text = cleanOcrText(rawText);
  const terms = extractEvidenceTerms(text);
  const subtitleTerms = extractEvidenceTerms(subtitleTextNear(context as VideoContext, seconds));
  const commentTerms = extractEvidenceTerms(context.comments.map((c) => c.content).join('\n'));
  const matchedSubtitleTerms = [...terms].filter((term) => subtitleTerms.has(term)).slice(0, 8);
  const matchedCommentTerms = [...terms].filter((term) => commentTerms.has(term)).slice(0, 8);
  const support: VisualEvidenceItem['support'] =
    matchedSubtitleTerms.length > 0 && matchedCommentTerms.length > 0
      ? 'both'
      : matchedSubtitleTerms.length > 0
        ? 'subtitle'
        : matchedCommentTerms.length > 0
          ? 'comment'
          : 'unverified';
  return {
    seconds: Math.max(0, Math.round(seconds)),
    text,
    ...(typeof confidence === 'number' && Number.isFinite(confidence)
      ? { confidence: Math.round(Math.max(0, Math.min(100, confidence))) }
      : {}),
    support,
    matchedSubtitleTerms,
    matchedCommentTerms
  };
}

export function isVisualEvidenceEligible(
  mode: SummaryMode,
  customPromptPresetId?: string
): boolean {
  if (mode === 'classroom') return true;
  return mode === 'custom' && (customPromptPresetId === 'study' || customPromptPresetId === 'action');
}

export function formatEvidenceSeconds(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function formatVisualEvidenceForPrompt(evidence: VisualEvidenceItem[]): string {
  if (evidence.length === 0) return '';
  return evidence
    .map((item) => {
      const support =
        item.support === 'both'
          ? `字幕+评论旁证：${[...item.matchedSubtitleTerms, ...item.matchedCommentTerms].slice(0, 5).join('、')}`
          : item.support === 'subtitle'
            ? `字幕旁证：${item.matchedSubtitleTerms.slice(0, 5).join('、')}`
            : item.support === 'comment'
              ? `评论旁证：${item.matchedCommentTerms.slice(0, 5).join('、')}`
              : '仅画面 OCR，无字面旁证';
      const conf = typeof item.confidence === 'number' ? `｜OCR均值 ${item.confidence}%` : '';
      return `〔画面 ${formatEvidenceSeconds(item.seconds)}｜${support}${conf}〕\n${item.text}`;
    })
    .join('\n\n');
}

/**
 * 从 B 站 videoshot 雪碧图中按全片均匀取样。
 * index[i] 是第 i 格的起始秒；超出 index 长度的格子不猜测时间，直接丢弃。
 */
export function selectStoryboardFrames(params: {
  index: number[];
  imgXLen: number;
  imgYLen: number;
  imgXSize: number;
  imgYSize: number;
  maxFrames?: number;
}): StoryboardFrame[] {
  const { index, imgXLen, imgYLen, imgXSize, imgYSize } = params;
  const maxFrames = Math.max(1, Math.min(12, params.maxFrames ?? 6));
  if (
    !index.length ||
    ![imgXLen, imgYLen, imgXSize, imgYSize].every((value) => Number.isFinite(value) && value > 0)
  ) {
    return [];
  }
  const total = index.length;
  const selected = new Set<number>();
  for (let i = 0; i < maxFrames; i++) {
    const slot = Math.round((i * (total - 1)) / Math.max(1, maxFrames - 1));
    selected.add(Math.max(0, Math.min(total - 1, slot)));
  }
  const perSprite = imgXLen * imgYLen;
  return [...selected]
    .sort((a, b) => a - b)
    .map((frameIndex) => {
      const spriteIndex = Math.floor(frameIndex / perSprite);
      const inSprite = frameIndex % perSprite;
      return {
        id: `frame-${frameIndex}`,
        seconds: Math.max(0, Number(index[frameIndex]) || 0),
        spriteIndex,
        sx: (inSprite % imgXLen) * imgXSize,
        sy: Math.floor(inSprite / imgXLen) * imgYSize,
        sw: imgXSize,
        sh: imgYSize
      };
    });
}

export interface TargetedStoryboardFrame {
  key: string;
  targetSeconds: number;
  matchedSeconds: number;
  spriteIndex: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * 为课程总结各章节的目标秒数，从 B 站 videoshot 雪碧图索引中匹配最接近的真实关键帧坐标。
 */
export function selectStoryboardFramesForTimestamps(params: {
  index: number[];
  imgXLen: number;
  imgYLen: number;
  imgXSize: number;
  imgYSize: number;
  imageCount: number;
  targets: Array<{ key: string; seconds: number }>;
}): TargetedStoryboardFrame[] {
  const { index, imgXLen, imgYLen, imgXSize, imgYSize, imageCount, targets } = params;
  if (
    !index.length ||
    !targets.length ||
    imageCount <= 0 ||
    ![imgXLen, imgYLen, imgXSize, imgYSize].every((value) => Number.isFinite(value) && value > 0)
  ) {
    return [];
  }

  const perSprite = imgXLen * imgYLen;
  const maxSlotCount = Math.min(index.length, imageCount * perSprite);
  if (maxSlotCount <= 0) return [];

  const results: TargetedStoryboardFrame[] = [];
  for (const target of targets) {
    const targetSec = Number(target.seconds);
    if (!Number.isFinite(targetSec) || targetSec < 0) continue;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < maxSlotCount; i++) {
      const frameSec = Math.max(0, Number(index[i]) || 0);
      const diff = Math.abs(frameSec - targetSec);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    const spriteIndex = Math.floor(bestIdx / perSprite);
    const inSprite = bestIdx % perSprite;
    results.push({
      key: target.key,
      targetSeconds: Math.floor(targetSec),
      matchedSeconds: Math.max(0, Number(index[bestIdx]) || 0),
      spriteIndex,
      sx: (inSprite % imgXLen) * imgXSize,
      sy: Math.floor(inSprite / imgXLen) * imgYSize,
      sw: imgXSize,
      sh: imgYSize
    });
  }
  return results;
}
