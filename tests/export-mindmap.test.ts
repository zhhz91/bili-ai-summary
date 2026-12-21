import { describe, expect, it } from 'vitest';
import { parseDanmakuXml } from '../src/background/bilibili';
import {
  buildBiliVideoUrl,
  buildBookmarksExportMarkdown,
  buildExportMarkdown,
  buildPlainSubtitleText,
  buildSrtSubtitleText,
  convertTimestampsToBiliLinks,
  embedScreenshotsInMarkdown,
  extractChapterMarkers
  ,planScreenshotInsertions
} from '../src/shared/export';
import {
  estimateMindMapTextWidth,
  parseMarkdownToMindMapTree,
  renderMindMapSvg
} from '../src/shared/mindmap';
import { buildCompareSummarySystemPrompt } from '../src/shared/presets';
import type { VideoBriefMeta } from '../src/shared/types';

const SAMPLE_META: VideoBriefMeta = {
  bvid: 'BV1Ab411c7mD',
  aid: 123456,
  cid: 654321,
  title: '浏览器扩展开发完全指南',
  ownerName: '演示UP',
  duration: 300,
  partTitle: '第二讲',
  page: 2,
  totalPages: 3,
  desc: '简介',
  tname: '科技'
};

describe('外链时间戳笔记导出与进度条章节/恰饭提取', () => {
  it('生成带精确 ?t= 秒数的普通视频与番剧直跳外链', () => {
    expect(buildBiliVideoUrl(SAMPLE_META, 85)).toBe(
      'https://www.bilibili.com/video/BV1Ab411c7mD/?p=2&t=85'
    );
    expect(
      buildBiliVideoUrl({ bvid: 'BV1x', epId: 998877, page: 1, totalPages: 12 }, 42)
    ).toBe('https://www.bilibili.com/bangumi/play/ep998877?t=42');
  });

  it('将 Markdown 时间戳转为外链并跳过代码块和已有链接', () => {
    const md = [
      '- [01:25] 核心步骤讲解',
      '- 区间 [02:10-02:40] 演示',
      '- 跳过 `[00:10]` 与 [文档](https://example.com)',
      '```txt',
      '[03:00] 代码块内不替换',
      '```'
    ].join('\n');

    const converted = convertTimestampsToBiliLinks(md, SAMPLE_META);
    expect(converted).toContain('[01:25](https://www.bilibili.com/video/BV1Ab411c7mD/?p=2&t=85)');
    expect(converted).toContain(
      '[02:10-02:40](https://www.bilibili.com/video/BV1Ab411c7mD/?p=2&t=130)'
    );
    expect(converted).toContain('`[00:10]`');
    expect(converted).toContain('[03:00] 代码块内不替换');
  });

  it('导出完整 Markdown 时按时间戳将截图自动内联插到正文对应段落下方，无时间戳时回退文末', () => {
    const out = buildExportMarkdown({
      meta: SAMPLE_META,
      mode: 'detailed',
      markdown: [
        '## 主要内容',
        '- [00:30] 开始配置环境',
        '- [02:15] 榜首对决与历代跃升',
        '- [04:00] 作文重评分析',
        '',
        '## 亮点与总结',
        '- 结论总结'
      ].join('\n'),
      screenshots: [
        {
          id: 's1',
          seconds: 147,
          label: '02:27',
          dataUrl: 'data:image/jpeg;base64,AAAA',
          caption: '榜首榜单对比'
        }
      ],
      chatHistory: [
        { role: 'user', content: '配置文件放哪？', createdAt: 1 },
        { role: 'assistant', content: '见 [00:30] 根目录。', createdAt: 2 }
      ]
    });

    expect(out).toContain('bvid: "BV1Ab411c7mD"');
    // 02:27 的截图必须插在 02:15 与 04:00 之间，且不再生成文末的「视频关键帧截图」小节
    const idx0215 = out.indexOf('榜首对决与历代跃升');
    const idxShot = out.indexOf('![截帧 02:27](data:image/jpeg;base64,AAAA)');
    const idx0400 = out.indexOf('作文重评分析');
    expect(idx0215).toBeGreaterThan(-1);
    expect(idxShot).toBeGreaterThan(idx0215);
    expect(idx0400).toBeGreaterThan(idxShot);
    expect(out).not.toContain('## 视频关键帧截图');
    expect(out).toContain('*截帧 [02:27](https://www.bilibili.com/video/BV1Ab411c7mD/?p=2&t=147) · 榜首榜单对比*');
    expect(out).toContain('## 延伸追问记录');

    // 当正文完全没有时间戳（降级模式）时，自动兜底到文末
    const fallbackOut = buildExportMarkdown({
      meta: SAMPLE_META,
      mode: 'standard',
      markdown: '## 摘要\n这是一段无时间戳的降级总结。',
      screenshots: [
        {
          id: 's2',
          seconds: 45,
          label: '00:45',
          dataUrl: 'data:image/jpeg;base64,BBBB'
        }
      ]
    });
    expect(fallbackOut).toContain('## 视频关键帧截图');
    expect(fallbackOut).toContain('![00:45](data:image/jpeg;base64,BBBB)');
  });

  it('准确提取章节打点与恰饭/广告区间', () => {
    const md = [
      '## 主要内容',
      '### 环境准备 [00:10]',
      '- [01:05] 编写 Manifest：说明权限',
      '## 广告 / 恰饭片段提醒',
      '- [02:00-02:45] 某云服务商业推广'
    ].join('\n');

    const markers = extractChapterMarkers(md, 300);
    expect(markers).toHaveLength(3);
    expect(markers[0]).toMatchObject({ seconds: 10, label: '环境准备', isSponsor: false });
    expect(markers[1]).toMatchObject({ seconds: 65, label: '编写 Manifest', isSponsor: false });
    expect(markers[2]).toMatchObject({
      seconds: 120,
      endSeconds: 165,
      isSponsor: true
    });
  });
});

describe('交互式 SVG 思维导图解析与渲染', () => {
  it('将 Markdown 标题与要点构建为多级树并生成带 data-seconds 的自包含 SVG', () => {
    const md = [
      '## 核心摘要',
      '一句话说明整个框架。',
      '## 详细拆解',
      '### 第一步 [00:12]',
      '- [00:18] 安装依赖',
      '- [00:45] 启动构建'
    ].join('\n');

    const tree = parseMarkdownToMindMapTree('测试视频标题', md);
    expect(tree.children).toHaveLength(2);
    expect(tree.children[1].children[0].seconds).toBe(12);
    expect(tree.children[1].children[0].children).toHaveLength(2);

    const rendered = renderMindMapSvg(tree, false);
    expect(rendered.svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(rendered.svg).toContain('data-seconds="12"');
    expect(rendered.svg).toContain('data-seconds="18"');
    expect(rendered.svg).toContain('data-seconds="45"');
    expect(rendered.nodeCount).toBeGreaterThanOrEqual(6);
  });

  it('正确导出标准双语 SRT、纯文本讲稿与跨视频知识库 Markdown', () => {
    const subs = [
      { from: 1.25, to: 3.5, content: 'Hello everyone', translated: '大家好' },
      { from: 4.0, to: 6.2, content: 'Welcome back', translated: '欢迎回来' }
    ];

    const srt = buildSrtSubtitleText(subs, { bilingual: true });
    expect(srt).toContain('00:00:01,250 --> 00:00:03,500');
    expect(srt).toContain('Hello everyone\n大家好');
    expect(srt).toContain('2\n00:00:04,000 --> 00:00:06,200');

    const txt = buildPlainSubtitleText(subs, { includeTimestamps: true, bilingual: true });
    expect(txt).toContain('[00:01] Hello everyone\n大家好');

    const bmMd = buildBookmarksExportMarkdown([
      {
        id: 'bm-1',
        videoKey: 'BV1xx',
        bvid: 'BV1xx',
        page: 1,
        title: '测评视频 A',
        ownerName: '科技UP',
        url: 'https://www.bilibili.com/video/BV1xx/?p=2&t=10',
        seconds: 75,
        timeLabel: '01:15',
        text: '续航实测达到 11 小时',
        note: '重点参考续航对比',
        createdAt: 1700000000000
      }
    ]);
    expect(bmMd).toContain('测评视频 A');
    expect(bmMd).toContain('续航实测达到 11 小时');
    expect(bmMd).toContain('重点参考续航对比');
    expect(bmMd).toContain('https://www.bilibili.com/video/BV1xx/?p=2&t=75');
    expect(bmMd).not.toContain('t=10&t=75');
  });

  it('准确解析弹幕 XML 生成高能曲线、峰值时刻与高频热词，并支持横向对比 Prompt', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><i>
      <d p="12.5,1,25,16777215,1700000000,0,abc,1">前方高能</d>
      <d p="13.2,1,25,16777215,1700000001,0,def,2">前方高能</d>
      <d p="14.1,1,25,16777215,1700000002,0,ghi,3">太强了！</d>
      <d p="85.0,1,25,16777215,1700000003,0,jkl,4">哈哈哈哈</d>
      <d p="86.4,1,25,16777215,1700000004,0,mno,5">前方高能</d>
    </i>`;

    const dm = parseDanmakuXml(xml, 120);
    expect(dm.totalCount).toBe(5);
    expect(dm.buckets.length).toBeGreaterThanOrEqual(12);
    expect(dm.peaks.length).toBeGreaterThanOrEqual(1);
    expect(dm.peaks[0].count).toBe(3);
    expect(dm.topPhrases[0]).toEqual({ text: '前方高能', count: 3 });

    const comparePrompt = buildCompareSummarySystemPrompt();
    expect(comparePrompt).toContain('横向对比');
    expect(comparePrompt).toContain('Markdown 表格');
  });

  it('统一保护 ~~~、四反引号、0-3 空格围栏和缩进代码块中的时间戳，不转外链', () => {
    const meta = { bvid: 'BV1xx', page: 1, totalPages: 1 };
    const lines = [
      '~~~txt',
      '[00:10] 波浪围栏里的时间戳',
      '~~~',
      '````markdown',
      '```',
      '[00:20] 四反引号里的时间戳',
      '```',
      '````',
      '   ~~~~txt',
      '[00:30] 三空格缩进围栏里的时间戳',
      '   ~~~~',
      '',
      '    [00:40] 四空格缩进代码里的时间戳',
      '',
      '[00:50] 正文时间戳'
    ];
    const converted = convertTimestampsToBiliLinks(lines.join('\n'), meta);

    expect(converted).toContain('[00:10] 波浪围栏里的时间戳');
    expect(converted).toContain('[00:20] 四反引号里的时间戳');
    expect(converted).toContain('[00:30] 三空格缩进围栏里的时间戳');
    expect(converted).toContain('    [00:40] 四空格缩进代码里的时间戳');
    expect(converted).toContain(
      '[00:50](https://www.bilibili.com/video/BV1xx/?t=50) 正文时间戳'
    );
    expect(converted.match(/bilibili\.com/g)?.length).toBe(1);
  });

  it('思维导图跳过所有围栏与缩进代码，不把代码标题/列表变成节点', () => {
    const md = [
      '## 正文标题',
      '- [00:05] 正文要点',
      '~~~text',
      '## 代码里的标题',
      '- [00:10] 代码里的列表',
      '~~~',
      '````markdown',
      '```',
      '### 四反引号内的小标题',
      '```',
      '````',
      '    ## 缩进代码标题',
      '    - 缩进代码列表'
    ].join('\n');
    const tree = parseMarkdownToMindMapTree('测试视频标题', md);
    expect(tree.children).toHaveLength(1);
    expect(tree.children[0].label).toBe('正文标题');
    expect(tree.children[0].children.map((n) => n.label)).toEqual(['正文要点']);
    const rendered = renderMindMapSvg(tree, false);
    expect(rendered.svg).not.toContain('代码里的标题');
    expect(rendered.svg).not.toContain('四反引号内的小标题');
    expect(rendered.svg).not.toContain('缩进代码标题');
  });

  it('思维导图长中文、长英文与 Emoji 节点按估算宽度省略，所有节点文字不越出矩形与画布', () => {
    const longAscii = 'WWW_Release_v2.3_Final_Fix_2026_12_16.tsx';
    const md = [
      '## 公式与计算',
      `- [00:36] ${'测'.repeat(32)}`,
      `- [01:10] ${longAscii}`,
      `- ${'🚀'.repeat(14)}`
    ].join('\n');
    const tree = parseMarkdownToMindMapTree('这是一个非常非常非常非常非常非常非常非常非常长的视频标题', md);
    const rendered = renderMindMapSvg(tree, false);
    expect(rendered.svg).toContain('…');

    const svgTag = /<svg[^>]*width="(\d+)" height="(\d+)"/.exec(rendered.svg);
    expect(svgTag).not.toBeNull();
    expect(Number(svgTag![1])).toBe(rendered.width);
    expect(Number(svgTag![2])).toBe(rendered.height);
    expect(rendered.nodeCount).toBe(5);

    const nodeRegex =
      /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" rx="[^"]+"[^>]*\/>[\s\S]*?<text x="([\d.]+)"[^>]*font-size="([12]\d(?:\.\d+)?)" font-weight="\d+" font-family="'Segoe UI'[^>]*>([^<]*)<\/text>/g;
    const nodes = [...rendered.svg.matchAll(nodeRegex)];
    expect(nodes).toHaveLength(rendered.nodeCount);
    for (const node of nodes) {
      const rectX = Number(node[1]);
      const rectW = Number(node[3]);
      const textX = Number(node[5]);
      const fontSize = Number(node[6]);
      const textW = estimateMindMapTextWidth(node[7], fontSize);
      expect(rectW).toBeLessThanOrEqual(340);
      expect(rectX).toBeGreaterThanOrEqual(0);
      expect(rectX + rectW).toBeLessThanOrEqual(rendered.width);
      expect(textX).toBeGreaterThanOrEqual(rectX);
      expect(textX + textW).toBeLessThanOrEqual(rectX + rectW + 0.01);
    }
    expect(md).not.toContain('…');
  });

  it('宽度估算按粗体与彩色 Emoji 上界计算，连续 W / 🚀 的节点标签不会高估容量', () => {
    // Chromium + Segoe UI 实测：粗体 W≈1.005em、Emoji≈1.373em。估算必须不低于实际宽字形。
    expect(estimateMindMapTextWidth('W', 13)).toBeGreaterThanOrEqual(13 * 1.0);
    expect(estimateMindMapTextWidth('🚀', 12)).toBeGreaterThanOrEqual(12 * 1.37);
    expect(estimateMindMapTextWidth('测', 12)).toBeGreaterThanOrEqual(12);
    const tree = parseMarkdownToMindMapTree('根节点', [
      '## 🚀 公式与计算 ' + 'W'.repeat(60),
      '- ' + '🚀'.repeat(60)
    ].join('\n'));
    const branch = tree.children[0];
    const leaf = branch.children[0];
    for (const node of [branch, leaf]) {
      expect(node.label.endsWith('…')).toBe(true);
      const metrics = node.depth === 1 ? { fontSize: 13, padX: 20 } : { fontSize: 12, padX: 20 };
      expect(estimateMindMapTextWidth(node.label, metrics.fontSize) + metrics.padX).toBeLessThanOrEqual(340);
    }
  });

  it('截图优先锚定非辅助章节的行首时间戳，忽略辅助章节和正文行内提及', () => {
    const md = [
      '## 主要内容', // 0
      '- [01:15] 自研方案', // 1
      '- 顺带提到 [01:44] 的一个片段', // 2 行内提及
      '- [01:58] 实测安装', // 3
      '', // 4
      '## 广告 / 恰饭片段提醒', // 5
      '- 视频在 [01:44] 附近提及广告，实际商单在别处', // 6
      '- [01:46] 广告渠道说明', // 7
      '', // 8
      '## 亮点与总结', // 9
      '- [02:20] 真正亮点' // 10
    ].join('\n');
    const shot = {
      id: 's1',
      seconds: 107,
      label: '01:47',
      dataUrl: 'data:image/png;base64,AA==',
      caption: '截图说明'
    };
    const plan = planScreenshotInsertions(md, [shot]);
    expect(plan.inlineByLine.size).toBe(1);
    expect(plan.inlineByLine.has(1)).toBe(true);
    expect(plan.inlineByLine.has(2)).toBe(false);
    expect(plan.inlineByLine.has(3)).toBe(false);
    expect(plan.inlineByLine.has(6)).toBe(false);
    expect(plan.inlineByLine.has(7)).toBe(false);
    expect(plan.inlineByLine.get(1)).toEqual([shot]);
  });

  it('截图锚定跳过辅助章节的子小节并回到后续主章节；无行首锚点时仍回退到可用行', () => {
    const md = [
      '## 核心内容',
      '正文顺带提到 [00:10] 的原理', // 1: 行内，不锚定
      '- [00:12] 开头总览', // 2
      '## 赞助商说明',
      '### 品牌背景',
      '- [00:14] 赞助商历史介绍',
      '### 产品演示',
      '- [00:18] 赞助商产品功能',
      '## 实机演示',
      '- [00:24] 安装步骤'
    ].join('\n');
    const shot = (seconds: number) => ({
      id: `s-${seconds}`,
      seconds,
      label: '00:20',
      dataUrl: 'data:image/png;base64,AA=='
    });
    const plan = planScreenshotInsertions(md, [shot(20)]);
    expect(plan.inlineByLine.has(5)).toBe(false);
    expect(plan.inlineByLine.has(7)).toBe(false);
    expect(plan.inlineByLine.has(2)).toBe(true);
  });

  it('嵌入截图只折叠代码块外的连续空行，围栏内与缩进代码的空行与缩进原样保留', () => {
    const md = [
      '- [00:05] 正文',
      '',
      '',
      '',
      '```py',
      'def one():',
      '    return 1',
      '',
      '',
      '',
      'def second():',
      '    return 2',
      '',
      '',
      '```',
      '',
      '',
      '',
      '',
      '尾巴'
    ].join('\n');
    const embedded = embedScreenshotsInMarkdown(
      md,
      { bvid: 'BV1xx', page: 1, totalPages: 1 },
      [{ id: 's1', seconds: 5, label: '00:05', dataUrl: 'data:image/png;base64,AA==' }]
    );
    const code = ['```py', 'def one():', '    return 1', '', '', '', 'def second():', '    return 2', '', '', '```'].join('\n');
    expect(embedded.markdown).toContain(code);
    expect(embedded.markdown.endsWith('```\n\n尾巴')).toBe(true);
    expect(embedded.markdown).toContain('![截帧 00:05]');
    expect(embedded.markdown).not.toContain('return 1\n\n\n\n\n');
  });

  it('YAML frontmatter 转义双引号、反斜杠、换行、制表符等控制字符', () => {
    const title = 'C:\\notes\\"引号"\n第二行\tTab';
    const ownerName = 'A\\B"C\nD';
    const out = buildExportMarkdown({
      meta: { ...SAMPLE_META, title, ownerName },
      mode: 'standard',
      markdown: '正文',
      includeFrontmatter: true
    });
    expect(out).toContain('title: "C:\\\\notes\\\\\\"引号\\"\\n第二行\\tTab"');
    expect(out).toContain('author: "A\\\\B\\"C\\nD"');
    const frontmatter = out.split('\n---\n')[0];
    expect(frontmatter.split('\n').filter((line) => line.startsWith('title:') || line.startsWith('author:'))).toHaveLength(2);
  });

  it('课程总结思维导图：完整剥离时间范围、过滤画面参考与板书标签、并把 LaTeX 公式美化为纯文本', () => {
    const md = [
      '# 定积分的换元法（下）',
      '',
      '## 1. 对称区间奇偶性结论 [00:00-03:30]',
      '- [03:12] 画面参考：对称区间黑板截图',
      '- [00:00] 奇函数积分为 0，偶函数为 $2\\int_0^a f(x)\\,dx$',
      '> **板书1**',
      '',
      '## 2. 周期函数积分 [29:00-35:15]',
      '- [31:00] 画面参考：周期函数板书',
      '- 证明 $\\int_a^{a+T} f(x)\\,dx = \\int_0^T f(x)\\,dx$'
    ].join('\n');

    const tree = parseMarkdownToMindMapTree('定积分的换元法（下）', md);
    expect(tree.children).toHaveLength(2);
    // 绝不残留半截 "-03:30]"
    expect(tree.children[0].fullText).toBe('1. 对称区间奇偶性结论');
    expect(tree.children[0].seconds).toBe(0);
    expect(tree.children[1].fullText).toBe('2. 周期函数积分');
    expect(tree.children[1].seconds).toBe(29 * 60);
    // 跳过「画面参考：」和纯「板书1」噪声项
    const allTexts = tree.children.flatMap((c) => [c.fullText, ...c.children.map((x) => x.fullText)]).join('\n');
    expect(allTexts).not.toContain('画面参考');
    expect(allTexts).not.toContain('板书1');
    expect(allTexts).not.toContain('-03:30]');
    expect(allTexts).not.toContain('\\int');
    expect(allTexts).toContain('∫[0→a]');
    expect(allTexts).toContain('∫[a→a+T]');
  });
});
