import { md5 } from '../shared/md5';
import { formatSeconds } from '../shared/time';
import type {
  DanmakuAnalysis,
  DanmakuBucket,
  DanmakuPeak,
  SubtitleSegment,
  TopComment,
  VideoBriefMeta,
  VideoContext,
  VideoIdentifier
} from '../shared/types';

export type BiliApiErrorKind = 'http' | 'network' | 'api' | 'wbi' | 'parse' | 'size' | 'selection';

export interface BiliApiErrorInit {
  kind: BiliApiErrorKind;
  status?: number;
  code?: number;
  retriable?: boolean;
  endpoint?: string;
  cause?: unknown;
}

/**
 * B 站接口 / 媒体错误：区分网络、HTTP 状态、业务 code、WBI 密钥缺失、解析与选集错误，
 * 便于调用方（background/index.ts）按 kind/status/code 给出准确提示并决定是否重试。
 */
export class BiliApiError extends Error {
  readonly kind: BiliApiErrorKind;
  readonly status?: number;
  readonly code?: number;
  readonly retriable: boolean;
  readonly endpoint?: string;
  readonly cause?: unknown;

  constructor(message: string, init: BiliApiErrorInit) {
    super(message);
    this.name = 'BiliApiError';
    this.kind = init.kind;
    this.status = init.status;
    this.code = init.code;
    this.retriable = init.retriable ?? false;
    this.endpoint = init.endpoint;
    this.cause = init.cause;
  }
}

export interface BiliHttpRetryPolicy {
  /** 单次请求最多尝试次数（含首次） */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** ±比例抖动，避免并发请求同时重试再次触发风控 */
  jitterRatio: number;
  maxRetryAfterMs: number;
}

export const BILI_HTTP_RETRY: BiliHttpRetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 400,
  maxDelayMs: 4000,
  jitterRatio: 0.25,
  maxRetryAfterMs: 8000
};

/** 可注入的休眠/随机源：单测替换 sleep/random 后无需真实等待。 */
export const biliRetryRuntime = {
  random: () => Math.random(),
  sleep: (ms: number, signal?: AbortSignal): Promise<void> => abortableSleep(ms, signal)
};

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 412 || status === 429 || status >= 500;
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function computeRetryDelayMs(attempt: number, retryAfterMs: number | null): number {
  if (retryAfterMs !== null) {
    return Math.min(Math.max(0, retryAfterMs), BILI_HTTP_RETRY.maxRetryAfterMs);
  }
  const exponential = Math.min(
    BILI_HTTP_RETRY.maxDelayMs,
    BILI_HTTP_RETRY.baseDelayMs * 2 ** Math.max(0, attempt - 1)
  );
  const jitter = 1 + BILI_HTTP_RETRY.jitterRatio * (biliRetryRuntime.random() * 2 - 1);
  return Math.max(0, Math.round(exponential * jitter));
}

function endpointOf(url: string): string {
  return url.split('?')[0];
}

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];

export function getMixinKey(orig: string): string {
  return MIXIN_KEY_ENC_TAB.map((i) => orig[i] ?? '')
    .join('')
    .slice(0, 32);
}

export function extractWbiKeyFromUrl(url: string): string {
  const filename = url.slice(url.lastIndexOf('/') + 1);
  const dotIdx = filename.lastIndexOf('.');
  return dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
}

export function signWbiParams(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
  wts: number = Math.floor(Date.now() / 1000)
): string {
  const mixinKey = getMixinKey(imgKey + subKey);
  const merged: Record<string, string> = { wts: String(wts) };

  for (const [key, value] of Object.entries(params)) {
    merged[key] = String(value).replace(/[!'()*]/g, '');
  }

  const query = Object.keys(merged)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(merged[key])}`)
    .join('&');

  const wRid = md5(query + mixinKey);
  return `${query}&w_rid=${wRid}`;
}

interface NavCache {
  imgKey: string;
  subKey: string;
  isLogin: boolean;
  fetchedAt: number;
}

let navCache: NavCache | null = null;
const NAV_CACHE_TTL_MS = 10 * 60 * 1000;

async function fetchBiliJson<T>(url: string, signal?: AbortSignal, label = ''): Promise<T> {
  const scope = label ? `${label}接口` : '接口';
  const maxAttempts = BILI_HTTP_RETRY.maxAttempts;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw abortError();
    let resp: Response;
    try {
      resp = await fetch(url, {
        credentials: 'include',
        headers: {
          Accept: 'application/json, text/plain, */*'
        },
        signal
      });
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      const wrapped = new BiliApiError(
        `B 站${scope}网络请求失败：${err instanceof Error ? err.message : String(err)}`,
        { kind: 'network', retriable: true, endpoint: endpointOf(url), cause: err }
      );
      if (attempt >= maxAttempts) throw wrapped;
      await biliRetryRuntime.sleep(computeRetryDelayMs(attempt, null), signal);
      continue;
    }

    if (!resp.ok) {
      const wrapped = new BiliApiError(`B 站${scope}请求失败（HTTP ${resp.status}）`, {
        kind: 'http',
        status: resp.status,
        retriable: isRetryableHttpStatus(resp.status),
        endpoint: endpointOf(url)
      });
      if (wrapped.retriable && attempt < maxAttempts) {
        const retryAfter = parseRetryAfterMs(resp.headers.get('retry-after'));
        await biliRetryRuntime.sleep(computeRetryDelayMs(attempt, retryAfter), signal);
        continue;
      }
      throw wrapped;
    }

    try {
      return (await resp.json()) as T;
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      throw new BiliApiError(`B 站${scope}返回非 JSON 响应`, {
        kind: 'parse',
        retriable: false,
        endpoint: endpointOf(url),
        cause: err
      });
    }
  }

  throw new BiliApiError(`B 站${scope}请求失败`, { kind: 'network', retriable: false });
}

/** 下载字幕 JSON / DASH 音频流：对网络异常与 408/412/429/5xx 做指数退避 + 抖动重试。 */
async function fetchMediaWithRetry(
  url: string,
  signal: AbortSignal | undefined,
  label: string
): Promise<Response> {
  const maxAttempts = BILI_HTTP_RETRY.maxAttempts;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw abortError();
    let resp: Response;
    try {
      resp = await fetch(url, { signal });
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      const wrapped = new BiliApiError(
        `B 站${label}请求失败：${err instanceof Error ? err.message : String(err)}`,
        { kind: 'network', retriable: true, endpoint: endpointOf(url), cause: err }
      );
      if (attempt >= maxAttempts) throw wrapped;
      await biliRetryRuntime.sleep(computeRetryDelayMs(attempt, null), signal);
      continue;
    }

    if (!resp.ok) {
      const wrapped = new BiliApiError(`B 站${label}请求失败（HTTP ${resp.status}）`, {
        kind: 'http',
        status: resp.status,
        retriable: isRetryableHttpStatus(resp.status),
        endpoint: endpointOf(url)
      });
      if (wrapped.retriable && attempt < maxAttempts) {
        const retryAfter = parseRetryAfterMs(resp.headers.get('retry-after'));
        await biliRetryRuntime.sleep(computeRetryDelayMs(attempt, retryAfter), signal);
        continue;
      }
      throw wrapped;
    }

    return resp;
  }

  throw new BiliApiError(`B 站${label}请求失败`, { kind: 'network', retriable: false });
}

/**
 * 带 WBI 签名接口的统一调用：
 * - 首次请求抛错（网络/HTTP）或返回非 0 code / 缺少签名 key 时，强制刷新 nav 密钥后重试一次；
 * - 重试仍失败则抛出真实错误（BiliApiError，含 HTTP status 或业务 code/message），不再伪装成“无数据”；
 * - 只有返回 code === 0 才返回，调用方再判断 data。
 */
async function fetchJsonWithRefreshRetry<T extends { code: number; message?: string }>(
  nav: NavCache,
  signal: AbortSignal | undefined,
  label: string,
  request: (activeNav: NavCache) => Promise<T> | null
): Promise<T> {
  const attempt = async (activeNav: NavCache): Promise<T> => {
    const pending = request(activeNav);
    if (!pending) {
      throw new BiliApiError(`B 站${label}接口缺少 WBI 签名密钥（导航接口未返回 wbi_img）`, {
        kind: 'wbi',
        retriable: true
      });
    }
    const resp = await pending;
    if (!resp || typeof resp.code !== 'number') {
      throw new BiliApiError(`B 站${label}接口响应格式异常`, { kind: 'parse', retriable: true });
    }
    if (resp.code !== 0) {
      throw new BiliApiError(
        `B 站${label}接口返回错误（code ${resp.code}${resp.message ? `：${resp.message}` : ''}）`,
        { kind: 'api', code: resp.code, retriable: true }
      );
    }
    return resp;
  };

  let firstError: unknown;
  try {
    return await attempt(nav);
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    firstError = err;
  }

  let freshNav: NavCache;
  try {
    freshNav = await getBiliNavInfo(signal, true);
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    // 导航刷新本身失败时，保留并抛出首个接口的真实错误（避免用导航错误覆盖原始故障）。
    throw firstError;
  }

  return attempt(freshNav);
}

export async function getBiliNavInfo(
  signal?: AbortSignal,
  forceRefresh = false
): Promise<NavCache> {
  // 若之前未登录，每次重新查一次以便用户登录后立即生效
  if (
    !forceRefresh &&
    navCache &&
    navCache.isLogin &&
    Date.now() - navCache.fetchedAt < NAV_CACHE_TTL_MS
  ) {
    return navCache;
  }

  interface NavResp {
    code: number;
    data?: {
      isLogin?: boolean;
      wbi_img?: {
        img_url?: string;
        sub_url?: string;
      };
    };
  }

  const json = await fetchBiliJson<NavResp>(
    'https://api.bilibili.com/x/web-interface/nav',
    signal,
    '导航'
  );
  const imgUrl = json.data?.wbi_img?.img_url ?? '';
  const subUrl = json.data?.wbi_img?.sub_url ?? '';

  navCache = {
    imgKey: extractWbiKeyFromUrl(imgUrl),
    subKey: extractWbiKeyFromUrl(subUrl),
    isLogin: Boolean(json.data?.isLogin),
    fetchedAt: Date.now()
  };

  return navCache;
}

interface VideoViewResult {
  meta: VideoBriefMeta;
  pageTitles: string[];
}

export async function fetchVideoMeta(
  video: VideoIdentifier,
  signal?: AbortSignal
): Promise<VideoViewResult> {
  // 番剧 / 纪录片 / 电影播放页走 PGC Season 接口
  if (video.epId || video.seasonId) {
    return fetchBangumiMeta(video, signal);
  }

  const query = video.bvid
    ? `bvid=${encodeURIComponent(video.bvid)}`
    : video.aid
      ? `aid=${encodeURIComponent(String(video.aid))}`
      : '';

  if (!query) {
    throw new BiliApiError('未能从当前页面识别视频 BV 号或 AV 号。', { kind: 'selection' });
  }

  interface ViewResp {
    code: number;
    message?: string;
    data?: {
      bvid: string;
      aid: number;
      cid: number;
      title: string;
      desc: string;
      tname?: string;
      duration: number;
      owner?: { name?: string };
      pages?: Array<{
        page: number;
        cid: number;
        part: string;
        duration: number;
      }>;
    };
  }

  const resp = await fetchBiliJson<ViewResp>(
    `https://api.bilibili.com/x/web-interface/view?${query}`,
    signal
  );

  if (resp.code !== 0 || !resp.data) {
    throw new BiliApiError(
      `B 站视频信息接口返回错误（code ${resp.code}${resp.message ? `：${resp.message}` : ''}）`,
      { kind: 'api', code: resp.code }
    );
  }

  const d = resp.data;
  const pages = Array.isArray(d.pages) && d.pages.length > 0 ? d.pages : [];
  const requestedPage = Math.max(1, video.page || 1);
  const matchedPage = pages.find((p) => p.page === requestedPage);
  if (pages.length > 0 && !matchedPage) {
    // 不再静默回落到最后一页：否则会总结错分P并把错误的 page 写进缓存/历史。
    throw new BiliApiError(
      `请求的分P不存在：第 ${requestedPage} P（该视频共 ${pages.length} P）。`,
      { kind: 'selection' }
    );
  }

  const meta: VideoBriefMeta = {
    bvid: d.bvid,
    aid: d.aid,
    cid: matchedPage?.cid ?? d.cid,
    title: d.title || '未命名视频',
    ownerName: d.owner?.name || '未知 UP 主',
    duration: matchedPage?.duration ?? d.duration ?? 0,
    partTitle: matchedPage?.part || '',
    page: matchedPage?.page ?? 1,
    totalPages: Math.max(1, pages.length),
    pages: pages.map((p) => ({
      page: p.page,
      cid: p.cid,
      part: p.part || `第 ${p.page} P`,
      duration: p.duration || 0
    })),
    desc: (d.desc || '').trim(),
    tname: d.tname || ''
  };

  return {
    meta,
    pageTitles: pages.map((p) => `P${p.page} ${p.part}`)
  };
}

async function fetchBangumiMeta(
  video: VideoIdentifier,
  signal?: AbortSignal
): Promise<VideoViewResult> {
  interface PgEpisode {
    id: number;
    aid: number;
    bvid: string;
    cid: number;
    title?: string;
    long_title?: string;
    share_copy?: string;
    duration?: number; // 番剧接口 duration 常为毫秒
  }

  interface SeasonResp {
    code: number;
    message?: string;
    result?: {
      season_title?: string;
      title?: string;
      evaluate?: string;
      up_info?: { uname?: string };
      episodes?: PgEpisode[];
    };
  }

  const q = video.epId ? `ep_id=${video.epId}` : `season_id=${video.seasonId}`;
  const resp = await fetchBiliJson<SeasonResp>(
    `https://api.bilibili.com/pgc/view/web/season?${q}`,
    signal,
    '番剧信息'
  );

  if (resp.code !== 0 || !resp.result) {
    throw new BiliApiError(
      `B 站番剧/纪录片信息接口返回错误（code ${resp.code}${resp.message ? `：${resp.message}` : ''}）`,
      { kind: 'api', code: resp.code }
    );
  }

  const res = resp.result;
  const episodes = Array.isArray(res.episodes) ? res.episodes : [];
  if (episodes.length === 0) {
    throw new BiliApiError('未能从该番剧/纪录片页面找到可解析的剧集列表。', {
      kind: 'selection'
    });
  }

  let matchedIdx: number;
  if (video.epId) {
    matchedIdx = episodes.findIndex((e) => e.id === video.epId);
    if (matchedIdx < 0) {
      // 指定 epId 不在剧集列表中时绝不静默回落第 1 集（会总结错集并写错历史）。
      throw new BiliApiError(
        `B 站番剧/纪录片剧集列表未找到指定剧集（ep ${video.epId}），无法确认当前播放内容。`,
        { kind: 'selection' }
      );
    }
  } else {
    const requested = Math.max(1, Math.floor(video.page || 1));
    if (requested > episodes.length) {
      throw new BiliApiError(
        `请求的分集不存在：第 ${requested} 集（B 站该番剧/纪录片共 ${episodes.length} 集）。`,
        { kind: 'selection' }
      );
    }
    matchedIdx = requested - 1;
  }
  const ep = episodes[matchedIdx];
  const rawDur = Number(ep.duration) || 0;
  const durationSec = rawDur > 100000 ? Math.round(rawDur / 1000) : rawDur;
  const epName = [ep.title, ep.long_title].filter(Boolean).join(' ').trim();
  const seasonName = res.season_title || res.title || '番剧/纪录片';

  const meta: VideoBriefMeta = {
    bvid: ep.bvid,
    aid: ep.aid,
    cid: ep.cid,
    epId: ep.id,
    title: ep.share_copy || (epName ? `${seasonName} - ${epName}` : seasonName),
    ownerName: res.up_info?.uname || seasonName,
    duration: durationSec,
    partTitle: epName,
    page: matchedIdx + 1,
    totalPages: episodes.length,
    pages: episodes.map((item, index) => {
      const d = Number(item.duration) || 0;
      return {
        page: index + 1,
        cid: item.cid,
        epId: item.id,
        bvid: item.bvid,
        part: [item.title, item.long_title].filter(Boolean).join(' ').trim() || `第 ${index + 1} 集`,
        duration: d > 100000 ? Math.round(d / 1000) : d
      };
    }),
    desc: (res.evaluate || '').trim(),
    tname: '番剧/纪录片'
  };

  return {
    meta,
    pageTitles: (meta.pages ?? []).map((p) => `第${p.page}集 ${p.part}`)
  };
}

interface RawSubtitleTrack {
  lan?: string;
  lan_doc?: string;
  subtitle_url?: string;
}

function scoreSubtitleTrack(track: RawSubtitleTrack): number {
  const lan = (track.lan || '').toLowerCase();
  if (!track.subtitle_url) return -1;
  if (lan === 'zh-cn' || lan === 'zh-hans') return 100;
  if (lan === 'zh-hant' || lan === 'zh-tw' || lan === 'zh-hk') return 95;
  if (lan === 'ai-zh') return 85;
  if (lan.startsWith('zh')) return 80;
  if (lan === 'en' || lan === 'en-us' || lan === 'en-gb') return 55;
  if (lan === 'ai-en') return 45;
  return 20;
}

export interface SubtitleFetchResult {
  subtitles: SubtitleSegment[];
  lang?: string;
  langDoc?: string;
  hasLockedTracksWithoutLogin: boolean;
}

export async function fetchVideoSubtitles(
  meta: VideoBriefMeta,
  nav: NavCache,
  signal?: AbortSignal
): Promise<SubtitleFetchResult> {
  interface PlayerResp {
    code: number;
    data?: {
      aid?: number;
      bvid?: string;
      cid?: number;
      subtitle?: {
        subtitles?: RawSubtitleTrack[];
      };
    };
  }

  const extractMatchedTracks = (resp: PlayerResp): RawSubtitleTrack[] => {
    if (!resp.data) return [];
    // 校验返回的 cid 与当前分P一致，防止接口异常串台
    if (resp.data.cid && resp.data.cid !== meta.cid) {
      throw new BiliApiError(
        `B 站字幕接口返回的 cid（${resp.data.cid}）与当前视频（${meta.cid}）不一致，已拒绝使用。`,
        { kind: 'parse' }
      );
    }
    return Array.isArray(resp.data.subtitle?.subtitles) ? resp.data.subtitle.subtitles : [];
  };

  // 严格只使用带 WBI 签名的 player/wbi/v2 接口。
  // 注意：绝不可回退到未签名的旧版 /x/player/v2 —— 该旧接口触发 B 站风控时会返回
  // code:0 的蜜罐假响应，并随机投毒其他完全无关视频的字幕（如买瓜、靶场等）！
  // 首个请求抛错（网络/HTTP）或返回非 0 code 都会先刷新 nav 再重试一次；重试仍失败抛出真实
  // BiliApiError，由调用方展示接口故障，而不是伪装成“视频没有字幕”。
  const wbiResp = await fetchJsonWithRefreshRetry<PlayerResp>(nav, signal, '字幕', (activeNav) => {
    if (!activeNav.imgKey || !activeNav.subKey) return null;
    const signed = signWbiParams(
      { aid: meta.aid, bvid: meta.bvid, cid: meta.cid },
      activeNav.imgKey,
      activeNav.subKey
    );
    return fetchBiliJson<PlayerResp>(
      `https://api.bilibili.com/x/player/wbi/v2?${signed}`,
      signal,
      '字幕'
    );
  });
  if (!wbiResp.data) {
    throw new BiliApiError('B 站字幕接口响应异常（code 0 但缺少 data）。', { kind: 'parse' });
  }
  const tracks = extractMatchedTracks(wbiResp);

  const availableTracks = tracks
    .filter((t) => Boolean(t.subtitle_url && t.subtitle_url.trim()))
    .sort((a, b) => scoreSubtitleTrack(b) - scoreSubtitleTrack(a));

  if (availableTracks.length === 0) {
    return {
      subtitles: [],
      hasLockedTracksWithoutLogin: tracks.length > 0 && !nav.isLogin
    };
  }

  interface SubtitleFile {
    body?: Array<{
      from?: number;
      to?: number;
      content?: string;
    }>;
  }

  const downloadTrack = async (track: RawSubtitleTrack): Promise<SubtitleSegment[]> => {
    let subtitleUrl = track.subtitle_url!.trim();
    if (subtitleUrl.startsWith('//')) {
      subtitleUrl = `https:${subtitleUrl}`;
    } else if (subtitleUrl.startsWith('http://')) {
      subtitleUrl = subtitleUrl.replace(/^http:\/\//, 'https://');
    }

    const subResp = await fetchMediaWithRetry(subtitleUrl, signal, '字幕文件');
    let subJson: SubtitleFile;
    try {
      subJson = (await subResp.json()) as SubtitleFile;
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      throw new BiliApiError('B 站字幕文件解析失败（不是有效 JSON）。', {
        kind: 'parse',
        cause: err
      });
    }
    return (subJson.body ?? [])
      .map((item) => ({
        from: Number(item.from) || 0,
        to: Number(item.to) || Number(item.from) || 0,
        content: (item.content || '').replace(/\s+/g, ' ').trim()
      }))
      .filter((item) => item.content.length > 0);
  };

  // 优先选用时间范围与当前视频时长吻合的轨道，并过滤明显错位/异常超长的轨道
  let mildFallbackCandidate: { track: RawSubtitleTrack; subtitles: SubtitleSegment[] } | null =
    null;

  let lastDownloadError: unknown = null;
  for (const track of availableTracks) {
    let subtitles: SubtitleSegment[];
    try {
      subtitles = await downloadTrack(track);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      // 单条轨道下载异常时容错继续尝试下一条可用字幕轨
      lastDownloadError = err;
      continue;
    }
    if (subtitles.length === 0) continue;

    const lastEnd = subtitles[subtitles.length - 1]?.to ?? 0;
    const severelyCorrupted =
      meta.duration > 0 && lastEnd > Math.max(meta.duration * 2.2, meta.duration + 90);
    if (severelyCorrupted) {
      // 字幕跨度远超视频本身长度（严重错位/异常轨道），跳过以防污染总结
      continue;
    }

    const durationMismatch =
      meta.duration > 0 && lastEnd > meta.duration + 30 && lastEnd > meta.duration * 1.35;

    if (!durationMismatch) {
      return {
        subtitles,
        lang: track.lan,
        langDoc: track.lan_doc,
        hasLockedTracksWithoutLogin: false
      };
    }

    if (!mildFallbackCandidate) {
      mildFallbackCandidate = { track, subtitles };
    }
  }

  if (mildFallbackCandidate) {
    return {
      subtitles: mildFallbackCandidate.subtitles,
      lang: mildFallbackCandidate.track.lan,
      langDoc: mildFallbackCandidate.track.lan_doc,
      hasLockedTracksWithoutLogin: false
    };
  }

  if (lastDownloadError) {
    // 有可用字幕轨但全部下载失败：抛出真实错误（HTTP/网络/解析），不再伪装成“无字幕”。
    throw lastDownloadError;
  }

  return {
    subtitles: [],
    hasLockedTracksWithoutLogin: false
  };
}

export async function fetchTopComments(
  aid: number,
  nav: NavCache,
  signal?: AbortSignal
): Promise<TopComment[]> {
  interface RawReplyItem {
    like?: number;
    member?: { uname?: string };
    content?: { message?: string };
  }

  interface ReplyResp {
    code: number;
    message?: string;
    data?: {
      top?: { upper?: RawReplyItem; admin?: RawReplyItem };
      top_replies?: RawReplyItem[];
      replies?: RawReplyItem[];
    };
  }

  let data: ReplyResp['data'] | undefined;
  const errors: unknown[] = [];

  // 优先尝试 WBI 热评接口：网络/HTTP/风控异常与首个非 0 code 都会刷新密钥重试一次
  try {
    const wbiResp = await fetchJsonWithRefreshRetry<ReplyResp>(nav, signal, '评论', (activeNav) => {
      if (!activeNav.imgKey || !activeNav.subKey) return null;
      const signed = signWbiParams(
        {
          oid: aid,
          type: 1,
          mode: 3,
          pagination_str: JSON.stringify({ offset: '' })
        },
        activeNav.imgKey,
        activeNav.subKey
      );
      return fetchBiliJson<ReplyResp>(
        `https://api.bilibili.com/x/v2/reply/wbi/main?${signed}`,
        signal,
        '评论'
      );
    });
    if (wbiResp.data) {
      data = wbiResp.data;
    } else {
      errors.push(new BiliApiError('B 站评论接口响应异常（code 0 但缺少 data）。', { kind: 'parse' }));
    }
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    errors.push(err);
  }

  // 回退标准热评接口；两者都失败时抛出真实错误，不再伪装成“暂无评论”
  if (!data) {
    try {
      const legacyResp = await fetchBiliJson<ReplyResp>(
        `https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=2&ps=15`,
        signal,
        '评论'
      );
      if (legacyResp.code === 0 && legacyResp.data) {
        data = legacyResp.data;
      } else {
        errors.push(
          new BiliApiError(
            `B 站评论接口返回错误（code ${legacyResp.code}${legacyResp.message ? `：${legacyResp.message}` : ''}）`,
            { kind: 'api', code: legacyResp.code }
          )
        );
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      errors.push(err);
    }
  }

  if (!data) {
    const detail = errors.map((e) => (e instanceof Error ? e.message : String(e))).join('；');
    throw new BiliApiError(`B 站评论获取失败：${detail || '未返回有效评论数据'}`, {
      kind: 'api',
      cause: errors[0]
    });
  }

  const collected: TopComment[] = [];
  const seen = new Set<string>();

  const pushReply = (item: RawReplyItem | undefined, isTop: boolean) => {
    const rawMsg = (item?.content?.message || '').replace(/\s+/g, ' ').trim();
    if (!rawMsg || rawMsg.length < 4) return;
    const cleanMsg = rawMsg.length > 420 ? `${rawMsg.slice(0, 420)}…` : rawMsg;
    if (seen.has(cleanMsg)) return;
    seen.add(cleanMsg);
    collected.push({
      author: item?.member?.uname || '观众',
      likes: Number(item?.like) || 0,
      content: cleanMsg,
      isTop
    });
  };

  pushReply(data.top?.upper, true);
  pushReply(data.top?.admin, true);
  if (Array.isArray(data.top_replies)) {
    for (const r of data.top_replies.slice(0, 2)) {
      pushReply(r, true);
    }
  }
  if (Array.isArray(data.replies)) {
    for (const r of data.replies.slice(0, 15)) {
      pushReply(r, false);
    }
  }

  return collected.slice(0, 16);
}

export interface FormattedSubtitleOutput {
  text: string;
  truncated: boolean;
}

function buildSubtitleLinesWithWindow(
  subtitles: SubtitleSegment[],
  windowSec: number,
  windowChars: number
): string[] {
  const blocks: Array<{ start: number; text: string }> = [];
  let currentStart = subtitles[0].from;
  let currentStartSec = Math.floor(currentStart);
  let currentParts: string[] = [];
  let currentLen = 0;

  const flush = () => {
    if (currentParts.length === 0) return;
    blocks.push({
      start: currentStart,
      text: currentParts.join(' ')
    });
    currentParts = [];
    currentLen = 0;
  };

  for (const seg of subtitles) {
    const segSec = Math.floor(seg.from);
    const shouldSplit =
      currentParts.length > 0 &&
      (windowSec <= 0
        ? segSec !== currentStartSec
        : seg.from - currentStart >= windowSec || currentLen + seg.content.length > windowChars);

    if (shouldSplit) {
      flush();
      currentStart = seg.from;
      currentStartSec = segSec;
    }
    if (currentParts.length === 0) {
      currentStart = seg.from;
      currentStartSec = segSec;
    }
    currentParts.push(seg.content);
    currentLen += seg.content.length + 1;
  }
  flush();

  return blocks.map((b) => `[${formatSeconds(b.start)}] ${b.text}`);
}

export type SubtitleTimePrecision = 'segment' | 'second';

/**
 * 格式化字幕文本供 AI 使用：
 * - `second`（深度笔记模式）：优先逐条保留精确到秒的 [MM:SS] 时间轴，仅超长时按 4s -> 10s -> 20s 阶梯压缩；
 * - `segment`（标准/省流/自定义模式）：按视频时长动态分段合并（3分钟内 6s、3-15分钟 12s、15分钟以上 25s），更省 Token；
 * 若仍超长则采用均匀时间窗口采样（保留首尾），防止简单截断漏掉结尾结论。
 */
export function formatSubtitlesForPrompt(
  subtitles: SubtitleSegment[],
  maxChars: number,
  precision: SubtitleTimePrecision = 'segment'
): FormattedSubtitleOutput {
  if (subtitles.length === 0) {
    return { text: '', truncated: false };
  }

  let tiers: Array<{ windowSec: number; windowChars: number }>;

  if (precision === 'second') {
    tiers = [
      { windowSec: 0, windowChars: 0 },
      { windowSec: 4, windowChars: 80 },
      { windowSec: 10, windowChars: 160 },
      { windowSec: 20, windowChars: 260 }
    ];
  } else {
    const firstFrom = subtitles[0].from;
    const lastTo = subtitles[subtitles.length - 1].to || subtitles[subtitles.length - 1].from;
    const spanSeconds = Math.max(0, lastTo - firstFrom);
    const windowSec = spanSeconds <= 180 ? 6 : spanSeconds <= 900 ? 12 : 25;
    const windowChars = spanSeconds <= 180 ? 65 : spanSeconds <= 900 ? 130 : 220;
    tiers = [{ windowSec, windowChars }];
  }

  let lines: string[] = [];
  let joined = '';

  for (const tier of tiers) {
    lines = buildSubtitleLinesWithWindow(subtitles, tier.windowSec, tier.windowChars);
    joined = lines.join('\n');
    if (joined.length <= maxChars) {
      return { text: joined, truncated: false };
    }
  }

  // 超长时均匀采样保留首尾段落；单行过长时按预算裁剪并加省略号。
  // 绝不退化为仅截头（丢结尾）或返回空串。
  const clipLine = (line: string, budget: number): string => {
    if (budget <= 0) return '';
    if (line.length <= budget) return line;
    if (budget === 1) return '…';
    return `${line.slice(0, budget - 1).trimEnd()}…`;
  };

  const safeBudget = Math.max(1, Math.floor(maxChars));
  if (lines.length === 1) {
    return { text: clipLine(lines[0], safeBudget), truncated: true };
  }

  const avgLineLen = Math.max(20, joined.length / lines.length);
  const estimated = Math.floor((safeBudget - 120) / avgLineLen);
  const targetLines = Math.max(2, Math.min(lines.length, estimated));
  const step = (lines.length - 1) / (targetLines - 1);
  const selected: string[] = [];
  for (let i = 0; i < targetLines; i++) {
    const idx = Math.min(lines.length - 1, Math.round(i * step));
    selected.push(lines[idx]);
  }

  const joinedSelected = selected.join('\n');
  if (joinedSelected.length <= safeBudget) {
    return { text: joinedSelected, truncated: true };
  }

  // 选中的行仍超预算：按行均分预算，超长行裁剪并省略，保证首尾都保留且总长 ≤ maxChars。
  const perLineBudget = Math.floor((safeBudget - (targetLines - 1)) / targetLines);
  if (perLineBudget < 1) {
    // 预算小到放不下多行：保留首行（开头信息）并裁到预算内。
    return { text: clipLine(lines[0], safeBudget), truncated: true };
  }
  const clipped = selected.map((line) => clipLine(line, perLineBudget));
  return {
    text: clipped.join('\n') || clipLine(lines[0], safeBudget),
    truncated: true
  };
}

export function buildUserPromptFromContext(
  context: VideoContext,
  pageTitles: string[] = []
): string {
  const headerLines = [
    `视频标题：${context.title}`,
    `UP 主：${context.ownerName}`,
    context.tname ? `分区：${context.tname}` : '',
    `视频时长：${formatSeconds(context.duration)}`,
    context.totalPages > 1
      ? `当前分P：第 ${context.page}/${context.totalPages} P${context.partTitle ? `（${context.partTitle}）` : ''}`
      : ''
  ].filter(Boolean);

  if (context.desc) {
    const shortDesc = context.desc.length > 800 ? `${context.desc.slice(0, 800)}…` : context.desc;
    headerLines.push(`视频简介：${shortDesc}`);
  }

  const danmakuHint =
    context.danmaku && context.danmaku.totalCount > 0 && context.danmaku.peaks.length > 0
      ? `\n\n观众弹幕高能精华（共 ${context.danmaku.totalCount} 条弹幕）：\n` +
        context.danmaku.peaks
          .map(
            (pk) =>
              `- [${formatSeconds(pk.startSec)}-${formatSeconds(pk.endSec)}] 密度峰值 ${pk.count} 条：${pk.samples.join(' / ')}`
          )
          .join('\n') +
        (context.danmaku.topPhrases.length > 0
          ? `\n高频弹幕热词：${context.danmaku.topPhrases
              .slice(0, 6)
              .map((p) => `${p.text}(${p.count})`)
              .join('、')}`
          : '')
      : '';

  if (context.source === 'subtitle' || context.source === 'asr') {
    const hasTimestamps = context.hasTimestamps !== false;
    const sourceLabel =
      context.source === 'asr'
        ? hasTimestamps
          ? '带时间戳的语音转文字（ASR）字幕'
          : '语音转文字（ASR）纯文本（无时间轴）'
        : '带时间戳的视频字幕';
    const truncateNote = context.truncated
      ? '\n（注：原视频文本极长，以下内容已按全片均匀采样压缩。）'
      : '';
    const commentsHint =
      context.comments.length > 0
        ? `\n\n高赞热门评论与置顶区（供交叉核验 UP 主口误、勘误纠偏、避坑与课代表补充）：\n` +
          context.comments
            .slice(0, 12)
            .map((c, idx) => {
              const tag = c.isTop ? '[置顶] ' : '';
              return `${idx + 1}. ${tag}${c.author}（${c.likes}赞）：${c.content}`;
            })
            .join('\n')
        : '';
    return `${headerLines.join('\n')}

以下是${sourceLabel}正文${hasTimestamps ? '（格式为 [MM:SS] 内容）' : ''}：${truncateNote}

${context.formattedContent}${danmakuHint}${commentsHint}`;
  }

  // 降级模式：标题 + 简介 + 分P列表 + 热门评论 + 弹幕高能
  const extraSections: string[] = [];
  if (pageTitles.length > 1) {
    extraSections.push(`分P目录：\n${pageTitles.slice(0, 30).join('\n')}`);
  }
  if (context.comments.length > 0) {
    const formattedComments = context.comments
      .map((c, idx) => {
        const tag = c.isTop ? '[置顶] ' : '';
        return `${idx + 1}. ${tag}${c.author}（${c.likes}赞）：${c.content}`;
      })
      .join('\n');
    extraSections.push(`高赞热门评论：\n${formattedComments}`);
  } else {
    extraSections.push('高赞热门评论：暂无可用评论。');
  }

  return `${headerLines.join('\n')}

说明：该视频未提供可用字幕，以下为视频元信息、高赞评论与弹幕高能片段，请基于这些信息客观总结。

${extraSections.join('\n\n')}${danmakuHint}`;
}

function decodeXmlEntities(raw: string): string {
  // 单趟替换：只扫描原始字符串，避免 `&amp;#x4F60;` 这类内容被二次解码成“你”。
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        break;
    }
    if (entity[0] !== '#') return match;
    const isHex = entity[1] === 'x' || entity[1] === 'X';
    const codePoint = Number.parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
    if (
      !Number.isFinite(codePoint) ||
      codePoint <= 0 ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      // 非法码点（0、代理区、超出 Unicode 范围）保持原文，交给下游纯文本渲染，绝不抛错。
      return match;
    }
    try {
      return String.fromCodePoint(codePoint);
    } catch {
      return match;
    }
  });
}

/**
 * 解析 B 站弹幕 XML，统计时间轴密度曲线（高能曲线）、峰值区间与高频弹幕精华。
 */
export function parseDanmakuXml(xmlText: string, durationSec: number): DanmakuAnalysis {
  const itemRegex = /<d\s+p="([^"]+)">([\s\S]*?)<\/d>/g;
  const items: Array<{ time: number; text: string }> = [];
  let maxSeenTime = 0;
  let match: RegExpExecArray | null;

  while ((match = itemRegex.exec(xmlText)) !== null) {
    const parts = match[1].split(',');
    const t = Number(parts[0]);
    const text = decodeXmlEntities(match[2]).replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(t) || t < 0 || !text) continue;
    items.push({ time: t, text });
    if (t > maxSeenTime) maxSeenTime = t;
  }

  const effectiveDuration = Math.max(10, durationSec > 0 ? durationSec : Math.ceil(maxSeenTime));
  const bucketCount = Math.min(50, Math.max(12, Math.round(effectiveDuration / 10)));
  const bucketDurationSec = Math.max(1, effectiveDuration / bucketCount);

  const bucketItems: string[][] = Array.from({ length: bucketCount }, () => []);
  const globalFreq = new Map<string, number>();

  for (const item of items) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor(item.time / bucketDurationSec)));
    bucketItems[idx].push(item.text);

    // 过滤过长或纯单字刷屏
    const norm = item.text.trim();
    if (norm.length >= 2 && norm.length <= 28) {
      globalFreq.set(norm, (globalFreq.get(norm) ?? 0) + 1);
    }
  }

  const buckets: DanmakuBucket[] = bucketItems.map((list, i) => {
    const freq = new Map<string, number>();
    for (const s of list) {
      if (s.length <= 32) {
        freq.set(s, (freq.get(s) ?? 0) + 1);
      }
    }
    const topSamples = [...freq.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
      .slice(0, 3)
      .map(([text]) => text);

    return {
      startSec: Math.round(i * bucketDurationSec),
      endSec: Math.round(Math.min(effectiveDuration, (i + 1) * bucketDurationSec)),
      count: list.length,
      topSamples
    };
  });

  // 挑选互不相邻（至少间隔 1 个桶）的 Top 3 高能峰值时刻
  const sortedByCount = buckets
    .map((b, index) => ({ ...b, index }))
    .filter((b) => b.count > 0)
    .sort((a, b) => b.count - a.count);

  const peaks: DanmakuPeak[] = [];
  for (const cand of sortedByCount) {
    const tooClose = peaks.some(
      (p) => Math.abs(p.startSec - cand.startSec) < bucketDurationSec * 1.5
    );
    if (tooClose) continue;
    peaks.push({
      startSec: cand.startSec,
      endSec: cand.endSec,
      count: cand.count,
      samples: cand.topSamples
    });
    if (peaks.length >= 3) break;
  }
  peaks.sort((a, b) => a.startSec - b.startSec);

  const topPhrases = [...globalFreq.entries()]
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([text, count]) => ({ text, count }));

  return {
    totalCount: items.length,
    bucketDurationSec: Math.round(bucketDurationSec),
    buckets,
    peaks,
    topPhrases
  };
}

/**
 * 抓取当前视频的公开弹幕 XML 并生成高能曲线与精华弹幕摘要；若失败（含已 abort）一律返回 undefined。
 * 该 Promise 常被提前创建、较晚才被 await：绝不 reject，避免用户停止/切页时产生 unhandled rejection。
 */
export async function fetchVideoDanmaku(
  cid: number,
  durationSec: number,
  signal?: AbortSignal
): Promise<DanmakuAnalysis | undefined> {
  if (!cid || cid <= 0) return undefined;
  try {
    const resp = await fetch(`https://comment.bilibili.com/${cid}.xml`, {
      credentials: 'include',
      signal
    });
    if (!resp.ok) return undefined;
    const xmlText = await resp.text();
    if (!xmlText || !xmlText.includes('<d ')) return undefined;
    const parsed = parseDanmakuXml(xmlText, durationSec);
    return parsed.totalCount > 0 ? parsed : undefined;
  } catch {
    // 含 AbortError：弹幕属于可选增强，静默降级为 undefined，由主流程的 AbortSignal 决定是否终止。
    return undefined;
  }
}

const MAX_ASR_AUDIO_BYTES = 24 * 1024 * 1024; // 24MB（适配 Whisper / SenseVoice / 本地 ASR 常见限制）

export interface AudioDownloadResult {
  blob: Blob;
  sizeBytes: number;
}

/**
 * 提取 B 站视频的最低码率 DASH 音频轨用于语音转文字（ASR）。
 * 依赖 manifest.json 中的 declarativeNetRequest 规则自动附加 Referer。
 */
export async function fetchVideoAudioBlob(
  meta: VideoBriefMeta,
  nav: NavCache,
  signal?: AbortSignal
): Promise<AudioDownloadResult> {
  interface DashAudioTrack {
    bandwidth?: number;
    baseUrl?: string;
    base_url?: string;
    backupUrl?: string[];
    backup_url?: string[];
  }

  interface PlayUrlResp {
    code: number;
    message?: string;
    data?: { dash?: { audio?: DashAudioTrack[] } };
    result?: { dash?: { audio?: DashAudioTrack[] } };
  }

  // PGC(epId) 与普通视频统一走 fetchJsonWithRefreshRetry：
  // - 有 WBI key 才签名（绝不用空 key 生成 w_rid）；
  // - 首次请求抛错或返回非 0 code 时刷新 nav 重试一次，重试仍失败抛出含 code/message 或 HTTP status 的 BiliApiError；
  // - 不再把所有失败误报成“充电/大会员受限或无音频轨”。
  const resp = await fetchJsonWithRefreshRetry<PlayUrlResp>(
    nav,
    signal,
    meta.epId ? '番剧音频' : '音频',
    (activeNav) => {
      const hasWbiKeys = Boolean(activeNav.imgKey && activeNav.subKey);
      if (meta.epId) {
        const baseQuery = `ep_id=${meta.epId}&cid=${meta.cid}&fnval=16&fourk=0`;
        const query = hasWbiKeys
          ? signWbiParams(
              { ep_id: meta.epId, cid: meta.cid, fnval: 16, fourk: 0 },
              activeNav.imgKey,
              activeNav.subKey
            )
          : baseQuery;
        return fetchBiliJson<PlayUrlResp>(
          `https://api.bilibili.com/pgc/player/web/playurl?${query}`,
          signal,
          '番剧音频'
        );
      }
      if (!hasWbiKeys) return null;
      const signed = signWbiParams(
        {
          avid: meta.aid,
          bvid: meta.bvid,
          cid: meta.cid,
          qn: 16,
          fnval: 16,
          fnver: 0,
          fourk: 0
        },
        activeNav.imgKey,
        activeNav.subKey
      );
      return fetchBiliJson<PlayUrlResp>(
        `https://api.bilibili.com/x/player/wbi/playurl?${signed}`,
        signal,
        '音频'
      );
    }
  );
  const audioTracks: DashAudioTrack[] = meta.epId
    ? (resp.result?.dash?.audio ?? resp.data?.dash?.audio ?? [])
    : (resp.data?.dash?.audio ?? []);

  if (audioTracks.length === 0) {
    throw new Error('未能获取到该视频的音频流（可能是充电/大会员受限或无音频轨）。');
  }

  // 选择带宽最低的音频轨以减小体积、加快上传与转写速度
  const sorted = [...audioTracks].sort(
    (a, b) => (Number(a.bandwidth) || 9e9) - (Number(b.bandwidth) || 9e9)
  );

  const candidateUrls: string[] = [];
  for (const track of sorted) {
    const primary = track.baseUrl || track.base_url;
    if (primary) candidateUrls.push(primary);
    for (const backup of track.backupUrl ?? track.backup_url ?? []) {
      if (backup) candidateUrls.push(backup);
    }
  }

  let lastErr: unknown = new Error('无法下载音频流');
  for (const rawUrl of candidateUrls) {
    const url = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    try {
      const resp = await fetchMediaWithRetry(url, signal, '音频流');

      const contentLength = Number(resp.headers.get('content-length') || '0');
      if (contentLength > MAX_ASR_AUDIO_BYTES) {
        const mb = (contentLength / (1024 * 1024)).toFixed(1);
        throw new BiliApiError(
          `该视频音频体积约 ${mb}MB，超出单次语音转写 24MB 限制（建议改用标题+简介+热评降级总结）。`,
          { kind: 'size', retriable: false }
        );
      }

      let buffer: ArrayBuffer;
      try {
        buffer = await resp.arrayBuffer();
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) throw err;
        throw new BiliApiError(
          `B 站音频流读取失败：${err instanceof Error ? err.message : String(err)}`,
          { kind: 'network', retriable: true, endpoint: endpointOf(url), cause: err }
        );
      }
      if (buffer.byteLength > MAX_ASR_AUDIO_BYTES) {
        const mb = (buffer.byteLength / (1024 * 1024)).toFixed(1);
        throw new BiliApiError(`该视频音频体积 ${mb}MB，超出单次语音转写 24MB 限制。`, {
          kind: 'size',
          retriable: false
        });
      }

      return {
        blob: new Blob([buffer], { type: 'audio/mp4' }),
        sizeBytes: buffer.byteLength
      };
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      lastErr = err;
      if (err instanceof BiliApiError && err.kind === 'size') throw err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

const ALLOWED_VIDEO_STREAM_SUFFIXES = [
  'bilivideo.com',
  'bilivideo.cn',
  'hdslb.com',
  'bilibili.com',
  'akamaized.net'
];

function sanitizeCourseStreamUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_VIDEO_STREAM_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * 获取支持 HTTP Range 随机跳秒的 720P/1080P MP4 直链，供课程总结在离屏隐藏 <video> 中无感抓取清晰板书帧
 * （完全不触碰、不中断用户正在观看的主播放器；未登录也可获 720P，登录态最高 1080P）。
 * - 若调用方未传有效 cid（如历史记录旧条目），自动通过 bvid+page 或 epId 反查真实 cid 并一并返回；
 * - 优先请求不带 platform=html5 的 qn=80&fnval=1（实测自带多条 upos 备用 CDN 节点），无可用 durl 时再回退 html5 接口。
 */
export async function fetchCourseHdMp4Stream(
  params: { bvid?: string; cid?: number; epId?: number; page?: number },
  signal?: AbortSignal
): Promise<import('../shared/types').FetchCourseHdStreamResult> {
  interface Mp4PlayUrlResp {
    code: number;
    message?: string;
    data?: {
      quality?: number;
      timelength?: number;
      durl?: Array<{ url?: string; backup_url?: string[] }>;
    };
    result?: {
      quality?: number;
      timelength?: number;
      durl?: Array<{ url?: string; backup_url?: string[] }>;
    };
  }

  let resolvedCid = Number.isFinite(params.cid) && (params.cid as number) > 0 ? Math.floor(params.cid as number) : 0;
  if (!resolvedCid) {
    if (!params.bvid && !params.epId) {
      return { ok: false, error: '缺少有效视频标识（bvid / epId / cid），无法获取高清截帧流。' };
    }
    try {
      const { meta } = await fetchVideoMeta(
        {
          bvid: params.bvid || undefined,
          epId: params.epId,
          page: params.page && params.page > 0 ? Math.floor(params.page) : 1
        },
        signal
      );
      if (Number.isFinite(meta.cid) && meta.cid > 0) {
        resolvedCid = Math.floor(meta.cid);
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '解析视频 cid 失败，无法获取高清截帧流。'
      };
    }
  }
  if (!resolvedCid) {
    return { ok: false, error: '未能解析到有效 cid，无法获取高清截帧流。' };
  }

  const baseQuery = params.epId
    ? `https://api.bilibili.com/pgc/player/web/playurl?ep_id=${encodeURIComponent(String(params.epId))}&cid=${encodeURIComponent(String(resolvedCid))}&qn=80&fnval=1`
    : params.bvid
      ? `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(params.bvid)}&cid=${encodeURIComponent(String(resolvedCid))}&qn=80&fnval=1`
      : '';
  if (!baseQuery) {
    return { ok: false, error: '缺少视频标识（bvid / epId）。' };
  }

  // 先试标准 qn=80&fnval=1（通常含 2 条备用 upos CDN 节点），无 durl 时再回退 platform=html5&high_quality=1
  const endpoints = [baseQuery, `${baseQuery}&platform=html5&high_quality=1`];
  let lastError = '该视频未提供 MP4 高清直链（可能受版权或大会员限制）。';

  for (const endpoint of endpoints) {
    try {
      const resp = await fetchBiliJson<Mp4PlayUrlResp>(endpoint, signal, '高清截帧流');
      const payload = params.epId ? (resp.result ?? resp.data) : resp.data;
      const durl = payload?.durl?.[0];
      if (!durl) {
        if (resp.message) lastError = resp.message;
        continue;
      }
      const urls: string[] = [];
      const seen = new Set<string>();
      for (const candidate of [durl.url, ...(durl.backup_url ?? [])]) {
        const safe = sanitizeCourseStreamUrl(candidate);
        if (safe && !seen.has(safe)) {
          seen.add(safe);
          urls.push(safe);
        }
      }
      if (urls.length === 0) {
        lastError = '未解析到可信域名的高清视频直链。';
        continue;
      }
      const durationSec =
        typeof payload?.timelength === 'number' && payload.timelength > 0
          ? Math.round(payload.timelength / 1000)
          : undefined;
      return {
        ok: true,
        urls,
        quality: Number(payload?.quality) || 64,
        resolvedCid,
        ...(durationSec ? { durationSec } : {})
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : '获取高清截帧流失败。';
    }
  }

  return {
    ok: false,
    resolvedCid,
    error: lastError
  };
}
