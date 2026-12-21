import {
  crossCheckVisualText,
  formatVisualEvidenceForPrompt,
  selectStoryboardFrames,
  selectStoryboardFramesForTimestamps
} from '../shared/visual-evidence';
import type {
  FetchCourseStoryboardFramesResult,
  OffscreenOcrResult,
  VideoContext,
  VisualEvidenceItem
} from '../shared/types';
import type { OcrSpritePayload } from '../offscreen/ocr';

const MAX_STORYBOARD_FRAMES = 6;
const MAX_COURSE_STORYBOARD_SPRITES = 8;
const MAX_SPRITE_BYTES = 8 * 1024 * 1024;

interface VideoshotResponse {
  code?: number;
  message?: string;
  data?: {
    img_x_len?: number;
    img_y_len?: number;
    img_x_size?: number;
    img_y_size?: number;
    image?: string[];
    index?: number[];
  };
}

function normalizeBiliMediaUrl(raw: string): string | null {
  try {
    const withScheme = raw.startsWith('//') ? `https:${raw}` : raw;
    // 官方索引历史上会返回 http://i0.hdslb.com/...；受信 CDN 升级为 HTTPS 后再下载。
    const upgraded = withScheme.replace(/^http:\/\//i, 'https://');
    const url = new URL(upgraded);
    const trustedHost = url.hostname === 'hdslb.com' || url.hostname.endsWith('.hdslb.com') ||
      url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com');
    return url.protocol === 'https:' && trustedHost ? url.toString() : null;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/** 读取 B 站官方 videoshot 雪碧图索引，失败由调用方降级，不阻断总结。 */
export async function fetchStoryboardPayloads(
  bvid: string,
  cid: number,
  signal: AbortSignal
): Promise<{ sprites: OcrSpritePayload[]; note?: string }> {
  const api = `https://api.bilibili.com/x/player/videoshot?bvid=${encodeURIComponent(bvid)}&cid=${cid}&index=1`;
  const response = await fetch(api, { credentials: 'include', signal });
  if (!response.ok) throw new Error(`关键帧索引请求失败（HTTP ${response.status}）`);
  const json = (await response.json()) as VideoshotResponse;
  if (json.code !== 0 || !json.data) throw new Error(json.message || '视频没有可用关键帧索引');
  const data = json.data;
  const frames = selectStoryboardFrames({
    index: Array.isArray(data.index) ? data.index : [],
    imgXLen: Number(data.img_x_len) || 0,
    imgYLen: Number(data.img_y_len) || 0,
    imgXSize: Number(data.img_x_size) || 0,
    imgYSize: Number(data.img_y_size) || 0,
    maxFrames: MAX_STORYBOARD_FRAMES
  });
  if (frames.length === 0) return { sprites: [], note: '视频未提供可用的关键帧雪碧图。' };

  const bySprite = new Map<number, OcrSpritePayload['frames']>();
  for (const frame of frames) {
    const list = bySprite.get(frame.spriteIndex) ?? [];
    list.push({ id: frame.id, seconds: frame.seconds, sx: frame.sx, sy: frame.sy, sw: frame.sw, sh: frame.sh });
    bySprite.set(frame.spriteIndex, list);
  }
  const images = Array.isArray(data.image) ? data.image : [];
  const sprites: OcrSpritePayload[] = [];
  for (const [spriteIndex, spriteFrames] of bySprite) {
    const raw = images[spriteIndex];
    if (!raw) throw new Error(`缺少第 ${spriteIndex + 1} 张关键帧雪碧图`);
    const resolved = normalizeBiliMediaUrl(raw);
    if (!resolved) throw new Error('关键帧图片地址不在 B 站可信媒体域名内');
    const imgResponse = await fetch(resolved, { credentials: 'omit', signal });
    if (!imgResponse.ok) throw new Error(`关键帧图片下载失败（HTTP ${imgResponse.status}）`);
    const buffer = await imgResponse.arrayBuffer();
    if (buffer.byteLength > MAX_SPRITE_BYTES) throw new Error('关键帧雪碧图超过大小限制');
    const mime = imgResponse.headers.get('content-type') || 'image/jpeg';
    sprites.push({ dataUrl: `data:${mime.split(';')[0]};base64,${bytesToBase64(new Uint8Array(buffer))}`, frames: spriteFrames });
  }
  return { sprites };
}

/**
 * 为课程总结自动画面配图拉取指定时间戳集合对应的 B 站官方 videoshot 雪碧图与精确裁切坐标。
 * 仅请求 B 站受信域名（api.bilibili.com / *.hdslb.com），不新增权限，不打断播放器。
 */
export async function fetchStoryboardFramesForTargets(
  bvid: string,
  cid: number,
  targets: Array<{ key: string; seconds: number }>,
  signal: AbortSignal
): Promise<FetchCourseStoryboardFramesResult> {
  if (!bvid || !cid || targets.length === 0) {
    return { ok: false, error: '缺少视频标识或目标时间戳。' };
  }
  const safeTargets = targets.slice(0, 20);
  const api = `https://api.bilibili.com/x/player/videoshot?bvid=${encodeURIComponent(bvid)}&cid=${cid}&index=1`;
  const response = await fetch(api, { credentials: 'include', signal });
  if (!response.ok) {
    return { ok: false, error: `关键帧索引请求失败（HTTP ${response.status}）` };
  }
  const json = (await response.json()) as VideoshotResponse;
  if (json.code !== 0 || !json.data) {
    return { ok: false, error: json.message || '该视频暂未提供可用关键帧雪碧图' };
  }

  const data = json.data;
  const images = Array.isArray(data.image) ? data.image : [];
  const frames = selectStoryboardFramesForTimestamps({
    index: Array.isArray(data.index) ? data.index : [],
    imgXLen: Number(data.img_x_len) || 0,
    imgYLen: Number(data.img_y_len) || 0,
    imgXSize: Number(data.img_x_size) || 0,
    imgYSize: Number(data.img_y_size) || 0,
    imageCount: images.length,
    targets: safeTargets
  });
  if (frames.length === 0) {
    return { ok: false, error: '未匹配到可用关键帧坐标' };
  }

  const neededSpriteIndices = [...new Set(frames.map((f) => f.spriteIndex))].slice(
    0,
    MAX_COURSE_STORYBOARD_SPRITES
  );
  const spriteIndexSet = new Set(neededSpriteIndices);
  const filteredFrames = frames.filter((f) => spriteIndexSet.has(f.spriteIndex));

  const sprites: Array<{ spriteIndex: number; dataUrl: string }> = [];
  await Promise.all(
    neededSpriteIndices.map(async (spriteIndex) => {
      const raw = images[spriteIndex];
      if (!raw) return;
      const resolved = normalizeBiliMediaUrl(raw);
      if (!resolved) return;
      const imgResponse = await fetch(resolved, { credentials: 'omit', signal });
      if (!imgResponse.ok) return;
      const buffer = await imgResponse.arrayBuffer();
      if (buffer.byteLength > MAX_SPRITE_BYTES) return;
      const mime = (imgResponse.headers.get('content-type') || 'image/jpeg').split(';')[0];
      sprites.push({
        spriteIndex,
        dataUrl: `data:${mime};base64,${bytesToBase64(new Uint8Array(buffer))}`
      });
    })
  );

  if (sprites.length === 0) {
    return { ok: false, error: '关键帧雪碧图下载失败' };
  }
  return { ok: true, sprites, frames: filteredFrames };
}

/**
 * 可选关键帧 OCR：只采 6 个等距画面。失败返回 note 而不抛错，
 * 因为字幕总结仍应继续；绝不把没有 OCR 说成看过画面。
 */
export async function collectVisualEvidence(
  context: VideoContext,
  signal: AbortSignal,
  sendToOffscreen: (message: unknown) => Promise<OffscreenOcrResult>,
  fetchSprites: (
    bvid: string,
    cid: number,
    signal: AbortSignal
  ) => Promise<{ sprites: OcrSpritePayload[]; note?: string }> = fetchStoryboardPayloads
): Promise<{ items: VisualEvidenceItem[]; note?: string }> {
  try {
    if (!context.bvid || !context.cid) return { items: [], note: '缺少视频标识，未采集画面证据。' };
    const { sprites, note } = await fetchSprites(context.bvid, context.cid, signal);
    if (sprites.length === 0) return { items: [], note: note ?? '未找到可用关键帧。' };
    const result = await sendToOffscreen({
      type: 'OFFSCREEN_OCR_SPRITES',
      target: 'offscreen',
      requestId: `ocr-${Date.now()}`,
      sprites
    });
    if (!result?.ok) return { items: [], note: `画面文字证据未采集：${result?.error ?? 'OCR 不可用'}。总结继续仅依据字幕与评论。` };
    const items = (result.frames ?? [])
      .map((frame) => crossCheckVisualText(frame.seconds, frame.text, context, frame.confidence))
      .filter((item) => item.text.trim().length > 0)
      .slice(0, MAX_STORYBOARD_FRAMES);
    if (items.length === 0) {
      return { items: [], note: '关键帧中未识别出清晰文字；这不代表视频没有板书，需要时请回看原视频。' };
    }
    return { items };
  } catch (err) {
    if (signal.aborted) throw err;
    return {
      items: [],
      note: `画面文字证据未采集：${err instanceof Error ? err.message : String(err)}。总结继续仅依据字幕与评论。`
    };
  }
}

export function appendVisualEvidenceToPrompt(
  userPrompt: string,
  evidence: VisualEvidenceItem[] | undefined
): string {
  if (!evidence?.length) return userPrompt;
  const formatted = formatVisualEvidenceForPrompt(evidence);
  return `${userPrompt}\n\n## 关键帧画面文字证据（本地 OCR，仅作交叉核对）\n${formatted}`;
}
