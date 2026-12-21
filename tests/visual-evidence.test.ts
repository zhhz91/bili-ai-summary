import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendVisualEvidenceToPrompt,
  collectVisualEvidence,
  fetchStoryboardPayloads
} from '../src/background/visual-evidence';
import type { OcrSpritePayload } from '../src/offscreen/ocr';
import type { OffscreenOcrResult, VideoContext, VisualEvidenceItem } from '../src/shared/types';
import {
  cleanOcrText,
  crossCheckVisualText,
  extractEvidenceTerms,
  formatEvidenceSeconds,
  formatVisualEvidenceForPrompt,
  isVisualEvidenceEligible,
  selectStoryboardFrames,
  selectStoryboardFramesForTimestamps
} from '../src/shared/visual-evidence';

function makeContext(overrides: Record<string, unknown> = {}): VideoContext {
  return {
    bvid: 'BV1test',
    cid: 170001,
    subtitles: [{ from: 25, to: 35, content: '梯度下降通过学习率调整' }],
    comments: [{ author: 'a', likes: 1, content: '梯度下降很容易学到爆炸' }],
    ...overrides
  } as unknown as VideoContext;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OCR text cleaning and evidence terms', () => {
  it('normalizes OCR noise without inventing text and removes duplicate lines', () => {
    expect(cleanOcrText('梯度 下降\n梯度下降\n\n a  \nSign  1\n学习率很重要')).toBe(
      '梯度下降\nSign 1\n学习率很重要'
    );
  });

  it('strips control chars, full-width noise, meaningless lines and caps output at 900 chars', () => {
    expect(cleanOcrText('\u0000ＡＢＣ\u0001\n...\n中\u000b文')).toBe('ABC\n中文');
    expect(cleanOcrText('汉'.repeat(950))).toBe('汉'.repeat(900));
    expect(cleanOcrText('')).toBe('');
  });

  it('extracts lowercase English words, numbers and Chinese unigrams/bigrams but drops stop terms', () => {
    const terms = extractEvidenceTerms('The Gradient-Descent 3.14：一个 梯度下降，http://x.com');
    expect(terms.has('gradient-descent')).toBe(true);
    expect(terms.has('3.14')).toBe(true);
    expect(terms.has('梯度下降')).toBe(true);
    expect(terms.has('梯度')).toBe(true);
    expect(terms.has('度下')).toBe(true);
    expect(terms.has('下降')).toBe(true);
    expect(terms.has('the')).toBe(false);
    expect(terms.has('http')).toBe(false);
    expect(terms.has('一个')).toBe(false);
    // 超过四个汉字的连续串不整体加入，避免把整句当成一个匹配特征。
    expect(extractEvidenceTerms('梯度下降学习率').has('梯度下降学习率')).toBe(false);
  });
});

describe('crossCheckVisualText', () => {
  it('marks an OCR clue corroborated by both nearby subtitles and comments', () => {
    const item = crossCheckVisualText(
      30,
      '梯度 下降\n梯度下降\n\n a  \nSign  1\n学习率很重要',
      makeContext(),
      84.6
    );
    expect(item.text).toBe('梯度下降\nSign 1\n学习率很重要');
    expect(item.seconds).toBe(30);
    expect(item.confidence).toBe(85);
    expect(item.support).toBe('both');
    expect(item.matchedSubtitleTerms).toContain('梯度');
    expect(item.matchedSubtitleTerms).toContain('学习');
    expect(item.matchedSubtitleTerms.length).toBeLessThanOrEqual(8);
    expect(item.matchedCommentTerms).toContain('下降');
    expect(item.matchedCommentTerms.length).toBeLessThanOrEqual(8);
  });

  it('marks subtitle-only and comment-only corroboration separately', () => {
    const subtitleOnly = crossCheckVisualText(30, '梯度下降', makeContext({ comments: [] }));
    expect(subtitleOnly.support).toBe('subtitle');
    expect(subtitleOnly.matchedSubtitleTerms.length).toBeGreaterThan(0);
    expect(subtitleOnly.matchedCommentTerms).toEqual([]);

    const commentOnly = crossCheckVisualText(
      30,
      '梯度下降',
      makeContext({ subtitles: [{ from: 100, to: 110, content: '梯度下降' }] })
    );
    expect(commentOnly.support).toBe('comment');
    expect(commentOnly.matchedSubtitleTerms).toEqual([]);
    expect(commentOnly.matchedCommentTerms.length).toBeGreaterThan(0);
  });

  it('uses a ±25 second subtitle window including its boundary', () => {
    const context = makeContext({ comments: [], subtitles: [{ from: 0, to: 5, content: '梯度下降' }] });
    expect(crossCheckVisualText(30, '梯度下降', context).support).toBe('subtitle');
    expect(crossCheckVisualText(31, '梯度下降', context).support).toBe('unverified');
  });

  it('keeps a visual-only clue unverified instead of pretending it is fact checked', () => {
    const item = crossCheckVisualText(
      30,
      '板书：矩阵分解',
      makeContext({ subtitles: [{ from: 25, to: 35, content: '今天讲线性代数' }], comments: [] })
    );
    expect(item.support).toBe('unverified');
    expect(item.matchedSubtitleTerms).toEqual([]);
    expect(item.matchedCommentTerms).toEqual([]);
    expect(item.text).toContain('矩阵分解');
  });

  it('rounds and clamps confidence and omits non-finite values', () => {
    expect(crossCheckVisualText(30, '梯度下降', makeContext(), 140).confidence).toBe(100);
    expect(crossCheckVisualText(30, '梯度下降', makeContext(), -2).confidence).toBe(0);
    expect('confidence' in crossCheckVisualText(30, '梯度下降', makeContext(), Number.NaN)).toBe(false);
    expect(crossCheckVisualText(-9, '梯度下降', makeContext()).seconds).toBe(0);
  });
});

describe('visual evidence eligibility and prompt formatting', () => {
  it('only enables keyframe evidence for classroom or custom study/action modes', () => {
    expect(isVisualEvidenceEligible('classroom')).toBe(true);
    expect(isVisualEvidenceEligible('custom', 'study')).toBe(true);
    expect(isVisualEvidenceEligible('custom', 'action')).toBe(true);
    expect(isVisualEvidenceEligible('custom', 'fun')).toBe(false);
    expect(isVisualEvidenceEligible('custom')).toBe(false);
    expect(isVisualEvidenceEligible('standard')).toBe(false);
    expect(isVisualEvidenceEligible('detailed')).toBe(false);
  });

  it('formats timestamps for short videos and videos over an hour', () => {
    expect(formatEvidenceSeconds(-1)).toBe('00:00');
    expect(formatEvidenceSeconds(59)).toBe('00:59');
    expect(formatEvidenceSeconds(3725)).toBe('1:02:05');
  });

  it('labels cross-source support and confidence honestly in the prompt block', () => {
    const both: VisualEvidenceItem = {
      seconds: 65,
      text: '梯度下降',
      confidence: 85,
      support: 'both',
      matchedSubtitleTerms: ['a', 'b', 'c', 'd', 'e', 'f'],
      matchedCommentTerms: ['x', 'y']
    };
    const text = formatVisualEvidenceForPrompt([both]);
    expect(text).toContain('〔画面 01:05｜字幕+评论旁证：a、b、c、d、e｜OCR均值 85%〕\n梯度下降');
    expect(text).not.toContain('a、b、c、d、e、f');
    expect(text).not.toContain('x');
    expect(
      formatVisualEvidenceForPrompt([
        { ...both, seconds: 8, support: 'subtitle', matchedSubtitleTerms: ['梯度下降'] }
      ])
    ).toContain('〔画面 00:08｜字幕旁证：梯度下降｜OCR均值 85%〕');
    expect(
      formatVisualEvidenceForPrompt([
        { ...both, seconds: 9, support: 'comment', matchedCommentTerms: ['梯度下降'], confidence: undefined }
      ])
    ).toContain('〔画面 00:09｜评论旁证：梯度下降〕');
    expect(
      formatVisualEvidenceForPrompt([
        { ...both, seconds: 10, support: 'unverified', matchedSubtitleTerms: [], matchedCommentTerms: [], confidence: undefined }
      ])
    ).toContain('〔画面 00:10｜仅画面 OCR，无字面旁证〕');
    expect(formatVisualEvidenceForPrompt([])).toBe('');
  });

  it('appends nothing when there is no evidence and labels the block when present', () => {
    expect(appendVisualEvidenceToPrompt('原问题', undefined)).toBe('原问题');
    expect(appendVisualEvidenceToPrompt('原问题', [])).toBe('原问题');
    const appended = appendVisualEvidenceToPrompt('原问题', [
      {
        seconds: 12,
        text: '梯度下降',
        support: 'unverified',
        matchedSubtitleTerms: [],
        matchedCommentTerms: []
      }
    ]);
    expect(appended).toContain('原问题');
    expect(appended).toContain('## 关键帧画面文字证据（本地 OCR，仅作交叉核对）');
    expect(appended).toContain('画面 00:12');
  });
});

describe('selectStoryboardFrames', () => {
  it('samples six evenly spaced frames across the whole video regardless of sprite boundaries', () => {
    const frames = selectStoryboardFrames({
      index: [0, 10, 20, 30, 40, 50, 60],
      imgXLen: 3,
      imgYLen: 2,
      imgXSize: 160,
      imgYSize: 90,
      maxFrames: 6
    });
    expect(frames.map((frame) => frame.id)).toEqual([
      'frame-0',
      'frame-1',
      'frame-2',
      'frame-4',
      'frame-5',
      'frame-6'
    ]);
    expect(frames.map((frame) => frame.seconds)).toEqual([0, 10, 20, 40, 50, 60]);
    expect(frames.find((frame) => frame.id === 'frame-4')).toMatchObject({
      spriteIndex: 0,
      sx: 160,
      sy: 90
    });
    expect(frames.find((frame) => frame.id === 'frame-6')).toEqual({
      id: 'frame-6',
      seconds: 60,
      spriteIndex: 1,
      sx: 0,
      sy: 0,
      sw: 160,
      sh: 90
    });
  });

  it('selectStoryboardFramesForTimestamps 按目标秒数精准匹配最近雪碧图帧坐标', () => {
    const matched = selectStoryboardFramesForTimestamps({
      index: [0, 12, 28, 45, 75, 110, 150],
      imgXLen: 3,
      imgYLen: 2,
      imgXSize: 160,
      imgYSize: 90,
      imageCount: 2,
      targets: [
        { key: '0:0', seconds: 79 },
        { key: '1:0', seconds: 148 }
      ]
    });
    expect(matched).toEqual([
      {
        key: '0:0',
        targetSeconds: 79,
        matchedSeconds: 75,
        spriteIndex: 0,
        sx: 160,
        sy: 90,
        sw: 160,
        sh: 90
      },
      {
        key: '1:0',
        targetSeconds: 148,
        matchedSeconds: 150,
        spriteIndex: 1,
        sx: 0,
        sy: 0,
        sw: 160,
        sh: 90
      }
    ]);
  });

  it('does not duplicate frames for short indexes and respects maxFrames bounds', () => {
    const one = selectStoryboardFrames({
      index: [7],
      imgXLen: 3,
      imgYLen: 2,
      imgXSize: 100,
      imgYSize: 50,
      maxFrames: 6
    });
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ id: 'frame-0', seconds: 7, sx: 0, sy: 0 });
    const first = selectStoryboardFrames({
      index: [1, 2, 3, 4, 5],
      imgXLen: 3,
      imgYLen: 2,
      imgXSize: 100,
      imgYSize: 50,
      maxFrames: 0
    });
    expect(first.map((frame) => frame.seconds)).toEqual([1]);
    const capped = selectStoryboardFrames({
      index: Array.from({ length: 80 }, (_, index) => index * 5),
      imgXLen: 5,
      imgYLen: 4,
      imgXSize: 100,
      imgYSize: 50,
      maxFrames: 99
    });
    expect(capped).toHaveLength(12);
    expect(new Set(capped.map((frame) => frame.id)).size).toBe(12);
    expect(capped[0].seconds).toBe(0);
    expect(capped[capped.length - 1].seconds).toBe(395);
  });

  it('returns no frames for malformed dimensions or an empty index', () => {
    const base = { index: [0, 5], imgXLen: 3, imgYLen: 2, imgXSize: 160, imgYSize: 90 };
    expect(selectStoryboardFrames({ ...base, index: [] })).toEqual([]);
    expect(selectStoryboardFrames({ ...base, imgXLen: 0 })).toEqual([]);
    expect(selectStoryboardFrames({ ...base, imgYLen: -1 })).toEqual([]);
    expect(selectStoryboardFrames({ ...base, imgXSize: 0 })).toEqual([]);
    expect(selectStoryboardFrames({ ...base, imgYSize: Number.NaN })).toEqual([]);
  });
});

describe('fetchStoryboardPayloads', () => {
  function imageResponse(bytes: number[], contentType = 'image/jpeg'): Response {
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': contentType }),
      arrayBuffer: async () => Uint8Array.from(bytes).buffer
    } as unknown as Response;
  }

  it('downloads trusted sprites, upgrades official http URLs, and keeps only sampled crops', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            img_x_len: 3,
            img_y_len: 2,
            img_x_size: 160,
            img_y_size: 90,
            image: ['//i0.hdslb.com/bfs/a.jpg', 'http://i1.hdslb.com/bfs/b.jpg'],
            index: [0, 10, 20, 30, 40, 50, 60, 70]
          }
        })
      })
      .mockResolvedValueOnce(imageResponse([1, 2, 3, 4]))
      .mockResolvedValueOnce(imageResponse([5, 6], 'image/png; charset=binary'));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;

    const result = await fetchStoryboardPayloads('BV1test', 170001, signal);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.bilibili.com/x/player/videoshot?bvid=BV1test&cid=170001&index=1'
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'include', signal });
    expect(fetchMock.mock.calls[1][0]).toBe('https://i0.hdslb.com/bfs/a.jpg');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ credentials: 'omit', signal });
    expect(fetchMock.mock.calls[2][0]).toBe('https://i1.hdslb.com/bfs/b.jpg');

    expect(result.note).toBeUndefined();
    expect(result.sprites).toHaveLength(2);
    expect(result.sprites[0].dataUrl).toBe('data:image/jpeg;base64,AQIDBA==');
    expect(result.sprites[0].frames.map((frame) => frame.id)).toEqual([
      'frame-0',
      'frame-1',
      'frame-3',
      'frame-4'
    ]);
    expect(result.sprites[0].frames.find((frame) => frame.id === 'frame-4')).toMatchObject({
      seconds: 40,
      sx: 160,
      sy: 90,
      sw: 160,
      sh: 90
    });
    expect(result.sprites[1].dataUrl).toBe('data:image/png;base64,BQY=');
    expect(result.sprites[1].frames.map((frame) => frame.id)).toEqual(['frame-6', 'frame-7']);
  });

  it('rejects sprite URLs outside Bilibili trusted HTTPS media hosts', async () => {
    for (const bad of [
      'https://evil.example/x.jpg',
      'ftp://i0.hdslb.com/x.jpg',
      'https://hdslb.com.evil.example/x.jpg',
      'https://i0.hdslb.com@evil.example/x.jpg'
    ]) {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            code: 0,
            data: {
              img_x_len: 1,
              img_y_len: 1,
              img_x_size: 100,
              img_y_size: 50,
              image: [bad],
              index: [0]
            }
          })
        });
      vi.stubGlobal('fetch', fetchMock);
      await expect(fetchStoryboardPayloads('BV1test', 1, new AbortController().signal)).rejects.toThrow(
        '不在 B 站可信媒体域名内'
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('reports missing storyboard data without downloading anything else', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { index: [] } })
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchStoryboardPayloads('BV1test', 1, new AbortController().signal);
    expect(result).toEqual({ sprites: [], note: '视频未提供可用的关键帧雪碧图。' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces index API and image HTTP errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ code: -404, message: '啥都木有' }) })
    );
    await expect(fetchStoryboardPayloads('BV1test', 1, new AbortController().signal)).rejects.toThrow('啥都木有');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: false, status: 502 }));
    await expect(fetchStoryboardPayloads('BV1test', 1, new AbortController().signal)).rejects.toThrow(
      '关键帧索引请求失败（HTTP 502）'
    );
  });
});

describe('collectVisualEvidence degradation and mapping', () => {
  const sprite: OcrSpritePayload = {
    dataUrl: 'data:image/jpeg;base64,AAAA',
    frames: [{ id: 'frame-0', seconds: 30, sx: 0, sy: 0, sw: 160, sh: 90 }]
  };

  it('returns a note without calling the offscreen worker when identifiers or sprites are missing', async () => {
    const send = vi.fn(async () => ({ ok: true, frames: [] }) as OffscreenOcrResult);
    const noIds = await collectVisualEvidence(
      makeContext({ bvid: '' }),
      new AbortController().signal,
      send,
      vi.fn(async () => ({ sprites: [sprite] }))
    );
    expect(noIds).toEqual({ items: [], note: '缺少视频标识，未采集画面证据。' });

    const fetchSprites = vi.fn(async () => ({ sprites: [], note: '无可用雪碧图' }));
    const noSprites = await collectVisualEvidence(
      makeContext(),
      new AbortController().signal,
      send,
      fetchSprites
    );
    expect(noSprites).toEqual({ items: [], note: '无可用雪碧图' });
    expect(send).not.toHaveBeenCalled();
  });

  it('passes sprites to offscreen OCR and cross-checks non-empty frame results', async () => {
    const frames = [
      { id: 'frame-0', seconds: 30, text: '梯度 下降', confidence: 88.4 },
      { id: 'frame-1', seconds: 31, text: '   ', confidence: 20 },
      { id: 'frame-2', seconds: 32, text: '梯度下降', confidence: 61 },
      { id: 'frame-3', seconds: 33, text: '板书线索', confidence: 70 },
      { id: 'frame-4', seconds: 34, text: '五谷', confidence: 70 },
      { id: 'frame-5', seconds: 35, text: '六神', confidence: 70 },
      { id: 'frame-6', seconds: 36, text: '七彩', confidence: 70 },
      { id: 'frame-7', seconds: 37, text: '八仙', confidence: 70 }
    ];
    const send = vi.fn(async (message: unknown) => {
      expect(message).toMatchObject({
        type: 'OFFSCREEN_OCR_SPRITES',
        target: 'offscreen',
        sprites: [sprite]
      });
      return { ok: true, frames } as OffscreenOcrResult;
    });
    const result = await collectVisualEvidence(
      makeContext(),
      new AbortController().signal,
      send,
      vi.fn(async () => ({ sprites: [sprite] }))
    );
    expect(result.note).toBeUndefined();
    expect(result.items).toHaveLength(6);
    expect(result.items[0]).toMatchObject({
      seconds: 30,
      text: '梯度下降',
      confidence: 88,
      support: 'both'
    });
    expect(result.items[0].matchedSubtitleTerms).toContain('梯度');
    expect(result.items.map((item) => item.seconds)).toEqual([30, 32, 33, 34, 35, 36]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('degrades to subtitles/comments with a clear note on OCR failure or empty recognition', async () => {
    const failed = await collectVisualEvidence(
      makeContext(),
      new AbortController().signal,
      vi.fn(async () => ({ ok: false, error: 'OCR worker 失败' }) as OffscreenOcrResult),
      vi.fn(async () => ({ sprites: [sprite] }))
    );
    expect(failed).toEqual({
      items: [],
      note: '画面文字证据未采集：OCR worker 失败。总结继续仅依据字幕与评论。'
    });

    const empty = await collectVisualEvidence(
      makeContext(),
      new AbortController().signal,
      vi.fn(async () => ({ ok: true, frames: [{ id: 'f', seconds: 1, text: '  ' }] }) as OffscreenOcrResult),
      vi.fn(async () => ({ sprites: [sprite] }))
    );
    expect(empty.items).toEqual([]);
    expect(empty.note).toContain('关键帧中未识别出清晰文字');
  });

  it('turns a non-abort sprite fetch failure into a non-blocking note and propagates aborts', async () => {
    const send = vi.fn(async () => ({ ok: true, frames: [] }) as OffscreenOcrResult);
    const failed = await collectVisualEvidence(
      makeContext(),
      new AbortController().signal,
      send,
      vi.fn(async () => {
        throw new Error('index unavailable');
      })
    );
    expect(failed).toEqual({
      items: [],
      note: '画面文字证据未采集：index unavailable。总结继续仅依据字幕与评论。'
    });
    expect(send).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    await expect(
      collectVisualEvidence(
        makeContext(),
        controller.signal,
        send,
        vi.fn(async () => {
          throw new DOMException('Aborted', 'AbortError');
        })
      )
    ).rejects.toThrow('Aborted');
  });
});
