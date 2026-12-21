export type SummaryTocKind = 'heading' | 'danmaku' | 'screenshots' | 'chat';

export interface RawTocEntry {
  id: string;
  text: string;
  level: number;
  kind: SummaryTocKind;
}

export interface SummaryTocItem extends RawTocEntry {
  /** 归一化后的缩进层级（0=主章，1=二级小节，2=更深子节） */
  depth: number;
  /** 横向胶囊条使用的紧凑短标题 */
  shortText: string;
}

/**
 * 清洗章节标题文本：去除多余空白、零宽字符与首尾修饰符。
 */
export function normalizeHeadingLabel(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/^\s*#+\s*/, '')
    .replace(/\s+/g, ' ')
    .replace(/[:：]\s*$/, '')
    .trim();
}

/**
 * 为横向快捷胶囊生成紧凑显示文本（保留可读性，悬停 title 仍显示完整标题）。
 */
export function abbreviateTocChip(text: string, maxLen = 11): string {
  const clean = normalizeHeadingLabel(text);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(2, maxLen - 1)).trimEnd()}…`;
}

/**
 * 对原始章节条目做文本清洗、空项过滤与层级深度归一化。
 */
export function buildNormalizedTocItems(rawItems: RawTocEntry[]): SummaryTocItem[] {
  const cleaned = rawItems
    .map((item) => ({
      ...item,
      text: normalizeHeadingLabel(item.text)
    }))
    .filter((item) => item.text.length > 0);

  const headingLevels = cleaned
    .filter((item) => item.kind === 'heading')
    .map((item) => item.level);
  const minHeadingLevel = headingLevels.length > 0 ? Math.min(...headingLevels) : 2;

  return cleaned.map((item) => {
    const depth =
      item.kind === 'heading' ? Math.max(0, Math.min(2, item.level - minHeadingLevel)) : 0;
    return {
      ...item,
      depth,
      shortText: abbreviateTocChip(item.text)
    };
  });
}

/**
 * 根据各章节标题相对于滚动容器顶部的偏移量，计算当前正在阅读的章节 ID（Scroll Spy）。
 */
export function findActiveTocId(
  positions: Array<{ id: string; relativeTop: number }>,
  threshold = 56,
  isAtBottom = false
): string | null {
  if (positions.length === 0) return null;
  if (isAtBottom) {
    return positions[positions.length - 1].id;
  }
  let activeId = positions[0].id;
  for (const item of positions) {
    if (item.relativeTop <= threshold) {
      activeId = item.id;
    } else {
      break;
    }
  }
  return activeId;
}
