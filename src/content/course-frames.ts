import type { FetchCourseStoryboardFramesResult } from '../shared/types';

export interface CroppedCourseFrame {
  src: string;
  matchedSeconds: number;
}

export interface CourseHdFrameTarget {
  key: string;
  targetSec: number;
  windowStartSec: number;
  windowEndSec: number;
}

export interface BoardFrameScore {
  score: number;
  edgeDensity: number;
  activeCols: number;
  skinRatio: number;
}

/**
 * 为课程总结单个截图槽位规划最多 3 个候选秒数，避免截在“刚开讲板书空白/老师正挡黑板/已擦黑板”的瞬间：
 * - 若 AI 给出的 targetSec 落在本段前 30%（常见误取开讲秒数，如 01:00），自动把窗口中后段板书完成区（约 66% / 84%）纳入候选，
 *   由像素级板书完整度评分器自动优胜劣汰；
 * - 若 targetSec 已位于中后段，则在其前后微调（-6s / 0 / +9s）避开人物遮挡与翻页过渡帧。
 */
export function planBoardCandidateTimestamps(
  targetSec: number,
  windowStartSec: number,
  windowEndSec: number,
  videoDurationSec?: number
): number[] {
  const maxAllowed =
    typeof videoDurationSec === 'number' && Number.isFinite(videoDurationSec) && videoDurationSec > 1
      ? Math.max(0, Math.floor(videoDurationSec - 0.5))
      : Number.POSITIVE_INFINITY;

  const start = Math.max(0, Math.min(maxAllowed, Math.floor(windowStartSec)));
  const end = Math.max(start, Math.min(maxAllowed, Math.floor(windowEndSec)));
  const clamp = (sec: number) => Math.max(start, Math.min(end, Math.round(sec)));
  const target = clamp(targetSec);
  const span = end - start;

  let raw: number[];
  if (span < 12) {
    raw = [target];
  } else {
    const ratio = (target - start) / span;
    if (span >= 35 && ratio < 0.32) {
      // 目标明显偏向开讲早期：保留原时刻并补充本段中后段完整板书候选
      const midLate = clamp(start + span * 0.68);
      const nearEnd = clamp(start + span * 0.85);
      raw = [target, midLate, nearEnd];
    } else if (ratio > 0.88) {
      // 接近节尾：略微回探以防最后几秒已擦黑板或切转场
      const backEarly = clamp(target - Math.min(18, Math.round(span * 0.16)));
      const backMid = clamp(target - Math.min(8, Math.round(span * 0.08)));
      raw = [backEarly, backMid, target];
    } else {
      const earlier = clamp(target - Math.min(7, Math.round(span * 0.08)));
      const later = clamp(target + Math.min(11, Math.round(span * 0.14)));
      raw = [earlier, target, later];
    }
  }

  const dedup: number[] = [];
  for (const s of raw) {
    if (!dedup.some((prev) => Math.abs(prev - s) <= 2)) {
      dedup.push(s);
    }
  }
  return dedup.slice(0, 3);
}

/**
 * 纯本地零依赖的板书/PPT 画面可读性评分器（在 320×180 缩略像素上耗时 < 3ms）：
 * - 聚焦主内容区（避开顶部 8% 水印和底部 12% 字幕/工具栏）；
 * - 高对比度锐利笔画边缘越多、横向 8 列内容铺展越完整，得分越高（自动避开空黑板与擦黑板帧）；
 * - 惩罚纯黑/纯白淡入淡出帧与大面积近景人物肤色遮挡板书的瞬间。
 */
export function scoreBoardFrameRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number
): BoardFrameScore {
  if (width < 16 || height < 16 || data.length < width * height * 4) {
    return { score: -999, edgeDensity: 0, activeCols: 0, skinRatio: 0 };
  }

  const x0 = Math.max(1, Math.floor(width * 0.03));
  const x1 = Math.min(width - 2, Math.floor(width * 0.97));
  const y0 = Math.max(1, Math.floor(height * 0.08));
  const y1 = Math.min(height - 2, Math.floor(height * 0.86));
  const colBins = new Array<number>(8).fill(0);
  const spanX = Math.max(1, x1 - x0);

  let edgeSum = 0;
  let skinPixels = 0;
  let lumSum = 0;
  let lumSqSum = 0;
  let count = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      lumSum += lum;
      lumSqSum += lum * lum;

      const idxR = (y * width + (x + 1)) * 4;
      const idxD = ((y + 1) * width + x) * 4;
      const lumR = 0.299 * data[idxR] + 0.587 * data[idxR + 1] + 0.114 * data[idxR + 2];
      const lumD = 0.299 * data[idxD] + 0.587 * data[idxD + 1] + 0.114 * data[idxD + 2];
      const grad = Math.abs(lum - lumR) + Math.abs(lum - lumD);
      if (grad > 28) {
        edgeSum += Math.min(grad, 180);
        const col = Math.min(7, Math.floor(((x - x0) / spanX) * 8));
        colBins[col]++;
      }

      if (r > 95 && g > 40 && b > 20 && r > g && r > b && Math.abs(r - g) > 15 && r - b > 25) {
        skinPixels++;
      }
      count++;
    }
  }

  if (count === 0) {
    return { score: -999, edgeDensity: 0, activeCols: 0, skinRatio: 0 };
  }

  const meanLum = lumSum / count;
  const variance = Math.max(0, lumSqSum / count - meanLum * meanLum);
  const edgeDensity = edgeSum / count;
  const skinRatio = skinPixels / count;
  const minEdgePerCol = Math.max(6, Math.round(count / 1200));
  const activeCols = colBins.filter((c) => c >= minEdgePerCol).length;

  // 纯黑/纯白/极低对比度转场帧大幅扣分
  const flatPenalty = variance < 80 ? 120 : 0;
  const score =
    Math.round((edgeDensity * 10 + activeCols * 12 - skinRatio * 180 - flatPenalty) * 10) / 10;

  return {
    score,
    edgeDensity: Math.round(edgeDensity * 100) / 100,
    activeCols,
    skinRatio: Math.round(skinRatio * 1000) / 1000
  };
}

type OffscreenMediaOutcome = 'ok' | 'timeout' | 'error' | 'abort';

function loadOffscreenVideoMetadata(
  video: HTMLVideoElement,
  url: string,
  signal?: AbortSignal,
  timeoutMs = 15_000
): Promise<OffscreenMediaOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve('abort');
      return;
    }
    let settled = false;
    const finish = (outcome: OffscreenMediaOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onReady = () => finish(video.videoWidth > 0 && video.videoHeight > 0 ? 'ok' : 'error');
    const onError = () => finish('error');
    const onAbort = () => finish('abort');
    const timer = window.setTimeout(() => finish('timeout'), timeoutMs);

    video.addEventListener('loadedmetadata', onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.src = url;
    video.load();
  });
}

/**
 * 离屏 <video> 定位至目标秒数：
 * 严禁依赖 requestAnimationFrame（用户在后台标签页/最小化窗口等待生成时 rAF 会被 Chromium 挂起，
 * 直接卡满超时导致整篇高清截帧跌回模糊雪碧图）。
 */
function seekOffscreenVideo(
  video: HTMLVideoElement,
  targetSec: number,
  signal?: AbortSignal,
  timeoutMs = 9_000
): Promise<OffscreenMediaOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve('abort');
      return;
    }
    let settled = false;
    let readyTimer: number | null = null;
    const finish = (outcome: OffscreenMediaOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (readyTimer !== null) window.clearTimeout(readyTimer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('loadeddata', onFrameReady);
      video.removeEventListener('canplay', onFrameReady);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onFrameReady = () => {
      if (video.readyState >= 2) finish('ok');
    };
    const onSeeked = () => {
      if (video.readyState >= 2) {
        finish('ok');
        return;
      }
      // 极少数解码器触发 seeked 时 readyState 仍为 1：短暂等待 loadeddata/canplay，不依赖 rAF
      video.addEventListener('loadeddata', onFrameReady, { once: true });
      video.addEventListener('canplay', onFrameReady, { once: true });
      readyTimer = window.setTimeout(() => finish(video.readyState >= 2 ? 'ok' : 'timeout'), 600);
    };
    const onError = () => finish('error');
    const onAbort = () => finish('abort');
    const timer = window.setTimeout(() => finish('timeout'), timeoutMs);

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      video.currentTime = targetSec;
      if (Math.abs(video.currentTime - targetSec) < 0.25 && video.readyState >= 2) {
        readyTimer = window.setTimeout(() => finish('ok'), 60);
      }
    } catch {
      finish('error');
    }
  });
}

/**
 * 离屏隐藏 <video> 原画高清截帧（720P/1080P，最大宽 1280px）：
 * - 全程完全不触碰、不暂停、不跳秒用户正在观看的主播放器；
 * - 每个槽位在安全窗口内评估最多 3 个候选帧，用本地板书可读性评分器自动挑出字迹最完整、最清晰的帧；
 * - 每截完一张立即通过 onFrame 渐进上屏，遇到取消信号或结束时彻底释放视频缓冲；
 * - 单帧超时绝不连坐放弃整篇剩余章节，仅在确认跨域画布污染（SecurityError）或连续媒体错误时切换备用 CDN 节点。
 */
export async function captureCourseFramesOffscreenHd(
  streamUrls: string[],
  targets: CourseHdFrameTarget[],
  onFrame: (key: string, frame: CroppedCourseFrame) => void,
  signal?: AbortSignal,
  opts?: { maxWidth?: number; quality?: number }
): Promise<{ captured: number; failed: number; streamLoaded: boolean; diagnostics: string[] }> {
  if (!streamUrls.length || !targets.length || signal?.aborted) {
    return {
      captured: 0,
      failed: targets.length,
      streamLoaded: false,
      diagnostics: streamUrls.length ? [] : ['no-stream-url']
    };
  }

  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.muted = true;
  video.preload = 'metadata';
  video.playsInline = true;

  const maxWidth = opts?.maxWidth ?? 1280;
  const quality = opts?.quality ?? 0.86;
  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 320;
  probeCanvas.height = 180;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });

  let streamLoaded = false;
  let captured = 0;
  let failed = 0;
  const diagnostics: string[] = [];
  const remainingTargets = [...targets];

  try {
    for (let ui = 0; ui < streamUrls.length; ui++) {
      const url = streamUrls[ui];
      if (signal?.aborted || remainingTargets.length === 0) break;
      const hostLabel = (() => {
        try {
          return new URL(url).hostname;
        } catch {
          return `node-${ui + 1}`;
        }
      })();
      const loadOutcome = await loadOffscreenVideoMetadata(video, url, signal, 15_000);
      if (loadOutcome !== 'ok' || signal?.aborted) {
        diagnostics.push(`${hostLabel}:meta-${loadOutcome}`);
        continue;
      }
      streamLoaded = true;

      const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
      const scale = Math.min(1, maxWidth / Math.max(1, video.videoWidth));
      const outW = Math.max(16, Math.round(video.videoWidth * scale));
      const outH = Math.max(16, Math.round(video.videoHeight * scale));
      const hdCanvas = document.createElement('canvas');
      hdCanvas.width = outW;
      hdCanvas.height = outH;
      const hdCtx = hdCanvas.getContext('2d');
      if (!hdCtx) {
        diagnostics.push(`${hostLabel}:no-canvas-ctx`);
        return { captured, failed: remainingTargets.length, streamLoaded: true, diagnostics };
      }

      let nodeAbandoned = false;
      let consecutiveMediaErrors = 0;
      const nextRemaining: CourseHdFrameTarget[] = [];

      for (let ti = 0; ti < remainingTargets.length; ti++) {
        const target = remainingTargets[ti];
        if (signal?.aborted) break;
        if (nodeAbandoned) {
          nextRemaining.push(target);
          continue;
        }
        const candidates = planBoardCandidateTimestamps(
          target.targetSec,
          target.windowStartSec,
          target.windowEndSec,
          durationSec
        );
        let bestSrc = '';
        let bestSec = target.targetSec;
        let bestScore = Number.NEGATIVE_INFINITY;
        let slotMediaError = false;

        for (const sec of candidates) {
          if (signal?.aborted) break;
          const seekOutcome = await seekOffscreenVideo(video, sec, signal, 9_000);
          if (seekOutcome === 'abort' || signal?.aborted) break;
          if (seekOutcome === 'error') {
            slotMediaError = true;
            diagnostics.push(`${hostLabel}:seek-error@${sec}s`);
            break;
          }
          if (seekOutcome === 'timeout') {
            diagnostics.push(`${hostLabel}:seek-timeout@${sec}s`);
            continue;
          }

          try {
            let score = 0;
            if (probeCtx && candidates.length > 1) {
              probeCtx.drawImage(video, 0, 0, 320, 180);
              const imgData = probeCtx.getImageData(0, 0, 320, 180);
              score = scoreBoardFrameRgba(imgData.data, 320, 180).score;
            }
            if (!bestSrc || score > bestScore) {
              hdCtx.drawImage(video, 0, 0, outW, outH);
              const dataUrl = hdCanvas.toDataURL('image/jpeg', quality);
              if (dataUrl.startsWith('data:image/jpeg;base64,')) {
                bestSrc = dataUrl;
                bestSec = sec;
                bestScore = score;
              }
            }
          } catch (err) {
            // 若当前 CDN 节点触发跨域画布污染（SecurityError），立刻切到下一个备用 CDN 节点重试
            diagnostics.push(
              `${hostLabel}:canvas-${err instanceof Error ? err.name : 'error'}`
            );
            nodeAbandoned = true;
            break;
          }
        }

        if (bestSrc) {
          captured++;
          consecutiveMediaErrors = 0;
          onFrame(target.key, { src: bestSrc, matchedSeconds: bestSec });
        } else {
          nextRemaining.push(target);
          if (slotMediaError) {
            consecutiveMediaErrors++;
            if (consecutiveMediaErrors >= 2) {
              nodeAbandoned = true;
            }
          }
        }
      }

      remainingTargets.length = 0;
      remainingTargets.push(...nextRemaining);
      // 所有槽位都已完成时结束；仍有遗漏槽位且存在下一个备用 CDN 节点时，继续用备用节点补抽遗漏帧
      if (remainingTargets.length === 0) break;
    }
    failed = remainingTargets.length;
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // 忽略清理异常
    }
  }

  return { captured, failed, streamLoaded, diagnostics };
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('雪碧图解码失败'));
    img.src = dataUrl;
  });
}

/**
 * 兜底方案：仅当离屏高清流不可用（如受版权/大会员限制）时，
 * 在页面 Canvas 中把后台下载的 B 站 videoshot 雪碧图裁剪为预览图。
 */
export async function cropStoryboardFramesInPage(
  payload: FetchCourseStoryboardFramesResult
): Promise<Map<string, CroppedCourseFrame>> {
  const out = new Map<string, CroppedCourseFrame>();
  if (!payload.ok || !payload.sprites?.length || !payload.frames?.length) {
    return out;
  }

  const imageMap = new Map<number, HTMLImageElement>();
  await Promise.all(
    payload.sprites.map(async (sprite) => {
      try {
        const img = await loadImage(sprite.dataUrl);
        imageMap.set(sprite.spriteIndex, img);
      } catch {
        // 单张雪碧图解码失败不影响其余雪碧图
      }
    })
  );

  for (const frame of payload.frames) {
    const img = imageMap.get(frame.spriteIndex);
    if (!img || frame.sw <= 0 || frame.sh <= 0) continue;
    const sx = Math.max(0, Math.min(img.naturalWidth - 1, frame.sx));
    const sy = Math.max(0, Math.min(img.naturalHeight - 1, frame.sy));
    const sw = Math.min(frame.sw, img.naturalWidth - sx);
    const sh = Math.min(frame.sh, img.naturalHeight - sy);
    if (sw <= 4 || sh <= 4) continue;

    const targetW = Math.max(sw, Math.min(480, Math.round(sw * 2.5)));
    const targetH = Math.max(sh, Math.round((targetW * sh) / sw));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);
    try {
      const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      if (dataUrl.startsWith('data:image/jpeg;base64,')) {
        out.set(frame.key, {
          src: dataUrl,
          matchedSeconds: frame.matchedSeconds
        });
      }
    } catch {
      // 忽略异常画布
    }
  }

  return out;
}
