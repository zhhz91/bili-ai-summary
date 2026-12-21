import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BiliApiError,
  biliRetryRuntime,
  fetchTopComments,
  fetchVideoAudioBlob,
  fetchVideoDanmaku,
  fetchVideoMeta,
  fetchVideoSubtitles,
  formatSubtitlesForPrompt,
  parseDanmakuXml
} from '../src/background/bilibili';
import type { SubtitleSegment, VideoBriefMeta } from '../src/shared/types';

const META: VideoBriefMeta = {
  bvid: 'BV1xx411c7mD',
  aid: 170001,
  cid: 279786,
  title: '测试视频',
  ownerName: '测试UP',
  duration: 600,
  partTitle: 'P1',
  page: 1,
  totalPages: 1,
  desc: '',
  tname: '知识'
};

const NAV = {
  imgKey: '7cd084941338484aae1ad9425b84077c',
  subKey: '4932caff0ff746eab6f01bf08b70ac45',
  isLogin: true,
  fetchedAt: Date.now()
};

const EMPTY_NAV = { imgKey: '', subKey: '', isLogin: false, fetchedAt: Date.now() };

const NAV_JSON = {
  code: 0,
  data: {
    isLogin: true,
    wbi_img: {
      img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
      sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
    }
  }
};

const EMPTY_NAV_JSON = {
  code: -101,
  data: { isLogin: false, wbi_img: { img_url: '', sub_url: '' } }
};

const isNavUrl = (url: string): boolean => url.includes('/x/web-interface/nav');
const isSubtitlesApi = (url: string): boolean => url.includes('/x/player/wbi/v2');
const isPlayUrlApi = (url: string): boolean => url.includes('/player/wbi/playurl');
const isPgcPlayUrlApi = (url: string): boolean => url.includes('/pgc/player/web/playurl');
const isReplyWbiApi = (url: string): boolean => url.includes('/x/v2/reply/wbi/main');
const isReplyLegacyApi = (url: string): boolean => url.includes('/x/v2/reply?');

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function bytesResponse(bytes: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer): Response {
  return new Response(bytes, {
    status: 200,
    headers: { 'content-length': String(bytes.byteLength) }
  });
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn((input: unknown, init?: RequestInit) => Promise.resolve(handler(String(input), init)));
  vi.stubGlobal('fetch', fn);
  return fn;
}

function calledUrls(fn: { mock: { calls: unknown[][] } }): string[] {
  return fn.mock.calls.map((call) => String(call[0]));
}

async function captureError(promise: Promise<unknown>): Promise<BiliApiError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(BiliApiError);
    return err as BiliApiError;
  }
  throw new Error('expected promise to reject with BiliApiError');
}

const subtitleOkBody = {
  code: 0,
  data: {
    cid: META.cid,
    subtitle: {
      subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//aisubtitle.hdslb.com/sub.json' }]
    }
  }
};

const originalSleep = biliRetryRuntime.sleep;
const originalRandom = biliRetryRuntime.random;
let sleeps: number[] = [];

beforeEach(() => {
  sleeps = [];
  biliRetryRuntime.sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  biliRetryRuntime.random = () => 0.5;
});

afterEach(() => {
  biliRetryRuntime.sleep = originalSleep;
  biliRetryRuntime.random = originalRandom;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchVideoSubtitles：字幕接口异常不再伪装成“无字幕”', () => {
  it('首个 WBI 请求 HTTP 500 后刷新 nav 重试一次，重试成功则正常返回字幕', async () => {
    let wbiCalls = 0;
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isSubtitlesApi(url)) {
        wbiCalls++;
        if (wbiCalls <= 3) return new Response('bad gateway', { status: 500 });
        return jsonResponse(subtitleOkBody);
      }
      if (url.includes('aisubtitle.hdslb.com')) {
        return jsonResponse({ body: [{ from: 0.5, to: 1.5, content: ' 你好  世界 ' }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await fetchVideoSubtitles(META, NAV);
    expect(result.subtitles).toEqual([{ from: 0.5, to: 1.5, content: '你好 世界' }]);
    expect(result.lang).toBe('zh-CN');
    expect(result.hasLockedTracksWithoutLogin).toBe(false);

    const urls = calledUrls(fetchMock);
    expect(urls.filter(isSubtitlesApi)).toHaveLength(4);
    expect(urls.filter(isNavUrl)).toHaveLength(1);
    expect(urls[3]).toContain('/x/web-interface/nav');
    expect(urls.some((u) => u.includes('aisubtitle.hdslb.com'))).toBe(true);
    // 首次尝试的两次 HTTP 重试退避（random=0.5 时无抖动偏移）
    expect(sleeps).toEqual([400, 800]);
  });

  it('首个请求异常且刷新重试仍 HTTP 500：抛出真实 HTTP 错误而不是空字幕', async () => {
    const fetchMock = stubFetch((url) =>
      isNavUrl(url) ? jsonResponse(NAV_JSON) : new Response('err', { status: 500 })
    );

    const err = await captureError(fetchVideoSubtitles(META, NAV));
    expect(err.kind).toBe('http');
    expect(err.status).toBe(500);
    expect(err.message).toBe('B 站字幕接口请求失败（HTTP 500）');

    const urls = calledUrls(fetchMock);
    expect(urls.filter(isSubtitlesApi)).toHaveLength(6);
    expect(urls.filter(isNavUrl)).toHaveLength(1);
    expect(sleeps).toEqual([400, 800, 400, 800]);
  });

  it('WBI 首次返回非 0 code（风控 -352）：刷新密钥重试一次成功后返回字幕', async () => {
    let wbiCalls = 0;
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isSubtitlesApi(url)) {
        wbiCalls++;
        if (wbiCalls === 1) return jsonResponse({ code: -352, message: '风控校验失败' });
        return jsonResponse(subtitleOkBody);
      }
      if (url.includes('aisubtitle.hdslb.com')) {
        return jsonResponse({ body: [{ from: 0, to: 1, content: '正常字幕' }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await fetchVideoSubtitles(META, NAV);
    expect(result.subtitles.map((s) => s.content)).toEqual(['正常字幕']);
    expect(wbiCalls).toBe(2);
    expect(calledUrls(fetchMock).filter(isNavUrl)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('风控 code -352 刷新重试后仍失败：抛出含 code 与 message 的 BiliApiError', async () => {
    const fetchMock = stubFetch((url) =>
      isNavUrl(url) ? jsonResponse(NAV_JSON) : jsonResponse({ code: -352, message: '风控校验失败' })
    );

    const err = await captureError(fetchVideoSubtitles(META, NAV));
    expect(err.kind).toBe('api');
    expect(err.code).toBe(-352);
    expect(err.message).toBe('B 站字幕接口返回错误（code -352：风控校验失败）');
    const urls = calledUrls(fetchMock);
    expect(urls.filter(isSubtitlesApi)).toHaveLength(2);
    expect(urls.filter(isNavUrl)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('空 WBI key 绝不生成空签名请求：刷新后仍无 key 抛 wbi 错误且不请求 player/wbi/v2', async () => {
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(EMPTY_NAV_JSON);
      throw new Error(`should not request ${url}`);
    });

    const err = await captureError(fetchVideoSubtitles(META, EMPTY_NAV));
    expect(err.kind).toBe('wbi');
    expect(err.message).toContain('缺少 WBI 签名密钥');
    const urls = calledUrls(fetchMock);
    expect(urls).toHaveLength(1);
    expect(isNavUrl(urls[0])).toBe(true);
    expect(urls.some((u) => u.includes('w_rid='))).toBe(false);
  });

  it('初始 nav 无 key 时先刷新 nav 再签名（签名 URL 必含 wts/w_rid）', async () => {
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isSubtitlesApi(url)) return jsonResponse(subtitleOkBody);
      if (url.includes('aisubtitle.hdslb.com')) {
        return jsonResponse({ body: [{ from: 0, to: 1, content: 'x' }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await fetchVideoSubtitles(META, EMPTY_NAV);
    expect(result.subtitles).toHaveLength(1);
    const urls = calledUrls(fetchMock);
    expect(isNavUrl(urls[0])).toBe(true);
    const wbiUrls = urls.filter(isSubtitlesApi);
    expect(wbiUrls).toHaveLength(1);
    expect(wbiUrls[0]).toContain('w_rid=');
    expect(wbiUrls[0]).toContain('wts=');
  });

  it('字幕轨存在但下载持续 HTTP 500：重试耗尽后抛出下载错误，不再返回空字幕', async () => {
    const fetchMock = stubFetch((url) => {
      if (isSubtitlesApi(url)) return jsonResponse(subtitleOkBody);
      if (url.includes('aisubtitle.hdslb.com')) return new Response('err', { status: 500 });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await captureError(fetchVideoSubtitles(META, NAV));
    expect(err.kind).toBe('http');
    expect(err.status).toBe(500);
    expect(err.message).toBe('B 站字幕文件请求失败（HTTP 500）');
    const urls = calledUrls(fetchMock);
    expect(urls.filter(isSubtitlesApi)).toHaveLength(1);
    expect(urls.filter((u) => u.includes('aisubtitle.hdslb.com'))).toHaveLength(3);
    expect(sleeps).toEqual([400, 800]);
  });

  it('有多条可用轨时单轨下载失败会继续尝试其他轨并返回成功轨', async () => {
    const fetchMock = stubFetch((url) => {
      if (isSubtitlesApi(url)) {
        return jsonResponse({
          code: 0,
          data: {
            cid: META.cid,
            subtitle: {
              subtitles: [
                { lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//aisubtitle.hdslb.com/zh-cn.json' },
                { lan: 'zh-Hant', lan_doc: '繁中', subtitle_url: '//aisubtitle.hdslb.com/zh-hant.json' }
              ]
            }
          }
        });
      }
      if (url.includes('zh-cn.json')) return new Response('missing', { status: 404 });
      if (url.includes('zh-hant.json')) {
        return jsonResponse({ body: [{ from: 1, to: 2, content: '  繁体   字幕 ' }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await fetchVideoSubtitles(META, NAV);
    expect(result.lang).toBe('zh-Hant');
    expect(result.subtitles).toEqual([{ from: 1, to: 2, content: '繁体 字幕' }]);
    const urls = calledUrls(fetchMock);
    // 404 不重试：每条轨只请求一次
    expect(urls.filter((u) => u.includes('zh-cn.json'))).toHaveLength(1);
    expect(urls.filter((u) => u.includes('zh-hant.json'))).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('真正无字幕轨时仍返回空结果；未登录且存在锁定轨时 hasLockedTracksWithoutLogin=true', async () => {
    stubFetch(() =>
      jsonResponse({ code: 0, data: { cid: META.cid, subtitle: { subtitles: [] } } })
    );
    await expect(fetchVideoSubtitles(META, NAV)).resolves.toEqual({
      subtitles: [],
      hasLockedTracksWithoutLogin: false
    });

    stubFetch(() =>
      jsonResponse({
        code: 0,
        data: { cid: META.cid, subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文' }] } }
      })
    );
    await expect(fetchVideoSubtitles(META, { ...NAV, isLogin: false })).resolves.toEqual({
      subtitles: [],
      hasLockedTracksWithoutLogin: true
    });
  });

  it('字幕接口返回的 cid 与当前视频不一致：抛出 parse 错误，拒绝串台数据', async () => {
    stubFetch(() =>
      jsonResponse({
        code: 0,
        data: { cid: 999999, subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: '//aisubtitle.hdslb.com/sub.json' }] } }
      })
    );
    const err = await captureError(fetchVideoSubtitles(META, NAV));
    expect(err.kind).toBe('parse');
    expect(err.message).toContain('cid（999999）');
    expect(err.message).toContain('不一致');
  });

  it('已 abort 的 signal 直接抛 AbortError 且不发起任何请求', async () => {
    const fetchMock = stubFetch(() => {
      throw new Error('should not fetch');
    });
    const ac = new AbortController();
    ac.abort();
    await expect(fetchVideoSubtitles(META, NAV, ac.signal)).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('fetchTopComments：评论接口异常不再伪装成“暂无评论”', () => {
  it('WBI 与备用接口均 HTTP 失败：抛出同时包含两路真实错误的 BiliApiError', async () => {
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isReplyWbiApi(url)) return new Response('forbidden', { status: 412 });
      if (isReplyLegacyApi(url)) return new Response('unavailable', { status: 503 });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await captureError(fetchTopComments(META.aid, NAV));
    expect(err.kind).toBe('api');
    expect(err.message).toContain('B 站评论获取失败');
    expect(err.message).toContain('HTTP 412');
    expect(err.message).toContain('HTTP 503');

    const urls = calledUrls(fetchMock);
    expect(urls.filter(isReplyWbiApi)).toHaveLength(6);
    expect(urls.filter(isNavUrl)).toHaveLength(1);
    expect(urls.filter(isReplyLegacyApi)).toHaveLength(3);
    expect(sleeps).toEqual([400, 800, 400, 800, 400, 800]);
  });

  it('WBI 风控 -352 两次后回退备用接口成功：返回评论而不是报错', async () => {
    let wbiCalls = 0;
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isReplyWbiApi(url)) {
        wbiCalls++;
        return jsonResponse({ code: -352, message: '风控校验失败' });
      }
      if (isReplyLegacyApi(url)) {
        return jsonResponse({
          code: 0,
          data: {
            replies: [
              {
                like: 12,
                member: { uname: '观众A' },
                content: { message: '这是一条很有价值的评论' }
              }
            ]
          }
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const comments = await fetchTopComments(META.aid, NAV);
    expect(comments).toEqual([
      { author: '观众A', likes: 12, content: '这是一条很有价值的评论', isTop: false }
    ]);
    expect(wbiCalls).toBe(2);
    expect(calledUrls(fetchMock).filter(isNavUrl)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('评论接口 code 0 且无评论数据时正常返回空数组（不抛错）', async () => {
    const fetchMock = stubFetch((url) => {
      if (isReplyWbiApi(url)) return jsonResponse({ code: 0, data: {} });
      throw new Error(`unexpected fetch: ${url}`);
    });
    await expect(fetchTopComments(META.aid, NAV)).resolves.toEqual([]);
    expect(calledUrls(fetchMock).filter(isReplyLegacyApi)).toHaveLength(0);
  });
});

function viewJson(pages: Array<{ page: number; cid: number; part: string; duration: number }>) {
  return jsonResponse({
    code: 0,
    data: {
      bvid: 'BV1xx411c7mD',
      aid: 170001,
      cid: pages[0]?.cid ?? 111,
      title: '测试视频',
      desc: '测试简介',
      tname: '知识',
      duration: 600,
      owner: { name: '测试UP' },
      pages
    }
  });
}

describe('fetchVideoMeta / fetchBangumiMeta：选集与分P不再静默错位', () => {
  const PAGES = [
    { page: 1, cid: 11, part: '第一P', duration: 100 },
    { page: 2, cid: 22, part: '第二P', duration: 120 },
    { page: 3, cid: 33, part: '第三P', duration: 140 }
  ];

  it('普通视频分P合法时按 exact page 匹配', async () => {
    stubFetch(() => viewJson(PAGES));
    const { meta, pageTitles } = await fetchVideoMeta({ bvid: 'BV1xx411c7mD', page: 2 });
    expect(meta.cid).toBe(22);
    expect(meta.page).toBe(2);
    expect(meta.partTitle).toBe('第二P');
    expect(meta.duration).toBe(120);
    expect(meta.totalPages).toBe(3);
    expect(pageTitles).toEqual(['P1 第一P', 'P2 第二P', 'P3 第三P']);
  });

  it('普通视频分P越界时抛 selection 错误，不再回落到最后一页', async () => {
    const fetchMock = stubFetch(() => viewJson(PAGES));
    const err = await captureError(fetchVideoMeta({ bvid: 'BV1xx411c7mD', page: 9 }));
    expect(err.kind).toBe('selection');
    expect(err.message).toContain('第 9 P');
    expect(err.message).toContain('共 3 P');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('view 接口业务错误抛出含 code 与 message 的 BiliApiError', async () => {
    stubFetch(() => jsonResponse({ code: -404, message: '啥都木有' }));
    const err = await captureError(fetchVideoMeta({ bvid: 'BV1xx411c7mY', page: 1 }));
    expect(err.kind).toBe('api');
    expect(err.code).toBe(-404);
    expect(err.message).toContain('-404');
    expect(err.message).toContain('啥都木有');
  });

  const seasonJson = () =>
    jsonResponse({
      code: 0,
      result: {
        season_title: '测试番',
        evaluate: '番剧简介',
        up_info: { uname: '番剧UP' },
        episodes: [
          { id: 752819, aid: 1, bvid: 'BV1xx411c7mD', cid: 111, title: '第一', long_title: '集', duration: 1400000 },
          { id: 752820, aid: 2, bvid: 'BV1xx411c7mM', cid: 222, title: '第二', long_title: '集', duration: 1500000 }
        ]
      }
    });

  it('番剧 epId 不在剧集列表时抛 selection 错误，不再静默回落第 1 集', async () => {
    const fetchMock = stubFetch(() => seasonJson());
    const err = await captureError(fetchVideoMeta({ epId: 999999, page: 1 }));
    expect(err.kind).toBe('selection');
    expect(err.message).toContain('ep 999999');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('seasonId + page>1 时选择对应集（按 page 顺序），越界抛 selection 错误', async () => {
    stubFetch(() => seasonJson());
    const { meta } = await fetchVideoMeta({ seasonId: 42516, page: 2 });
    expect(meta.epId).toBe(752820);
    expect(meta.cid).toBe(222);
    expect(meta.page).toBe(2);
    expect(meta.totalPages).toBe(2);
    expect(meta.duration).toBe(1500);

    const err = await captureError(fetchVideoMeta({ seasonId: 42516, page: 9 }));
    expect(err.kind).toBe('selection');
    expect(err.message).toContain('第 9 集');
    expect(err.message).toContain('共 2 集');
  });

  it('番剧 season 接口业务非 0 时抛出含 code/message 的 BiliApiError', async () => {
    stubFetch(() => jsonResponse({ code: -404, message: '啥都木有' }));
    const err = await captureError(fetchVideoMeta({ epId: 752819, page: 1 }));
    expect(err.kind).toBe('api');
    expect(err.code).toBe(-404);
    expect(err.message).toContain('啥都木有');
  });
});

describe('fetchVideoAudioBlob：playurl 刷新重试、空 key 不签名、PGC 校验与退避重试', () => {
  it('普通视频 playurl 非 0 code 两次：刷新密钥重试一次后抛含 code/message 的错误，不误报权限受限', async () => {
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isPlayUrlApi(url)) return jsonResponse({ code: -352, message: '风控校验失败' });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await captureError(fetchVideoAudioBlob(META, NAV));
    expect(err.kind).toBe('api');
    expect(err.code).toBe(-352);
    expect(err.message).toBe('B 站音频接口返回错误（code -352：风控校验失败）');
    expect(err.message).not.toContain('充电');
    expect(err.message).not.toContain('大会员');

    const urls = calledUrls(fetchMock);
    expect(urls.filter(isPlayUrlApi)).toHaveLength(2);
    expect(urls.filter(isNavUrl)).toHaveLength(1);
    expect(urls[1]).toContain('/x/web-interface/nav');
    expect(sleeps).toEqual([]);
  });

  it('普通视频 playurl 首次 -352、刷新后返回音频轨并下载成功', async () => {
    let playCalls = 0;
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isPlayUrlApi(url)) {
        playCalls++;
        if (playCalls === 1) return jsonResponse({ code: -352, message: '风控校验失败' });
        return jsonResponse({
          code: 0,
          data: {
            dash: { audio: [{ bandwidth: 64000, baseUrl: 'https://cdn.bilivideo.com/a.m4s' }] }
          }
        });
      }
      if (url.includes('cdn.bilivideo.com')) return bytesResponse();
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await fetchVideoAudioBlob(META, NAV);
    expect(result.sizeBytes).toBe(3);
    expect(result.blob.type).toBe('audio/mp4');
    const urls = calledUrls(fetchMock);
    expect(urls.filter(isPlayUrlApi)).toHaveLength(2);
    expect(urls.filter(isNavUrl)).toHaveLength(1);
    expect(urls.filter((u) => u.includes('cdn.bilivideo.com'))).toHaveLength(1);
    expect(urls[0]).toContain('/x/player/wbi/playurl');
    expect(urls[0]).toContain('w_rid=');
    expect(sleeps).toEqual([]);
  });

  it('普通视频 nav 空 key：不签名、不请求 playurl，抛 wbi 错误', async () => {
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(EMPTY_NAV_JSON);
      throw new Error(`should not request ${url}`);
    });

    const err = await captureError(fetchVideoAudioBlob(META, EMPTY_NAV));
    expect(err.kind).toBe('wbi');
    expect(err.message).toContain('缺少 WBI 签名密钥');
    const urls = calledUrls(fetchMock);
    expect(urls).toHaveLength(1);
    expect(isNavUrl(urls[0])).toBe(true);
    expect(urls.some((u) => u.includes('playurl'))).toBe(false);
  });

  it('PGC 分支：无 key 时首次请求不带 w_rid/wts；失败后刷新密钥并以签名重试成功', async () => {
    const pgcUrls: string[] = [];
    const fetchMock = stubFetch((url) => {
      if (isPgcPlayUrlApi(url)) {
        pgcUrls.push(url);
        if (pgcUrls.length === 1) return jsonResponse({ code: -352, message: '风控校验失败' });
        return jsonResponse({
          code: 0,
          result: {
            dash: { audio: [{ bandwidth: 64000, baseUrl: 'https://cdn.bilivideo.com/a.m4s' }] }
          }
        });
      }
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (url.includes('cdn.bilivideo.com')) return bytesResponse();
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await fetchVideoAudioBlob({ ...META, epId: 752819, cid: 333 }, EMPTY_NAV);
    expect(result.sizeBytes).toBe(3);
    expect(pgcUrls).toHaveLength(2);
    expect(pgcUrls[0]).not.toContain('w_rid=');
    expect(pgcUrls[0]).not.toContain('wts=');
    expect(pgcUrls[0]).toContain('ep_id=752819');
    expect(pgcUrls[1]).toContain('w_rid=');
    expect(pgcUrls[1]).toContain('wts=');
    expect(pgcUrls[1]).toContain('ep_id=752819');
    expect(pgcUrls[1]).toContain('cid=333');
    expect(calledUrls(fetchMock).filter(isNavUrl)).toHaveLength(1);
  });

  it('PGC 分支非 0 code 刷新重试后仍失败：抛含 code/message 的番剧音频错误', async () => {
    const fetchMock = stubFetch((url) => {
      if (isNavUrl(url)) return jsonResponse(NAV_JSON);
      if (isPgcPlayUrlApi(url)) return jsonResponse({ code: -404, message: '啥都木有' });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await captureError(fetchVideoAudioBlob({ ...META, epId: 752819, cid: 333 }, NAV));
    expect(err.kind).toBe('api');
    expect(err.code).toBe(-404);
    expect(err.message).toContain('B 站番剧音频接口返回错误（code -404：啥都木有）');
    expect(err.message).not.toContain('充电');
    expect(err.message).not.toContain('大会员');
    const urls = calledUrls(fetchMock);
    expect(urls.filter(isPgcPlayUrlApi)).toHaveLength(2);
    expect(urls.filter(isPgcPlayUrlApi)[0]).toContain('w_rid=');
    expect(urls.filter((u) => u.includes('/x/player/wbi/playurl'))).toHaveLength(0);
    expect(urls.filter(isNavUrl)).toHaveLength(1);
  });

  it('CDN 连续 503：指数退避 + 抖动（random=1 时 500/1000ms）后成功', async () => {
    let cdnCalls = 0;
    stubFetch((url) => {
      if (isPlayUrlApi(url)) {
        return jsonResponse({
          code: 0,
          data: { dash: { audio: [{ bandwidth: 64000, baseUrl: 'https://cdn.bilivideo.com/a.m4s' }] } }
        });
      }
      if (url.includes('cdn.bilivideo.com')) {
        cdnCalls++;
        if (cdnCalls <= 2) return new Response(null, { status: 503 });
        return bytesResponse();
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    biliRetryRuntime.random = () => 1;
    const result = await fetchVideoAudioBlob(META, NAV);
    expect(result.sizeBytes).toBe(3);
    expect(cdnCalls).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it('CDN 429 尊重 Retry-After 秒数（2000ms）后重试成功', async () => {
    let cdnCalls = 0;
    stubFetch((url) => {
      if (isPlayUrlApi(url)) {
        return jsonResponse({
          code: 0,
          data: { dash: { audio: [{ bandwidth: 64000, baseUrl: 'https://cdn.bilivideo.com/a.m4s' }] } }
        });
      }
      if (url.includes('cdn.bilivideo.com')) {
        cdnCalls++;
        if (cdnCalls === 1) return new Response(null, { status: 429, headers: { 'retry-after': '2' } });
        return bytesResponse();
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    biliRetryRuntime.random = () => 1;
    const result = await fetchVideoAudioBlob(META, NAV);
    expect(result.sizeBytes).toBe(3);
    expect(cdnCalls).toBe(2);
    expect(sleeps).toEqual([2000]);
  });

  it('主备 CDN URL 均重试耗尽：最终抛出真实 HTTP 错误实例', async () => {
    let cdnCalls = 0;
    const fetchMock = stubFetch((url) => {
      if (isPlayUrlApi(url)) {
        return jsonResponse({
          code: 0,
          data: {
            dash: {
              audio: [
                {
                  bandwidth: 64000,
                  baseUrl: 'https://cdn1.bilivideo.com/a.m4s',
                  backupUrl: ['https://cdn2.bilivideo.com/a.m4s']
                }
              ]
            }
          }
        });
      }
      if (url.includes('cdn1.bilivideo.com') || url.includes('cdn2.bilivideo.com')) {
        cdnCalls++;
        return new Response(null, { status: 503 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await captureError(fetchVideoAudioBlob(META, NAV));
    expect(err.kind).toBe('http');
    expect(err.status).toBe(503);
    expect(err.message).toBe('B 站音频流请求失败（HTTP 503）');
    expect(cdnCalls).toBe(6);
    expect(sleeps).toEqual([400, 800, 400, 800]);
    expect(calledUrls(fetchMock).filter(isPlayUrlApi)).toHaveLength(1);
  });

  it('Content-Length 超过 24MB 立即抛 size 错误且不重试', async () => {
    let cdnCalls = 0;
    stubFetch((url) => {
      if (isPlayUrlApi(url)) {
        return jsonResponse({
          code: 0,
          data: { dash: { audio: [{ bandwidth: 64000, baseUrl: 'https://cdn.bilivideo.com/big.m4s' }] } }
        });
      }
      if (url.includes('cdn.bilivideo.com')) {
        cdnCalls++;
        return new Response(new Uint8Array([1]), {
          status: 200,
          headers: { 'content-length': String(30 * 1024 * 1024) }
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await captureError(fetchVideoAudioBlob(META, NAV));
    expect(err.kind).toBe('size');
    expect(err.message).toContain('约 30.0MB');
    expect(err.message).toContain('24MB');
    expect(cdnCalls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('无 Content-Length 但实际响应体超过 24MB：同样抛 size 错误', async () => {
    let cdnCalls = 0;
    stubFetch((url) => {
      if (isPlayUrlApi(url)) {
        return jsonResponse({
          code: 0,
          data: { dash: { audio: [{ bandwidth: 64000, baseUrl: 'https://cdn.bilivideo.com/big.m4s' }] } }
        });
      }
      if (url.includes('cdn.bilivideo.com')) {
        cdnCalls++;
        return new Response(new Uint8Array(25 * 1024 * 1024), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await captureError(fetchVideoAudioBlob(META, NAV));
    expect(err.kind).toBe('size');
    expect(err.message).toContain('25.0MB');
    expect(err.message).toContain('24MB');
    expect(cdnCalls).toBe(1);
  });

  it('code 0 但确实没有 DASH 音频轨时保留原提示', async () => {
    stubFetch(() =>
      jsonResponse({ code: 0, data: { dash: { audio: [] } } })
    );
    await expect(fetchVideoAudioBlob(META, NAV)).rejects.toThrow('未能获取到该视频的音频流');
  });
});

describe('formatSubtitlesForPrompt：小预算/长单行不再截头或变空', () => {
  const seg = (from: number, content: string): SubtitleSegment => ({
    from,
    to: from + 1,
    content
  });

  it('4 条 1600 字长行 / 预算 4000：保留首尾并丢弃中间，长度不超预算', () => {
    const subs = [0, 100, 200, 300].map((t, i) => seg(t, String.fromCharCode(65 + i).repeat(1600)));
    const out = formatSubtitlesForPrompt(subs, 4000);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.text.length).toBeLessThanOrEqual(4000);
    expect(out.text).toContain('[00:00]');
    expect(out.text).toContain('[05:00]');
    expect(out.text).toContain('D'.repeat(100));
    expect(out.text).not.toContain('B'.repeat(20));
  });

  it('3 条 300 字长行 / 预算 500：首尾均被保留，长行裁剪并带省略号', () => {
    const subs = [0, 100, 200].map((t, i) => seg(t, String.fromCharCode(65 + i).repeat(300)));
    const out = formatSubtitlesForPrompt(subs, 500);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.text.length).toBeLessThanOrEqual(500);
    expect(out.text.startsWith('[00:00]')).toBe(true);
    expect(out.text).toContain('[03:20]');
    expect(out.text).toContain('C'.repeat(10));
    expect(out.text).not.toContain('B'.repeat(10));
    expect(out.text.endsWith('…')).toBe(true);
  });

  it('12 条 80 字行 / 预算 50：不再返回空串，保留时间戳首尾且总长 ≤ 50', () => {
    const subs = Array.from({ length: 12 }, (_, i) => seg(i * 10, `内容${i}`.padEnd(80, '字')));
    const out = formatSubtitlesForPrompt(subs, 50);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.text.length).toBeLessThanOrEqual(50);
    expect(out.text).toContain('[00:00]');
    expect(out.text).toContain('[01:50]');
    expect(out.text.endsWith('…')).toBe(true);
  });

  it('仅 1 条超长字幕 / 预算 100：裁剪到预算内并带省略号', () => {
    const out = formatSubtitlesForPrompt([seg(0, 'X'.repeat(500))], 100);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBe(100);
    expect(out.text.startsWith('[00:00]')).toBe(true);
    expect(out.text.endsWith('…')).toBe(true);
  });

  it('单行 + 极小预算 10：仍非空、长度不超预算', () => {
    const out = formatSubtitlesForPrompt([seg(0, '你好世界'.repeat(100))], 10);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.text.length).toBeLessThanOrEqual(10);
    expect(out.text.endsWith('…')).toBe(true);
  });

  it('未超预算时保持原文与 truncated=false 不变', () => {
    const subs = [seg(0, '第一句'), seg(1, '第二句'), seg(2, '第三句'), seg(3, '第四句')];
    const out = formatSubtitlesForPrompt(subs, 4000);
    expect(out.truncated).toBe(false);
    expect(out.text).toContain('第一句');
    expect(out.text).toContain('第二句');
    expect(out.text).toContain('第三句');
    expect(out.text).toContain('第四句');
  });
});

describe('parseDanmakuXml：XML 实体单趟解码与非法码点安全', () => {
  it('解码十进制/十六进制实体与命名实体，不二次解码 &amp;#x..;，非法码点原样保留', () => {
    const decodedPart1 = "你好 & <b> 'ok' &#x4F60;";
    const decodedPart2 = '&#0; &#xD800; &#x110000; 😀';
    const item1 = '&#x4F60;&#22909; &amp; &lt;b&gt; &#39;ok&#39; &amp;#x4F60;';
    const item2 = '&#0; &#xD800; &#x110000; &#x1F600;';
    const xml =
      `<i>` +
      `<d p="1,1,25,0,0,0,0">${item1}</d>` +
      `<d p="2,1,25,0,0,0,0">${item1}</d>` +
      `<d p="10,1,25,0,0,0,0">${item2}</d>` +
      `<d p="11,1,25,0,0,0,0">${item2}</d>` +
      `</i>`;
    const dm = parseDanmakuXml(xml, 60);
    expect(dm.totalCount).toBe(4);
    const allSamples = dm.buckets.flatMap((b) => b.topSamples);
    expect(allSamples).toContain(decodedPart1);
    expect(allSamples).toContain(decodedPart2);
    expect(allSamples.some((s) => s.includes('你好'))).toBe(true);
    expect(allSamples.some((s) => s.includes('你你'))).toBe(false);
    expect(dm.topPhrases.find((p) => p.text === decodedPart1)?.count).toBe(2);
  });
});

describe('fetchVideoDanmaku：abort/失败静默降级，不产生未处理拒绝', () => {
  it('abort 时 fetch 抛 AbortError，fetchVideoDanmaku 返回 undefined 而非 reject', async () => {
    const fetchMock = stubFetch(() => {
      throw new DOMException('Aborted', 'AbortError');
    });
    const ac = new AbortController();
    ac.abort();
    await expect(fetchVideoDanmaku(META.cid, META.duration, ac.signal)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
