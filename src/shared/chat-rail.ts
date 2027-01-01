import { escapeHtml } from './markdown';
import type { ChatTurn } from './types';

export interface ChatTurnRailItem {
  /** 在用户提问序列中的轮次下标（0-based）。 */
  index: number;
  /** 人类可读的轮次标签（如 "第 1 轮"）。 */
  label: string;
  /** 压平空白与换行后的问题摘要，用于悬停气泡与 aria-label。 */
  preview: string;
  /** 本轮用户提问是否附带图片。 */
  hasImages: boolean;
}

const MAX_TURN_PREVIEW_CHARS = 64;

/** 将追问历史中的每一轮用户提问提取为左侧刻度导航条目。 */
export function buildChatTurnRailItems(history: ReadonlyArray<ChatTurn>): ChatTurnRailItem[] {
  const items: ChatTurnRailItem[] = [];
  let userIndex = 0;
  for (const turn of history) {
    if (turn.role !== 'user') continue;
    const raw = (turn.content || '').replace(/\s+/g, ' ').trim();
    const hasImages = Array.isArray(turn.images) && turn.images.length > 0;
    const baseText = raw || (hasImages ? '附带图片提问' : '空白提问');
    const preview =
      baseText.length > MAX_TURN_PREVIEW_CHARS
        ? `${baseText.slice(0, MAX_TURN_PREVIEW_CHARS - 1)}…`
        : baseText;
    items.push({
      index: userIndex,
      label: `第 ${userIndex + 1} 轮`,
      preview,
      hasImages
    });
    userIndex += 1;
  }
  return items;
}

/**
 * 根据滚动容器当前的基准 Y 坐标与各轮次消息的相对顶部偏移，选出当前正在阅读的轮次索引。
 * 返回最后一个 top <= anchorTop + tolerancePx 的轮次；若全部位于基准线下方则返回首轮。
 */
export function findActiveTurnIndex(
  positions: ReadonlyArray<{ index: number; top: number }>,
  anchorTop: number,
  tolerancePx = 36
): number {
  if (positions.length === 0) return -1;
  let active = positions[0].index;
  for (const item of positions) {
    if (item.top <= anchorTop + tolerancePx) {
      active = item.index;
    } else {
      break;
    }
  }
  return active;
}

/** 生成左侧竖向圆角刻度导航 HTML（供悬浮窗与总结抽屉复用，全部属性经过严格 HTML 转义）。 */
export function renderChatTurnRailButtonsHtml(
  items: ReadonlyArray<ChatTurnRailItem>,
  opts: { className: string; dataAttr: string; activeIndex: number }
): string {
  return items
    .map((item) => {
      const isActive = item.index === opts.activeIndex;
      const aria = `跳转到${item.label}：${item.preview}${item.hasImages ? '（含图片）' : ''}`;
      return `<button type="button" class="${opts.className}${isActive ? ' is-active' : ''}" ${opts.dataAttr}="${item.index}" data-turn-label="${escapeHtml(item.label)}" data-turn-preview="${escapeHtml(item.preview)}" data-turn-images="${item.hasImages ? '1' : '0'}" aria-label="${escapeHtml(aria)}" aria-current="${isActive ? 'true' : 'false'}"><span class="turn-tick-bar" aria-hidden="true"></span></button>`;
    })
    .join('');
}
