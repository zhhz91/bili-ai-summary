import { canMutateBiliAppDom } from './dom-guard';
import { isNonTimelineAppendixSection } from '../shared/course-note-model';
import { escapeHtml } from '../shared/markdown';
import { formatSeconds } from '../shared/time';
import type { AbLoopState, ChapterMarker } from '../shared/types';

export interface SeekPlayerResult {
  ok: boolean;
  reason?: 'no_player' | 'out_of_range';
  actualDuration?: number;
  targetSeconds: number;
}

export type MediaLikeElement = HTMLElement & {
  currentTime: number;
  duration?: number;
  ended?: boolean;
  paused?: boolean;
  readyState?: number;
  videoWidth?: number;
  videoHeight?: number;
  play?: () => Promise<void>;
  pause?: () => void;
};

export function getCurrentPlayerTime(): number | null {
  const el = findActiveBiliVideoElement();
  if (!el) return null;
  const t = Number(el.currentTime);
  return Number.isFinite(t) && t >= 0 ? t : null;
}

export function getCurrentPlayerDuration(): number {
  const el = findActiveBiliVideoElement();
  if (!el) return 0;
  const d = Number(el.duration);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

export function findActiveBiliVideoElement(): MediaLikeElement | null {
  const selectors = [
    '.bpx-player-video-wrap video',
    '#bilibili-player video',
    '.bpx-player-video-wrap bwp-video',
    '#bilibili-player bwp-video',
    'video',
    'bwp-video'
  ];

  let fallbackCandidate: MediaLikeElement | null = null;

  for (const selector of selectors) {
    const nodes = document.querySelectorAll(selector);
    for (const node of nodes) {
      const el = node as MediaLikeElement;
      if (typeof el.currentTime !== 'number') continue;

      const rect = el.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0;
      const hasDuration =
        typeof el.duration === 'number' && Number.isFinite(el.duration) && el.duration > 0;
      const ready = (el.readyState ?? 0) > 0 || hasDuration;

      if (visible && ready) {
        return el;
      }
      if (!fallbackCandidate && (visible || ready)) {
        fallbackCandidate = el;
      }
    }
  }

  return fallbackCandidate;
}

/**
 * 收集当前页面中所有正在播放的 B 站视频媒体元素（兼容多 <video>、bwp-video 及其一层 ShadowRoot）。
 * 自动暂停提问时优先针对真正处于播放态的元素操作，避免被隐藏或已暂停的占位 <video> 误导。
 */
export function findPlayingBiliVideoElements(): MediaLikeElement[] {
  const selectors = [
    '.bpx-player-video-wrap video',
    '#bilibili-player video',
    '.bpx-player-video-wrap bwp-video',
    '#bilibili-player bwp-video',
    'video',
    'bwp-video'
  ];

  const seen = new Set<MediaLikeElement>();
  const primary: MediaLikeElement[] = [];
  const secondary: MediaLikeElement[] = [];

  const inspect = (node: Element, inPlayerScope: boolean) => {
    const el = node as MediaLikeElement;
    if (seen.has(el)) return;
    if (typeof el.currentTime === 'number' && typeof el.pause === 'function') {
      seen.add(el);
      if (!el.paused && !el.ended) {
        const rect = el.getBoundingClientRect();
        const visible = rect.width > 0 && rect.height > 0;
        const ready = (el.readyState ?? 0) > 0 || (Number.isFinite(el.duration) && (el.duration ?? 0) > 0);
        if (visible && ready && inPlayerScope) {
          primary.push(el);
        } else if (visible || ready) {
          secondary.push(el);
        }
      }
    }
    if (el.shadowRoot) {
      el.shadowRoot.querySelectorAll('video, bwp-video').forEach((inner) => inspect(inner, inPlayerScope));
    }
  };

  for (let i = 0; i < selectors.length; i++) {
    const selector = selectors[i];
    const inPlayerScope = i < 4;
    document.querySelectorAll(selector).forEach((node) => inspect(node, inPlayerScope));
  }

  return primary.length > 0 ? primary : secondary;
}

/**
 * 查找当前页面中的 B 站主播放器媒体元素，并跳转到指定秒数。
 */
export function seekBiliPlayer(seconds: number): SeekPlayerResult {
  const safeSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const el = findActiveBiliVideoElement();

  if (!el) {
    return { ok: false, reason: 'no_player', targetSeconds: safeSeconds };
  }

  const actualDuration =
    typeof el.duration === 'number' && Number.isFinite(el.duration) && el.duration > 0
      ? el.duration
      : undefined;

  if (actualDuration !== undefined && safeSeconds > actualDuration + 1) {
    return {
      ok: false,
      reason: 'out_of_range',
      actualDuration,
      targetSeconds: safeSeconds
    };
  }

  const clampedTarget =
    actualDuration !== undefined
      ? Math.min(safeSeconds, Math.max(0, actualDuration - 0.2))
      : safeSeconds;

  el.currentTime = clampedTarget;
  if (typeof el.play === 'function') {
    try {
      const maybePromise = el.play();
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // 浏览器自动播放策略限制时静默忽略
    }
  }

  return { ok: true, actualDuration, targetSeconds: clampedTarget };
}

/**
 * 定时轻量订阅当前播放器播放进度与播放状态（用于字幕高亮、课程总结音浪与自动跟随滚动）。
 */
export function subscribePlayerTime(
  onTime: (currentTime: number, isPlaying: boolean) => void
): () => void {
  let lastReported = -1;
  let lastPlaying: boolean | null = null;
  const timer = window.setInterval(() => {
    const el = findActiveBiliVideoElement();
    if (!el) return;
    const t = Number(el.currentTime);
    const ready = typeof el.readyState === 'number' ? el.readyState >= 2 : true;
    const isPlaying = !el.paused && !el.ended && ready;
    if (
      Number.isFinite(t) &&
      (Math.abs(t - lastReported) >= 0.2 || lastPlaying !== isPlaying)
    ) {
      lastReported = t;
      lastPlaying = isPlaying;
      onTime(t, isPlaying);
    }
  }, 300);

  return () => window.clearInterval(timer);
}

export interface CapturedFrame {
  seconds: number;
  label: string;
  dataUrl: string;
}

/**
 * 截取当前 B 站播放画面：只从本页正在播放的 <video> 直接绘制 Canvas。
 * 不调用 chrome.tabs.captureVisibleTab：它需要 activeTab/<all_urls>，且普通页面内按钮点击不会
 * 授予 activeTab；旧的兜底在真实扩展中必然失败，还会把“全页截图”暴露给页面可控的几何布局。
 */
export async function captureCurrentVideoFrame(
  maxWidth = 960,
  quality = 0.84
): Promise<CapturedFrame> {
  const videoEl = findActiveBiliVideoElement();
  if (!videoEl) {
    throw new Error('未找到正在播放的 B 站视频元素。');
  }

  const seconds = Math.max(0, Number(videoEl.currentTime) || 0);
  const label = formatSeconds(seconds);

  // 1. 尝试直接从 HTMLVideoElement 绘制（无跨域污染时速度最快）
  if (videoEl instanceof HTMLVideoElement && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
    try {
      const scale = Math.min(1, maxWidth / videoEl.videoWidth);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(videoEl.videoWidth * scale);
      canvas.height = Math.round(videoEl.videoHeight * scale);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        return { seconds, label, dataUrl };
      }
    } catch {
      throw new Error(
        '当前视频受跨域或版权保护，浏览器不允许从播放器直接截帧。扩展不会申请全页截图权限；请使用 B 站自带的截图功能，或关闭该保护后再试。'
      );
    }
  }

  throw new Error('视频画面尚未就绪，请等待播放器完成加载后再截图。');
}

/**
 * 零跳转静默抓取当前播放器正在显示的原画高清帧（用于播放经过章节时刻时无感升级预览图）。
 */
export function captureCurrentVideoFrameSilent(
  maxWidth = 1280,
  quality = 0.88
): CapturedFrame | null {
  const videoEl = findActiveBiliVideoElement();
  if (
    !(videoEl instanceof HTMLVideoElement) ||
    videoEl.videoWidth <= 0 ||
    videoEl.videoHeight <= 0 ||
    videoEl.readyState < 2
  ) {
    return null;
  }
  try {
    const seconds = Math.max(0, Number(videoEl.currentTime) || 0);
    const scale = Math.min(1, maxWidth / videoEl.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(videoEl.videoWidth * scale);
    canvas.height = Math.round(videoEl.videoHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    return { seconds, label: formatSeconds(seconds), dataUrl };
  } catch {
    return null;
  }
}

async function waitForVideoSeekReady(
  videoEl: MediaLikeElement,
  targetSeconds: number,
  timeoutMs = 2800
): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    let readyTimer: number | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      videoEl.removeEventListener('seeked', onSeeked);
      videoEl.removeEventListener('loadeddata', onFrameReady);
      videoEl.removeEventListener('canplay', onFrameReady);
      window.clearTimeout(timer);
      if (readyTimer !== null) window.clearTimeout(readyTimer);
      resolve();
    };
    const onFrameReady = () => {
      const ready = typeof videoEl.readyState === 'number' ? videoEl.readyState >= 2 : true;
      if (ready) done();
    };
    const onSeeked = () => {
      const ready = typeof videoEl.readyState === 'number' ? videoEl.readyState >= 2 : true;
      if (ready) {
        readyTimer = window.setTimeout(done, 40);
        return;
      }
      videoEl.addEventListener('loadeddata', onFrameReady, { once: true });
      videoEl.addEventListener('canplay', onFrameReady, { once: true });
      readyTimer = window.setTimeout(done, 500);
    };
    const timer = window.setTimeout(done, timeoutMs);
    videoEl.addEventListener('seeked', onSeeked, { once: true });
    const ready = typeof videoEl.readyState === 'number' ? videoEl.readyState >= 2 : true;
    if (Math.abs((videoEl.currentTime || 0) - targetSeconds) < 0.35 && ready) {
      readyTimer = window.setTimeout(done, 100);
    }
  });
}

function restoreVideoPlaybackState(
  videoEl: MediaLikeElement,
  originalTime: number,
  wasPaused: boolean
): void {
  try {
    videoEl.currentTime = originalTime;
    if (wasPaused && typeof videoEl.pause === 'function') {
      videoEl.pause();
    } else if (!wasPaused && typeof videoEl.play === 'function') {
      const p = videoEl.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch {
    // 忽略播放器恢复异常
  }
}

/**
 * 先把 B 站播放器跳转到指定秒数，待画面解码就绪后截取真实高清帧；
 * 若 restoreOriginal=true，截完立即恢复用户原来的播放秒数与播放/暂停状态。
 */
export async function seekAndCaptureVideoFrame(
  targetSeconds: number,
  opts?: { restoreOriginal?: boolean; maxWidth?: number; quality?: number }
): Promise<CapturedFrame> {
  const videoEl = findActiveBiliVideoElement();
  if (!videoEl) {
    throw new Error('未找到正在播放的 B 站视频元素。');
  }
  const originalTime = Math.max(0, Number(videoEl.currentTime) || 0);
  const wasPaused = Boolean(videoEl.paused);

  try {
    const dur = Number(videoEl.duration);
    const clamped =
      Number.isFinite(dur) && dur > 0
        ? Math.max(0, Math.min(targetSeconds, Math.max(0, dur - 0.3)))
        : Math.max(0, targetSeconds);

    if (opts?.restoreOriginal && typeof videoEl.pause === 'function') {
      videoEl.pause();
    }
    if (opts?.restoreOriginal) {
      videoEl.currentTime = clamped;
    } else {
      const res = seekBiliPlayer(clamped);
      if (!res.ok) {
        throw new Error('当前页面未能跳转播放器进度，无法定位截帧。');
      }
    }
    await waitForVideoSeekReady(videoEl, clamped, 2800);
    return await captureCurrentVideoFrame(opts?.maxWidth ?? 1280, opts?.quality ?? 0.88);
  } finally {
    if (opts?.restoreOriginal) {
      restoreVideoPlaybackState(videoEl, originalTime, wasPaused);
    }
  }
}

/**
 * 一键为课程总结多个章节批量截取原画高清帧（800px JPEG）：
 * 自动记住并在结束后恢复用户的原始播放进度与播放/暂停态，支持中途取消。
 */
export async function batchCaptureHdVideoFrames(
  targets: Array<{ key: string; seconds: number }>,
  onFrame: (key: string, frame: CapturedFrame, doneCount: number, totalCount: number) => void,
  signal?: AbortSignal
): Promise<{ captured: number; failed: number }> {
  const videoEl = findActiveBiliVideoElement();
  if (!videoEl || !(videoEl instanceof HTMLVideoElement) || videoEl.videoWidth <= 0) {
    throw new Error('视频播放器尚未就绪，请先让视频加载出画面后再点击高清截帧。');
  }

  const originalTime = Math.max(0, Number(videoEl.currentTime) || 0);
  const wasPaused = Boolean(videoEl.paused);
  let captured = 0;
  let failed = 0;

  try {
    if (typeof videoEl.pause === 'function') {
      videoEl.pause();
    }
    const dur = Number(videoEl.duration);
    for (let i = 0; i < targets.length; i++) {
      if (signal?.aborted) break;
      const item = targets[i];
      const clamped =
        Number.isFinite(dur) && dur > 0
          ? Math.max(0, Math.min(item.seconds, Math.max(0, dur - 0.3)))
          : Math.max(0, item.seconds);
      try {
        videoEl.currentTime = clamped;
        await waitForVideoSeekReady(videoEl, clamped, 2800);
        if (signal?.aborted) break;
        const frame = await captureCurrentVideoFrame(1280, 0.88);
        captured++;
        onFrame(item.key, frame, i + 1, targets.length);
      } catch {
        failed++;
      }
    }
  } finally {
    restoreVideoPlaybackState(videoEl, originalTime, wasPaused);
  }

  return { captured, failed };
}

/**
 * 监听 B 站 SPA 路由与分P切换。
 */
export function observeSpaUrlChange(onChange: (newUrl: string) => void): () => void {
  let lastUrl = window.location.href;

  const check = () => {
    const current = window.location.href;
    if (current !== lastUrl) {
      lastUrl = current;
      onChange(current);
    }
  };

  window.addEventListener('popstate', check);
  window.addEventListener('hashchange', check);
  const timer = window.setInterval(check, 500);

  return () => {
    window.removeEventListener('popstate', check);
    window.removeEventListener('hashchange', check);
    window.clearInterval(timer);
  };
}

/**
 * 探测当前 B 站页面或系统是否处于深色模式。
 */
export function detectBiliDarkTheme(): boolean {
  const html = document.documentElement;
  if (
    html.classList.contains('night-mode') ||
    html.getAttribute('data-theme') === 'dark' ||
    document.body?.classList.contains('night-mode')
  ) {
    return true;
  }

  try {
    const bg = window.getComputedStyle(document.body).backgroundColor;
    const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
    if (rgb) {
      const r = Number(rgb[1]);
      const g = Number(rgb[2]);
      const b = Number(rgb[3]);
      if (!bg.startsWith('rgba') || !bg.endsWith(', 0)')) {
        const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
        if (luminance < 90) return true;
        if (luminance > 200) return false;
      }
    }
  } catch {
    // 忽略读取异常
  }

  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

// ==================== 播放器进度条章节与恰饭打点 ====================

const MARKER_STYLE_ID = 'bili-ai-progress-markers-style';
const MARKER_LAYER_ID = 'bili-ai-progress-markers-layer';

const MARKER_CSS = `
#${MARKER_LAYER_ID} {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 35;
}

.bili-ai-pm-dot {
  position: absolute;
  top: 50%;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #00aeec;
  border: 1.5px solid #ffffff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
  transform: translate(-50%, -50%);
  pointer-events: auto;
  cursor: pointer;
  transition: transform 0.14s ease, background-color 0.14s ease;
}

.bili-ai-pm-dot:hover {
  transform: translate(-50%, -50%) scale(1.45);
  background: #fb7299;
  z-index: 4;
}

.bili-ai-pm-sponsor {
  position: absolute;
  top: 50%;
  height: 6px;
  min-width: 8px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.85);
  transform: translateY(-50%);
  pointer-events: auto;
  cursor: pointer;
}

.bili-ai-pm-tip {
  position: absolute;
  bottom: 14px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(24, 25, 28, 0.92);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 6px;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.12s ease;
  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.3);
}

.bili-ai-pm-dot:hover .bili-ai-pm-tip,
.bili-ai-pm-sponsor:hover .bili-ai-pm-tip {
  opacity: 1;
}

.bili-ai-pm-ab-range {
  position: absolute;
  top: 50%;
  height: 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.9);
  transform: translateY(-50%);
  pointer-events: none;
  z-index: 3;
}

.bili-ai-pm-ab-pin {
  position: absolute;
  top: 50%;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #10b981;
  border: 1.5px solid #ffffff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
  transform: translate(-50%, -50%);
  pointer-events: none;
  z-index: 4;
}

.bili-ai-cn-point-layer {
  position: absolute;
  inset: 0;
  z-index: 34;
  pointer-events: none;
}

.bili-ai-cn-point {
  position: absolute;
  top: 50%;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  background: transparent;
  transform: translate(-50%, -50%);
  pointer-events: auto;
  cursor: pointer;
}

.bili-ai-cn-point-diamond {
  display: block;
  width: 8px;
  height: 8px;
  margin: 4px;
  border: 1.5px solid #ffffff;
  border-radius: 2px;
  background: #ffb400;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  transform: rotate(45deg);
}

.bili-ai-cn-point:hover .bili-ai-cn-point-diamond,
.bili-ai-cn-point:focus-visible .bili-ai-cn-point-diamond {
  background: #fb7299;
  transform: rotate(45deg) scale(1.25);
}

.bili-ai-cn-point-tip {
  position: absolute;
  bottom: 18px;
  left: 50%;
  max-width: 280px;
  overflow: hidden;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(24, 25, 28, 0.94);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
  transform: translateX(-50%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.3);
}

.bili-ai-cn-point:hover .bili-ai-cn-point-tip,
.bili-ai-cn-point:focus-visible .bili-ai-cn-point-tip {
  opacity: 1;
}
`;

const AB_LAYER_ID = 'bili-ai-ab-loop-markers-layer';

export class PlayerProgressMarkers {
  private layer: HTMLDivElement | null = null;
  private abLayer: HTMLDivElement | null = null;
  private courseNoteLayer: HTMLDivElement | null = null;
  private onSeek: (seconds: number) => void;
  private onCourseNotePointClick?: (sectionIndex: number, seconds: number) => void;

  constructor(
    onSeek: (seconds: number) => void,
    onCourseNotePointClick?: (sectionIndex: number, seconds: number) => void
  ) {
    this.onSeek = onSeek;
    this.onCourseNotePointClick = onCourseNotePointClick;
  }

  public render(markers: ChapterMarker[], duration: number): void {
    this.clearChapters();
    if (markers.length === 0 || duration <= 0) return;
    if (!canMutateBiliAppDom({ requireVideoReady: true })) return;

    const progressBar =
      document.querySelector<HTMLElement>('.bpx-player-progress-schedule') ??
      document.querySelector<HTMLElement>('.bpx-player-progress');
    if (!progressBar) return;

    this.ensureStyle();

    const layer = document.createElement('div');
    layer.id = MARKER_LAYER_ID;

    for (const marker of markers) {
      const startPct = Math.max(0, Math.min(100, (marker.seconds / duration) * 100));
      const tipText = `${marker.isSponsor ? '[恰饭/推广] ' : ''}${formatSeconds(marker.seconds)} ${marker.label}`;

      if (marker.isSponsor && marker.endSeconds && marker.endSeconds > marker.seconds) {
        const endPct = Math.max(startPct + 0.8, Math.min(100, (marker.endSeconds / duration) * 100));
        const span = document.createElement('div');
        span.className = 'bili-ai-pm-sponsor';
        span.style.left = `${startPct}%`;
        span.style.width = `${endPct - startPct}%`;
        span.innerHTML = `<span class="bili-ai-pm-tip">${escapeHtml(tipText)}（点击跳过）</span>`;
        span.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.onSeek(marker.endSeconds!);
        });
        layer.appendChild(span);
      } else {
        const dot = document.createElement('div');
        dot.className = 'bili-ai-pm-dot';
        if (marker.isSponsor) {
          dot.style.background = '#f59e0b';
        }
        dot.style.left = `${startPct}%`;
        dot.innerHTML = `<span class="bili-ai-pm-tip">${escapeHtml(tipText)}</span>`;
        dot.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.onSeek(marker.seconds);
        });
        layer.appendChild(dot);
      }
    }

    progressBar.appendChild(layer);
    this.layer = layer;
  }

  public renderAbLoop(startSec: number | null, endSec: number | null, duration: number): void {
    this.clearAbLoop();
    if (duration <= 0 || (startSec === null && endSec === null)) return;
    if (!canMutateBiliAppDom({ requireVideoReady: true })) return;

    const progressBar =
      document.querySelector<HTMLElement>('.bpx-player-progress-schedule') ??
      document.querySelector<HTMLElement>('.bpx-player-progress');
    if (!progressBar) return;

    this.ensureStyle();
    const layer = document.createElement('div');
    layer.id = AB_LAYER_ID;
    layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:36;';

    if (startSec !== null && endSec !== null && endSec > startSec) {
      const leftPct = Math.max(0, Math.min(100, (startSec / duration) * 100));
      const rightPct = Math.max(leftPct + 0.5, Math.min(100, (endSec / duration) * 100));
      const range = document.createElement('div');
      range.className = 'bili-ai-pm-ab-range';
      range.style.left = `${leftPct}%`;
      range.style.width = `${rightPct - leftPct}%`;
      layer.appendChild(range);
    }

    if (startSec !== null) {
      const pinA = document.createElement('div');
      pinA.className = 'bili-ai-pm-ab-pin';
      pinA.style.left = `${Math.max(0, Math.min(100, (startSec / duration) * 100))}%`;
      layer.appendChild(pinA);
    }
    if (endSec !== null) {
      const pinB = document.createElement('div');
      pinB.className = 'bili-ai-pm-ab-pin';
      pinB.style.left = `${Math.max(0, Math.min(100, (endSec / duration) * 100))}%`;
      layer.appendChild(pinB);
    }

    progressBar.appendChild(layer);
    this.abLayer = layer;
  }

  public clearAbLoop(): void {
    document.getElementById(AB_LAYER_ID)?.remove();
    this.abLayer?.remove();
    this.abLayer = null;
  }

  /**
   * 仿 B 站官方 video-note-sidebar 的「章节节点」：只在 progress 条上渲染 level=1 的章节。
   * 与官方一致：number 只数 level 1；position = start / duration × 100，夹在 0..100。
   */
  public renderCourseNotePoints(
    sections: Array<{ level?: number; title?: string; time?: { startSeconds?: number; endSeconds?: number } }>,
    duration: number
  ): void {
    // 清理旧的普通模式章节层与课程节点层，避免双层圆点/菱形叠加
    this.clearChapters();
    if (!Array.isArray(sections) || sections.length === 0) return;
    if (!canMutateBiliAppDom({ requireVideoReady: true })) return;

    const progressBar =
      document.querySelector<HTMLElement>('.bpx-player-progress-schedule') ??
      document.querySelector<HTMLElement>('.bpx-player-progress');
    if (!progressBar) return;

    let total = duration;
    if (!(total > 0)) total = getCurrentPlayerDuration();
    if (!(total > 0)) {
      for (const section of sections) {
        const end = Number(section.time?.endSeconds);
        if (Number.isFinite(end) && end > total) total = end;
      }
    }
    if (!(total > 0)) return;

    const points: Array<{ number: number; sectionIndex: number; seconds: number; title: string; position: number }> = [];
    let number = 0;
    for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
      const section = sections[sectionIndex];
      if (section.level !== 1) continue;
      if (isNonTimelineAppendixSection({ title: section.title || '' })) continue;
      const seconds = Number(section.time?.startSeconds);
      if (!Number.isFinite(seconds)) continue;
      number += 1;
      const title = section.title || `章节${number}`;
      points.push({
        number,
        sectionIndex,
        seconds,
        title,
        position: Math.min(Math.max((seconds / total) * 100, 0), 100)
      });
    }
    if (points.length === 0) return;

    this.ensureStyle();
    const layer = document.createElement('div');
    layer.id = 'bili-ai-course-note-points-layer';
    layer.className = 'bili-ai-cn-point-layer';
    layer.setAttribute('aria-label', '课程总结章节节点');
    for (const point of points) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'bili-ai-cn-point';
      button.style.left = `${point.position}%`;
      button.dataset.sectionIndex = String(point.sectionIndex);
      button.setAttribute('aria-label', `第${point.number}章，${point.title}`);
      button.innerHTML =
        `<span class="bili-ai-cn-point-diamond" aria-hidden="true"></span>` +
        `<span class="bili-ai-cn-point-tip">${escapeHtml(`${point.number}.${point.title}`)}</span>`;
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.onSeek(point.seconds);
        this.onCourseNotePointClick?.(point.sectionIndex, point.seconds);
      });
      layer.appendChild(button);
    }
    progressBar.appendChild(layer);
    this.courseNoteLayer = layer;
  }

  public clearCourseNotePoints(): void {
    document.getElementById('bili-ai-course-note-points-layer')?.remove();
    this.courseNoteLayer?.remove();
    this.courseNoteLayer = null;
  }

  public clearChapters(): void {
    this.clearCourseNotePoints();
    document.getElementById(MARKER_LAYER_ID)?.remove();
    this.layer?.remove();
    this.layer = null;
  }

  public clear(): void {
    this.clearChapters();
    this.clearAbLoop();
  }
  private ensureStyle(): void {
    if (document.getElementById(MARKER_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = MARKER_STYLE_ID;
    style.textContent = MARKER_CSS;
    (document.head || document.documentElement).appendChild(style);
  }
}

// ==================== 恰饭区间手动跳过浮窗（3秒自动消失 + 跳过后3秒内可撤销） ====================

const SPONSOR_OVERLAY_STYLE_ID = 'bili-ai-sponsor-skip-style';
const SPONSOR_OVERLAY_ID = 'bili-ai-sponsor-skip-overlay';

const SPONSOR_OVERLAY_CSS = `
#${SPONSOR_OVERLAY_ID} {
  position: absolute;
  right: 18px;
  bottom: 70px;
  z-index: 68;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px 10px;
  border-radius: 10px;
  background: rgba(20, 22, 28, 0.92);
  color: #ffffff;
  border: 1px solid rgba(251, 114, 153, 0.55);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
  font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-size: 12.5px;
  line-height: 1.3;
  pointer-events: auto;
  user-select: none;
  caret-color: transparent;
  overflow: hidden;
  animation: bili-ai-sponsor-in 0.18s ease-out;
}

@keyframes bili-ai-sponsor-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.22);
  color: #fbbf24;
  font-size: 11px;
  font-weight: 700;
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-btn {
  border: none;
  border-radius: 7px;
  padding: 4px 10px;
  background: #fb7299;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
  transition: background-color 0.14s ease;
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-btn:hover {
  background: #f05c87;
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-btn-undo {
  background: rgba(0, 174, 236, 0.92);
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-btn-undo:hover {
  background: #009bd6;
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-close {
  border: none;
  background: transparent;
  color: rgba(255, 255, 255, 0.65);
  font-size: 14px;
  line-height: 1;
  padding: 2px 4px;
  cursor: pointer;
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-close:hover {
  color: #ffffff;
}

#${SPONSOR_OVERLAY_ID} .bili-ai-sp-bar {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 2.5px;
  width: 100%;
  background: #fb7299;
  transform-origin: left center;
  animation: bili-ai-sp-countdown 3s linear forwards;
}

#${SPONSOR_OVERLAY_ID}.undo-mode .bili-ai-sp-bar {
  background: #00aeec;
}

@keyframes bili-ai-sp-countdown {
  from {
    transform: scaleX(1);
  }
  to {
    transform: scaleX(0);
  }
}
`;

export interface SponsorSegmentRange {
  key: string;
  startSec: number;
  endSec: number;
  label: string;
}

export class SponsorSkipOverlay {
  private enabled = true;
  private segments: SponsorSegmentRange[] = [];
  private overlayEl: HTMLDivElement | null = null;
  private hideTimer: number | null = null;
  private mode: 'hidden' | 'prompt' | 'undo' = 'hidden';
  private handledKeys = new Set<string>();
  private onSeek: (seconds: number) => void;

  constructor(onSeek: (seconds: number) => void) {
    this.onSeek = onSeek;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.hide();
    }
  }

  public setSegments(markers: ChapterMarker[]): void {
    this.segments = markers
      .filter(
        (m): m is ChapterMarker & { endSeconds: number } =>
          Boolean(m.isSponsor && typeof m.endSeconds === 'number' && m.endSeconds > m.seconds + 1)
      )
      .map((m) => ({
        key: `${Math.floor(m.seconds)}-${Math.floor(m.endSeconds)}`,
        startSec: m.seconds,
        endSec: m.endSeconds,
        label: m.label
      }));
    this.handledKeys.clear();
    if (this.segments.length === 0) {
      this.hide();
    }
  }

  public reset(): void {
    this.segments = [];
    this.handledKeys.clear();
    this.hide();
  }

  /**
   * 随播放器播放进度检查是否进入恰饭区间：
   * - 不自动跳过，等待用户手动点击；
   * - 浮出 3 秒不点自动消失；
   * - 点击跳过后立刻跳到区间末尾，并在 3 秒内提供「点击撤销」返回原位置。
   */
  public onPlayerTime(currentTime: number): void {
    if (!this.enabled || this.segments.length === 0) return;

    // 离开某个已处理区间超过 4 秒后允许再次进入时重新提示
    for (const seg of this.segments) {
      if (this.handledKeys.has(seg.key)) {
        if (currentTime < seg.startSec - 4 || currentTime > seg.endSec + 4) {
          this.handledKeys.delete(seg.key);
        }
      }
    }

    if (this.mode !== 'hidden') return;

    const hit = this.segments.find(
      (seg) =>
        !this.handledKeys.has(seg.key) &&
        currentTime >= seg.startSec - 0.3 &&
        currentTime < seg.endSec - 1.2
    );
    if (!hit) return;

    this.handledKeys.add(hit.key);
    this.showPrompt(hit, currentTime);
  }

  private ensureStyle(): void {
    if (document.getElementById(SPONSOR_OVERLAY_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = SPONSOR_OVERLAY_STYLE_ID;
    style.textContent = SPONSOR_OVERLAY_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  private findHostContainer(): HTMLElement | null {
    return (
      document.querySelector<HTMLElement>('.bpx-player-video-area') ??
      document.querySelector<HTMLElement>('.bpx-player-video-wrap') ??
      document.querySelector<HTMLElement>('#bilibili-player')
    );
  }

  private showPrompt(seg: SponsorSegmentRange, enterTime: number): void {
    this.hide();
    if (!canMutateBiliAppDom({ requireVideoReady: true })) return;
    const host = this.findHostContainer();
    if (!host) return;
    this.ensureStyle();

    const remainingSec = Math.max(1, Math.round(seg.endSec - enterTime));
    const el = document.createElement('div');
    el.id = SPONSOR_OVERLAY_ID;
    el.innerHTML = `
      <span class="bili-ai-sp-badge">恰饭</span>
      <span>检测到推广片段（约 ${remainingSec}s）</span>
      <button type="button" class="bili-ai-sp-btn" data-sp-action="skip">跳过推广</button>
      <button type="button" class="bili-ai-sp-close" data-sp-action="dismiss" title="关闭">×</button>
      <div class="bili-ai-sp-bar"></div>
    `;

    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('dblclick', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-sp-action]');
      if (!target) return;
      const action = target.dataset.spAction;
      if (action === 'dismiss') {
        this.hide();
      } else if (action === 'skip') {
        const beforeSec = getCurrentPlayerTime() ?? enterTime;
        const skippedSec = Math.max(1, Math.round(seg.endSec - beforeSec));
        this.onSeek(seg.endSec);
        this.showUndoToast(seg, beforeSec, skippedSec);
      }
    });

    host.appendChild(el);
    this.overlayEl = el;
    this.mode = 'prompt';

    // 3 秒不点击自动消失
    this.hideTimer = window.setTimeout(() => {
      this.hide();
    }, 3000);
  }

  private showUndoToast(seg: SponsorSegmentRange, undoSec: number, skippedSec: number): void {
    this.hide();
    if (!canMutateBiliAppDom({ requireVideoReady: true })) return;
    const host = this.findHostContainer();
    if (!host) return;
    this.ensureStyle();

    const el = document.createElement('div');
    el.id = SPONSOR_OVERLAY_ID;
    el.className = 'undo-mode';
    el.innerHTML = `
      <span>已跳过 ${skippedSec}s 恰饭</span>
      <button type="button" class="bili-ai-sp-btn bili-ai-sp-btn-undo" data-sp-action="undo">点击撤销</button>
      <div class="bili-ai-sp-bar"></div>
    `;

    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('dblclick', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-sp-action="undo"]');
      if (!target) return;
      // 撤销返回后保持当前区间已处理状态，避免立刻再次弹窗
      this.handledKeys.add(seg.key);
      this.onSeek(undoSec);
      this.hide();
    });

    host.appendChild(el);
    this.overlayEl = el;
    this.mode = 'undo';

    // 3 秒内可撤销，超时自动消失
    this.hideTimer = window.setTimeout(() => {
      this.hide();
    }, 3000);
  }

  public hide(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    document.getElementById(SPONSOR_OVERLAY_ID)?.remove();
    this.overlayEl?.remove();
    this.overlayEl = null;
    this.mode = 'hidden';
  }
}

// ==================== 选定时间区间 A-B 重复循环播放控制器 ====================

export class AbLoopController {
  private state: AbLoopState = {
    startSec: null,
    endSec: null,
    enabled: false,
    loopCount: 0
  };
  private timer: number | null = null;
  private onStateChange: (state: AbLoopState) => void;

  constructor(onStateChange: (state: AbLoopState) => void) {
    this.onStateChange = onStateChange;
  }

  public getState(): AbLoopState {
    return { ...this.state };
  }

  public setStart(seconds: number): void {
    const safe = Math.max(0, Number(seconds.toFixed(1)));
    this.state.startSec = safe;
    if (this.state.endSec !== null && this.state.endSec <= safe + 0.3) {
      this.state.endSec = null;
      this.state.enabled = false;
    }
    this.state.loopCount = 0;
    this.syncTimer();
    this.emit();
  }

  public setEnd(seconds: number): void {
    const safe = Math.max(0, Number(seconds.toFixed(1)));
    this.state.endSec = safe;
    if (this.state.startSec === null) {
      this.state.startSec = 0;
    }
    if (this.state.startSec >= safe - 0.3) {
      this.state.startSec = Math.max(0, Number((safe - 3).toFixed(1)));
    }
    this.state.enabled = true;
    this.state.loopCount = 0;
    this.syncTimer();
    this.emit();
  }

  public setRange(startSec: number, endSec: number, autoEnable = true): void {
    const s = Math.max(0, Number(startSec.toFixed(1)));
    const e = Math.max(s + 0.5, Number(endSec.toFixed(1)));
    this.state = {
      startSec: s,
      endSec: e,
      enabled: autoEnable,
      loopCount: 0
    };
    if (autoEnable) {
      seekBiliPlayer(s);
    }
    this.syncTimer();
    this.emit();
  }

  public toggleEnabled(): boolean {
    if (
      this.state.startSec === null ||
      this.state.endSec === null ||
      this.state.endSec <= this.state.startSec + 0.3
    ) {
      return false;
    }
    this.state.enabled = !this.state.enabled;
    if (this.state.enabled) {
      const now = getCurrentPlayerTime();
      if (now === null || now < this.state.startSec || now >= this.state.endSec) {
        seekBiliPlayer(this.state.startSec);
      }
    }
    this.syncTimer();
    this.emit();
    return true;
  }

  public clear(): void {
    this.state = {
      startSec: null,
      endSec: null,
      enabled: false,
      loopCount: 0
    };
    this.syncTimer();
    this.emit();
  }

  public destroy(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private emit(): void {
    this.onStateChange(this.getState());
  }

  private syncTimer(): void {
    const active =
      this.state.enabled &&
      this.state.startSec !== null &&
      this.state.endSec !== null &&
      this.state.endSec > this.state.startSec + 0.3;

    if (!active) {
      if (this.timer !== null) {
        window.clearInterval(this.timer);
        this.timer = null;
      }
      return;
    }

    if (this.timer !== null) return;
    this.timer = window.setInterval(() => {
      if (!this.state.enabled || this.state.startSec === null || this.state.endSec === null) {
        return;
      }
      const el = findActiveBiliVideoElement();
      if (!el) return;
      // 用户主动暂停时不再强行拉回起点播放；自然播放结束（ended）仍正常循环
      if (el.paused && !el.ended) return;
      const t = Number(el.currentTime);
      if (!Number.isFinite(t)) return;
      if (t >= this.state.endSec || el.ended) {
        el.currentTime = this.state.startSec;
        if (typeof el.play === 'function') {
          try {
            const p = el.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {
            // 忽略
          }
        }
        this.state.loopCount += 1;
        this.emit();
      }
    }, 150);
  }
}
