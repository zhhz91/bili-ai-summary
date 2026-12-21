import type { VideoIdentifier } from '../shared/types';

// BVID 固定为 "BV" + 10 位字母数字（共 12 位），收紧长度避免把相邻长串误当 BV 号。
const BV_REGEX = /(?<![0-9A-Za-z])(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/;
const AV_PATH_REGEX = /\/video\/av(\d+)/i;
const BANGUMI_EP_REGEX = /\/bangumi\/play\/ep(\d+)/i;
const BANGUMI_SS_REGEX = /\/bangumi\/play\/ss(\d+)/i;

/**
 * 从 B 站播放页 URL 中解析视频标识（bvid / aid / epId / seasonId）与分P编号（默认 1）。
 * 支持：
 * - /video/BV1xxxxxxxxx/?p=2
 * - /video/av170001/?p=1
 * - /list/watchlater?bvid=BV1xxxxxxxxx
 * - /list/ml12345?bvid=BV1xxxxxxxxx
 * - /festival/xxx?bvid=BV1xxxxxxxxx
 * - /medialist/play/...?bvid=BV1xxxxxxxxx
 * - /bangumi/play/ep123456 & /bangumi/play/ss12345
 */
export function parseBiliVideoUrl(rawUrl: string): VideoIdentifier | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname !== 'bilibili.com' && !hostname.endsWith('.bilibili.com')) {
    return null;
  }

  const pageParam = Number(url.searchParams.get('p') || '1');
  const page = Number.isInteger(pageParam) && pageParam > 0 ? pageParam : 1;

  // 0. 番剧 / 纪录片 / 电影播放页：显式 ep_id 查询参数优先（常见于 ss 链接指定某一集）
  const epMatch = BANGUMI_EP_REGEX.exec(url.pathname);
  const ssMatch = BANGUMI_SS_REGEX.exec(url.pathname);
  if (epMatch || ssMatch) {
    const queryEpId = Number(url.searchParams.get('ep_id') || '');
    if (Number.isSafeInteger(queryEpId) && queryEpId > 0) {
      return { epId: queryEpId, page: 1 };
    }
    if (epMatch) {
      const epId = Number(epMatch[1]);
      if (Number.isSafeInteger(epId) && epId > 0) {
        return { epId, page: 1 };
      }
    }
    if (ssMatch) {
      const seasonId = Number(ssMatch[1]);
      if (Number.isSafeInteger(seasonId) && seasonId > 0) {
        return { seasonId, page: 1 };
      }
    }
  }

  // 1. 优先从查询参数 bvid 提取（常见于 /list/、/festival/、/medialist/）
  const queryBvid = url.searchParams.get('bvid');
  if (queryBvid && BV_REGEX.test(queryBvid)) {
    const match = BV_REGEX.exec(queryBvid);
    if (match) {
      return { bvid: match[1], page };
    }
  }

  // 2. 从路径提取 BV 号（常见于 /video/BV...）
  const pathBvMatch = BV_REGEX.exec(url.pathname);
  if (pathBvMatch) {
    return { bvid: pathBvMatch[1], page };
  }

  // 3. 兼容旧版 /video/av12345 路径
  const pathAvMatch = AV_PATH_REGEX.exec(url.pathname);
  if (pathAvMatch) {
    const aid = Number(pathAvMatch[1]);
    if (Number.isSafeInteger(aid) && aid > 0) {
      return { aid, page };
    }
  }

  // 4. 兼容查询参数 aid / oid
  const queryAid = Number(url.searchParams.get('aid') || '');
  if (Number.isSafeInteger(queryAid) && queryAid > 0) {
    return { aid: queryAid, page };
  }

  return null;
}

/**
 * 统一视频 key 规则：
 * - 一旦解析出具体集数（epId，含 ss 链接经 fetchVideoMeta 解析后的 meta.epId），一律使用 `ep{epId}`；
 * - `ss{seasonId}` 只是尚未解析出集数前的占位 key，不得作为缓存/历史/截图的最终落库 key；
 * - 普通投稿为 `{bvid}|av{aid}#p{page}`。
 */
export function getCanonicalVideoKey(
  video: VideoIdentifier,
  resolved?: { epId?: number; bvid?: string; aid?: number; page?: number }
): string {
  if (resolved?.epId) return `ep${resolved.epId}`;
  if (video.epId) return `ep${video.epId}`;
  if (video.seasonId && !video.bvid && !video.aid) return `ss${video.seasonId}`;
  const bvid = resolved?.bvid ?? video.bvid;
  const aid = resolved?.aid ?? video.aid;
  const idPart = bvid ? bvid : `av${aid ?? 0}`;
  return `${idPart}#p${resolved?.page ?? video.page}`;
}

export function getVideoKey(video: VideoIdentifier): string {
  if (video.epId) return `ep${video.epId}`;
  if (video.seasonId) return `ss${video.seasonId}`;
  const idPart = video.bvid ? video.bvid : `av${video.aid ?? 0}`;
  return `${idPart}#p${video.page}`;
}
