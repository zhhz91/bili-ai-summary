import { canMutateBiliAppDom } from './dom-guard';
import { openScreenshotImageEditor } from './image-editor';
import {
  buildChatTurnRailItems,
  findActiveTurnIndex,
  renderChatTurnRailButtonsHtml
} from '../shared/chat-rail';
import { escapeHtml, renderMarkdown } from '../shared/markdown';
import type { ChatTurn } from '../shared/types';

export const FLOATING_CHAT_HOST_ID = 'bili-ai-floating-chat-host';
export const FLOATING_CHAT_POS_STORAGE_KEY = 'bili_ai_summary_floating_chat_pos_v1';
export const FLOATING_CHAT_SIZE_STORAGE_KEY = 'bili_ai_summary_floating_chat_size_v1';
export const DEFAULT_FLOATING_CHAT_OPACITY = 0.45;
export const DEFAULT_FLOATING_CHAT_POS: FloatingChatPos = { right: 24, bottom: 82 };
export const FLOATING_CHAT_MIN_WIDTH = 300;
export const FLOATING_CHAT_MIN_HEIGHT = 240;
export const FLOATING_CHAT_EDGE_DOCK_THRESHOLD = 28;

const DRAG_MOVE_THRESHOLD_PX = 4;
const VIEWPORT_MARGIN_PX = 10;
const MAX_CHAT_IMAGES_PER_TURN = 4;
const CHAT_IMAGE_MAX_EDGE = 1280;
const CHAT_IMAGE_QUALITY = 0.85;
const CHAT_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const DEFAULT_CHAT_IMAGE_PROMPT = '请结合附带的图片进行分析并回答。';
const SAFE_CHAT_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

const SPARKLE_CHAT_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path><path d="M12 7.5l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z" fill="currentColor" stroke="none"></path></svg>`;
const CAMERA_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path><circle cx="12" cy="13" r="4"></circle></svg>`;
const IMAGE_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"></rect><circle cx="8.5" cy="9.5" r="1.5"></circle><path d="M21 16l-5-5L5 20"></path></svg>`;

export interface FloatingChatPos {
  right: number;
  bottom: number;
}

export interface FloatingChatSize {
  width: number;
  height: number;
}

export type FloatingChatResizeDir = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';
export type FloatingChatEdgeDock = 'left' | 'right' | null;

export type FloatingChatSummaryStatus =
  | { kind: 'ready' }
  | { kind: 'idle' }
  | { kind: 'loading'; message: string }
  | { kind: 'need_fallback'; message: string }
  | { kind: 'no_config'; message: string }
  | { kind: 'error'; message: string };

export interface FloatingChatCallbacks {
  onExpand: () => void;
  onCollapse: () => void;
  onInputInteract?: () => void;
  onRequestSummary: () => void;
  onOpenFullDrawer: () => void;
  onOpenOptions: () => void;
  onSendChat: (question: string, images?: string[]) => void;
  onClearChat: () => void;
  onSeek: (seconds: number) => void;
  onCaptureCurrentFrame: () => Promise<{ dataUrl: string; label: string } | null>;
}

/** 归一化空闲不透明度至 [0.10, 1.00]。 */
export function normalizeFloatingChatOpacity(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_FLOATING_CHAT_OPACITY;
  }
  return Math.max(0.1, Math.min(1, Math.round(raw * 100) / 100));
}

/** 将相对右下角的锚点坐标夹紧在当前视口内，防止窗口缩放或退出全屏后浮窗跑出屏幕。 */
export function clampFloatingChatPos(
  pos: FloatingChatPos,
  elemWidth: number,
  elemHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN_PX
): FloatingChatPos {
  const safeW = Math.max(0, elemWidth);
  const safeH = Math.max(0, elemHeight);
  const maxRight = Math.max(margin, viewportWidth - safeW - margin);
  const maxBottom = Math.max(margin, viewportHeight - safeH - margin);
  const right = Number.isFinite(pos.right) ? pos.right : DEFAULT_FLOATING_CHAT_POS.right;
  const bottom = Number.isFinite(pos.bottom) ? pos.bottom : DEFAULT_FLOATING_CHAT_POS.bottom;
  return {
    right: Math.round(Math.max(margin, Math.min(maxRight, right))),
    bottom: Math.round(Math.max(margin, Math.min(maxBottom, bottom)))
  };
}

/**
 * 判断收起态悬浮球是否贴近屏幕左/右边缘：贴边时自动缩进屏幕外，仅保留图标小耳便于唤出。
 */
export function detectFloatingChatEdgeDock(
  pos: FloatingChatPos,
  pillWidth: number,
  viewportWidth: number,
  threshold = FLOATING_CHAT_EDGE_DOCK_THRESHOLD
): FloatingChatEdgeDock {
  const safeW = Math.max(0, pillWidth);
  const leftDist = viewportWidth - pos.right - safeW;
  if (pos.right <= threshold) return 'right';
  if (leftDist <= threshold) return 'left';
  return null;
}

/** 将用户自定义宽高限制在最小尺寸与当前视口安全区内，小屏或退出全屏时不溢出。 */
export function clampFloatingChatSize(
  size: FloatingChatSize,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN_PX
): FloatingChatSize {
  const maxW = Math.max(180, Math.round(viewportWidth - margin * 2));
  const maxH = Math.max(160, Math.round(viewportHeight - margin * 2));
  const minW = Math.min(FLOATING_CHAT_MIN_WIDTH, maxW);
  const minH = Math.min(FLOATING_CHAT_MIN_HEIGHT, maxH);
  const rawW = Number.isFinite(size.width) ? size.width : 396;
  const rawH = Number.isFinite(size.height) ? size.height : 460;
  return {
    width: Math.round(Math.max(minW, Math.min(maxW, rawW))),
    height: Math.round(Math.max(minH, Math.min(maxH, rawH)))
  };
}

/**
 * 按 8 方向缩放手柄计算新位置与尺寸：始终锚定对边不动，撞到最小尺寸或视口边界时不会漂移。
 */
export function computeFloatingChatResize(
  dir: FloatingChatResizeDir,
  startPos: FloatingChatPos,
  startSize: FloatingChatSize,
  dx: number,
  dy: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN_PX
): { pos: FloatingChatPos; size: FloatingChatSize } {
  const safeMaxW = Math.max(180, viewportWidth - margin * 2);
  const safeMaxH = Math.max(160, viewportHeight - margin * 2);
  const minW = Math.min(FLOATING_CHAT_MIN_WIDTH, safeMaxW);
  const minH = Math.min(FLOATING_CHAT_MIN_HEIGHT, safeMaxH);

  const startLeft = viewportWidth - startPos.right - startSize.width;
  const startTop = viewportHeight - startPos.bottom - startSize.height;

  let width = Math.round(startSize.width);
  let right = Math.round(startPos.right);
  if (dir.includes('w')) {
    const maxW = Math.max(minW, viewportWidth - margin - startPos.right);
    width = Math.round(Math.max(minW, Math.min(maxW, startSize.width - dx)));
    right = Math.round(startPos.right);
  } else if (dir.includes('e')) {
    const maxW = Math.max(minW, viewportWidth - margin - startLeft);
    width = Math.round(Math.max(minW, Math.min(maxW, startSize.width + dx)));
    right = Math.round(viewportWidth - startLeft - width);
  }

  let height = Math.round(startSize.height);
  let bottom = Math.round(startPos.bottom);
  if (dir.includes('n')) {
    const maxH = Math.max(minH, viewportHeight - margin - startPos.bottom);
    height = Math.round(Math.max(minH, Math.min(maxH, startSize.height - dy)));
    bottom = Math.round(startPos.bottom);
  } else if (dir.includes('s')) {
    const maxH = Math.max(minH, viewportHeight - margin - startTop);
    height = Math.round(Math.max(minH, Math.min(maxH, startSize.height + dy)));
    bottom = Math.round(viewportHeight - startTop - height);
  }

  return {
    pos: clampFloatingChatPos({ right, bottom }, width, height, viewportWidth, viewportHeight, margin),
    size: { width, height }
  };
}

/**
 * 解析悬浮窗宿主应挂载的父节点：
 * 原生全屏时普通 z-index 会被浏览器 Top Layer 盖住，必须移入非空/非媒体元素的 fullscreenElement；
 * 非全屏（含 B 站网页全屏）始终挂载在 document.documentElement。
 */
export function resolveTopLayerHostParent(
  fullscreenElement: Element | null,
  canMutatePlayer: boolean,
  docRoot: HTMLElement
): HTMLElement {
  if (canMutatePlayer && fullscreenElement instanceof HTMLElement) {
    const tag = fullscreenElement.tagName.toLowerCase();
    if (
      tag !== 'video' &&
      tag !== 'img' &&
      tag !== 'canvas' &&
      tag !== 'audio' &&
      tag !== 'input' &&
      tag !== 'embed' &&
      tag !== 'object'
    ) {
      return fullscreenElement;
    }
  }
  return docRoot;
}

const FLOATING_CHAT_CSS = `
:host {
  all: initial;
  font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', -apple-system, sans-serif;
}

.fc-root {
  --bg: #ffffff;
  --bg-subtle: #f5f6f8;
  --border: #e3e6ec;
  --text: #18191c;
  --text-sec: #4b5563;
  --text-muted: #8b919a;
  --brand: #fb7299;
  --brand-hover: #f05c87;
  --brand-soft: rgba(251, 114, 153, 0.14);
  --blue: #00aeec;
  --blue-soft: rgba(0, 174, 236, 0.12);
  --shadow: 0 14px 40px rgba(15, 23, 42, 0.24);
  --fc-idle-opacity: 0.45;
  color: var(--text);
  font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', -apple-system, sans-serif;
  font-size: 13px;
  line-height: 1.5;
}

.fc-root.dark {
  --bg: #171a20;
  --bg-subtle: #20242d;
  --border: #313744;
  --text: #eef0f4;
  --text-sec: #b5bcc7;
  --text-muted: #808996;
  --shadow: 0 18px 46px rgba(0, 0, 0, 0.56);
}

.fc-root *,
.fc-root *::before,
.fc-root *::after {
  box-sizing: border-box;
}

.fc-root.is-hidden {
  display: none !important;
}

/* 平时收起的半透明悬浮球 */
.fc-pill {
  position: fixed;
  right: 24px;
  bottom: 82px;
  z-index: 2147483400;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 36px;
  padding: 0 13px 0 10px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.38);
  background: linear-gradient(135deg, #fb7299 0%, #f45f8c 100%);
  color: #ffffff;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  pointer-events: auto;
  user-select: none;
  touch-action: none;
  box-shadow: 0 6px 20px rgba(251, 114, 153, 0.38), 0 2px 6px rgba(15, 23, 42, 0.16);
  opacity: var(--fc-idle-opacity, 0.45);
  transition: opacity 0.18s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.18s ease, border-radius 0.18s ease;
}

.fc-pill.is-docked-right {
  border-right: none;
  border-radius: 999px 0 0 999px;
  padding: 0 13px 0 7px;
  transform: translateX(calc(100% - 28px));
}

.fc-pill.is-docked-left {
  border-left: none;
  border-radius: 0 999px 999px 0;
  flex-direction: row-reverse;
  padding: 0 7px 0 13px;
  transform: translateX(calc(-100% + 28px));
}

.fc-pill .fc-pill-label {
  transition: opacity 0.14s ease;
}

.fc-pill.is-docked-right:not(:hover):not(:focus-visible):not(.is-busy):not(.has-unread) .fc-pill-label,
.fc-pill.is-docked-left:not(:hover):not(:focus-visible):not(.is-busy):not(.has-unread) .fc-pill-label {
  opacity: 0;
}

.fc-pill:hover,
.fc-pill:focus-visible,
.fc-pill.is-dragging,
.fc-pill.is-busy,
.fc-pill.has-unread {
  opacity: 1;
}

.fc-pill.is-docked-right:hover,
.fc-pill.is-docked-right:focus-visible,
.fc-pill.is-docked-right.is-busy,
.fc-pill.is-docked-right.has-unread,
.fc-pill.is-docked-left:hover,
.fc-pill.is-docked-left:focus-visible,
.fc-pill.is-docked-left.is-busy,
.fc-pill.is-docked-left.has-unread {
  transform: translateX(0);
}

.fc-pill:not(.is-docked-right):not(.is-docked-left):hover {
  transform: translateY(-1px);
}

.fc-pill:hover {
  box-shadow: 0 10px 26px rgba(251, 114, 153, 0.48), 0 2px 8px rgba(15, 23, 42, 0.22);
}

.fc-pill.is-docked-left .fc-pill-dot {
  right: auto;
  left: -2px;
}

.fc-pill:focus-visible {
  outline: 2px solid #ffffff;
  outline-offset: 2px;
}

.fc-pill.is-dragging {
  cursor: grabbing;
  transition: none;
}

.fc-pill[hidden] {
  display: none !important;
}

.fc-pill-dot {
  position: absolute;
  top: -2px;
  right: -2px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #00aeec;
  border: 1.5px solid #ffffff;
}

.fc-pill.is-busy .fc-pill-dot {
  background: #f59e0b;
  animation: fc-pulse 1.1s ease-in-out infinite;
}

@keyframes fc-pulse {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.28); opacity: 0.72; }
}

/* 展开后的独立提问悬浮窗 */
.fc-panel {
  position: fixed;
  right: 24px;
  bottom: 82px;
  z-index: 2147483400;
  width: min(396px, calc(100vw - 20px));
  max-height: min(68vh, 560px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  box-shadow: var(--shadow);
  pointer-events: auto;
  overflow: hidden;
  overscroll-behavior: contain;
  opacity: 1;
}

.fc-panel[hidden] {
  display: none !important;
}

.fc-panel.is-resizing {
  user-select: none;
  transition: none !important;
}

.fc-resize-handle {
  position: absolute;
  z-index: 8;
  touch-action: none;
  background: transparent;
}

.fc-resize-n {
  top: 0;
  left: 14px;
  right: 14px;
  height: 6px;
  cursor: ns-resize;
}

.fc-resize-s {
  bottom: 0;
  left: 14px;
  right: 14px;
  height: 6px;
  cursor: ns-resize;
}

.fc-resize-w {
  left: 0;
  top: 14px;
  bottom: 14px;
  width: 6px;
  cursor: ew-resize;
}

.fc-resize-e {
  right: 0;
  top: 14px;
  bottom: 14px;
  width: 6px;
  cursor: ew-resize;
}

.fc-resize-nw {
  top: 0;
  left: 0;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
}

.fc-resize-ne {
  top: 0;
  right: 0;
  width: 14px;
  height: 14px;
  cursor: nesw-resize;
}

.fc-resize-sw {
  bottom: 0;
  left: 0;
  width: 16px;
  height: 16px;
  cursor: nesw-resize;
}

.fc-resize-se {
  bottom: 0;
  right: 0;
  width: 16px;
  height: 16px;
  cursor: nwse-resize;
}

.fc-resize-sw::after,
.fc-resize-se::after {
  content: '';
  position: absolute;
  bottom: 3px;
  width: 8px;
  height: 8px;
  opacity: 0.42;
  transition: opacity 0.14s ease;
  pointer-events: none;
}

.fc-resize-sw::after {
  left: 3px;
  background: linear-gradient(
    225deg,
    transparent 42%,
    var(--text-muted) 42%,
    var(--text-muted) 52%,
    transparent 52%,
    transparent 70%,
    var(--text-muted) 70%,
    var(--text-muted) 80%,
    transparent 80%
  );
}

.fc-resize-se::after {
  right: 3px;
  background: linear-gradient(
    135deg,
    transparent 42%,
    var(--text-muted) 42%,
    var(--text-muted) 52%,
    transparent 52%,
    transparent 70%,
    var(--text-muted) 70%,
    var(--text-muted) 80%,
    transparent 80%
  );
}

.fc-resize-sw:hover::after,
.fc-resize-se:hover::after,
.fc-panel.is-resizing .fc-resize-sw::after,
.fc-panel.is-resizing .fc-resize-se::after {
  opacity: 0.9;
}

.fc-size-badge {
  position: absolute;
  left: 50%;
  bottom: 50px;
  transform: translateX(-50%);
  z-index: 12;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(24, 25, 28, 0.86);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
}

.fc-size-badge[hidden] {
  display: none;
}

.fc-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 10px 9px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  cursor: grab;
  user-select: none;
  touch-action: none;
  flex-shrink: 0;
}

.fc-header:active {
  cursor: grabbing;
}

.fc-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.fc-title-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  background: var(--brand);
  color: #ffffff;
  flex-shrink: 0;
}

.fc-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
}

.fc-badge {
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--brand-soft);
  color: var(--brand);
  white-space: nowrap;
}

.fc-badge[hidden] {
  display: none;
}

.fc-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.fc-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  min-width: 24px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-sec);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.fc-icon-btn:hover {
  background: rgba(128, 137, 150, 0.14);
  color: var(--text);
}

.fc-icon-btn:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 1px;
}

.fc-icon-btn[hidden] {
  display: none;
}

/* 总结状态提示卡片 */
.fc-status-card {
  margin: 10px 10px 0;
  padding: 10px 11px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  flex-shrink: 0;
}

.fc-status-card[hidden] {
  display: none;
}

.fc-status-card.is-error {
  border-color: rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.08);
}

.fc-status-card.is-loading {
  border-color: rgba(251, 114, 153, 0.36);
  background: var(--brand-soft);
}

.fc-status-head {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 700;
  color: var(--text);
}

.fc-spinner {
  width: 13px;
  height: 13px;
  border: 2px solid rgba(251, 114, 153, 0.3);
  border-top-color: var(--brand);
  border-radius: 50%;
  animation: fc-spin 0.8s linear infinite;
  flex-shrink: 0;
}

@keyframes fc-spin {
  to { transform: rotate(360deg); }
}

.fc-status-desc {
  color: var(--text-sec);
  font-size: 11.5px;
  line-height: 1.45;
  word-break: break-word;
}

.fc-status-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* 对话消息外壳与左侧多轮刻度导航条 */
.fc-messages-shell {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: stretch;
}

.fc-messages-shell[hidden] {
  display: none;
}

.fc-turn-rail {
  width: 18px;
  padding: 10px 0 10px 4px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  flex-shrink: 0;
}

.fc-turn-rail::-webkit-scrollbar {
  display: none;
}

.fc-turn-rail[hidden] {
  display: none;
}

.fc-turn-tick {
  width: 14px;
  min-height: 12px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}

.fc-turn-tick .turn-tick-bar {
  display: block;
  width: 3.5px;
  height: 10px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.52);
  transition: height 0.16s ease, width 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease;
}

.fc-root.dark .fc-turn-tick .turn-tick-bar {
  background: rgba(148, 163, 184, 0.36);
}

.fc-turn-tick:hover .turn-tick-bar,
.fc-turn-tick:focus-visible .turn-tick-bar {
  width: 4.5px;
  height: 12px;
  background: var(--text-sec);
}

.fc-turn-tick.is-active .turn-tick-bar {
  width: 5.5px;
  height: 5.5px;
  background: var(--blue);
  box-shadow: 0 0 0 2.5px var(--blue-soft), 0 0 8px rgba(0, 174, 236, 0.5);
}

.fc-turn-tick:focus-visible {
  outline: none;
}

.fc-turn-tip {
  position: fixed;
  z-index: 2147483420;
  max-width: min(260px, calc(100vw - 24px));
  padding: 7px 10px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  box-shadow: 0 10px 28px rgba(15, 23, 42, 0.24);
  pointer-events: none;
  font-size: 11.5px;
  line-height: 1.45;
}

.fc-root.dark .fc-turn-tip {
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.52);
}

.fc-turn-tip[hidden] {
  display: none;
}

.fc-turn-tip-head {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 2px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--blue);
}

.fc-turn-tip-img {
  padding: 0 4px;
  border-radius: 4px;
  background: var(--brand-soft);
  color: var(--brand);
  font-size: 9.5px;
  font-weight: 600;
}

.fc-turn-tip-text {
  color: var(--text);
  word-break: break-word;
}

/* 对话消息流 */
.fc-messages {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 10px 10px 10px 6px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  user-select: text;
}

.fc-msg.is-flash {
  box-shadow: 0 0 0 2.5px var(--blue), 0 4px 16px rgba(0, 174, 236, 0.35);
  transition: box-shadow 0.25s ease;
}

.fc-messages[hidden] {
  display: none;
}

.fc-empty-hint {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  padding: 14px 16px;
  font-size: 11.5px;
  line-height: 1.55;
  text-align: center;
  color: var(--text-muted);
}

.fc-empty-hint[hidden] {
  display: none;
}

.fc-msg {
  max-width: 92%;
  padding: 7px 10px;
  border-radius: 11px;
  font-size: 12.5px;
  line-height: 1.55;
  word-break: break-word;
}

.fc-msg.user {
  align-self: flex-end;
  background: var(--brand);
  color: #ffffff;
  border-bottom-right-radius: 3px;
}

.fc-msg.assistant {
  align-self: flex-start;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  color: var(--text);
  border-bottom-left-radius: 3px;
}

.fc-msg-images {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 5px;
}

.fc-msg-img-btn {
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.35);
  border-radius: 6px;
  background: transparent;
  overflow: hidden;
  cursor: zoom-in;
  display: block;
}

.fc-msg-img-thumb {
  display: block;
  max-width: 110px;
  max-height: 76px;
  object-fit: cover;
}

.fc-md p {
  margin: 0 0 6px;
}

.fc-md p:last-child {
  margin-bottom: 0;
}

.fc-md ul, .fc-md ol {
  margin: 4px 0;
  padding-left: 18px;
}

.fc-md li {
  margin: 2px 0;
}

.fc-md code {
  padding: 1px 4px;
  border-radius: 4px;
  background: rgba(128, 137, 150, 0.16);
  font-size: 11.5px;
}

.fc-md pre {
  margin: 6px 0;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.08);
  overflow-x: auto;
  font-size: 11.5px;
}

.fc-root.dark .fc-md pre {
  background: rgba(0, 0, 0, 0.35);
}

.fc-md .bili-ai-ts,
.fc-md .timestamp-btn {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  margin: 0 1px;
  border: 0;
  border-radius: 5px;
  background: var(--blue-soft);
  color: #0284c7;
  font-family: inherit;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
  cursor: pointer;
}

.fc-root.dark .fc-md .bili-ai-ts,
.fc-root.dark .fc-md .timestamp-btn {
  color: #38bdf8;
}

.fc-md .bili-ai-ts:hover,
.fc-md .timestamp-btn:hover {
  background: var(--blue);
  color: #ffffff;
}

.fc-cursor {
  display: inline-block;
  width: 6px;
  height: 13px;
  margin-left: 2px;
  vertical-align: text-bottom;
  background: var(--brand);
  animation: fc-blink 0.9s steps(1) infinite;
}

@keyframes fc-blink {
  50% { opacity: 0; }
}

/* 待发图片预览区 */
.fc-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px 0;
  flex-shrink: 0;
}

.fc-attachments[hidden] {
  display: none;
}

.fc-attach-item {
  position: relative;
  width: 56px;
  height: 44px;
  border-radius: 7px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
}

.fc-attach-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  cursor: pointer;
}

.fc-attach-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 15px;
  height: 15px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: rgba(15, 23, 42, 0.72);
  color: #ffffff;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}

.fc-attach-edit {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  padding: 1px 0;
  border: 0;
  background: rgba(15, 23, 42, 0.68);
  color: #ffffff;
  font-size: 9.5px;
  font-weight: 600;
  cursor: pointer;
}

/* 底部输入区 */
.fc-input-wrap {
  margin-top: auto;
  padding: 8px 10px 10px;
  border-top: 1px solid var(--border);
  flex-shrink: 0;
}

.fc-input-row {
  display: flex;
  align-items: flex-end;
  gap: 5px;
}

.fc-tool-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-subtle);
  color: var(--text-sec);
  cursor: pointer;
  flex-shrink: 0;
  transition: border-color 0.14s ease, color 0.14s ease, background 0.14s ease;
}

.fc-tool-btn:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--brand);
  background: var(--brand-soft);
}

.fc-tool-btn.has-images {
  border-color: var(--brand);
  color: var(--brand);
}

.fc-tool-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fc-img-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--brand);
  color: #ffffff;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 14px;
  text-align: center;
}

.fc-img-badge[hidden] {
  display: none;
}

.fc-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 32px;
  max-height: 80px;
  padding: 5px 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 20px;
  resize: none;
  overflow-y: hidden;
  overscroll-behavior: contain;
  user-select: text;
}

.fc-input:focus {
  outline: none;
  border-color: var(--brand);
  box-shadow: 0 0 0 2px var(--brand-soft);
}

.fc-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg);
  color: var(--text);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}

.fc-btn:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--brand);
}

.fc-btn-primary {
  height: 32px;
  padding: 0 11px;
  border-color: var(--brand);
  background: var(--brand);
  color: #ffffff;
}

.fc-btn-primary:hover:not(:disabled) {
  background: var(--brand-hover);
  border-color: var(--brand-hover);
  color: #ffffff;
}

.fc-btn-primary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.fc-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  z-index: 2147483410;
  padding: 6px 12px;
  border-radius: 999px;
  background: rgba(24, 25, 28, 0.9);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  pointer-events: none;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
}

.fc-toast[hidden] {
  display: none;
}

.fc-lightbox {
  position: fixed;
  inset: 0;
  z-index: 2147483450;
  background: rgba(15, 23, 42, 0.78);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px;
  pointer-events: auto;
}

.fc-lightbox img {
  max-width: min(92vw, 1100px);
  max-height: 82vh;
  border-radius: 10px;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
}
`;

export class FloatingChatWidget {
  private host: HTMLDivElement;
  private shadow: ShadowRoot;
  private root: HTMLDivElement;
  private pillEl: HTMLButtonElement;
  private pillDotEl: HTMLSpanElement;
  private panelEl: HTMLDivElement;
  private sizeBadgeEl: HTMLDivElement;
  private headerEl: HTMLDivElement;
  private badgeEl: HTMLSpanElement;
  private clearBtn: HTMLButtonElement;
  private collapseBtn: HTMLButtonElement;
  private statusCardEl: HTMLDivElement;
  private messagesShellEl: HTMLDivElement;
  private turnRailEl: HTMLElement;
  private turnTipEl: HTMLDivElement;
  private messagesEl: HTMLDivElement;
  private emptyHintEl: HTMLParagraphElement;
  private attachmentsEl: HTMLDivElement;
  private captureBtn: HTMLButtonElement;
  private imgBtn: HTMLButtonElement;
  private imgBadgeEl: HTMLSpanElement;
  private fileInputEl: HTMLInputElement;
  private inputEl: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private toastEl: HTMLDivElement;
  private lightboxEl: HTMLDivElement | null = null;

  private mounted = false;
  private enabled = true;
  private visible = false;
  private expanded = false;
  private isDark = false;
  private idleOpacity = DEFAULT_FLOATING_CHAT_OPACITY;
  private pos: FloatingChatPos = { ...DEFAULT_FLOATING_CHAT_POS };
  private lastPillRenderedPos: FloatingChatPos = { ...DEFAULT_FLOATING_CHAT_POS };
  private size: FloatingChatSize | null = null;
  private toastTimer: number | null = null;

  private chatHistory: ChatTurn[] = [];
  private chatStreamingText: string | null = null;
  private chatStatusText = '';
  private chatRenderDeferred = false;
  private activeTurnIndex = -1;
  private railJumpLockUntil = 0;
  private railScrollRafPending = false;
  private hasUnread = false;
  private summaryStatus: FloatingChatSummaryStatus = { kind: 'idle' };
  private pendingImages: string[] = [];
  private imageEditGeneration = 0;
  private suppressPillClick = false;
  private suppressPillClickTimer: number | null = null;

  private callbacks: FloatingChatCallbacks;

  constructor(callbacks: FloatingChatCallbacks) {
    this.callbacks = callbacks;

    this.host = document.createElement('div');
    this.host.id = FLOATING_CHAT_HOST_ID;
    this.host.style.cssText =
      'position: fixed; top: 0; left: 0; width: 0; height: 0; pointer-events: none; z-index: 2147483400;';
    this.shadow = this.host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = FLOATING_CHAT_CSS;
    this.shadow.appendChild(styleEl);

    this.root = document.createElement('div');
    this.root.className = 'fc-root is-hidden';
    this.root.innerHTML = `
      <button type="button" class="fc-pill" id="fc-pill" aria-label="打开视频提问悬浮窗（快捷键 Alt+Q，可拖动调整位置）" title="点击提问（Alt + Q）· 拖动调整位置">
        ${SPARKLE_CHAT_SVG}
        <span class="fc-pill-label">提问</span>
        <span class="fc-pill-dot" id="fc-pill-dot" hidden></span>
      </button>

      <div class="fc-panel" id="fc-panel" role="dialog" aria-label="视频提问悬浮窗" hidden>
        <div class="fc-resize-handle fc-resize-n" data-fc-resize="n" title="拖动调整高度"></div>
        <div class="fc-resize-handle fc-resize-s" data-fc-resize="s" title="拖动调整高度"></div>
        <div class="fc-resize-handle fc-resize-w" data-fc-resize="w" title="拖动调整宽度"></div>
        <div class="fc-resize-handle fc-resize-e" data-fc-resize="e" title="拖动调整宽度"></div>
        <div class="fc-resize-handle fc-resize-nw" data-fc-resize="nw" title="拖动缩放窗口"></div>
        <div class="fc-resize-handle fc-resize-ne" data-fc-resize="ne" title="拖动缩放窗口"></div>
        <div class="fc-resize-handle fc-resize-sw" data-fc-resize="sw" title="拖动缩放窗口"></div>
        <div class="fc-resize-handle fc-resize-se" data-fc-resize="se" title="拖动缩放窗口"></div>
        <div class="fc-size-badge" id="fc-size-badge" aria-hidden="true" hidden></div>
        <div class="fc-header" id="fc-header" title="拖动移动位置 · 四边/四角可自由缩放 · 双击复位">
          <div class="fc-title-wrap">
            <span class="fc-title-icon">${SPARKLE_CHAT_SVG}</span>
            <span class="fc-title">视频提问</span>
            <span class="fc-badge" id="fc-badge" hidden></span>
          </div>
          <div class="fc-header-actions">
            <button type="button" class="fc-icon-btn" id="fc-clear-btn" title="清空当前视频追问对话" hidden>清空</button>
            <button type="button" class="fc-icon-btn" id="fc-collapse-btn" title="收起为悬浮球（Esc）" aria-label="收起为悬浮球">−</button>
          </div>
        </div>

        <div class="fc-status-card" id="fc-status-card" hidden></div>
        <p class="fc-empty-hint" id="fc-empty-hint" hidden>基于当前视频字幕与总结回答，支持截当前画面或粘贴图片提问（Alt + Q 快速开关）。</p>
        <div class="fc-messages-shell" id="fc-messages-shell" hidden>
          <nav class="fc-turn-rail" id="fc-turn-rail" aria-label="追问轮次导航" hidden></nav>
          <div class="fc-messages" id="fc-messages" hidden></div>
        </div>

        <div class="fc-attachments" id="fc-attachments" hidden></div>
        <div class="fc-input-wrap">
          <div class="fc-input-row">
            <button type="button" class="fc-tool-btn" id="fc-capture-btn" title="截取当前播放画面加入提问（不打断播放）" aria-label="截取当前画面">
              ${CAMERA_SVG}
            </button>
            <button type="button" class="fc-tool-btn" id="fc-img-btn" title="添加本地图片或 Ctrl+V 粘贴截图（最多 4 张，点击可编辑标注）" aria-label="添加图片">
              ${IMAGE_SVG}
              <span class="fc-img-badge" id="fc-img-badge" hidden>0</span>
            </button>
            <textarea
              id="fc-input"
              class="fc-input"
              rows="1"
              placeholder="输入你的问题…"
              title="支持截当前画面或 Ctrl+V 粘贴图片（Alt + Q 快速开关）"
            ></textarea>
            <button type="button" class="fc-btn fc-btn-primary" id="fc-send-btn">追问</button>
          </div>
        </div>
      </div>

      <div class="fc-turn-tip" id="fc-turn-tip" role="tooltip" hidden></div>
      <div class="fc-toast" id="fc-toast" role="status" aria-live="polite" hidden></div>
    `;
    this.shadow.appendChild(this.root);

    // 隐藏文件选择框挂在 this.root 之外，避免被 isTrusted capture 拦截器挡住程序化 trigger
    this.fileInputEl = document.createElement('input');
    this.fileInputEl.type = 'file';
    this.fileInputEl.accept = 'image/png,image/jpeg,image/webp,image/gif,image/bmp';
    this.fileInputEl.multiple = true;
    this.fileInputEl.style.display = 'none';
    this.shadow.appendChild(this.fileInputEl);

    this.pillEl = this.root.querySelector('#fc-pill')!;
    this.pillDotEl = this.root.querySelector('#fc-pill-dot')!;
    this.panelEl = this.root.querySelector('#fc-panel')!;
    this.sizeBadgeEl = this.root.querySelector('#fc-size-badge')!;
    this.headerEl = this.root.querySelector('#fc-header')!;
    this.badgeEl = this.root.querySelector('#fc-badge')!;
    this.clearBtn = this.root.querySelector('#fc-clear-btn')!;
    this.collapseBtn = this.root.querySelector('#fc-collapse-btn')!;
    this.statusCardEl = this.root.querySelector('#fc-status-card')!;
    this.messagesShellEl = this.root.querySelector('#fc-messages-shell')!;
    this.turnRailEl = this.root.querySelector('#fc-turn-rail')!;
    this.turnTipEl = this.root.querySelector('#fc-turn-tip')!;
    this.messagesEl = this.root.querySelector('#fc-messages')!;
    this.emptyHintEl = this.root.querySelector('#fc-empty-hint')!;
    this.attachmentsEl = this.root.querySelector('#fc-attachments')!;
    this.captureBtn = this.root.querySelector('#fc-capture-btn')!;
    this.imgBtn = this.root.querySelector('#fc-img-btn')!;
    this.imgBadgeEl = this.root.querySelector('#fc-img-badge')!;
    this.inputEl = this.root.querySelector('#fc-input')!;
    this.sendBtn = this.root.querySelector('#fc-send-btn')!;
    this.toastEl = this.root.querySelector('#fc-toast')!;

    this.bindEvents();
    this.loadSavedPosition();
  }

  public mount(): void {
    if (!this.mounted) {
      this.mounted = true;
      window.addEventListener('resize', this.handleViewportChange);
      document.addEventListener('selectionchange', this.handleSelectionChange);
    }
    this.syncMountTarget();
    this.syncVisibility();
  }

  public syncMountTarget(): void {
    if (!this.mounted) return;
    const parent = resolveTopLayerHostParent(
      document.fullscreenElement,
      canMutateBiliAppDom({ requireVideoReady: true }),
      document.documentElement
    );
    if (this.host.parentNode !== parent) {
      parent.appendChild(this.host);
    }
    this.applyPosition();
  }

  public refreshPosition(): void {
    if (!this.mounted) return;
    this.applyPosition();
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.expanded = false;
      this.dismissLightbox();
    }
    this.syncVisibility();
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) {
      this.expanded = false;
      this.dismissLightbox();
    }
    this.syncVisibility();
  }

  public setDarkTheme(dark: boolean): void {
    this.isDark = dark;
    this.root.classList.toggle('dark', dark);
  }

  public setIdleOpacity(opacity: number): void {
    this.idleOpacity = normalizeFloatingChatOpacity(opacity);
    this.root.style.setProperty('--fc-idle-opacity', String(this.idleOpacity));
  }

  public isExpanded(): boolean {
    return this.expanded && this.enabled && this.visible;
  }

  public expand(): void {
    if (!this.enabled || !this.visible) return;
    const wasExpanded = this.expanded;
    this.expanded = true;
    this.hasUnread = false;
    this.pillEl.hidden = true;
    this.panelEl.hidden = false;
    this.syncPillState();
    this.renderStatusAndMessages();
    this.applyPosition();
    this.syncInputSize();
    if (!this.messagesEl.hidden) {
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
      this.updateActiveTurnFromScroll();
    }
    if (!wasExpanded) {
      this.callbacks.onExpand();
    }
    window.setTimeout(() => {
      if (this.expanded) {
        this.inputEl.focus();
      }
    }, 30);
  }

  public collapse(): void {
    if (!this.expanded) return;
    this.expanded = false;
    this.hideTurnTip();
    this.dismissLightbox();
    this.panelEl.hidden = true;
    this.pillEl.hidden = false;
    this.syncPillState();
    this.applyPosition();
    this.callbacks.onCollapse();
  }

  public toggle(): void {
    if (this.isExpanded()) {
      this.collapse();
    } else {
      this.expand();
    }
  }

  public setSummaryStatus(status: FloatingChatSummaryStatus): void {
    const prevKind = this.summaryStatus.kind;
    this.summaryStatus = status;
    this.renderStatusAndMessages();
    this.syncControls();
    this.syncPillState();
    this.applyPosition();
    if (prevKind !== 'ready' && status.kind === 'ready' && this.expanded) {
      this.showToast('总结已完成，现在可以直接提问');
      window.setTimeout(() => {
        if (this.expanded) this.inputEl.focus();
      }, 20);
    }
  }

  public setChatState(
    history: ChatTurn[],
    streamingText: string | null,
    statusText = ''
  ): void {
    const wasStreaming = this.chatStreamingText !== null;
    this.chatHistory = history;
    this.chatStreamingText = streamingText;
    this.chatStatusText = statusText;
    if (wasStreaming && streamingText === null && !this.expanded && history.length > 0) {
      this.hasUnread = true;
    }
    this.renderMessagesOnly();
    this.syncControls();
    this.syncPillState();
    if (this.expanded) {
      this.applyPosition();
    }
  }

  public resetForVideoChange(): void {
    this.chatHistory = [];
    this.chatStreamingText = null;
    this.chatStatusText = '';
    this.activeTurnIndex = -1;
    this.hasUnread = false;
    this.summaryStatus = { kind: 'idle' };
    this.hideTurnTip();
    this.inputEl.value = '';
    this.syncInputSize();
    this.clearPendingImages();
    this.dismissLightbox();
    if (this.expanded) {
      this.expanded = false;
      this.panelEl.hidden = true;
      this.pillEl.hidden = false;
    }
    this.renderStatusAndMessages();
    this.syncControls();
    this.syncPillState();
  }

  public restoreDraft(question: string, images?: string[]): void {
    if (!this.inputEl.value.trim() && question.trim() && question !== DEFAULT_CHAT_IMAGE_PROMPT) {
      this.inputEl.value = question;
      this.syncInputSize();
    }
    if (this.pendingImages.length === 0 && images && images.length > 0) {
      const safeImgs = images
        .filter((src) => typeof src === 'string' && SAFE_CHAT_IMAGE_DATA_URL.test(src.trim()))
        .slice(0, MAX_CHAT_IMAGES_PER_TURN);
      if (safeImgs.length > 0) {
        this.pendingImages = safeImgs;
        this.imageEditGeneration += 1;
        this.renderPendingImages();
      }
    }
  }

  public dismissLightbox(): boolean {
    if (!this.lightboxEl) return false;
    this.lightboxEl.remove();
    this.lightboxEl = null;
    return true;
  }

  public showToast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.hidden = false;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.hidden = true;
      this.toastTimer = null;
    }, 2400);
  }

  private syncVisibility(): void {
    const show = this.enabled && this.visible;
    this.root.classList.toggle('is-hidden', !show);
    if (show) {
      this.pillEl.hidden = this.expanded;
      this.panelEl.hidden = !this.expanded;
      this.syncPillState();
      this.applyPosition();
    }
  }

  private syncPillState(): void {
    const busy = this.chatStreamingText !== null || this.summaryStatus.kind === 'loading';
    this.pillEl.classList.toggle('is-busy', busy);
    this.pillEl.classList.toggle('has-unread', !busy && this.hasUnread);
    this.pillDotEl.hidden = !busy && !this.hasUnread;
  }

  private syncControls(): void {
    const isChatBusy = this.chatStreamingText !== null;
    const isSummarizing = this.summaryStatus.kind === 'loading';
    const ready = this.summaryStatus.kind === 'ready';
    const rounds = buildChatTurnRailItems(this.chatHistory).length;

    this.clearBtn.hidden = this.chatHistory.length === 0 || isChatBusy;
    if (isChatBusy) {
      this.badgeEl.hidden = false;
      this.badgeEl.textContent = '回答中…';
    } else if (isSummarizing) {
      this.badgeEl.hidden = false;
      this.badgeEl.textContent = '总结中…';
    } else if (rounds > 0) {
      this.badgeEl.hidden = false;
      this.badgeEl.textContent = `${rounds} 轮`;
    } else {
      this.badgeEl.hidden = true;
    }

    this.sendBtn.disabled = isChatBusy || isSummarizing;
    this.imgBtn.disabled = isChatBusy;
    this.captureBtn.disabled = isChatBusy;

    if (isChatBusy) {
      this.sendBtn.textContent = '回答中…';
    } else if (isSummarizing) {
      this.sendBtn.textContent = '总结中…';
    } else if (!ready) {
      this.sendBtn.textContent = '总结并提问';
    } else {
      this.sendBtn.textContent = '追问';
    }
  }

  private renderStatusAndMessages(): void {
    const s = this.summaryStatus;
    if (s.kind === 'ready') {
      this.statusCardEl.hidden = true;
      this.statusCardEl.className = 'fc-status-card';
      this.statusCardEl.innerHTML = '';
    } else if (s.kind === 'loading') {
      this.statusCardEl.hidden = false;
      this.statusCardEl.className = 'fc-status-card is-loading';
      this.statusCardEl.innerHTML = `
        <div class="fc-status-head">
          <span class="fc-spinner" aria-hidden="true"></span>
          <span>正在总结本视频上下文…</span>
        </div>
        <div class="fc-status-desc">${escapeHtml(s.message || '正在读取字幕并生成摘要，完成后即可直接发送下方问题')}</div>
        <div class="fc-status-actions">
          <button type="button" class="fc-btn" data-fc-act="open-drawer">查看完整抽屉</button>
        </div>
      `;
    } else if (s.kind === 'need_fallback') {
      this.statusCardEl.hidden = false;
      this.statusCardEl.className = 'fc-status-card';
      this.statusCardEl.innerHTML = `
        <div class="fc-status-head">需要确认材料来源</div>
        <div class="fc-status-desc">${escapeHtml(s.message || '该视频暂未取到字幕，请打开完整抽屉选择无字幕预览或语音转写。')}</div>
        <div class="fc-status-actions">
          <button type="button" class="fc-btn" data-fc-act="open-drawer">打开抽屉处理</button>
        </div>
      `;
    } else if (s.kind === 'no_config') {
      this.statusCardEl.hidden = false;
      this.statusCardEl.className = 'fc-status-card is-error';
      this.statusCardEl.innerHTML = `
        <div class="fc-status-head">尚未配置 AI 模型</div>
        <div class="fc-status-desc">${escapeHtml(s.message || '请先前往设置页配置有效的 API 接口与模型。')}</div>
        <div class="fc-status-actions">
          <button type="button" class="fc-btn" data-fc-act="open-options">去配置模型</button>
        </div>
      `;
    } else if (s.kind === 'error') {
      this.statusCardEl.hidden = false;
      this.statusCardEl.className = 'fc-status-card is-error';
      this.statusCardEl.innerHTML = `
        <div class="fc-status-head">总结上下文准备失败</div>
        <div class="fc-status-desc">${escapeHtml(s.message)}</div>
        <div class="fc-status-actions">
          <button type="button" class="fc-btn" data-fc-act="retry-summary">重试总结</button>
          <button type="button" class="fc-btn" data-fc-act="open-drawer">查看抽屉</button>
        </div>
      `;
    } else {
      this.statusCardEl.hidden = false;
      this.statusCardEl.className = 'fc-status-card';
      this.statusCardEl.innerHTML = `
        <div class="fc-status-head">尚未生成本视频总结</div>
        <div class="fc-status-desc">点击下方按钮即可一键总结本视频上下文，完成后立即开启提问。</div>
        <div class="fc-status-actions">
          <button type="button" class="fc-btn" data-fc-act="retry-summary">一键总结</button>
        </div>
      `;
    }

    this.renderMessagesOnly();
    this.syncControls();
  }

  private renderMessagesOnly(): void {
    const hasChat = this.chatHistory.length > 0 || this.chatStreamingText !== null;
    this.emptyHintEl.hidden = hasChat || this.summaryStatus.kind !== 'ready';
    if (!hasChat) {
      this.messagesShellEl.hidden = true;
      this.messagesEl.hidden = true;
      this.messagesEl.innerHTML = '';
      this.turnRailEl.hidden = true;
      this.turnRailEl.innerHTML = '';
      this.hideTurnTip();
      this.activeTurnIndex = -1;
      this.chatRenderDeferred = false;
      return;
    }

    if (this.hasTextSelectionInside(this.messagesEl)) {
      this.chatRenderDeferred = true;
      return;
    }
    this.chatRenderDeferred = false;

    const shouldStickBottom =
      this.messagesEl.hidden ||
      this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight < 64;

    const railItems = buildChatTurnRailItems(this.chatHistory);
    let userTurnCounter = 0;
    const turnsHtml = this.chatHistory
      .map((turn, turnIdx) => {
        if (turn.role === 'user') {
          const uIdx = userTurnCounter;
          userTurnCounter += 1;
          const safeImgs = (turn.images ?? []).filter(
            (src): src is string => typeof src === 'string' && SAFE_CHAT_IMAGE_DATA_URL.test(src.trim())
          );
          const imgsHtml =
            safeImgs.length > 0
              ? `<div class="fc-msg-images">${safeImgs
                  .map(
                    (src, imgIdx) =>
                      `<button type="button" class="fc-msg-img-btn" data-fc-preview-turn="${turnIdx}" data-fc-preview-img="${imgIdx}" title="点击放大查看"><img class="fc-msg-img-thumb" src="${escapeHtml(src)}" alt="附带图片 ${imgIdx + 1}" /></button>`
                  )
                  .join('')}</div>`
              : '';
          return `<div class="fc-msg user" data-fc-user-turn="${uIdx}">${imgsHtml}<div>${escapeHtml(turn.content)}</div></div>`;
        }
        return `<div class="fc-msg assistant"><div class="fc-md">${renderMarkdown(turn.content)}</div></div>`;
      })
      .join('');

    const streamingHtml =
      this.chatStreamingText !== null
        ? `<div class="fc-msg assistant"><div class="fc-md">${
            this.chatStreamingText
              ? renderMarkdown(this.chatStreamingText)
              : `<span style="color: var(--text-muted);">${escapeHtml(this.chatStatusText || '正在思考回答…')}</span>`
          }<span class="fc-cursor" aria-hidden="true"></span></div></div>`
        : '';

    this.messagesShellEl.hidden = false;
    this.messagesEl.hidden = false;
    this.messagesEl.innerHTML = `${turnsHtml}${streamingHtml}`;

    if (railItems.length > 0) {
      if (this.activeTurnIndex < 0 || this.activeTurnIndex >= railItems.length || shouldStickBottom) {
        this.activeTurnIndex = railItems.length - 1;
      }
      this.turnRailEl.hidden = false;
      this.turnRailEl.innerHTML = renderChatTurnRailButtonsHtml(railItems, {
        className: 'fc-turn-tick',
        dataAttr: 'data-fc-rail-turn',
        activeIndex: this.activeTurnIndex
      });
    } else {
      this.turnRailEl.hidden = true;
      this.turnRailEl.innerHTML = '';
      this.hideTurnTip();
    }

    if (shouldStickBottom) {
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    }
    this.updateActiveTurnFromScroll();
  }

  private updateActiveTurnFromScroll(): void {
    if (Date.now() < this.railJumpLockUntil) return;
    if (this.turnRailEl.hidden || this.messagesEl.hidden) return;
    const nodes = Array.from(this.messagesEl.querySelectorAll<HTMLElement>('[data-fc-user-turn]'));
    if (nodes.length === 0) return;
    const boxRect = this.messagesEl.getBoundingClientRect();
    const positions = nodes.map((el) => ({
      index: Number(el.dataset.fcUserTurn),
      top: el.getBoundingClientRect().top - boxRect.top
    }));
    const nextActive = findActiveTurnIndex(positions, 0, 48);
    if (nextActive < 0) return;
    this.activeTurnIndex = nextActive;
    this.turnRailEl.querySelectorAll<HTMLButtonElement>('.fc-turn-tick').forEach((btn) => {
      const idx = Number(btn.dataset.fcRailTurn);
      const isActive = idx === nextActive;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-current', isActive ? 'true' : 'false');
    });
  }

  private showTurnTip(tick: HTMLButtonElement): void {
    const label = tick.dataset.turnLabel || '';
    const preview = tick.dataset.turnPreview || '';
    const hasImg = tick.dataset.turnImages === '1';
    this.turnTipEl.innerHTML = `
      <div class="fc-turn-tip-head">
        <span>${escapeHtml(label)}</span>
        ${hasImg ? '<span class="fc-turn-tip-img">含图片</span>' : ''}
      </div>
      <div class="fc-turn-tip-text">${escapeHtml(preview)}</div>
    `;
    this.turnTipEl.hidden = false;
    const rect = tick.getBoundingClientRect();
    const tipRect = this.turnTipEl.getBoundingClientRect();
    const { vw, vh } = this.getLayoutViewportSize();
    const tipW = tipRect.width || 220;
    const tipH = tipRect.height || 48;
    // 优先放在悬浮窗左侧外沿（不遮消息正文），靠左贴边时自动翻到刻度右侧
    const panelRect = this.panelEl.getBoundingClientRect();
    let left = panelRect.left - tipW - 8;
    if (left < 10) {
      left = Math.min(vw - tipW - 10, rect.right + 10);
    }
    const top = Math.max(10, Math.min(vh - tipH - 10, rect.top + rect.height / 2 - tipH / 2));
    this.turnTipEl.style.left = `${Math.round(left)}px`;
    this.turnTipEl.style.top = `${Math.round(top)}px`;
  }

  private hideTurnTip(): void {
    this.turnTipEl.hidden = true;
  }

  private jumpToUserTurn(turnIndex: number): void {
    const target = this.messagesEl.querySelector<HTMLElement>(`[data-fc-user-turn="${turnIndex}"]`);
    if (!target) return;
    this.activeTurnIndex = turnIndex;
    this.railJumpLockUntil = Date.now() + 650;
    this.turnRailEl.querySelectorAll<HTMLButtonElement>('.fc-turn-tick').forEach((btn) => {
      const active = Number(btn.dataset.fcRailTurn) === turnIndex;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-current', active ? 'true' : 'false');
    });
    const boxRect = this.messagesEl.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const nextTop = this.messagesEl.scrollTop + (targetRect.top - boxRect.top) - 10;
    this.messagesEl.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
    target.classList.remove('is-flash');
    void target.offsetWidth;
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 1200);
    this.hideTurnTip();
  }

  private hasTextSelectionInside(container: HTMLElement): boolean {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    return container.contains(sel.anchorNode) || container.contains(sel.focusNode);
  }

  private renderPendingImages(): void {
    const count = this.pendingImages.length;
    this.imgBtn.classList.toggle('has-images', count > 0);
    this.imgBadgeEl.hidden = count === 0;
    this.imgBadgeEl.textContent = String(count);

    if (count === 0) {
      this.attachmentsEl.hidden = true;
      this.attachmentsEl.innerHTML = '';
      return;
    }

    this.attachmentsEl.hidden = false;
    this.attachmentsEl.innerHTML = this.pendingImages
      .map(
        (src, idx) => `
          <div class="fc-attach-item">
            <img class="fc-attach-thumb" src="${escapeHtml(src)}" alt="待发送图片 ${idx + 1}" data-fc-img-act="edit" data-fc-img-idx="${idx}" title="点击编辑标注或裁剪" />
            <button type="button" class="fc-attach-remove" data-fc-img-act="remove" data-fc-img-idx="${idx}" title="移除图片" aria-label="移除图片 ${idx + 1}">×</button>
            <button type="button" class="fc-attach-edit" data-fc-img-act="edit" data-fc-img-idx="${idx}">编辑</button>
          </div>
        `
      )
      .join('');
    this.applyPosition();
  }

  private clearPendingImages(): void {
    this.pendingImages = [];
    this.imageEditGeneration += 1;
    this.renderPendingImages();
  }

  private syncInputSize(): void {
    this.inputEl.style.height = '32px';
    if (!this.inputEl.value) {
      this.inputEl.style.overflowY = 'hidden';
      return;
    }
    const rawH = this.inputEl.scrollHeight;
    const nextH = Math.min(80, Math.max(32, rawH));
    this.inputEl.style.height = `${nextH}px`;
    this.inputEl.style.overflowY = rawH > 80 ? 'auto' : 'hidden';
  }

  private loadSavedPosition(): void {
    try {
      void chrome.storage.local
        .get([FLOATING_CHAT_POS_STORAGE_KEY, FLOATING_CHAT_SIZE_STORAGE_KEY])
        .then((res) => {
          const savedPos = res[FLOATING_CHAT_POS_STORAGE_KEY] as Partial<FloatingChatPos> | undefined;
          if (
            savedPos &&
            typeof savedPos.right === 'number' &&
            Number.isFinite(savedPos.right) &&
            typeof savedPos.bottom === 'number' &&
            Number.isFinite(savedPos.bottom)
          ) {
            this.pos = { right: savedPos.right, bottom: savedPos.bottom };
          }
          const savedSize = res[FLOATING_CHAT_SIZE_STORAGE_KEY] as Partial<FloatingChatSize> | undefined;
          if (
            savedSize &&
            typeof savedSize.width === 'number' &&
            Number.isFinite(savedSize.width) &&
            typeof savedSize.height === 'number' &&
            Number.isFinite(savedSize.height)
          ) {
            this.size = { width: savedSize.width, height: savedSize.height };
          }
          this.applyPosition();
        });
    } catch {
      // 忽略异常回退默认位置
    }
  }

  private persistPosition(): void {
    try {
      void chrome.storage.local.set({ [FLOATING_CHAT_POS_STORAGE_KEY]: this.pos });
    } catch {
      // 忽略异常
    }
  }

  private persistSize(): void {
    try {
      if (this.size) {
        void chrome.storage.local.set({ [FLOATING_CHAT_SIZE_STORAGE_KEY]: this.size });
      } else {
        void chrome.storage.local.remove(FLOATING_CHAT_SIZE_STORAGE_KEY);
      }
    } catch {
      // 忽略异常
    }
  }

  private getLayoutViewportSize(): { vw: number; vh: number } {
    return {
      vw: document.documentElement.clientWidth || window.innerWidth,
      vh: document.documentElement.clientHeight || window.innerHeight
    };
  }

  private applyPosition(): void {
    const activeEl = this.expanded ? this.panelEl : this.pillEl;
    if (activeEl.hidden) return;
    const { vw, vh } = this.getLayoutViewportSize();
    if (this.expanded) {
      if (this.size) {
        const clampedSize = clampFloatingChatSize(this.size, vw, vh);
        this.panelEl.style.width = `${clampedSize.width}px`;
        this.panelEl.style.height = `${clampedSize.height}px`;
        this.panelEl.style.maxHeight = 'none';
      } else {
        this.panelEl.style.width = '';
        this.panelEl.style.height = '';
        this.panelEl.style.maxHeight = '';
      }
    }
    const rect = activeEl.getBoundingClientRect();
    const w =
      (this.expanded ? rect.width : this.pillEl.offsetWidth) ||
      (this.expanded ? Math.min(396, vw - 20) : 70);
    const h =
      (this.expanded ? rect.height : this.pillEl.offsetHeight) ||
      (this.expanded ? 180 : 36);
    const clamped = clampFloatingChatPos(this.pos, w, h, vw, vh);
    let nextRight = clamped.right;
    let nextBottom = clamped.bottom;

    // 兜底右下角「AI 总结」按钮（特殊页面未命中三连工具栏时挂载）位于 right:18, bottom:84，
    // 自动把收起态的「提问」悬浮球抬升到其上方，避免两个粉色按钮叠在一起挡住点击。
    if (!this.expanded && !document.fullscreenElement) {
      const dockBtn = document.querySelector<HTMLElement>('#bili-ai-summary-trigger-btn.bili-ai-fallback-dock');
      if (dockBtn) {
        const dockRect = dockBtn.getBoundingClientRect();
        if (dockRect.width > 0 && dockRect.height > 0) {
          const pillRightEdge = vw - nextRight;
          const pillLeftEdge = pillRightEdge - w;
          const pillBottomEdge = vh - nextBottom;
          const pillTopEdge = pillBottomEdge - h;
          const overlaps =
            pillLeftEdge < dockRect.right + 4 &&
            pillRightEdge > dockRect.left - 4 &&
            pillTopEdge < dockRect.bottom + 4 &&
            pillBottomEdge > dockRect.top - 4;
          if (overlaps) {
            const safeBottom = Math.round(vh - dockRect.top + 10);
            const raised = clampFloatingChatPos({ right: nextRight, bottom: safeBottom }, w, h, vw, vh);
            nextRight = raised.right;
            nextBottom = raised.bottom;
          }
        }
      }
    }

    if (!this.expanded) {
      const dock = detectFloatingChatEdgeDock({ right: nextRight, bottom: nextBottom }, w, vw);
      this.pillEl.classList.toggle('is-docked-right', dock === 'right');
      this.pillEl.classList.toggle('is-docked-left', dock === 'left');
      if (dock === 'right') {
        nextRight = 0;
        this.pillEl.style.left = '';
        this.pillEl.style.right = '0px';
      } else if (dock === 'left') {
        const dockW = this.pillEl.offsetWidth || w;
        nextRight = Math.max(0, Math.round(vw - dockW));
        this.pillEl.style.right = 'auto';
        this.pillEl.style.left = '0px';
      } else {
        this.pillEl.style.left = '';
        this.pillEl.style.right = `${nextRight}px`;
      }
      this.pillEl.style.bottom = `${nextBottom}px`;
      this.lastPillRenderedPos = { right: nextRight, bottom: nextBottom };
      return;
    }

    activeEl.style.left = '';
    activeEl.style.right = `${nextRight}px`;
    activeEl.style.bottom = `${nextBottom}px`;
  }

  private async compressImageFile(file: File): Promise<string> {
    const mimeOk =
      /^image\/(png|jpeg|jpg|webp|gif|bmp)$/i.test(file.type) ||
      (file.type === '' && /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name));
    if (!mimeOk) {
      throw new Error('仅支持 PNG、JPG、WebP、GIF 或 BMP 位图图片');
    }
    if (file.size > CHAT_IMAGE_MAX_BYTES) {
      throw new Error('图片体积过大（上限 15MB），请先裁剪或压缩');
    }
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('无法解码所选图片'));
        el.src = objectUrl;
      });
      const srcW = img.naturalWidth || img.width;
      const srcH = img.naturalHeight || img.height;
      if (!srcW || !srcH) throw new Error('图片尺寸无效');
      const scale = Math.min(1, CHAT_IMAGE_MAX_EDGE / Math.max(srcW, srcH));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(srcW * scale));
      canvas.height = Math.max(1, Math.round(srcH * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法初始化画布');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', CHAT_IMAGE_QUALITY);
      if (!SAFE_CHAT_IMAGE_DATA_URL.test(dataUrl)) throw new Error('图片编码失败');
      return dataUrl;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  private async appendImageFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    const startGen = this.imageEditGeneration;
    const remaining = MAX_CHAT_IMAGES_PER_TURN - this.pendingImages.length;
    if (remaining <= 0) {
      this.showToast(`每轮提问最多添加 ${MAX_CHAT_IMAGES_PER_TURN} 张图片`);
      return;
    }
    let added = 0;
    let firstErr = '';
    for (const file of files.slice(0, remaining)) {
      try {
        const dataUrl = await this.compressImageFile(file);
        if (this.imageEditGeneration !== startGen) return;
        if (this.pendingImages.length >= MAX_CHAT_IMAGES_PER_TURN) break;
        this.pendingImages.push(dataUrl);
        added += 1;
      } catch (err) {
        if (!firstErr) firstErr = err instanceof Error ? err.message : String(err);
      }
    }
    if (added > 0) {
      this.renderPendingImages();
      this.showToast(`已添加 ${added} 张图片，点击缩略图可编辑标注`);
    } else if (firstErr) {
      this.showToast(firstErr);
    }
  }

  private openImageEditor(idx: number): void {
    const src = this.pendingImages[idx];
    if (!src) return;
    const gen = this.imageEditGeneration;
    void openScreenshotImageEditor({
      dataUrl: src,
      darkTheme: this.isDark,
      saveLabel: '保存图片',
      onSave: (nextDataUrl) => {
        if (this.imageEditGeneration !== gen || this.pendingImages[idx] !== src) return;
        if (!SAFE_CHAT_IMAGE_DATA_URL.test(nextDataUrl)) {
          this.showToast('编辑结果格式无效，未保存');
          return;
        }
        this.pendingImages[idx] = nextDataUrl;
        this.renderPendingImages();
        this.showToast('图片编辑已应用');
      }
    });
  }

  private openImageLightbox(src: string): void {
    if (!SAFE_CHAT_IMAGE_DATA_URL.test(src.trim())) return;
    this.dismissLightbox();
    const box = document.createElement('div');
    box.className = 'fc-lightbox';
    box.innerHTML = `
      <img src="${escapeHtml(src)}" alt="附带图片放大预览" />
      <button type="button" class="fc-btn" data-fc-lb="close">关闭 (Esc)</button>
    `;
    box.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      if (target === box || target?.closest('[data-fc-lb="close"]')) {
        this.dismissLightbox();
      }
    });
    // 挂到 this.root 内以继承明暗 CSS 变量，并纳入 21 类 isTrusted 安全门拦截
    this.root.appendChild(box);
    this.lightboxEl = box;
  }

  private submitCurrentInput(): void {
    if (this.chatStreamingText !== null) return;
    if (this.summaryStatus.kind === 'loading') return;
    if (this.summaryStatus.kind !== 'ready') {
      this.callbacks.onRequestSummary();
      return;
    }
    const rawText = this.inputEl.value.trim();
    const images = this.pendingImages.length > 0 ? [...this.pendingImages] : undefined;
    if (!rawText && !images) return;
    const q = rawText || DEFAULT_CHAT_IMAGE_PROMPT;
    this.inputEl.value = '';
    this.syncInputSize();
    if (images) {
      this.clearPendingImages();
    }
    this.callbacks.onSendChat(q, images);
  }

  private handleViewportChange = (): void => {
    this.hideTurnTip();
    this.applyPosition();
  };

  private handleSelectionChange = (): void => {
    if (this.chatRenderDeferred && !this.hasTextSelectionInside(this.messagesEl)) {
      this.renderMessagesOnly();
    }
  };

  private attachDrag(
    handleEl: HTMLElement,
    opts: { onClick?: () => void; onDoubleClick?: () => void }
  ): void {
    handleEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (
        handleEl === this.headerEl &&
        (e.target as Element | null)?.closest('button, .fc-resize-handle')
      ) {
        return;
      }
      const startX = e.clientX;
      const startY = e.clientY;
      const activeEl = this.expanded ? this.panelEl : this.pillEl;
      const startRect = activeEl.getBoundingClientRect();
      const { vw: startVw, vh: startVh } = this.getLayoutViewportSize();
      const startRight =
        handleEl === this.pillEl ? this.lastPillRenderedPos.right : startVw - startRect.right;
      const startBottom =
        handleEl === this.pillEl ? this.lastPillRenderedPos.bottom : startVh - startRect.bottom;
      const pointerId = e.pointerId;
      let moved = false;

      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        // 忽略不支持指针捕获的合成事件
      }

      const onMove = (me: PointerEvent) => {
        const dx = me.clientX - startX;
        const dy = me.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < DRAG_MOVE_THRESHOLD_PX) return;
        moved = true;
        this.hideTurnTip();
        handleEl.classList.add('is-dragging');
        if (handleEl === this.pillEl) {
          this.pillEl.classList.remove('is-docked-right', 'is-docked-left');
          this.pillEl.style.left = '';
        }
        const elemW =
          (handleEl === this.pillEl ? this.pillEl.offsetWidth : activeEl.getBoundingClientRect().width) ||
          70;
        const elemH =
          (handleEl === this.pillEl ? this.pillEl.offsetHeight : activeEl.getBoundingClientRect().height) ||
          36;
        const { vw, vh } = this.getLayoutViewportSize();
        this.pos = clampFloatingChatPos(
          { right: startRight - dx, bottom: startBottom - dy },
          elemW,
          elemH,
          vw,
          vh
        );
        activeEl.style.right = `${this.pos.right}px`;
        activeEl.style.bottom = `${this.pos.bottom}px`;
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        try {
          if (handleEl.hasPointerCapture(pointerId)) {
            handleEl.releasePointerCapture(pointerId);
          }
        } catch {
          // 忽略释放失败
        }
        handleEl.classList.remove('is-dragging');
        if (moved) {
          if (handleEl === this.pillEl) {
            this.applyPosition();
          }
          this.persistPosition();
          if (handleEl === this.pillEl) {
            this.suppressPillClick = true;
            if (this.suppressPillClickTimer !== null) {
              window.clearTimeout(this.suppressPillClickTimer);
            }
            this.suppressPillClickTimer = window.setTimeout(() => {
              this.suppressPillClick = false;
              this.suppressPillClickTimer = null;
            }, 0);
          }
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    if (opts.onDoubleClick) {
      handleEl.addEventListener('dblclick', (e) => {
        if (
          handleEl === this.headerEl &&
          (e.target as Element | null)?.closest('button, .fc-resize-handle')
        ) {
          return;
        }
        e.preventDefault();
        opts.onDoubleClick?.();
      });
    }
  }

  private attachResize(): void {
    const handles = this.panelEl.querySelectorAll<HTMLElement>('[data-fc-resize]');
    handles.forEach((handle) => {
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !this.expanded) return;
        const dir = handle.dataset.fcResize as FloatingChatResizeDir | undefined;
        if (!dir) return;
        e.preventDefault();
        e.stopPropagation();
        this.hideTurnTip();

        const startX = e.clientX;
        const startY = e.clientY;
        const pointerId = e.pointerId;
        const rect = this.panelEl.getBoundingClientRect();
        const { vw: startVw, vh: startVh } = this.getLayoutViewportSize();
        const startPos: FloatingChatPos = {
          right: Math.round(startVw - rect.right),
          bottom: Math.round(startVh - rect.bottom)
        };
        const startSize: FloatingChatSize = {
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        };
        let resized = false;

        try {
          handle.setPointerCapture(pointerId);
        } catch {
          // 忽略合成事件
        }

        const onMove = (me: PointerEvent) => {
          const dx = me.clientX - startX;
          const dy = me.clientY - startY;
          if (!resized && Math.hypot(dx, dy) < 2) return;
          resized = true;
          this.panelEl.classList.add('is-resizing');
          const { vw, vh } = this.getLayoutViewportSize();
          const next = computeFloatingChatResize(dir, startPos, startSize, dx, dy, vw, vh);
          this.pos = next.pos;
          this.size = next.size;
          this.panelEl.style.right = `${next.pos.right}px`;
          this.panelEl.style.bottom = `${next.pos.bottom}px`;
          this.panelEl.style.width = `${next.size.width}px`;
          this.panelEl.style.height = `${next.size.height}px`;
          this.panelEl.style.maxHeight = 'none';
          this.sizeBadgeEl.textContent = `${next.size.width} × ${next.size.height}`;
          this.sizeBadgeEl.hidden = false;
        };

        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          try {
            if (handle.hasPointerCapture(pointerId)) {
              handle.releasePointerCapture(pointerId);
            }
          } catch {
            // 忽略释放失败
          }
          this.panelEl.classList.remove('is-resizing');
          this.sizeBadgeEl.hidden = true;
          if (resized) {
            this.persistPosition();
            this.persistSize();
          }
        };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });
    });
  }

  private resetPosition(): void {
    this.pos = { ...DEFAULT_FLOATING_CHAT_POS };
    this.size = null;
    this.applyPosition();
    this.persistPosition();
    this.persistSize();
    this.showToast('已复位位置与默认尺寸');
  }

  private bindEvents(): void {
    // 与抽屉一致的 21 类可信手势拦截：网页脚本无法通过伪造事件驱动提问、截帧或清空对话
    for (const type of [
      'click',
      'dblclick',
      'keydown',
      'keyup',
      'keypress',
      'change',
      'input',
      'beforeinput',
      'compositionstart',
      'compositionupdate',
      'compositionend',
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'mousedown',
      'mouseup',
      'wheel',
      'touchstart',
      'touchend',
      'contextmenu'
    ] as const) {
      this.root.addEventListener(
        type,
        (event) => {
          if (!event.isTrusted) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        },
        true
      );
    }

    // 防止点击悬浮窗内部冒泡到 B 站播放器触发播放/暂停，同时兼容键盘 Enter/Space 激活悬浮球
    this.pillEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.suppressPillClick) {
        this.suppressPillClick = false;
        if (this.suppressPillClickTimer !== null) {
          window.clearTimeout(this.suppressPillClickTimer);
          this.suppressPillClickTimer = null;
        }
        return;
      }
      this.expand();
    });
    // 全屏模式下宿主挂载在播放器容器内，拦截滚轮与指针事件向外冒泡，
    // 防止在提问框内滚动消息时误触发 B 站全屏音量加减、双击退出全屏或点击暂停。
    // 注意：刻意不拦截 pointermove / pointerup / pointercancel，以免影响 window 级拖动与缩放收尾。
    for (const type of [
      'wheel',
      'mousewheel',
      'pointerdown',
      'mousedown',
      'mouseup',
      'touchstart',
      'touchmove',
      'contextmenu'
    ] as const) {
      this.root.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
    }

    this.panelEl.addEventListener('click', (e) => e.stopPropagation());
    this.panelEl.addEventListener('dblclick', (e) => e.stopPropagation());

    this.attachDrag(this.pillEl, {});
    this.attachDrag(this.headerEl, {
      onDoubleClick: () => this.resetPosition()
    });
    this.attachResize();

    this.collapseBtn.addEventListener('click', () => this.collapse());
    this.clearBtn.addEventListener('click', () => {
      if (this.chatHistory.length === 0) return;
      if (!window.confirm('确定清空当前视频的追问对话吗？')) return;
      this.callbacks.onClearChat();
    });

    this.statusCardEl.addEventListener('click', (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLElement>('[data-fc-act]');
      if (!btn) return;
      const act = btn.dataset.fcAct;
      if (act === 'open-drawer') this.callbacks.onOpenFullDrawer();
      else if (act === 'open-options') this.callbacks.onOpenOptions();
      else if (act === 'retry-summary') this.callbacks.onRequestSummary();
    });

    this.messagesEl.addEventListener(
      'scroll',
      () => {
        this.hideTurnTip();
        if (this.railScrollRafPending) return;
        this.railScrollRafPending = true;
        window.requestAnimationFrame(() => {
          this.railScrollRafPending = false;
          this.updateActiveTurnFromScroll();
        });
      },
      { passive: true }
    );

    this.turnRailEl.addEventListener('click', (e) => {
      const tick = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-fc-rail-turn]');
      if (!tick) return;
      const idx = Number(tick.dataset.fcRailTurn);
      if (Number.isInteger(idx) && idx >= 0) {
        this.jumpToUserTurn(idx);
      }
    });
    this.turnRailEl.addEventListener('mouseover', (e) => {
      const tick = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-fc-rail-turn]');
      if (tick) this.showTurnTip(tick);
    });
    this.turnRailEl.addEventListener('mouseout', (e) => {
      const related = e.relatedTarget as Element | null;
      if (!related || !this.turnRailEl.contains(related)) {
        this.hideTurnTip();
      }
    });
    this.turnRailEl.addEventListener('focusin', (e) => {
      const tick = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-fc-rail-turn]');
      if (tick) this.showTurnTip(tick);
    });
    this.turnRailEl.addEventListener('focusout', () => this.hideTurnTip());
    this.turnRailEl.addEventListener('scroll', () => this.hideTurnTip(), { passive: true });

    this.messagesEl.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      if (!target) return;
      const timeBtn = target.closest<HTMLElement>('.timestamp-btn[data-seconds], [data-seconds]');
      if (timeBtn) {
        const sec = Number(timeBtn.dataset.seconds);
        if (Number.isFinite(sec)) {
          this.callbacks.onSeek(sec);
        }
        return;
      }
      const previewBtn = target.closest<HTMLElement>('[data-fc-preview-turn][data-fc-preview-img]');
      if (previewBtn) {
        const tIdx = Number(previewBtn.dataset.fcPreviewTurn);
        const iIdx = Number(previewBtn.dataset.fcPreviewImg);
        const src = this.chatHistory[tIdx]?.images?.[iIdx];
        if (src) this.openImageLightbox(src);
      }
    });

    this.captureBtn.addEventListener('click', () => {
      if (this.chatStreamingText !== null) return;
      if (this.pendingImages.length >= MAX_CHAT_IMAGES_PER_TURN) {
        this.showToast(`每轮提问最多添加 ${MAX_CHAT_IMAGES_PER_TURN} 张图片`);
        return;
      }
      void this.callbacks.onCaptureCurrentFrame().then((frame) => {
        if (!frame) return;
        if (!SAFE_CHAT_IMAGE_DATA_URL.test(frame.dataUrl)) {
          this.showToast('截帧格式不受支持');
          return;
        }
        if (this.pendingImages.length >= MAX_CHAT_IMAGES_PER_TURN) {
          this.showToast(`每轮提问最多添加 ${MAX_CHAT_IMAGES_PER_TURN} 张图片`);
          return;
        }
        this.pendingImages.push(frame.dataUrl);
        this.renderPendingImages();
        this.showToast(`已截取 ${frame.label} 画面，点击缩略图可裁剪标注`);
        this.inputEl.focus();
      });
    });

    this.imgBtn.addEventListener('click', () => {
      if (this.chatStreamingText !== null) return;
      if (this.pendingImages.length >= MAX_CHAT_IMAGES_PER_TURN) {
        this.showToast(`每轮提问最多添加 ${MAX_CHAT_IMAGES_PER_TURN} 张图片`);
        return;
      }
      const picker = this.fileInputEl as HTMLInputElement & { showPicker?: () => void };
      if (typeof picker.showPicker === 'function') {
        try {
          picker.showPicker();
          return;
        } catch {
          // 回退到 click()
        }
      }
      this.fileInputEl.click();
    });

    this.fileInputEl.addEventListener('change', () => {
      const files = this.fileInputEl.files ? Array.from(this.fileInputEl.files) : [];
      this.fileInputEl.value = '';
      if (files.length > 0) void this.appendImageFiles(files);
    });

    this.attachmentsEl.addEventListener('click', (e) => {
      const btn = (e.target as Element | null)?.closest<HTMLElement>('[data-fc-img-act]');
      if (!btn) return;
      const idx = Number(btn.dataset.fcImgIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.pendingImages.length) return;
      const act = btn.dataset.fcImgAct;
      if (act === 'remove') {
        this.pendingImages.splice(idx, 1);
        this.imageEditGeneration += 1;
        this.renderPendingImages();
      } else if (act === 'edit') {
        this.openImageEditor(idx);
      }
    });

    this.inputEl.addEventListener('focus', () => {
      if (this.expanded) {
        this.callbacks.onInputInteract?.();
      }
    });
    this.inputEl.addEventListener('input', (e) => {
      this.syncInputSize();
      if (e.isTrusted && this.expanded && this.inputEl.value.trim().length > 0) {
        this.callbacks.onInputInteract?.();
      }
    });

    this.inputEl.addEventListener('paste', (e) => {
      if (!e.isTrusted) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        void this.appendImageFiles(imageFiles);
      }
    });

    // 阻止输入框按键冒泡到 B 站播放器（防 Space 暂停、F 退全屏、方向键快进、M 静音、D 弹幕）
    this.inputEl.addEventListener('keydown', (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'q') {
        // Alt + Q 交由全局快捷键收起浮窗
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!this.dismissLightbox()) {
          this.collapse();
        }
        return;
      }
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submitCurrentInput();
      }
    });
    this.inputEl.addEventListener('keyup', (e) => {
      if (!(e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'q')) {
        e.stopPropagation();
      }
    });
    this.inputEl.addEventListener('keypress', (e) => e.stopPropagation());

    // 焦点停留在悬浮窗任意控件（按钮/消息区）时同样隔离播放器快捷键，避免按 Space/F/M/D/方向键误控视频
    this.panelEl.addEventListener('keydown', (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key.toLowerCase() === 'q' || e.key.toLowerCase() === 's')) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!this.dismissLightbox()) {
          this.collapse();
        }
        return;
      }
      e.stopPropagation();
    });
    this.panelEl.addEventListener('keyup', (e) => {
      if (!(e.altKey && !e.ctrlKey && !e.metaKey && (e.key.toLowerCase() === 'q' || e.key.toLowerCase() === 's'))) {
        e.stopPropagation();
      }
    });
    this.panelEl.addEventListener('keypress', (e) => e.stopPropagation());

    this.sendBtn.addEventListener('click', () => this.submitCurrentInput());
  }
}
