import { describe, expect, it } from 'vitest';
import { buildUserPromptFromContext } from '../src/background/bilibili';
import {
  extractSearchTerms,
  retrieveRelevantHistoryAndBookmarks
} from '../src/shared/history-rag';
import {
  buildBatchDigestSystemPrompt,
  buildHistoryQaSystemPrompt,
  buildQuickPreviewSystemPrompt,
  buildSystemPrompt
} from '../src/shared/presets';
import { normalizeSettings } from '../src/shared/storage';
import type { SavedHighlightItem, SummaryHistoryEntry, VideoContext } from '../src/shared/types';

describe('跨视频本地历史检索引擎、评论交叉核验与新增配置', () => {
  it('中英混合分词可准确提取关键术语并过滤高频停用词', () => {
    const terms = extractSearchTerms('我之前看过的视频里，谁提到了 Whisper 量化和 RTX4060 显存？');
    expect(terms).toContain('whisper');
    expect(terms).toContain('rtx4060');
    expect(terms).toContain('量化');
    expect(terms).toContain('显存');
    expect(terms).not.toContain('视频');
    expect(terms).not.toContain('之前');
  });

  it('跨视频历史检索按相关度优先召回匹配笔记与个人批注，并在无关键词命中时兜底返回最近记录', () => {
    const history: SummaryHistoryEntry[] = [
      {
        key: 'BV1aaa#p1::standard',
        videoKey: 'BV1aaa#p1',
        bvid: 'BV1aaa',
        page: 1,
        title: '高数线代期末速成复习',
        partTitle: '',
        ownerName: '数学老师',
        duration: 600,
        url: 'https://www.bilibili.com/video/BV1aaa/',
        mode: 'standard',
        modelLabel: 'DeepSeek',
        source: 'subtitle',
        markdown: '讲解特征值与特征向量求解步骤。',
        durationMs: 1000,
        updatedAt: 3000
      },
      {
        key: 'BV1bbb#p1::detailed',
        videoKey: 'BV1bbb#p1',
        bvid: 'BV1bbb',
        page: 1,
        title: '本地 Whisper Large-v3-Turbo WebGPU 实测',
        partTitle: '',
        ownerName: 'AI 工具箱',
        duration: 480,
        url: 'https://www.bilibili.com/video/BV1bbb/',
        mode: 'detailed',
        modelLabel: 'DeepSeek',
        source: 'subtitle',
        markdown: 'RTX4060 运行 q4 量化版仅占约 2.8GB 显存，日语识别准确度极高。',
        durationMs: 1500,
        updatedAt: 2000
      },
      {
        key: 'BV1bbb#p1::standard',
        videoKey: 'BV1bbb#p1',
        bvid: 'BV1bbb',
        page: 1,
        title: '本地 Whisper Large-v3-Turbo WebGPU 实测',
        partTitle: '',
        ownerName: 'AI 工具箱',
        duration: 480,
        url: 'https://www.bilibili.com/video/BV1bbb/',
        mode: 'standard',
        modelLabel: 'DeepSeek',
        source: 'subtitle',
        markdown: '同视频旧模式记录，应去重不重复占名额。',
        durationMs: 900,
        updatedAt: 1000
      }
    ];

    const bookmarks: SavedHighlightItem[] = [
      {
        id: 'bm-1',
        videoKey: 'BV1bbb#p1',
        bvid: 'BV1bbb',
        page: 1,
        title: '本地 Whisper Large-v3-Turbo WebGPU 实测',
        ownerName: 'AI 工具箱',
        url: 'https://www.bilibili.com/video/BV1bbb/',
        seconds: 95,
        timeLabel: '01:35',
        text: 'q4 量化显存占用不到 3GB',
        note: '我的 4060 笔记本也能跑',
        createdAt: 2500
      }
    ];

    const res = retrieveRelevantHistoryAndBookmarks(
      '哪个视频提到 Whisper q4 显存占用？',
      history,
      bookmarks
    );
    expect(res.matchedHistory).toHaveLength(1);
    expect(res.matchedHistory[0].bvid).toBe('BV1bbb');
    expect(res.matchedBookmarks).toHaveLength(1);
    expect(res.contextPrompt).toContain('我的 4060 笔记本也能跑');
    expect(res.contextPrompt).toContain('https://www.bilibili.com/video/BV1bbb/');

    // 无直接关键词命中时兜底返回最新记录（且按 videoKey 去重）
    const fallback = retrieveRelevantHistoryAndBookmarks('总结一下最近看过什么', history, []);
    expect(fallback.matchedHistory).toHaveLength(2);

    // 课程总结含大段 base64 截帧时，历史问答应自动转为可读 Markdown，绝不把 base64 塞进模型上下文
    const courseHistory: SummaryHistoryEntry[] = [
      {
        key: 'BV1math#p1::classroom',
        videoKey: 'BV1math#p1',
        bvid: 'BV1math',
        page: 1,
        title: '高等数学 · 函数单调性',
        partTitle: 'P32',
        ownerName: '宋浩老师',
        duration: 1800,
        url: 'https://www.bilibili.com/video/BV1math/',
        mode: 'classroom',
        modeGroup: 'study',
        modelLabel: 'DeepSeek',
        source: 'subtitle',
        markdown: JSON.stringify({
          title: '函数单调性',
          bvid: 'BV1math',
          cid: 1,
          sections: [
            {
              title: '拉格朗日中值定理证明',
              time: { start: '00:00', end: '05:00' },
              level: 1,
              blocks: [
                {
                  type: 'video_frame',
                  src: 'data:image/jpeg;base64,' + 'A'.repeat(4000),
                  frameQuality: 'hd',
                  timestampMs: 220000,
                  alt: '拉格朗日板书',
                  annotations: []
                },
                {
                  type: 'paragraph',
                  children: [{ type: 'text', text: '利用拉格朗日中值定理判断单调区间' }]
                }
              ]
            }
          ]
        }),
        durationMs: 2000,
        updatedAt: 5000
      }
    ];
    const mathQa = retrieveRelevantHistoryAndBookmarks('哪个视频讲了拉格朗日中值定理单调区间？', courseHistory, []);
    expect(mathQa.matchedHistory).toHaveLength(1);
    expect(mathQa.contextPrompt).toContain('拉格朗日中值定理');
    expect(mathQa.contextPrompt).not.toContain('data:image/');
    expect(mathQa.contextPrompt).not.toContain('AAAA');
  });

  it('有字幕视频开启评论区交叉核验时，系统与用户 Prompt 均包含评论区勘误补充规则与热评原文', () => {
    const sysPrompt = buildSystemPrompt('standard', 'subtitle', '', {
      hasCommentsCrossCheck: true
    });
    expect(sysPrompt).toContain('评论区勘误 / 课代表补充');
    expect(sysPrompt).toContain('交叉核验');

    const ctx: VideoContext = {
      bvid: 'BV1test',
      aid: 100,
      cid: 200,
      title: 'Docker 部署教程',
      ownerName: '技术UP',
      duration: 300,
      partTitle: '',
      page: 1,
      totalPages: 1,
      desc: '演示部署流程',
      tname: '科技',
      source: 'subtitle',
      subtitleCount: 1,
      subtitles: [{ from: 10, to: 15, content: '运行 docker-compose up 启动服务' }],
      comments: [
        {
          author: '课代表',
          likes: 520,
          isTop: true,
          content: '新版 Docker 已经改为 docker compose up（去掉了横杠），大家注意避坑！'
        }
      ],
      truncated: false,
      isLoggedIn: true,
      formattedContent: '[00:10] 运行 docker-compose up 启动服务'
    };

    const userPrompt = buildUserPromptFromContext(ctx);
    expect(userPrompt).toContain('高赞热门评论与置顶区');
    expect(userPrompt).toContain('[置顶] 课代表（520赞）');
    expect(userPrompt).toContain('docker compose up');
  });

  it('新增 3 个配置开关与跨视频问答/速览/清库存 Prompt 均正常生效', () => {
    const defaults = normalizeSettings({});
    expect(defaults.enableSponsorSkipPrompt).toBe(true);
    expect(defaults.enableCommentCrossCheck).toBe(true);
    expect(defaults.enableBrowsePreview).toBe(true);

    const custom = normalizeSettings({
      enableSponsorSkipPrompt: false,
      enableCommentCrossCheck: false,
      enableBrowsePreview: false
    });
    expect(custom.enableSponsorSkipPrompt).toBe(false);
    expect(custom.enableCommentCrossCheck).toBe(false);
    expect(custom.enableBrowsePreview).toBe(false);

    expect(buildHistoryQaSystemPrompt()).toContain('历史视频总结');
    expect(buildQuickPreviewSystemPrompt()).toContain('标题党');
    expect(buildBatchDigestSystemPrompt()).toContain('清库存');
  });
});
