import { detectBiliDarkTheme } from './player';
import { getVideoKey, parseBiliVideoUrl } from './url';
import { escapeHtml, renderMarkdown } from '../shared/markdown';
import type { ClientPortMessage, ServerPortMessage, VideoIdentifier } from '../shared/types';

const BROWSE_HOST_ID = 'bili-ai-browse-assistant-host';

const COVER_SELECTORS = [
  '.bili-video-card__image',
  '.bili-video-card__cover',
  '.bili-cover-card',
  '.video-page-card-small .pic-box',
  '.small-item .cover',
  '.fav-video-list .cover',
  '.bili-watchlater-card .cover',
  '.watchlater-list .av-pic',
  '.bili-dyn-card-video__cover',
  '.video-list-item .pic-box'
].join(', ');

const SHADOW_CSS = `
:host {
  all: initial;
  font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', -apple-system, sans-serif;
}

.ba-root {
  --bg: #ffffff;
  --bg-subtle: #f6f7f9;
  --border: #e5e7eb;
  --text: #18191c;
  --text-sec: #50565f;
  --text-muted: #8b919a;
  --brand: #fb7299;
  --brand-hover: #f05c87;
  --brand-soft: rgba(251, 114, 153, 0.12);
  --blue: #00aeec;
  --shadow: 0 14px 40px rgba(15, 23, 42, 0.22);
}

.ba-root.dark {
  --bg: #171a20;
  --bg-subtle: #1f232b;
  --border: #2f3542;
  --text: #eef0f4;
  --text-sec: #b5bcc7;
  --text-muted: #7f8794;
  --shadow: 0 16px 44px rgba(0, 0, 0, 0.52);
}

.ba-root *,
.ba-root *::before,
.ba-root *::after {
  box-sizing: border-box;
}

/* 零侵入视频卡片悬停「AI 省流」单一浮动徽章（完全位于 Shadow DOM，绝不修改 #app 内部节点） */
.ba-hover-badge {
  position: fixed;
  top: -9999px;
  left: -9999px;
  z-index: 2147482950;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  background: rgba(24, 25, 28, 0.82);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  user-select: none;
  caret-color: transparent;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
  transition: opacity 0.14s ease, background-color 0.14s ease, transform 0.12s ease;
}

.ba-hover-badge.visible {
  opacity: 1;
  pointer-events: auto;
}

.ba-hover-badge:hover {
  background: #fb7299;
  border-color: #fb7299;
  transform: scale(1.04);
}

/* 3 秒防标题党速览浮层 */
.ba-popover {
  position: fixed;
  width: min(370px, 92vw);
  min-width: 280px;
  max-width: 94vw;
  max-height: 86vh;
  z-index: 2147483200;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow);
  display: none;
  flex-direction: column;
  overflow: hidden;
  pointer-events: auto;
}

.ba-popover.open {
  display: flex;
}

.ba-popover.dragging {
  user-select: none;
  opacity: 0.96;
}

.ba-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  caret-color: transparent;
  user-select: none;
}

.ba-popover .ba-pop-head {
  cursor: grab;
  touch-action: none;
}

.ba-popover.dragging .ba-pop-head {
  cursor: grabbing;
}

.ba-pop-drag-grip {
  display: inline-flex;
  align-items: center;
  color: var(--text-muted);
  font-size: 12px;
  letter-spacing: -1px;
  flex-shrink: 0;
}

.ba-pop-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ba-pop-body {
  flex: 1;
  min-height: 80px;
  padding: 12px 14px;
  overflow-y: auto;
  font-size: 12.5px;
  line-height: 1.65;
}

.ba-pop-resize-handle {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 16px;
  height: 16px;
  cursor: nwse-resize;
  touch-action: none;
  z-index: 6;
}

.ba-pop-resize-handle::after {
  content: '';
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 8px;
  height: 8px;
  border-right: 2px solid var(--text-muted);
  border-bottom: 2px solid var(--text-muted);
  border-radius: 0 0 2px 0;
  opacity: 0.55;
  transition: opacity 0.14s ease, border-color 0.14s ease;
}

.ba-pop-resize-handle:hover::after {
  opacity: 1;
  border-color: var(--brand);
}

.ba-batch-resize-handle {
  position: absolute;
  top: 0;
  left: -5px;
  width: 10px;
  height: 100%;
  cursor: ew-resize;
  touch-action: none;
  z-index: 12;
}

.ba-batch-resize-handle:hover {
  background: rgba(251, 114, 153, 0.25);
}

.ba-pop-body p {
  margin: 0 0 8px;
}

.ba-pop-body ul {
  margin: 0 0 8px;
  padding-left: 18px;
}

.ba-pop-body li {
  margin-bottom: 5px;
}

.ba-pop-body a {
  color: var(--blue);
  text-decoration: none;
}

.ba-pop-body a:hover {
  text-decoration: underline;
}

.ba-pop-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--border);
  background: var(--bg);
  caret-color: transparent;
  user-select: none;
}

/* 稍后再看 / 收藏夹批量清库存浮动按钮与侧边抽屉 */
.ba-batch-dock {
  position: fixed;
  right: 20px;
  bottom: 24px;
  z-index: 2147482900;
  display: none;
  align-items: center;
  gap: 6px;
  height: 38px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--brand);
  background: var(--brand);
  color: #ffffff;
  font-size: 12.5px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
  box-shadow: 0 8px 24px rgba(251, 114, 153, 0.36);
  pointer-events: auto;
  caret-color: transparent;
  user-select: none;
  transition: transform 0.14s ease, background-color 0.14s ease;
}

.ba-batch-dock.visible {
  display: inline-flex;
}

.ba-batch-dock:hover {
  background: var(--brand-hover);
  transform: translateY(-1px);
}

.ba-batch-drawer {
  position: fixed;
  top: 0;
  right: 0;
  width: min(460px, 94vw);
  height: 100vh;
  z-index: 2147483100;
  background: var(--bg);
  color: var(--text);
  border-left: 1px solid var(--border);
  box-shadow: -10px 0 36px rgba(15, 23, 42, 0.18);
  display: none;
  flex-direction: column;
  pointer-events: auto;
}

.ba-batch-drawer.open {
  display: flex;
}

.ba-batch-body {
  flex: 1;
  overflow-y: auto;
  padding: 14px 16px;
  font-size: 13px;
  line-height: 1.65;
}

.ba-batch-body h2 {
  font-size: 14.5px;
  margin: 14px 0 8px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--border);
}

.ba-batch-body h2:first-child {
  margin-top: 0;
}

.ba-batch-body ul,
.ba-batch-body ol {
  margin: 0 0 10px;
  padding-left: 18px;
}

.ba-batch-body li {
  margin-bottom: 6px;
}

.ba-batch-body a {
  color: var(--blue);
  text-decoration: none;
}

.ba-batch-body a:hover {
  text-decoration: underline;
}

.ba-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.ba-video-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ba-video-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  cursor: pointer;
}

.ba-video-item:hover {
  border-color: var(--brand);
}

.ba-video-item input {
  margin-top: 3px;
  accent-color: var(--brand);
  cursor: pointer;
}

.ba-video-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.4;
}

.ba-video-sub {
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 2px;
}

.ba-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  text-decoration: none;
}

.ba-btn:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--brand);
}

.ba-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.ba-btn-primary {
  background: var(--brand);
  border-color: var(--brand);
  color: #ffffff;
}

.ba-btn-primary:hover:not(:disabled) {
  background: var(--brand-hover);
  border-color: var(--brand-hover);
  color: #ffffff;
}

.ba-loading {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 12px;
  border-radius: 9px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  font-size: 12.5px;
  font-weight: 600;
}

.ba-spinner {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 2px solid var(--brand-soft);
  border-top-color: var(--brand);
  animation: ba-spin 0.8s linear infinite;
  flex-shrink: 0;
}

@keyframes ba-spin {
  to {
    transform: rotate(360deg);
  }
}
`;

export interface DiscoveredCardVideo {
  video: VideoIdentifier;
  videoKey: string;
  title: string;
  ownerName: string;
  url: string;
}

function isBatchEligibleUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.hostname === 'www.bilibili.com') {
      return u.pathname.startsWith('/list/watchlater') || u.pathname.startsWith('/watchlater');
    }
    if (u.hostname === 'space.bilibili.com') {
      return u.pathname.includes('/favlist') || u.pathname.includes('/lists');
    }
    return false;
  } catch {
    return false;
  }
}

function extractCardTitleAndOwner(anchor: HTMLAnchorElement, coverEl: HTMLElement): {
  title: string;
  ownerName: string;
} {
  const card =
    coverEl.closest<HTMLElement>(
      '.bili-video-card, .video-page-card-small, .small-item, .fav-video-item, .av-item, .bili-watchlater-card, .bili-dyn-card-video, .video-list-item, .list-item'
    ) ?? coverEl.parentElement;

  const titleEl = card?.querySelector<HTMLElement>(
    '.bili-video-card__info--tit, .bili-video-card__title, .title, .info .title, .bili-dyn-card-video__title, h3'
  );
  const ownerEl = card?.querySelector<HTMLElement>(
    '.bili-video-card__info--author, .bili-video-card__author, .up-name, .upname, .author, .name'
  );

  const rawTitle =
    titleEl?.getAttribute('title') ||
    titleEl?.textContent ||
    anchor.getAttribute('title') ||
    coverEl.querySelector('img')?.getAttribute('alt') ||
    '';

  const title = rawTitle.replace(/\s+/g, ' ').trim();
  const ownerName = (ownerEl?.textContent || '').replace(/\s+/g, ' ').trim();
  return { title: title || '哔哩哔哩视频', ownerName: ownerName || 'UP 主' };
}

interface HoveredCardTarget {
  cover: HTMLElement;
  anchor: HTMLAnchorElement;
  video: VideoIdentifier;
}

/**
 * 播放页之外（首页 / 搜索页 / 推荐流 / 个人空间收藏夹 / 稍后再看）的轻量 AI 助手：
 * 1. 全 UI（悬停徽章、3 秒速览浮层、批量清库存抽屉）100% 运行在 documentElement 下的独立 Shadow DOM 中，
 *    对 B 站 #app 内部 DOM 写入次数严格为 0，从根上杜绝干扰 Vue SSR 水合或重渲染；
 * 2. 鼠标悬停视频封面时在左上角浮现「✨ AI省流」图标，主动点击才触发 3 秒防标题党速览（零自动扫屏防风控）；
 * 3. 稍后再看与收藏夹页面提供「批量清库存」面板，支持勾选 2~10 个视频生成速读处置日报。
 */
export class BrowseAssistantController {
  private enabled = true;
  private host: HTMLDivElement | null = null;
  private root: HTMLDivElement | null = null;
  private hoverBadgeBtn: HTMLButtonElement | null = null;
  private popoverEl: HTMLDivElement | null = null;
  private popTitleEl: HTMLElement | null = null;
  private popBodyEl: HTMLElement | null = null;
  private popOpenLink: HTMLAnchorElement | null = null;
  private popCopyBtn: HTMLButtonElement | null = null;

  private batchDockBtn: HTMLButtonElement | null = null;
  private batchDrawerEl: HTMLDivElement | null = null;
  private batchBodyEl: HTMLElement | null = null;
  private batchFooterEl: HTMLElement | null = null;

  private hoveredTarget: HoveredCardTarget | null = null;
  private hoverHideTimer: number | null = null;
  private hoverRafPending = false;
  private lastPointerTarget: EventTarget | null = null;
  private isPointerOverBadge = false;

  private previewPort: chrome.runtime.Port | null = null;
  private batchPort: chrome.runtime.Port | null = null;
  private previewCache = new Map<string, string>();
  private currentPreviewMarkdown = '';

  private discoveredVideos: DiscoveredCardVideo[] = [];
  private selectedBatchKeys = new Set<string>();
  private batchMode: 'select' | 'loading' | 'streaming' | 'done' | 'error' = 'select';
  private batchStatusText = '';
  private batchMarkdown = '';
  private batchStreamRaf = false;
  private previewRenderDeferred = false;
  private batchRenderDeferred = false;
  private batchPendingFinal = false;
  private docListenersBound = false;
  private lastDragEndAt = 0;

  private onDocClickBound = (e: MouseEvent) => {
    if (!this.popoverEl?.classList.contains('open')) return;
    if (Date.now() - this.lastDragEndAt < 220) return;
    const target = e.target as Node | null;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (this.host && ((target && this.host.contains(target)) || path.includes(this.host))) {
      return;
    }
    this.closePopover();
  };

  private onDocKeyDownBound = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (this.popoverEl?.classList.contains('open')) {
      this.closePopover();
    } else if (this.batchDrawerEl?.classList.contains('open')) {
      this.closeBatchDrawer();
    }
  };

  private onPointerMoveBound = (e: PointerEvent) => {
    if (!this.enabled) return;
    this.lastPointerTarget = e.target;
    if (this.hoverRafPending) return;
    this.hoverRafPending = true;
    window.requestAnimationFrame(() => {
      this.hoverRafPending = false;
      this.evaluateHoveredTarget(this.lastPointerTarget);
    });
  };

  private onScrollOrResizeBound = (e: Event) => {
    if (e.type === 'resize' && this.popoverEl?.classList.contains('open')) {
      this.clampPopoverIntoViewport();
    }
    if (!this.hoveredTarget || !this.hoverBadgeBtn?.classList.contains('visible')) return;
    if (!document.contains(this.hoveredTarget.cover)) {
      this.hideHoverBadgeImmediate();
      return;
    }
    this.positionHoverBadge(this.hoveredTarget.cover);
  };

  public start(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.stop();
      return;
    }
    this.ensureMounted();
    this.syncBatchDockVisibility();
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.start(true);
    } else {
      this.stop();
    }
  }

  public onUrlChanged(): void {
    if (!this.enabled) return;
    this.closePopover();
    this.hideHoverBadgeImmediate();
    this.syncBatchDockVisibility();
  }

  public stop(): void {
    this.hideHoverBadgeImmediate();
    this.abortPreview();
    this.abortBatch();
    this.previewRenderDeferred = false;
    this.batchRenderDeferred = false;
    this.batchPendingFinal = false;
    if (this.docListenersBound) {
      document.removeEventListener('click', this.onDocClickBound);
      window.removeEventListener('keydown', this.onDocKeyDownBound);
      document.removeEventListener('pointermove', this.onPointerMoveBound);
      document.removeEventListener('selectionchange', this.onSelectionChangeBound);
      window.removeEventListener('scroll', this.onScrollOrResizeBound, true);
      window.removeEventListener('resize', this.onScrollOrResizeBound);
      this.docListenersBound = false;
    }
    this.host?.remove();
    this.host = null;
    this.root = null;
    this.hoverBadgeBtn = null;
  }

  private ensureMounted(): void {
    if (this.host && document.contains(this.host)) return;
    document.getElementById(BROWSE_HOST_ID)?.remove();

    const host = document.createElement('div');
    host.id = BROWSE_HOST_ID;
    host.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147482900;';
    const shadow = host.attachShadow({ mode: 'open' });

    const sStyle = document.createElement('style');
    sStyle.textContent = SHADOW_CSS;
    shadow.appendChild(sStyle);

    const root = document.createElement('div');
    root.className = `ba-root${detectBiliDarkTheme() ? ' dark' : ''}`;
    root.innerHTML = `
      <button type="button" class="ba-hover-badge" id="ba-hover-badge" title="3 秒 AI 省流速览 & 防标题党鉴定（不离开当前页）">✨ AI省流</button>

      <div class="ba-popover" id="ba-popover">
        <div class="ba-pop-head" id="ba-pop-drag-head" title="按住拖动移动位置">
          <span class="ba-pop-drag-grip" aria-hidden="true">⋮⋮</span>
          <span class="ba-pop-title" id="ba-pop-title">AI 3秒防标题党速览</span>
          <button type="button" class="ba-btn" id="ba-pop-close" style="padding:2px 7px;">×</button>
        </div>
        <div class="ba-pop-body" id="ba-pop-body"></div>
        <div class="ba-pop-foot">
          <a class="ba-btn" id="ba-pop-open" href="#" target="_blank" rel="noopener noreferrer">打开原视频 ↗</a>
          <button type="button" class="ba-btn" id="ba-pop-copy">复制速览</button>
        </div>
        <div class="ba-pop-resize-handle" id="ba-pop-resize-handle" title="拖拽调整浮窗大小"></div>
      </div>

      <button type="button" class="ba-batch-dock" id="ba-batch-dock" title="勾选多个待看/收藏视频，一键生成清库存速读日报">
        ✨ 批量清库存
      </button>

      <div class="ba-batch-drawer" id="ba-batch-drawer">
        <div class="ba-batch-resize-handle" id="ba-batch-resize-handle" title="左右拖动调整宽度"></div>
        <div class="ba-pop-head" style="padding:12px 16px;">
          <span class="ba-pop-title" style="font-size:14px;">稍后再看 / 收藏夹批量清库存</span>
          <button type="button" class="ba-btn" id="ba-batch-close">关闭</button>
        </div>
        <div class="ba-batch-body" id="ba-batch-body"></div>
        <div class="ba-pop-foot" id="ba-batch-foot" style="padding:10px 16px;"></div>
      </div>
    `;

    shadow.appendChild(root);
    document.documentElement.appendChild(host);

    this.host = host;
    this.root = root;
    this.hoverBadgeBtn = shadow.getElementById('ba-hover-badge') as HTMLButtonElement;
    this.popoverEl = shadow.getElementById('ba-popover') as HTMLDivElement;
    this.popTitleEl = shadow.getElementById('ba-pop-title') as HTMLElement;
    this.popBodyEl = shadow.getElementById('ba-pop-body') as HTMLElement;
    this.popOpenLink = shadow.getElementById('ba-pop-open') as HTMLAnchorElement;
    this.popCopyBtn = shadow.getElementById('ba-pop-copy') as HTMLButtonElement;

    this.hoverBadgeBtn.addEventListener('pointerenter', () => {
      this.isPointerOverBadge = true;
      this.clearHoverHideTimer();
    });
    this.hoverBadgeBtn.addEventListener('pointerleave', () => {
      this.isPointerOverBadge = false;
      this.scheduleHideHoverBadge();
    });
    this.hoverBadgeBtn.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    this.hoverBadgeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = this.hoveredTarget;
      if (!target || !this.hoverBadgeBtn) return;
      const { title, ownerName } = extractCardTitleAndOwner(target.anchor, target.cover);
      this.openQuickPreview(
        target.video,
        title,
        ownerName,
        target.anchor.href,
        this.hoverBadgeBtn.getBoundingClientRect()
      );
    });

    this.batchDockBtn = shadow.getElementById('ba-batch-dock') as HTMLButtonElement;
    this.batchDrawerEl = shadow.getElementById('ba-batch-drawer') as HTMLDivElement;
    this.batchBodyEl = shadow.getElementById('ba-batch-body') as HTMLElement;
    this.batchFooterEl = shadow.getElementById('ba-batch-foot') as HTMLElement;

    shadow.getElementById('ba-pop-close')?.addEventListener('click', () => this.closePopover());
    this.popCopyBtn.addEventListener('click', () => {
      if (!this.currentPreviewMarkdown) return;
      void navigator.clipboard.writeText(this.currentPreviewMarkdown).then(() => {
        if (this.popCopyBtn) {
          this.popCopyBtn.textContent = '已复制';
          window.setTimeout(() => {
            if (this.popCopyBtn) this.popCopyBtn.textContent = '复制速览';
          }, 1500);
        }
      });
    });

    this.batchDockBtn.addEventListener('click', () => {
      this.openBatchDrawer();
    });

    shadow.getElementById('ba-batch-close')?.addEventListener('click', () => {
      this.closeBatchDrawer();
    });

    // 速览浮层：标题栏自由拖动移动位置
    const dragHead = shadow.getElementById('ba-pop-drag-head');
    if (dragHead && this.popoverEl) {
      const pop = this.popoverEl;
      let dragPointerId: number | null = null;
      let startX = 0;
      let startY = 0;
      let origLeft = 0;
      let origTop = 0;

      dragHead.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if ((e.target as HTMLElement | null)?.closest('button')) return;
        e.preventDefault();
        const rect = pop.getBoundingClientRect();
        dragPointerId = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        origLeft = rect.left;
        origTop = rect.top;
        pop.classList.add('dragging');
        try {
          dragHead.setPointerCapture(e.pointerId);
        } catch {
          // 忽略
        }
      });

      dragHead.addEventListener('pointermove', (e) => {
        if (dragPointerId === null || e.pointerId !== dragPointerId) return;
        const rect = pop.getBoundingClientRect();
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - Math.min(rect.height, 80) - 8);
        const nextLeft = Math.max(8, Math.min(maxLeft, origLeft + (e.clientX - startX)));
        const nextTop = Math.max(8, Math.min(maxTop, origTop + (e.clientY - startY)));
        pop.style.left = `${Math.round(nextLeft)}px`;
        pop.style.top = `${Math.round(nextTop)}px`;
      });

      const endDrag = (e: PointerEvent) => {
        if (dragPointerId === null || e.pointerId !== dragPointerId) return;
        try {
          if (dragHead.hasPointerCapture(dragPointerId)) {
            dragHead.releasePointerCapture(dragPointerId);
          }
        } catch {
          // 忽略
        }
        dragPointerId = null;
        pop.classList.remove('dragging');
        this.lastDragEndAt = Date.now();
      };
      dragHead.addEventListener('pointerup', endDrag);
      dragHead.addEventListener('pointercancel', endDrag);
    }

    // 速览浮层：右下角拖拽自由调整宽与高
    const popResizeHandle = shadow.getElementById('ba-pop-resize-handle');
    if (popResizeHandle && this.popoverEl) {
      const pop = this.popoverEl;
      let resizePid: number | null = null;
      let startX = 0;
      let startY = 0;
      let startW = 370;
      let startH = 260;

      popResizeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = pop.getBoundingClientRect();
        resizePid = e.pointerId;
        startX = e.clientX;
        startY = e.clientY;
        startW = rect.width;
        startH = rect.height;
        pop.classList.add('dragging');
        try {
          popResizeHandle.setPointerCapture(e.pointerId);
        } catch {
          // 忽略
        }
      });

      popResizeHandle.addEventListener('pointermove', (e) => {
        if (resizePid === null || e.pointerId !== resizePid) return;
        const maxW = Math.min(760, Math.floor(window.innerWidth * 0.94));
        const maxH = Math.floor(window.innerHeight * 0.86);
        const nextW = Math.max(280, Math.min(maxW, Math.round(startW + (e.clientX - startX))));
        const nextH = Math.max(180, Math.min(maxH, Math.round(startH + (e.clientY - startY))));
        pop.style.width = `${nextW}px`;
        pop.style.height = `${nextH}px`;
      });

      const endPopResize = (e: PointerEvent) => {
        if (resizePid === null || e.pointerId !== resizePid) return;
        try {
          if (popResizeHandle.hasPointerCapture(resizePid)) {
            popResizeHandle.releasePointerCapture(resizePid);
          }
        } catch {
          // 忽略
        }
        resizePid = null;
        pop.classList.remove('dragging');
        this.lastDragEndAt = Date.now();
      };
      popResizeHandle.addEventListener('pointerup', endPopResize);
      popResizeHandle.addEventListener('pointercancel', endPopResize);
    }

    // 批量清库存抽屉：左侧边缘自由拖拽调宽
    const batchResizeHandle = shadow.getElementById('ba-batch-resize-handle');
    if (batchResizeHandle && this.batchDrawerEl) {
      const drawer = this.batchDrawerEl;
      let resizePid: number | null = null;
      let startX = 0;
      let startW = 460;

      batchResizeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        resizePid = e.pointerId;
        startX = e.clientX;
        startW = drawer.getBoundingClientRect().width || 460;
        try {
          batchResizeHandle.setPointerCapture(e.pointerId);
        } catch {
          // 忽略
        }
      });

      batchResizeHandle.addEventListener('pointermove', (e) => {
        if (resizePid === null || e.pointerId !== resizePid) return;
        const maxW = Math.min(920, Math.floor(window.innerWidth * 0.94));
        const nextW = Math.max(340, Math.min(maxW, Math.round(startW + (startX - e.clientX))));
        drawer.style.width = `${nextW}px`;
      });

      const endBatchResize = (e: PointerEvent) => {
        if (resizePid === null || e.pointerId !== resizePid) return;
        try {
          if (batchResizeHandle.hasPointerCapture(resizePid)) {
            batchResizeHandle.releasePointerCapture(resizePid);
          }
        } catch {
          // 忽略
        }
        resizePid = null;
      };
      batchResizeHandle.addEventListener('pointerup', endBatchResize);
      batchResizeHandle.addEventListener('pointercancel', endBatchResize);
    }

    if (!this.docListenersBound) {
      document.addEventListener('click', this.onDocClickBound);
      window.addEventListener('keydown', this.onDocKeyDownBound);
      document.addEventListener('pointermove', this.onPointerMoveBound, { passive: true });
      document.addEventListener('selectionchange', this.onSelectionChangeBound);
      window.addEventListener('scroll', this.onScrollOrResizeBound, { capture: true, passive: true });
      window.addEventListener('resize', this.onScrollOrResizeBound, { passive: true });
      this.docListenersBound = true;
    }
  }

  private syncBatchDockVisibility(): void {
    if (!this.batchDockBtn) return;
    const eligible = isBatchEligibleUrl(window.location.href);
    this.batchDockBtn.classList.toggle('visible', eligible);
  }

  private selectionInside(el: HTMLElement | null): boolean {
    if (!el) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (el.contains(range.startContainer) || el.contains(range.endContainer)) return true;
    }
    return false;
  }

  /** 流式更新时若用户正在拖选预览/批量日报正文，延迟替换 DOM；选区释放后补齐终态。 */
  private onSelectionChangeBound = (): void => {
    if (this.previewRenderDeferred) {
      if (this.popBodyEl && !this.selectionInside(this.popBodyEl)) {
        this.previewRenderDeferred = false;
        if (this.currentPreviewMarkdown && this.popoverEl?.classList.contains('open')) {
          this.popBodyEl.innerHTML = renderMarkdown(this.currentPreviewMarkdown);
        }
      }
    }
    if (this.batchRenderDeferred) {
      const mdBox = this.batchBodyEl?.querySelector<HTMLElement>('#ba-batch-stream-md');
      if (this.batchMode === 'streaming' && mdBox && !this.selectionInside(mdBox)) {
        this.batchRenderDeferred = false;
        mdBox.innerHTML = renderMarkdown(this.batchMarkdown);
        const statEl = this.batchFooterEl?.querySelector<HTMLElement>('#ba-batch-stream-stat');
        if (statEl) statEl.textContent = `已生成 ${this.batchMarkdown.length} 字`;
      }
    }
    if (this.batchPendingFinal) {
      const mdBox = this.batchBodyEl?.querySelector<HTMLElement>('#ba-batch-stream-md');
      if (this.batchMode === 'done' && (!mdBox || !this.selectionInside(mdBox))) {
        this.batchPendingFinal = false;
        this.renderBatchDrawer();
      }
    }
  };

  private clearHoverHideTimer(): void {
    if (this.hoverHideTimer !== null) {
      window.clearTimeout(this.hoverHideTimer);
      this.hoverHideTimer = null;
    }
  }

  private scheduleHideHoverBadge(): void {
    if (this.hoverHideTimer !== null) return;
    this.hoverHideTimer = window.setTimeout(() => {
      this.hoverHideTimer = null;
      if (!this.isPointerOverBadge) {
        this.hideHoverBadgeImmediate();
      }
    }, 150);
  }

  private hideHoverBadgeImmediate(): void {
    this.clearHoverHideTimer();
    this.hoveredTarget = null;
    this.isPointerOverBadge = false;
    if (this.hoverBadgeBtn) {
      this.hoverBadgeBtn.classList.remove('visible');
    }
  }

  private positionHoverBadge(cover: HTMLElement): boolean {
    if (!this.hoverBadgeBtn) return false;
    const rect = cover.getBoundingClientRect();
    if (
      rect.width < 60 ||
      rect.height < 40 ||
      rect.bottom < 8 ||
      rect.top > window.innerHeight - 8 ||
      rect.right < 8 ||
      rect.left > window.innerWidth - 8
    ) {
      this.hideHoverBadgeImmediate();
      return false;
    }
    const left = Math.max(6, Math.min(window.innerWidth - 88, Math.round(rect.left + 6)));
    const top = Math.max(6, Math.min(window.innerHeight - 30, Math.round(rect.top + 6)));
    this.hoverBadgeBtn.style.left = `${left}px`;
    this.hoverBadgeBtn.style.top = `${top}px`;
    return true;
  }

  private evaluateHoveredTarget(rawTarget: EventTarget | null): void {
    if (!this.enabled || !this.hoverBadgeBtn) return;
    if (this.isPointerOverBadge) return;
    if (!(rawTarget instanceof Element)) {
      this.scheduleHideHoverBadge();
      return;
    }
    if (this.host && (rawTarget === this.host || this.host.contains(rawTarget))) {
      return;
    }

    const cover = rawTarget.closest<HTMLElement>(COVER_SELECTORS);
    if (!cover || cover.closest('#bilibili-player, #biliMainHeader, .bili-header')) {
      this.scheduleHideHoverBadge();
      return;
    }

    const cardContainer = cover.closest<HTMLElement>(
      '.bili-video-card, .video-page-card-small, .bili-watchlater-card, .fav-video-item, .small-item, .bili-dyn-card-video, .video-list-item'
    );
    const anchor =
      (cover.tagName === 'A' ? (cover as HTMLAnchorElement) : null) ??
      cover.closest<HTMLAnchorElement>('a[href]') ??
      cover.querySelector<HTMLAnchorElement>('a[href]') ??
      cardContainer?.querySelector<HTMLAnchorElement>(
        'a[href*="/video/BV"], a[href*="/bangumi/play/"]'
      ) ??
      null;
    if (!anchor || !anchor.href) {
      this.scheduleHideHoverBadge();
      return;
    }

    const video = parseBiliVideoUrl(anchor.href);
    if (!video) {
      this.scheduleHideHoverBadge();
      return;
    }

    this.clearHoverHideTimer();
    this.hoveredTarget = { cover, anchor, video };
    if (this.positionHoverBadge(cover)) {
      this.hoverBadgeBtn.classList.add('visible');
    }
  }

  private openQuickPreview(
    video: VideoIdentifier,
    title: string,
    ownerName: string,
    url: string,
    anchorRect: DOMRect
  ): void {
    this.ensureMounted();
    if (!this.popoverEl || !this.popTitleEl || !this.popBodyEl || !this.popOpenLink || !this.root) {
      return;
    }

    this.root.classList.toggle('dark', detectBiliDarkTheme());
    this.popTitleEl.textContent = title;
    this.popTitleEl.title = title;
    this.popOpenLink.href = url;

    // 兼容用户之前拖拽调整过的自定义宽高，确保再次打开时不会越出视口右/下边界
    const maxW = Math.min(760, Math.floor(window.innerWidth * 0.94));
    const maxH = Math.floor(window.innerHeight * 0.86);
    const customW = Number.parseFloat(this.popoverEl.style.width);
    const customH = Number.parseFloat(this.popoverEl.style.height);
    const popW = Number.isFinite(customW) && customW >= 280 ? Math.min(customW, maxW) : Math.min(370, maxW);
    const popH = Number.isFinite(customH) && customH >= 180 ? Math.min(customH, maxH) : Math.min(320, maxH);
    if (Number.isFinite(customW) && customW > maxW) {
      this.popoverEl.style.width = `${Math.round(popW)}px`;
    }
    if (Number.isFinite(customH) && customH > maxH) {
      this.popoverEl.style.height = `${Math.round(popH)}px`;
    }
    const left = Math.max(12, Math.min(window.innerWidth - popW - 12, anchorRect.left));
    const top =
      anchorRect.bottom + popH + 12 < window.innerHeight
        ? Math.max(12, anchorRect.bottom + 8)
        : Math.max(12, Math.min(window.innerHeight - popH - 12, anchorRect.top - popH - 8));
    this.popoverEl.style.left = `${Math.round(left)}px`;
    this.popoverEl.style.top = `${Math.round(top)}px`;
    this.popoverEl.classList.add('open');

    const cacheKey = getVideoKey(video);
    const cached = this.previewCache.get(cacheKey);
    if (cached) {
      this.previewRenderDeferred = false;
      this.currentPreviewMarkdown = cached;
      this.popBodyEl.innerHTML = renderMarkdown(cached);
      return;
    }

    this.abortPreview();
    this.previewRenderDeferred = false;
    this.currentPreviewMarkdown = '';
    this.popBodyEl.innerHTML = `
      <div class="ba-loading">
        <div class="ba-spinner"></div>
        <span>正在极速拉取字幕与热评鉴定…</span>
      </div>
    `;

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: 'bili-ai-summary' });
    } catch (err) {
      this.popBodyEl.innerHTML = `<p style="color:#dc2626;">后台连接失败，请刷新页面重试：${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`;
      return;
    }

    this.previewPort = port;
    let previewFinished = false;
    port.onDisconnect.addListener(() => {
      if (this.previewPort === port) {
        this.previewPort = null;
        if (!previewFinished && this.popBodyEl) {
          if (this.currentPreviewMarkdown && this.selectionInside(this.popBodyEl)) {
            this.previewRenderDeferred = true;
          } else {
            this.popBodyEl.innerHTML = this.currentPreviewMarkdown
              ? renderMarkdown(this.currentPreviewMarkdown)
              : '<p style="color:#dc2626;">后台连接意外中断，请重试。</p>';
          }
        }
      }
    });

    port.onMessage.addListener((raw: unknown) => {
      if (this.previewPort !== port || !this.popBodyEl) return;
      const msg = raw as ServerPortMessage;
      if (msg.type === 'STATUS') {
        if (!this.currentPreviewMarkdown) {
          this.popBodyEl.innerHTML = `
            <div class="ba-loading">
              <div class="ba-spinner"></div>
              <span>${escapeHtml(msg.message)}</span>
            </div>
          `;
        }
      } else if (msg.type === 'CHUNK') {
        this.currentPreviewMarkdown += msg.delta;
        if (this.selectionInside(this.popBodyEl)) {
          this.previewRenderDeferred = true;
        } else {
          this.previewRenderDeferred = false;
          this.popBodyEl.innerHTML = renderMarkdown(this.currentPreviewMarkdown);
        }
      } else if (msg.type === 'DONE') {
        previewFinished = true;
        if (this.currentPreviewMarkdown.trim()) {
          this.previewCache.set(cacheKey, this.currentPreviewMarkdown);
        }
        this.disconnectPreviewSilently();
      } else if (msg.type === 'ERROR') {
        previewFinished = true;
        const optBtn =
          msg.code === 'NO_CONFIG'
            ? '<div style="margin-top:8px;"><button type="button" class="ba-btn ba-btn-primary" id="ba-pop-open-opt">前往配置 AI 模型</button></div>'
            : '';
        this.popBodyEl.innerHTML = `<p style="color:#dc2626;">${escapeHtml(msg.message)}</p>${optBtn}`;
        this.popBodyEl.querySelector('#ba-pop-open-opt')?.addEventListener('click', () => {
          void chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' });
        });
        this.disconnectPreviewSilently();
      }
    });

    port.postMessage({
      type: 'START_QUICK_PREVIEW',
      video,
      titleHint: title,
      ownerHint: ownerName
    } satisfies ClientPortMessage);
  }

  private clampPopoverIntoViewport(): void {
    if (!this.popoverEl) return;
    const rect = this.popoverEl.getBoundingClientRect();
    const maxW = Math.min(760, Math.floor(window.innerWidth * 0.94));
    const maxH = Math.floor(window.innerHeight * 0.86);
    if (rect.width > maxW) {
      this.popoverEl.style.width = `${maxW}px`;
    }
    if (rect.height > maxH) {
      this.popoverEl.style.height = `${maxH}px`;
    }
    const curW = Math.min(rect.width, maxW);
    const curH = Math.min(rect.height, maxH);
    const nextLeft = Math.max(8, Math.min(window.innerWidth - curW - 8, rect.left));
    const nextTop = Math.max(8, Math.min(window.innerHeight - Math.min(curH, 120) - 8, rect.top));
    this.popoverEl.style.left = `${Math.round(nextLeft)}px`;
    this.popoverEl.style.top = `${Math.round(nextTop)}px`;
  }

  private closePopover(): void {
    this.abortPreview();
    this.previewRenderDeferred = false;
    this.popoverEl?.classList.remove('open');
  }

  private disconnectPreviewSilently(): void {
    if (this.previewPort) {
      try {
        this.previewPort.disconnect();
      } catch {
        // 忽略
      }
      this.previewPort = null;
    }
  }

  private abortPreview(): void {
    if (this.previewPort) {
      try {
        this.previewPort.postMessage({ type: 'ABORT' } satisfies ClientPortMessage);
        this.previewPort.disconnect();
      } catch {
        // 忽略
      }
      this.previewPort = null;
    }
  }

  // ==================== 稍后再看 / 收藏夹批量清库存 ====================

  private scanPageVideosForBatch(): DiscoveredCardVideo[] {
    const anchors = document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/BV"], a[href*="bvid=BV"], a[href*="/bangumi/play/ep"]');
    const seen = new Set<string>();
    const list: DiscoveredCardVideo[] = [];

    anchors.forEach((anchor) => {
      if (anchor.closest('#bilibili-player, #biliMainHeader, .bili-header')) return;
      const parsed = parseBiliVideoUrl(anchor.href);
      if (!parsed) return;
      const videoKey = getVideoKey(parsed);
      if (seen.has(videoKey)) return;

      const { title, ownerName } = extractCardTitleAndOwner(anchor, anchor);
      if (!title || title === '哔哩哔哩视频') return;
      seen.add(videoKey);
      list.push({
        video: parsed,
        videoKey,
        title,
        ownerName,
        url: anchor.href
      });
    });

    return list.slice(0, 60);
  }

  private openBatchDrawer(): void {
    this.ensureMounted();
    if (!this.batchDrawerEl || !this.root) return;
    this.root.classList.toggle('dark', detectBiliDarkTheme());
    this.discoveredVideos = this.scanPageVideosForBatch();
    if (this.batchMode === 'select') {
      // 保留仍存在的勾选项
      const valid = new Set(this.discoveredVideos.map((v) => v.videoKey));
      for (const k of [...this.selectedBatchKeys]) {
        if (!valid.has(k)) this.selectedBatchKeys.delete(k);
      }
    }
    this.batchDrawerEl.classList.add('open');
    this.renderBatchDrawer();
  }

  private closeBatchDrawer(): void {
    this.batchDrawerEl?.classList.remove('open');
  }

  private renderBatchDrawer(): void {
    if (!this.batchBodyEl || !this.batchFooterEl) return;

    if (this.batchMode === 'loading' || this.batchMode === 'streaming') {
      this.batchBodyEl.innerHTML =
        this.batchMarkdown
          ? `<div id="ba-batch-stream-md">${renderMarkdown(this.batchMarkdown)}</div>`
          : `<div class="ba-loading"><div class="ba-spinner"></div><span>${escapeHtml(this.batchStatusText || '正在批量读取视频…')}</span></div>`;
      this.batchFooterEl.innerHTML = `
        <span id="ba-batch-stream-stat" style="font-size:11.5px;color:var(--text-muted);">${this.batchMarkdown ? `已生成 ${this.batchMarkdown.length} 字` : '温和限速拉取中…'}</span>
        <button type="button" class="ba-btn" id="ba-batch-abort">停止</button>
      `;
      this.batchFooterEl.querySelector('#ba-batch-abort')?.addEventListener('click', () => {
        this.abortBatch();
        this.batchRenderDeferred = false;
        this.batchPendingFinal = false;
        this.batchMode = this.batchMarkdown ? 'done' : 'select';
        this.renderBatchDrawer();
      });
      return;
    }

    if (this.batchMode === 'done' || this.batchMode === 'error') {
      const openOptBtn =
        this.batchMode === 'error' && this.batchStatusText.includes('配置 AI 模型')
          ? '<div style="margin:8px 0;"><button type="button" class="ba-btn ba-btn-primary" id="ba-batch-open-opt">前往配置 AI 模型</button></div>'
          : '';
      this.batchBodyEl.innerHTML =
        this.batchMode === 'error'
          ? `<p style="color:#dc2626;">${escapeHtml(this.batchStatusText)}</p>${openOptBtn}${this.batchMarkdown ? renderMarkdown(this.batchMarkdown) : ''}`
          : renderMarkdown(this.batchMarkdown);
      this.batchBodyEl.querySelector('#ba-batch-open-opt')?.addEventListener('click', () => {
        void chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' });
      });
      this.batchFooterEl.innerHTML = `
        <button type="button" class="ba-btn" id="ba-batch-back">重新挑选视频</button>
        <div style="display:flex;gap:6px;">
          <button type="button" class="ba-btn" id="ba-batch-copy">复制日报</button>
          <button type="button" class="ba-btn ba-btn-primary" id="ba-batch-export">导出 .md</button>
        </div>
      `;
      this.batchFooterEl.querySelector('#ba-batch-back')?.addEventListener('click', () => {
        this.batchRenderDeferred = false;
        this.batchPendingFinal = false;
        this.batchMode = 'select';
        this.discoveredVideos = this.scanPageVideosForBatch();
        this.renderBatchDrawer();
      });
      const copyBtn = this.batchFooterEl.querySelector<HTMLButtonElement>('#ba-batch-copy');
      copyBtn?.addEventListener('click', () => {
        void navigator.clipboard.writeText(this.batchMarkdown).then(() => {
          copyBtn.textContent = '已复制';
          window.setTimeout(() => {
            copyBtn.textContent = '复制日报';
          }, 1500);
        });
      });
      this.batchFooterEl.querySelector('#ba-batch-export')?.addEventListener('click', () => {
        const blob = new Blob([`# 稍后再看 / 收藏夹速读清库存日报\n\n${this.batchMarkdown}\n`], {
          type: 'text/markdown;charset=utf-8'
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `Bili-AI-清库存日报-${new Date().toISOString().slice(0, 10)}.md`;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
      return;
    }

    // select 模式
    const listHtml =
      this.discoveredVideos.length > 0
        ? this.discoveredVideos
            .map((item) => {
              const checked = this.selectedBatchKeys.has(item.videoKey);
              return `
                <label class="ba-video-item">
                  <input type="checkbox" class="ba-batch-check" data-key="${escapeHtml(item.videoKey)}" ${checked ? 'checked' : ''} />
                  <div style="min-width:0;flex:1;">
                    <div class="ba-video-title">${escapeHtml(item.title)}</div>
                    <div class="ba-video-sub">${escapeHtml(item.ownerName)}</div>
                  </div>
                </label>
              `;
            })
            .join('')
        : '<p style="color:var(--text-muted);">未在当前页面检测到视频卡片，请先向下滚动加载稍后再看或收藏夹列表，然后点击「重新扫描」。</p>';

    this.batchBodyEl.innerHTML = `
      <div class="ba-toolbar">
        <span style="font-size:12px;color:var(--text-sec);">已检测到 ${this.discoveredVideos.length} 个视频（单次可勾 2~10 个）</span>
        <div style="display:flex;gap:5px;">
          <button type="button" class="ba-btn" id="ba-batch-rescan">重新扫描</button>
          <button type="button" class="ba-btn" id="ba-batch-top8">选前 8 个</button>
          <button type="button" class="ba-btn" id="ba-batch-clear">清空</button>
        </div>
      </div>
      <div class="ba-video-list">${listHtml}</div>
    `;

    this.batchFooterEl.innerHTML = `
      <span style="font-size:12px;color:var(--text-sec);">已选 <strong>${this.selectedBatchKeys.size}</strong> / 10 个</span>
      <button type="button" class="ba-btn ba-btn-primary" id="ba-batch-run" ${this.selectedBatchKeys.size < 2 ? 'disabled' : ''}>生成清库存速读日报</button>
    `;

    this.batchBodyEl.querySelector('#ba-batch-rescan')?.addEventListener('click', () => {
      this.discoveredVideos = this.scanPageVideosForBatch();
      this.renderBatchDrawer();
    });
    this.batchBodyEl.querySelector('#ba-batch-top8')?.addEventListener('click', () => {
      this.selectedBatchKeys.clear();
      for (const v of this.discoveredVideos.slice(0, 8)) {
        this.selectedBatchKeys.add(v.videoKey);
      }
      this.renderBatchDrawer();
    });
    this.batchBodyEl.querySelector('#ba-batch-clear')?.addEventListener('click', () => {
      this.selectedBatchKeys.clear();
      this.renderBatchDrawer();
    });
    this.batchBodyEl.querySelectorAll<HTMLInputElement>('.ba-batch-check').forEach((chk) => {
      chk.addEventListener('change', () => {
        const key = chk.dataset.key || '';
        if (!key) return;
        if (chk.checked) {
          if (this.selectedBatchKeys.size >= 10) {
            chk.checked = false;
            return;
          }
          this.selectedBatchKeys.add(key);
        } else {
          this.selectedBatchKeys.delete(key);
        }
        this.renderBatchDrawer();
      });
    });
    this.batchFooterEl.querySelector('#ba-batch-run')?.addEventListener('click', () => {
      this.startBatchDigest();
    });
  }

  private startBatchDigest(): void {
    const selected = this.discoveredVideos
      .filter((v) => this.selectedBatchKeys.has(v.videoKey))
      .slice(0, 10);
    if (selected.length < 2) return;

    this.abortBatch();
    this.batchMode = 'loading';
    this.batchMarkdown = '';
    this.batchStatusText = `准备温和限速读取 ${selected.length} 个视频…`;
    this.renderBatchDrawer();

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: 'bili-ai-summary' });
    } catch (err) {
      this.batchMode = 'error';
      this.batchStatusText = `连接后台失败：${err instanceof Error ? err.message : String(err)}`;
      this.renderBatchDrawer();
      return;
    }

    this.batchPort = port;
    port.onDisconnect.addListener(() => {
      if (this.batchPort === port) {
        this.batchPort = null;
        if (this.batchMode === 'loading' || this.batchMode === 'streaming') {
          this.batchMode = 'error';
          this.batchStatusText = '后台连接意外中断，请重试。';
          this.renderBatchDrawer();
        }
      }
    });

    port.onMessage.addListener((raw: unknown) => {
      if (this.batchPort !== port) return;
      const msg = raw as ServerPortMessage;
      if (msg.type === 'STATUS') {
        this.batchStatusText = msg.message;
        if (!this.batchMarkdown) this.renderBatchDrawer();
      } else if (msg.type === 'CHUNK') {
        const wasStreaming = this.batchMode === 'streaming';
        this.batchMode = 'streaming';
        this.batchMarkdown += msg.delta;
        if (!wasStreaming) {
          this.renderBatchDrawer();
        } else if (!this.batchStreamRaf) {
          this.batchStreamRaf = true;
          window.requestAnimationFrame(() => {
            this.batchStreamRaf = false;
            const mdBox = this.batchBodyEl?.querySelector<HTMLElement>('#ba-batch-stream-md');
            const statEl = this.batchFooterEl?.querySelector<HTMLElement>('#ba-batch-stream-stat');
            if (mdBox && this.selectionInside(mdBox)) {
              this.batchRenderDeferred = true;
            } else if (mdBox) {
              this.batchRenderDeferred = false;
              mdBox.innerHTML = renderMarkdown(this.batchMarkdown);
            } else {
              this.renderBatchDrawer();
            }
            if (statEl) {
              statEl.textContent = `已生成 ${this.batchMarkdown.length} 字`;
            }
          });
        }
      } else if (msg.type === 'DONE') {
        this.batchMode = 'done';
        this.disconnectBatchSilently();
        const mdBox = this.batchBodyEl?.querySelector<HTMLElement>('#ba-batch-stream-md');
        if (mdBox && this.selectionInside(mdBox)) {
          // 选区仍在流式日报内：暂缓重绘，复制完/取消选区后自动展示终态
          this.batchPendingFinal = true;
          this.batchRenderDeferred = false;
        } else {
          this.renderBatchDrawer();
        }
      } else if (msg.type === 'ERROR') {
        this.batchMode = 'error';
        this.batchStatusText = msg.message;
        this.disconnectBatchSilently();
        this.renderBatchDrawer();
      }
    });

    port.postMessage({
      type: 'START_BATCH_DIGEST',
      videos: selected.map((item) => ({
        video: item.video,
        title: item.title,
        ownerName: item.ownerName,
        url: item.url
      }))
    } satisfies ClientPortMessage);
  }

  private disconnectBatchSilently(): void {
    if (this.batchPort) {
      try {
        this.batchPort.disconnect();
      } catch {
        // 忽略
      }
      this.batchPort = null;
    }
  }

  private abortBatch(): void {
    if (this.batchPort) {
      try {
        this.batchPort.postMessage({ type: 'ABORT' } satisfies ClientPortMessage);
        this.batchPort.disconnect();
      } catch {
        // 忽略
      }
      this.batchPort = null;
    }
  }
}
