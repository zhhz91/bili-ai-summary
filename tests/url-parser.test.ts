import { describe, expect, it } from 'vitest';
import { getCanonicalVideoKey, getVideoKey, parseBiliVideoUrl } from '../src/content/url';

describe('B 站视频 URL 与分P解析', () => {
  it('解析标准 /video/BV 路径与分P参数（保持 BV 大小写）', () => {
    const parsed = parseBiliVideoUrl('https://www.bilibili.com/video/BV1Ab411c7mD/?p=3&vd_source=abc');
    expect(parsed).toEqual({ bvid: 'BV1Ab411c7mD', page: 3 });
    expect(getVideoKey(parsed!)).toBe('BV1Ab411c7mD#p3');
  });

  it('解析稍后再看 / 合集 / 活动页查询参数中的 bvid', () => {
    const watchLater = parseBiliVideoUrl(
      'https://www.bilibili.com/list/watchlater?bvid=BV1xx411c7mD&oid=170001'
    );
    expect(watchLater).toEqual({ bvid: 'BV1xx411c7mD', page: 1 });

    const festival = parseBiliVideoUrl(
      'https://www.bilibili.com/festival/2026spring?bvid=BV1Yy411a7zZ&p=2'
    );
    expect(festival).toEqual({ bvid: 'BV1Yy411a7zZ', page: 2 });
  });

  it('兼容旧版 /video/av 路径、番剧 ep/ss 路径并拒绝非 B 站域名', () => {
    expect(parseBiliVideoUrl('https://www.bilibili.com/video/av170001')).toEqual({
      aid: 170001,
      page: 1
    });
    const ep = parseBiliVideoUrl('https://www.bilibili.com/bangumi/play/ep752819?from_spmid=666');
    expect(ep).toEqual({ epId: 752819, page: 1 });
    expect(getVideoKey(ep!)).toBe('ep752819');

    const ss = parseBiliVideoUrl('https://www.bilibili.com/bangumi/play/ss42516');
    expect(ss).toEqual({ seasonId: 42516, page: 1 });
    expect(getVideoKey(ss!)).toBe('ss42516');

    expect(parseBiliVideoUrl('https://example.com/video/BV1xx411c7mD')).toBeNull();
  });

  it('域名必须带点边界：拒绝 evilbilibili.com / bilibili.com.evil.com，接受根域与子域', () => {
    expect(parseBiliVideoUrl('https://evilbilibili.com/video/BV1xx411c7mD')).toBeNull();
    expect(parseBiliVideoUrl('https://notbilibili.com/video/BV1xx411c7mD')).toBeNull();
    expect(parseBiliVideoUrl('https://www.bilibili.com.evil.com/video/BV1xx411c7mD')).toBeNull();
    expect(parseBiliVideoUrl('https://bilibili.com/video/BV1xx411c7mD')).toEqual({
      bvid: 'BV1xx411c7mD',
      page: 1
    });
    expect(parseBiliVideoUrl('https://m.bilibili.com/video/BV1xx411c7mD')).toEqual({
      bvid: 'BV1xx411c7mD',
      page: 1
    });
  });

  it('BVID 固定为 BV + 10 位字母数字，过长/过短串均不识别', () => {
    expect(parseBiliVideoUrl('https://www.bilibili.com/video/BV1xx411c7mDx')).toBeNull();
    expect(parseBiliVideoUrl('https://www.bilibili.com/video/BV1xx411c7m')).toBeNull();
    expect(parseBiliVideoUrl('https://www.bilibili.com/video/BV1xx411c7mD?p=2')).toEqual({
      bvid: 'BV1xx411c7mD',
      page: 2
    });
  });

  it('番剧 ss 链接上的 ep_id 查询参数优先；非法 ep_id 回退 ss；普通视频忽略 ep_id', () => {
    const ssWithEp = parseBiliVideoUrl(
      'https://www.bilibili.com/bangumi/play/ss42516?ep_id=752820&from=search'
    );
    expect(ssWithEp).toEqual({ epId: 752820, page: 1 });
    expect(getVideoKey(ssWithEp!)).toBe('ep752820');

    for (const bad of ['', 'abc', '0', '-1', '1.5']) {
      const fallback = parseBiliVideoUrl(
        `https://www.bilibili.com/bangumi/play/ss42516?ep_id=${encodeURIComponent(bad)}`
      );
      expect(fallback).toEqual({ seasonId: 42516, page: 1 });
    }

    // 路径 ep 与查询 ep_id 冲突时以显式 ep_id 为准
    expect(parseBiliVideoUrl('https://www.bilibili.com/bangumi/play/ep752819?ep_id=752820')).toEqual({
      epId: 752820,
      page: 1
    });
    // 非番剧路径上的 ep_id 不改变普通视频解析
    expect(
      parseBiliVideoUrl('https://www.bilibili.com/video/BV1xx411c7mD?ep_id=752820')
    ).toEqual({ bvid: 'BV1xx411c7mD', page: 1 });
  });

  it('统一 ss→ep 的 key 规则：解析前可用 ss 占位，解析出 epId 后一律 ep{epId}', () => {
    expect(getCanonicalVideoKey({ seasonId: 42516, page: 1 })).toBe('ss42516');
    expect(getCanonicalVideoKey({ seasonId: 42516, page: 1 }, { epId: 752820 })).toBe('ep752820');
    expect(getCanonicalVideoKey({ epId: 752820, page: 1 })).toBe('ep752820');
    expect(getCanonicalVideoKey({ bvid: 'BV1xx411c7mD', page: 1 }, { page: 2 })).toBe(
      'BV1xx411c7mD#p2'
    );
  });
});
