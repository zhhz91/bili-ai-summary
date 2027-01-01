import { canMutateBiliAppDom, isBiliSsrPending } from './dom-guard';

export type ToolbarButtonState = 'idle' | 'loading' | 'ready' | 'open';

const STYLE_ELEMENT_ID = 'bili-ai-summary-toolbar-style';
const BUTTON_ID = 'bili-ai-summary-trigger-btn';

const TOOLBAR_SELECTORS = [
  '#arc_toolbar_report .video-toolbar-left-main',
  '.video-toolbar-container .video-toolbar-left-main',
  '#arc_toolbar_report .video-toolbar-left',
  '.video-toolbar-container .video-toolbar-left',
  '#arc_toolbar_report .toolbar-left',
  '.player-left-components .toolbar .toolbar-left',
  '[class*="toolbar_toolbar"] [class*="toolbar_left"]',
  '#ogv_toolbar',
  '.ops'
];

const SPARKLE_SVG = `
<svg class="bili-ai-btn-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true">
  <path
    d="M12 2.75C12.55 7.45 14.55 9.45 19.25 10C14.55 10.55 12.55 12.55 12 17.25C11.45 12.55 9.45 10.55 4.75 10C9.45 9.45 11.45 7.45 12 2.75Z"
    fill="currentColor"
  />
  <path
    d="M18.2 14.8C18.45 16.65 19.35 17.55 21.2 17.8C19.35 18.05 18.45 18.95 18.2 20.8C17.95 18.95 17.05 18.05 15.2 17.8C17.05 17.55 17.95 16.65 18.2 14.8Z"
    fill="currentColor"
    opacity="0.82"
  />
</svg>
`;

const TOOLBAR_CSS = `
#${BUTTON_ID} {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 9px;
  margin-left: 2px;
  border: 1px solid rgba(251, 114, 153, 0.28);
  border-radius: 999px;
  background: rgba(251, 114, 153, 0.08);
  color: #fb7299;
  font-size: 12.5px;
  font-weight: 600;
  font-family: inherit;
  line-height: 1;
  cursor: pointer;
  user-select: none;
  vertical-align: middle;
  flex-shrink: 0;
  white-space: nowrap;
  transition: background-color 0.18s ease, border-color 0.18s ease, color 0.18s ease, transform 0.12s ease;
}

#${BUTTON_ID}:hover {
  background: rgba(251, 114, 153, 0.16);
  border-color: rgba(251, 114, 153, 0.55);
  color: #f05582;
}

#${BUTTON_ID}:active {
  transform: scale(0.97);
}

#${BUTTON_ID}[data-state="open"],
#${BUTTON_ID}[data-state="ready"]:hover {
  background: #fb7299;
  border-color: #fb7299;
  color: #ffffff;
}

#${BUTTON_ID}[data-state="ready"] {
  background: rgba(0, 174, 236, 0.1);
  border-color: rgba(0, 174, 236, 0.35);
  color: #00aeec;
}

#${BUTTON_ID}[data-state="loading"] .bili-ai-btn-icon {
  animation: bili-ai-spin-pulse 1.3s ease-in-out infinite;
}

#${BUTTON_ID}.bili-ai-fallback-dock {
  position: fixed;
  right: 18px;
  bottom: 84px;
  z-index: 99990;
  height: 38px;
  padding: 0 14px;
  background: #fb7299;
  border-color: #fb7299;
  color: #ffffff;
  box-shadow: 0 6px 20px rgba(251, 114, 153, 0.34);
}

#${BUTTON_ID}.bili-ai-fallback-dock:hover {
  background: #f05d88;
  color: #ffffff;
}

@keyframes bili-ai-spin-pulse {
  0%, 100% {
    transform: scale(1) rotate(0deg);
    opacity: 1;
  }
  50% {
    transform: scale(0.86) rotate(90deg);
    opacity: 0.65;
  }
}
`;

export class ToolbarButtonController {
  private button: HTMLButtonElement | null = null;
  private observer: MutationObserver | null = null;
  private observedTarget: HTMLElement | null = null;
  private debounceTimer: number | null = null;
  private healthTimer: number | null = null;
  private fallbackTimer: number | null = null;
  private state: ToolbarButtonState = 'idle';
  private started = false;
  private destroyed = false;
  private onClick: () => void;
  private onLayoutChange?: () => void;

  constructor(onClick: () => void, onLayoutChange?: () => void) {
    this.onClick = onClick;
    this.onLayoutChange = onLayoutChange;
  }

  public start(): void {
    if (this.started || this.destroyed) return;
    this.started = true;
    this.injectStyle();
    this.ensureMounted();
    this.attachToolbarObserver();

    // 轻量兜底巡检：应对 SPA 切换视频后整块 #arc_toolbar_report 被替换，或水合延迟完成后首次安全挂载
    this.healthTimer = window.setInterval(() => {
      if (this.destroyed) return;
      if (!canMutateBiliAppDom({ requireVideoReady: true })) return;
      if (!this.button || !document.contains(this.button)) {
        this.ensureMounted();
        this.attachToolbarObserver();
      } else if (this.button.classList.contains('bili-ai-fallback-dock')) {
        const toolbar = this.findToolbarContainer();
        if (toolbar) {
          this.button.classList.remove('bili-ai-fallback-dock');
          toolbar.appendChild(this.button);
          this.attachToolbarObserver();
          this.onLayoutChange?.();
        }
      }
    }, 1200);

    // 如果 6 秒后页面已完成 SSR 水合但仍未检测到标准三连工具栏（如活动页特殊模板），挂载位于 #app 之外的兜底右下角按钮
    this.fallbackTimer = window.setTimeout(() => {
      if (
        !this.destroyed &&
        document.readyState === 'complete' &&
        !isBiliSsrPending() &&
        (!this.button || !document.contains(this.button))
      ) {
        if (canMutateBiliAppDom({ requireVideoReady: true }) && this.findToolbarContainer()) {
          this.ensureMounted();
          this.attachToolbarObserver();
        } else {
          this.mountFallbackDock();
        }
      }
    }, 6000);
  }

  public setState(nextState: ToolbarButtonState): void {
    this.state = nextState;
    if (!this.button) return;
    this.applyStateToElement(this.button);
  }

  public setVisible(visible: boolean): void {
    if (!this.button) return;
    this.button.style.display = visible ? '' : 'none';
  }

  public ensureMounted(): void {
    if (this.destroyed) return;
    // 硬门禁：未确认 B 站 Vue SSR 与 #biliMainHeader 客户端接管完成前，严禁向 #app 内部插入任何节点
    if (!canMutateBiliAppDom({ requireVideoReady: true })) return;

    const toolbar = this.findToolbarContainer();
    if (!toolbar) return;

    const existing = document.getElementById(BUTTON_ID) as HTMLButtonElement | null;
    if (existing) {
      const wasFallback = existing.classList.contains('bili-ai-fallback-dock');
      existing.classList.remove('bili-ai-fallback-dock');
      if (existing.parentElement !== toolbar) {
        toolbar.appendChild(existing);
      }
      this.button = existing;
      this.applyStateToElement(existing);
      if (wasFallback) this.onLayoutChange?.();
      return;
    }

    const btn = this.createButton();
    toolbar.appendChild(btn);
    this.button = btn;
  }

  public destroy(): void {
    this.destroyed = true;
    this.observer?.disconnect();
    this.observer = null;
    this.observedTarget = null;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.healthTimer !== null) {
      window.clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.fallbackTimer !== null) {
      window.clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    this.button?.remove();
    this.button = null;
  }

  private attachToolbarObserver(): void {
    if (!canMutateBiliAppDom({ requireVideoReady: true })) return;
    const scope =
      document.querySelector<HTMLElement>('#arc_toolbar_report') ??
      document.querySelector<HTMLElement>('.video-toolbar-container') ??
      document.querySelector<HTMLElement>('.player-left-components .toolbar');

    if (!scope || scope === this.observedTarget) return;

    this.observer?.disconnect();
    this.observedTarget = scope;
    // 仅监听操作栏局部变更且做防抖，避免全页面监听干扰 Vue 渲染或弹幕性能
    this.observer = new MutationObserver(() => {
      if (this.debounceTimer !== null) {
        window.clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = window.setTimeout(() => {
        this.debounceTimer = null;
        if (!this.destroyed && (!this.button || !document.contains(this.button))) {
          this.ensureMounted();
        }
      }, 300);
    });
    this.observer.observe(scope, { childList: true, subtree: true });
  }

  private injectStyle(): void {
    if (document.getElementById(STYLE_ELEMENT_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ELEMENT_ID;
    style.textContent = TOOLBAR_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  private findToolbarContainer(): HTMLElement | null {
    for (const selector of TOOLBAR_SELECTORS) {
      const el = document.querySelector<HTMLElement>(selector);
      if (el && el.offsetParent !== null) {
        return el;
      }
    }
    return null;
  }

  private mountFallbackDock(): void {
    if (isBiliSsrPending()) return;
    const existing = document.getElementById(BUTTON_ID) as HTMLButtonElement | null;
    if (existing) {
      this.button = existing;
      return;
    }
    const btn = this.createButton();
    btn.classList.add('bili-ai-fallback-dock');
    // 挂到 documentElement 而不是 #app 内部，彻底避免任何 Vue 水合冲突
    document.documentElement.appendChild(btn);
    this.button = btn;
    this.onLayoutChange?.();
  }

  private createButton(): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.id = BUTTON_ID;
    btn.type = 'button';
    btn.title = '一键 AI 总结当前视频（快捷键 Alt + S）';
    btn.innerHTML = `${SPARKLE_SVG}<span class="bili-ai-btn-label">AI 总结</span>`;
    this.applyStateToElement(btn);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onClick();
    });
    return btn;
  }

  private applyStateToElement(btn: HTMLButtonElement): void {
    btn.dataset.state = this.state;
    const label = btn.querySelector<HTMLElement>('.bili-ai-btn-label');
    if (!label) return;
    if (this.state === 'loading') {
      label.textContent = '总结中…';
    } else if (this.state === 'ready') {
      label.textContent = '查看总结';
    } else if (this.state === 'open') {
      label.textContent = '收起总结';
    } else {
      label.textContent = 'AI 总结';
    }
  }
}
