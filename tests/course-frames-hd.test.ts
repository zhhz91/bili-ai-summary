import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchCourseHdMp4Stream } from '../src/background/bilibili';
import { captureCourseFramesOffscreenHd } from '../src/content/course-frames';
import { normalizeHistoryEntry } from '../src/shared/storage';

const baseHistoryRaw = {
  key: 'BV1CAxaeHEeH#p45::classroom',
  videoKey: 'BV1CAxaeHEeH#p45',
  bvid: 'BV1CAxaeHEeH',
  page: 45,
  title: '高等数学',
  partTitle: '44 定积分的定义',
  ownerName: '宋浩老师官方',
  duration: 2158,
  url: 'https://www.bilibili.com/video/BV1CAxaeHEeH/?p=45',
  mode: 'classroom',
  modelLabel: 'deepseek-flash',
  source: 'subtitle',
  markdown: '{"title":"test","sections":[]}',
  durationMs: 1200,
  updatedAt: 1700000000000
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('历史记录 cid 持久化兼容', () => {
  it('normalizeHistoryEntry 保留正整数 cid、忽略 0，并拒绝非整数或负数 cid', () => {
    expect(normalizeHistoryEntry({ ...baseHistoryRaw, cid: 26842237773 })?.cid).toBe(26842237773);
    expect(normalizeHistoryEntry({ ...baseHistoryRaw, cid: 0 })?.cid).toBeUndefined();
    expect(normalizeHistoryEntry(baseHistoryRaw)?.cid).toBeUndefined();
    expect(normalizeHistoryEntry({ ...baseHistoryRaw, cid: -1 })).toBeNull();
    expect(normalizeHistoryEntry({ ...baseHistoryRaw, cid: 12.5 })).toBeNull();
  });
});

describe('bilibili_audio_referer 规则覆盖 media 类型', () => {
  it('规则对 bilivideo.com / bilivideo.cn 的 media 请求补齐 Referer', () => {
    const raw = fs.readFileSync(
      path.resolve(process.cwd(), 'public/rules/bilibili_audio_referer.json'),
      'utf8'
    );
    const rules = JSON.parse(raw) as Array<{ condition?: { requestDomains?: string[]; resourceTypes?: string[] } }>;
    const rule = rules[0];
    expect(rule.condition?.requestDomains).toContain('bilivideo.com');
    expect(rule.condition?.requestDomains).toContain('bilivideo.cn');
    expect(rule.condition?.resourceTypes).toContain('media');
    expect(rule.condition?.resourceTypes).toContain('xmlhttprequest');
  });
});

describe('fetchCourseHdMp4Stream 备用节点与历史 cid 自动解析', () => {
  it('优先请求不带 platform=html5 的 qn=80&fnval=1 并保留全部主备可信直链', async () => {
    const calledUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calledUrls.push(url);
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              quality: 64,
              timelength: 2158000,
              durl: [
                {
                  url: 'https://cn-jsnt-ct-01-01.bilivideo.com/main.mp4',
                  backup_url: [
                    'https://upos-sz-estgoss.bilivideo.com/bak1.mp4',
                    'https://upos-sz-estgoss.bilivideo.com/bak2.mp4',
                    'https://evil.example.com/blocked.mp4'
                  ]
                }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );

    const res = await fetchCourseHdMp4Stream({ bvid: 'BV1CAxaeHEeH', cid: 26842237773 });
    expect(res.ok).toBe(true);
    expect(res.resolvedCid).toBe(26842237773);
    expect(res.urls).toEqual([
      'https://cn-jsnt-ct-01-01.bilivideo.com/main.mp4',
      'https://upos-sz-estgoss.bilivideo.com/bak1.mp4',
      'https://upos-sz-estgoss.bilivideo.com/bak2.mp4'
    ]);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain('qn=80&fnval=1');
    expect(calledUrls[0]).not.toContain('platform=html5');
  });

  it('首轮无 durl 时回退 platform=html5&high_quality=1', async () => {
    const calledUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (!url.includes('platform=html5')) {
          return new Response(JSON.stringify({ code: 0, data: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              quality: 64,
              durl: [{ url: 'https://cn-jsnt-ct-01-02.bilivideo.com/fallback.mp4' }]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );

    const res = await fetchCourseHdMp4Stream({ bvid: 'BV1CAxaeHEeH', cid: 26842237773 });
    expect(res.ok).toBe(true);
    expect(res.urls).toEqual(['https://cn-jsnt-ct-01-02.bilivideo.com/fallback.mp4']);
    expect(calledUrls).toHaveLength(2);
    expect(calledUrls[1]).toContain('platform=html5&high_quality=1');
  });

  it('cid 缺失时自动通过 bvid + page 反查真实 cid 并返回 resolvedCid', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/x/web-interface/view')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                bvid: 'BV1CAxaeHEeH',
                aid: 1,
                cid: 111,
                title: '高等数学',
                desc: '',
                duration: 2158,
                pages: [
                  { page: 1, cid: 111, part: '第1讲', duration: 1000 },
                  { page: 45, cid: 26842237773, part: '44 定积分的定义', duration: 2158 }
                ]
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        expect(url).toContain('cid=26842237773');
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              quality: 64,
              durl: [{ url: 'https://upos-sz-estgoss.bilivideo.com/ok.mp4' }]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );

    const res = await fetchCourseHdMp4Stream({ bvid: 'BV1CAxaeHEeH', page: 45 });
    expect(res.ok).toBe(true);
    expect(res.resolvedCid).toBe(26842237773);
    expect(res.urls).toEqual(['https://upos-sz-estgoss.bilivideo.com/ok.mp4']);
  });
});

function installMockOffscreenDom(opts: {
  onSeek: (src: string, sec: number, emit: (ev: 'seeked' | 'error') => void) => void;
  onToDataUrl?: (src: string) => string;
  neverFireRaf?: boolean;
}) {
  const winTimers = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: opts.neverFireRaf
      ? () => 1
      : (cb: FrameRequestCallback) => Number(globalThis.setTimeout(() => cb(0), 0))
  };
  vi.stubGlobal('window', winTimers);

  const createVideo = () => {
    const listeners = new Map<string, Set<() => void>>();
    let currentSrc = '';
    let curTime = 0;
    const video = {
      crossOrigin: '',
      muted: false,
      preload: '',
      playsInline: false,
      videoWidth: 1280,
      videoHeight: 720,
      duration: 2158,
      readyState: 4,
      get src() {
        return currentSrc;
      },
      set src(v: string) {
        currentSrc = v;
      },
      get currentTime() {
        return curTime;
      },
      set currentTime(sec: number) {
        curTime = sec;
        opts.onSeek(currentSrc, sec, (ev) => emit(ev));
      },
      addEventListener(ev: string, fn: () => void) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener(ev: string, fn: () => void) {
        listeners.get(ev)?.delete(fn);
      },
      load() {
        if (!currentSrc) return;
        globalThis.setTimeout(() => emit('loadedmetadata'), 0);
      },
      pause() {},
      removeAttribute() {
        currentSrc = '';
      }
    };
    const emit = (ev: string) => {
      const fns = [...(listeners.get(ev) ?? [])];
      listeners.delete(ev);
      for (const fn of fns) fn();
    };
    return video;
  };

  let activeVideo: ReturnType<typeof createVideo> | null = null;
  vi.stubGlobal('document', {
    createElement(tag: string) {
      if (tag === 'video') {
        activeVideo = createVideo();
        return activeVideo;
      }
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              drawImage() {},
              getImageData() {
                return { data: new Uint8ClampedArray(320 * 180 * 4) };
              }
            };
          },
          toDataURL() {
            return opts.onToDataUrl
              ? opts.onToDataUrl(activeVideo?.src ?? '')
              : 'data:image/jpeg;base64,/9j/mock';
          }
        };
      }
      return {};
    }
  });
}

describe('captureCourseFramesOffscreenHd 后台标签页与单帧超时容错', () => {
  it('requestAnimationFrame 完全冻结（后台标签页）时仍可成功截取高清帧', async () => {
    installMockOffscreenDom({
      neverFireRaf: true,
      onSeek: (_src, _sec, emit) => globalThis.setTimeout(() => emit('seeked'), 0)
    });

    const hits: Array<{ key: string; sec: number }> = [];
    const res = await captureCourseFramesOffscreenHd(
      ['https://upos-sz-estgoss.bilivideo.com/hd.mp4'],
      [{ key: 's0', targetSec: 863, windowStartSec: 860, windowEndSec: 868 }],
      (key, frame) => hits.push({ key, sec: frame.matchedSeconds })
    );

    expect(res.captured).toBe(1);
    expect(res.failed).toBe(0);
    expect(hits).toEqual([{ key: 's0', sec: 863 }]);
  });

  it('首帧超时绝不连坐跳过后续章节，且触发 SecurityError 时自动切至备用 CDN 补抽', async () => {
    installMockOffscreenDom({
      neverFireRaf: true,
      onSeek: (src, sec, emit) => {
        if (src.includes('tainted.bilivideo.com')) {
          globalThis.setTimeout(() => emit('seeked'), 0);
          return;
        }
        // 第 1 章秒数返回 media error（不触发连续 >=2 次错误），第 2 章正常成功
        if (sec < 100) {
          globalThis.setTimeout(() => emit('error'), 0);
          return;
        }
        globalThis.setTimeout(() => emit('seeked'), 0);
      },
      onToDataUrl: (src) => {
        if (src.includes('tainted.bilivideo.com')) {
          const err = new Error('Tainted canvases may not be exported.');
          err.name = 'SecurityError';
          throw err;
        }
        return 'data:image/jpeg;base64,/9j/clean';
      }
    });

    const hits: string[] = [];
    const res = await captureCourseFramesOffscreenHd(
      [
        'https://tainted.bilivideo.com/hd.mp4',
        'https://upos-sz-estgoss.bilivideo.com/hd.mp4'
      ],
      [
        { key: 's0', targetSec: 50, windowStartSec: 45, windowEndSec: 55 },
        { key: 's1', targetSec: 863, windowStartSec: 860, windowEndSec: 868 }
      ],
      (key) => hits.push(key)
    );

    expect(hits).toEqual(['s1']);
    expect(res.captured).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.diagnostics.some((d) => d.includes('canvas-SecurityError'))).toBe(true);
    expect(res.diagnostics.some((d) => d.includes('seek-error@50s'))).toBe(true);
  });
});
