import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FLOATING_CHAT_OPACITY,
  FLOATING_CHAT_EDGE_DOCK_THRESHOLD,
  FLOATING_CHAT_MIN_HEIGHT,
  FLOATING_CHAT_MIN_WIDTH,
  clampFloatingChatPos,
  clampFloatingChatSize,
  computeFloatingChatResize,
  detectFloatingChatEdgeDock,
  normalizeFloatingChatOpacity,
  resolveTopLayerHostParent
} from '../src/content/floating-chat';
import { createDefaultSettings } from '../src/shared/presets';
import { normalizeSettings, parseImportedSettings } from '../src/shared/storage';

describe('独立提问悬浮窗：纯逻辑与配置校验', () => {
  it('默认配置开启悬浮窗、默认空闲不透明度 45%、默认不自动暂停视频', () => {
    const defaults = createDefaultSettings();
    expect(defaults.enableFloatingChat).toBe(true);
    expect(defaults.floatingChatIdleOpacity).toBe(0.45);
    expect(defaults.floatingChatAutoPause).toBe(false);
  });

  it('normalizeFloatingChatOpacity 将数值严格夹紧在 0.10 ~ 1.00 并回退默认值', () => {
    expect(normalizeFloatingChatOpacity(undefined)).toBe(DEFAULT_FLOATING_CHAT_OPACITY);
    expect(normalizeFloatingChatOpacity(Number.NaN)).toBe(DEFAULT_FLOATING_CHAT_OPACITY);
    expect(normalizeFloatingChatOpacity(0)).toBe(0.1);
    expect(normalizeFloatingChatOpacity(-2)).toBe(0.1);
    expect(normalizeFloatingChatOpacity(1.5)).toBe(1);
    expect(normalizeFloatingChatOpacity(0.354)).toBe(0.35);
    expect(normalizeFloatingChatOpacity(0.6)).toBe(0.6);
  });

  it('normalizeSettings 与 parseImportedSettings 兼容旧备份并拒绝非法新字段类型', () => {
    const base = createDefaultSettings();
    const legacy = { ...base } as Record<string, unknown>;
    delete legacy.enableFloatingChat;
    delete legacy.floatingChatIdleOpacity;
    delete legacy.floatingChatAutoPause;

    const wrapV1 = (settings: unknown) =>
      JSON.stringify({ schema: 'bili-ai-summary-config-v1', settings });

    const importedLegacy = parseImportedSettings(wrapV1(legacy));
    expect(importedLegacy.enableFloatingChat).toBe(true);
    expect(importedLegacy.floatingChatIdleOpacity).toBe(0.45);
    expect(importedLegacy.floatingChatAutoPause).toBe(false);

    const normalized = normalizeSettings({
      ...base,
      enableFloatingChat: false,
      floatingChatIdleOpacity: 0.02,
      floatingChatAutoPause: true
    });
    expect(normalized.enableFloatingChat).toBe(false);
    expect(normalized.floatingChatIdleOpacity).toBe(0.1);
    expect(normalized.floatingChatAutoPause).toBe(true);

    expect(() => parseImportedSettings(wrapV1({ ...base, enableFloatingChat: 'yes' }))).toThrow();
    expect(() => parseImportedSettings(wrapV1({ ...base, floatingChatIdleOpacity: '0.5' }))).toThrow();
    expect(() => parseImportedSettings(wrapV1({ ...base, floatingChatAutoPause: 1 }))).toThrow();
  });

  it('clampFloatingChatPos 将窗口缩小与退出全屏后的浮窗稳妥限制在可视区内', () => {
    // 正常 1280x720 视口下保留右下角默认坐标
    expect(clampFloatingChatPos({ right: 24, bottom: 82 }, 76, 36, 1280, 720)).toEqual({
      right: 24,
      bottom: 82
    });
    // 从 1920x1080 退回 800x600 时，原本在左上的坐标自动夹紧到视口内
    expect(clampFloatingChatPos({ right: 1700, bottom: 900 }, 376, 300, 800, 600)).toEqual({
      right: 414,
      bottom: 290
    });
    // 负坐标 clamp 到安全边距 10px
    expect(clampFloatingChatPos({ right: -40, bottom: -20 }, 76, 36, 1280, 720)).toEqual({
      right: 10,
      bottom: 10
    });
    // 非有限数值回退默认值
    expect(clampFloatingChatPos({ right: Number.NaN, bottom: Number.POSITIVE_INFINITY }, 76, 36, 1280, 720)).toEqual({
      right: 24,
      bottom: 82
    });
  });

  it('resolveTopLayerHostParent 在原生全屏时移入非媒体容器，其他情况挂回 documentElement', () => {
    class MockHTMLElement {
      constructor(public tagName: string) {}
    }
    const prevHtmlElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
    (globalThis as { HTMLElement?: unknown }).HTMLElement = MockHTMLElement;
    try {
      const docRoot = new MockHTMLElement('HTML') as unknown as HTMLElement;
      const playerContainer = new MockHTMLElement('DIV') as unknown as HTMLElement;
      const videoEl = new MockHTMLElement('VIDEO') as unknown as HTMLElement;

      expect(resolveTopLayerHostParent(null, true, docRoot)).toBe(docRoot);
      expect(resolveTopLayerHostParent(playerContainer, false, docRoot)).toBe(docRoot);
      expect(resolveTopLayerHostParent(playerContainer, true, docRoot)).toBe(playerContainer);
      expect(resolveTopLayerHostParent(videoEl, true, docRoot)).toBe(docRoot);
    } finally {
      (globalThis as { HTMLElement?: unknown }).HTMLElement = prevHtmlElement;
    }
  });

  it('clampFloatingChatSize 与 computeFloatingChatResize 保持对边锚定且遵守最小/视口边界', () => {
    expect(clampFloatingChatSize({ width: 120, height: 100 }, 1280, 720)).toEqual({
      width: FLOATING_CHAT_MIN_WIDTH,
      height: FLOATING_CHAT_MIN_HEIGHT
    });
    expect(clampFloatingChatSize({ width: 2000, height: 1200 }, 1280, 720)).toEqual({
      width: 1260,
      height: 700
    });

    // 从左上角 (nw) 向左上方拉大：右下角 (right=24, bottom=82) 严格不动
    const nw = computeFloatingChatResize(
      'nw',
      { right: 24, bottom: 82 },
      { width: 396, height: 420 },
      -80,
      -60,
      1280,
      720
    );
    expect(nw).toEqual({
      pos: { right: 24, bottom: 82 },
      size: { width: 476, height: 480 }
    });

    // 从右边缘 (e) 向右拉大：左边缘 (1280 - 200 - 400 = 680) 严格不动
    const eGrow = computeFloatingChatResize(
      'e',
      { right: 200, bottom: 80 },
      { width: 400, height: 360 },
      100,
      0,
      1280,
      720
    );
    expect(eGrow.size.width).toBe(500);
    expect(1280 - eGrow.pos.right - eGrow.size.width).toBe(680);

    // 从底部边缘 (s) 向下缩过最小高度：顶边 (720 - 120 - 300 = 300) 严格不动且不小于 minH
    const sShrink = computeFloatingChatResize(
      's',
      { right: 40, bottom: 120 },
      { width: 400, height: 300 },
      0,
      -200,
      1280,
      720
    );
    expect(sShrink.size.height).toBe(FLOATING_CHAT_MIN_HEIGHT);
    expect(720 - sShrink.pos.bottom - sShrink.size.height).toBe(300);

    // 从左边缘 (w) 向左拉出视口：夹紧到 margin=10，不越出左边界且右边不动
    const wClamp = computeFloatingChatResize(
      'w',
      { right: 24, bottom: 80 },
      { width: 400, height: 360 },
      -2000,
      0,
      1280,
      720
    );
    expect(wClamp.pos.right).toBe(24);
    expect(wClamp.size.width).toBe(1280 - 10 - 24);
  });

  it('detectFloatingChatEdgeDock 识别左右贴边并区分屏幕中部', () => {
    expect(detectFloatingChatEdgeDock({ right: 24, bottom: 82 }, 70, 1280)).toBe('right');
    expect(detectFloatingChatEdgeDock({ right: FLOATING_CHAT_EDGE_DOCK_THRESHOLD, bottom: 82 }, 70, 1280)).toBe('right');
    expect(detectFloatingChatEdgeDock({ right: FLOATING_CHAT_EDGE_DOCK_THRESHOLD + 1, bottom: 82 }, 70, 1280)).toBeNull();
    expect(detectFloatingChatEdgeDock({ right: 600, bottom: 82 }, 70, 1280)).toBeNull();
    expect(detectFloatingChatEdgeDock({ right: 1280 - 70 - 12, bottom: 82 }, 70, 1280)).toBe('left');
    expect(detectFloatingChatEdgeDock({ right: 1280 - 70 - FLOATING_CHAT_EDGE_DOCK_THRESHOLD - 1, bottom: 82 }, 70, 1280)).toBeNull();
  });
});
