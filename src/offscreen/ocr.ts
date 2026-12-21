import { createWorker, PSM, type ImageLike } from 'tesseract.js';
import type { OffscreenOcrResult } from '../shared/types';

export interface OcrSpritePayload {
  dataUrl: string;
  frames: Array<{
    id: string;
    seconds: number;
    sx: number;
    sy: number;
    sw: number;
    sh: number;
  }>;
}

async function loadSprite(dataUrl: string): Promise<{
  source: ImageBitmap;
  canvas: OffscreenCanvas;
  ctx: OffscreenCanvasRenderingContext2D;
}> {
  const blob = await (await fetch(dataUrl)).blob();
  const source = await createImageBitmap(blob);
  // B 站官方视频故事板单帧通常为 480×270；小图先放大再 OCR 可减少行粘连。
  // 已经较宽的帧不再放大，避免大字被放大到 Tesseract 不擅长的字号而掉字。
  const canvas = new OffscreenCanvas(source.width, source.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    source.close();
    throw new Error('离屏画布不可用，无法裁切雪碧图。');
  }
  ctx.drawImage(source, 0, 0);
  return { source, canvas, ctx };
}

/**
 * 在离屏文档内串行识别少量关键帧。用本地打包的 worker/core/lang，
 * 不下载远程脚本，不把图片或识别结果发送到网络。
 */
export async function recognizeSpritesWithOcr(
  sprites: OcrSpritePayload[],
  onProgress?: (message: string) => void
): Promise<OffscreenOcrResult> {
  if (sprites.length === 0) return { ok: true, frames: [] };
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
  try {
    const base = chrome.runtime.getURL('ocr/');
    onProgress?.('正在加载本地 OCR 引擎…');
    worker = await createWorker(['chi_sim', 'eng'], 1, {
      workerPath: `${base}worker.min.js`,
      corePath: `${base}core`,
      langPath: `${base}lang`,
      workerBlobURL: false,
      cacheMethod: 'none',
      logger: (entry) => {
        if (entry.status === 'recognizing text') {
          onProgress?.(`正在识别画面文字 ${Math.round((entry.progress ?? 0) * 100)}%`);
        }
      }
    });
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.AUTO,
      preserve_interword_spaces: '1'
    });
    const frames: NonNullable<OffscreenOcrResult['frames']> = [];
    let loadedSprite = -1;
    let handle: Awaited<ReturnType<typeof loadSprite>> | undefined;
    for (const sprite of sprites) {
      for (const frame of sprite.frames) {
        if (frames.length >= 10) break;
        if (loadedSprite !== sprites.indexOf(sprite)) {
          handle?.source.close();
          handle = await loadSprite(sprite.dataUrl);
          loadedSprite = sprites.indexOf(sprite);
        }
        const crop = new OffscreenCanvas(frame.sw, frame.sh);
        const cctx = crop.getContext('2d');
        if (!cctx || !handle) continue;
        cctx.drawImage(handle.source, frame.sx, frame.sy, frame.sw, frame.sh, 0, 0, frame.sw, frame.sh);
        // 目标宽度约 720px：480×270 的官方故事板约放大 1.5 倍，字高落在
        // Tesseract 更稳的 36–42px；更小的帧最多放大 2 倍，宽帧保持原尺寸。
        const scale = Math.min(2, Math.max(1, 720 / Math.max(1, frame.sw)));
        const scaled = new OffscreenCanvas(Math.round(frame.sw * scale), Math.round(frame.sh * scale));
        const sctx = scaled.getContext('2d');
        if (!sctx) continue;
        sctx.imageSmoothingEnabled = true;
        sctx.imageSmoothingQuality = 'high';
        sctx.drawImage(crop, 0, 0, scaled.width, scaled.height);
        const blob = await scaled.convertToBlob({ type: 'image/png' });
        const result = await worker.recognize(blob as unknown as ImageLike);
        frames.push({
          id: frame.id,
          seconds: frame.seconds,
          text: result.data.text || '',
          confidence: typeof result.data.confidence === 'number' ? result.data.confidence : undefined
        });
      }
    }
    handle?.source.close();
    return { ok: true, frames };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // 引擎已退出时忽略重复释放错误
      }
    }
  }
}
