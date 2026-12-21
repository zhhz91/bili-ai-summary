import { describe, expect, it } from 'vitest';
import {
  POSTER_LAYOUT,
  cleanInlineMarkdown,
  extractPosterContent,
  formatPosterMathText,
  wrapTextByWidth
} from '../src/shared/poster';
import { courseNoteToMarkdown, type CourseNote } from '../src/shared/course-note-model';
import { renderSummaryPoster } from '../src/content/poster';

const measure = (text: string): number =>
  Array.from(text).reduce((sum, ch) => sum + (/[\x00-\xff]/.test(ch) ? 6 : 10), 0);

describe('分享海报：Markdown 内容抽取', () => {
  it('应从真实风格的总结中提取摘要、要点，并忽略代码块与表格', () => {
    const md = `### 核心摘要

> 本期从创作背景讲到**情绪价值**，[00:12](https://www.bilibili.com/video/BV1xx?t=12) 给出核心结论。
> 整体更偏陪伴感与氛围表达。

## 主要内容

- **开场引入**：[00:00](https://www.bilibili.com/video/BV1xx?t=0) 介绍作品的灵感来源和创作周期。☆ 收藏
- **中段展开**：分析旋律、歌词与画面之间的呼应关系。
- **第一个转折**：后半段加入新的编曲层次。
- **第二个转折**：情绪在副歌处达到高点。
- **细节补充**：创作者还分享了配音时的取舍。

## 亮点与总结

- 作品的价值不在信息量，而在情绪共鸣。
- 记住"先有氛围，再有叙事"这句金句。
- 感兴趣可以顺着同风格歌单继续听。

\`\`\`ts
const secret = "不应出现在海报中的代码";
\`\`\`

| 字段 | 内容 |
| --- | --- |
| 平台 | B站 |
| 备注 | 表格不进入海报 |
`;

    const content = extractPosterContent({ markdown: md, title: '《一棵开花的树》' });

    expect(content.title).toBe('《一棵开花的树》');
    expect(content.summary).toContain('本期从创作背景讲到情绪价值');
    expect(content.summary).toContain('00:12');
    expect(content.summary).not.toContain('**');
    expect(content.summary).not.toContain('>');
    // 海报只放作者专门提炼的亮点，不再从「主要内容」和文末凑四条。
    expect(content.highlights).toEqual([
      '作品的价值不在信息量，而在情绪共鸣。',
      '记住"先有氛围，再有叙事"这句金句。',
      '感兴趣可以顺着同风格歌单继续听。'
    ]);
    const all = [content.summary, ...content.highlights].join('\n');
    expect(all).not.toContain('不应出现在海报中的代码');
    expect(all).not.toContain('表格不进入海报');
  });

  it('真实总结末尾的评论区与广告可以留在笔记里，但不能混进海报亮点', () => {
    const content = extractPosterContent({
      title: '轻量化安卓运行工具实测',
      markdown: `## 核心摘要
UP 主因为现有方案体积臃肿，自行开发了可在 Windows 直接双击运行 APK 的轻量工具，实测常用应用能够快速启动，并支持多开和桌面快捷方式。

## 主要内容
- [00:36] 背景与痛点：现有开源方案功能齐全但体积偏大、启动略慢。
- [01:15] 自研方案：双击 APK 直接安装，全程不弹出额外界面。
- [01:58] 实测安装：从零安装两个应用，其中一个几乎秒启动。
- [03:05] 桌面快捷方式：安装后可直接双击图标启动。
- [03:42] 设置极简：只保留三项设置，没有广告。

## 亮点与总结
- 核心卖点是把“开模拟器→找应用→等加载”压缩为“双击图标即启动”，追求极简与速度。
- 功能刻意做减法：只留三项设置，换取轻量与无广告体验。
- 避坑提醒：演示只覆盖安装与启动，未展示兼容性和后台内存占用，使用前要先确认自己的环境。

## 评论区勘误（可选）
- 体积争议：多位网友指出运行仍需下载约 1.89G 文件，和宣传存在落差。
- 课代表补充：热评给出了原项目的 GitHub 地址。

## 广告 / 恰饭片段提醒（可选）
- 视频没有明显商业推广，只有“三连加关注后私信获取”的引流。
`
    });

    expect(content.highlights).toEqual([
      '核心卖点是把“开模拟器→找应用→等加载”压缩为“双击图标即启动”，追求极简与速度。',
      '功能刻意做减法：只留三项设置，换取轻量与无广告体验。',
      '避坑提醒：演示只覆盖安装与启动，未展示兼容性和后台内存占用，使用前要先确认自己的环境。'
    ]);
    expect(content.highlights.join('\n')).not.toMatch(/网友|GitHub|三连|引流/);
    expect(content.summary).toContain('自行开发了可在 Windows 直接双击运行 APK');
  });

  it('深度笔记优先选文末实操清单，不被开场看点或评论区带偏', () => {
    const content = extractPosterContent({
      title: '深度测评',
      markdown: `## 核心概要
本期用统一口径测试了七门科目，并重新评测历史样本，结论是新一代旗舰在保持速度优势的同时把综合得分推到了榜首。

## 逐节深度拆解
### 开场与本期看点 [00:00]
- [00:00] UP 主开场就抛出结论，之前换用其他模型的用户可以考虑切回。
- [00:05] 自我介绍，并说明这是系列第 49 期。
- [00:12] 本期主角是新发布的旗舰模型。

## 关键概念 / 工具 / 资源速查
| 名称 | 释义 |
| --- | --- |
| 旗舰模型 | 本期主角 |

## 实操清单与避坑总结
- **评分口径变化会引发榜单洗牌**：阅卷模型升级后必须回溯重评历史样本，否则新老模型不可比。
- **登顶含金量看同口径对比**：应同时看重评前后的基准，排除新模型捡便宜的可能。
- **满载边际价值很高**：从 90 到 100 的每一分，都可能改变总分排名。
- **效率是隐藏竞争力**：同等得分下，Token、耗时和 API 成本决定实际可用性。
- **避坑提醒**：单次阅卷存在随机波动，分数变化不能直接等同于能力变化。
- **延伸思考**：评分模型自身也可能有偏好，引入第三方评阅能提高公正性。

## 评论区勘误（可选）
- 有观众认为测试样本数量还不够多。
`
    });

    expect(content.summary).toContain('统一口径测试了七门科目');
    expect(content.highlights).toHaveLength(POSTER_LAYOUT.maxHighlights);
    expect(content.highlights[0]).toContain('评分口径变化会引发榜单洗牌');
    expect(content.highlights[1]).toContain('登顶含金量看同口径对比');
    expect(content.highlights[3]).toContain('效率是隐藏竞争力');
    expect(content.highlights.join('\n')).not.toMatch(/\[00:05\]|开场|第 49 期|样本数量/);
  });

  it('实操清单超过四条时，轮流照顾加粗小标题下的流程与误区', () => {
    const content = extractPosterContent({
      title: '深度教程',
      markdown: `## 核心概要
这期教程用一个比喻讲透题型，并给出可以直接套用的答题步骤。

## 逐节深度拆解
### 第一章 读图
- 先看两端，再画主线。

## 实操清单与避坑总结
**可直接照做的答题流程：**
- 流程一：先看原料与产品，列出需要除去的元素。
- 流程二：预热题固定套用三件套模板。
- 流程三：调 pH 用数轴找沉淀窗口。
**常见误区/避坑：**
- 误区一：把加快速率和提高浸出率混为一谈。
- 误区二：调 pH 时加入会引入新杂质的试剂。
- 误区三：方程式没有按环境补全离子。
`
    });

    expect(content.highlights).toEqual([
      '流程一：先看原料与产品，列出需要除去的元素。',
      '流程二：预热题固定套用三件套模板。',
      '误区一：把加快速率和提高浸出率混为一谈。',
      '误区二：调 pH 时加入会引入新杂质的试剂。'
    ]);
  });

  it('省流模式直接使用一句话结论与核心要点', () => {
    const content = extractPosterContent({
      title: '省流总结',
      markdown: `## 一句话结论
这个工具确实能提速，但更适合尝鲜，还不适合承担重要的长期任务。

## 核心要点
- 并行调用让等待时间明显缩短。
- 复杂旧代码排障仍然容易走弯路。
- 整体进步稳健，但还谈不上全面领先。

## 值不值得看
适合正在选型的人观看，只想看结论的话读完这一段就够了。
`
    });

    expect(content.summary).toBe('这个工具确实能提速，但更适合尝鲜，还不适合承担重要的长期任务。');
    expect(content.highlights).toEqual([
      '并行调用让等待时间明显缩短。',
      '复杂旧代码排障仍然容易走弯路。',
      '整体进步稳健，但还谈不上全面领先。'
    ]);
  });

  it('课堂笔记用一句话主线作摘要，优先展示易错点而不是自测题', () => {
    const content = extractPosterContent({
      title: '课堂笔记：极限',
      markdown: `## 本课导览
- **一句话主线**：从数列极限的直觉出发，理解严格定义并掌握三类基本求法。
- **学习目标**：能区分趋近与到达；能说明 epsilon-N 语言的含义。

## 时间轴讲义
### 01｜数列极限的直觉 [00:00]
- **讲解**：用不断逼近的例子引出极限。

## 易错点与课堂提示（选填）
- 极限存在不等于函数在该点有定义，更不能把趋近值直接当成函数值。
- 用定义证明时要先固定任意正数 epsilon，再寻找对应的正整数大 N。
- 夹逼准则需要同时验证左右两边趋于同一个极限。

## 随堂自测
1. **题目**：说明为什么极限存在与函数值没有必然联系。
   **参考答案**：可以构造在该点无定义但极限存在的例子。

## 课后复习清单
- 合上笔记复述极限的严格定义。
- 独立重做课上的一道证明题。
`
    });

    expect(content.summary).toBe('从数列极限的直觉出发，理解严格定义并掌握三类基本求法。');
    expect(content.highlights).toHaveLength(3);
    expect(content.highlights[0]).toContain('极限存在不等于函数在该点有定义');
    expect(content.highlights[2]).toContain('夹逼准则');
    expect(content.highlights.join('')).not.toMatch(/题目|参考答案|复述极限/);
  });

  it('没有列表时，应从散文段落中抽取句子作为亮点', () => {
    const content = extractPosterContent({
      title: '散文式总结',
      markdown: `## 核心摘要
这段总结先用文字说明背景与目标，让人快速理解主题。

## 详细说明
第一句介绍了问题是怎么出现的。第二句解释了作者采用的解决思路，并给出结论。第三句补充了适用场景与注意事项，帮助观众判断是否值得尝试。`
    });

    expect(content.summary).toContain('背景与目标');
    expect(content.highlights.length).toBeGreaterThan(0);
    expect(content.highlights.join('')).not.toContain('这段总结先用文字说明背景与目标');
    expect(content.highlights.some((item) => item.includes('解决思路'))).toBe(true);
  });

  it('纯要点式输出应由第一条承担摘要，其余保留为亮点', () => {
    const content = extractPosterContent({
      title: '  ',
      markdown: `- 第一条直接给出核心结论与主要看点，信息密度很高。
- 第二条补充关键细节。
- 第三条给出最终建议。`
    });

    expect(content.title).toBe('视频总结');
    expect(content.summary).toContain('核心结论与主要看点');
    expect(content.highlights).toEqual(['第二条补充关键细节。', '第三条给出最终建议。']);
  });

  it('把独占一行的加粗小标题当作章节标题而不是摘要正文', () => {
    const content = extractPosterContent({
      title: '加粗标题',
      markdown: `**核心摘要**

这是一段真正的内容摘要，说明了视频的主要结论与看点。

**亮点**

- 第一个亮点说明主要优点。
- 第二个亮点说明适用人群。`
    });

    expect(content.summary).toBe('这是一段真正的内容摘要，说明了视频的主要结论与看点。');
    expect(content.highlights).toEqual(['第一个亮点说明主要优点。', '第二个亮点说明适用人群。']);
  });

  it('空总结也应产生可渲染的兜底文案，标题保留调用方传入值', () => {
    const content = extractPosterContent({ title: '空白输入', markdown: '   ' });
    expect(content.title).toBe('空白输入');
    expect(content.summary.length).toBeGreaterThan(0);
    expect(content.highlights).toEqual([]);
  });

  it('H1 文档标题之后的 H3/H4 小节仍决定精选优先级，并剥离亮点前导时间戳', () => {
    const content = extractPosterContent({
      title: '层级回归',
      markdown: `# 视频总结

### 核心概要
这是整个视频的主要内容和核心结论，用来验证摘要抽取是否稳定。

### 逐节深度拆解
#### 01 开场与痛点 [00:05]
- [00:05] 常见方案的体积臃肿，启动速度也比较慢。
- [00:40] 准备两个尚未安装的 APK 文件。

### 实操清单与避坑总结
- 优先选择轻量方案，安装前先确认系统相关要求。
- 使用桌面快捷方式，双击即可直接启动应用。
- 演示未覆盖兼容性，实际使用前应先自行验证。
`
    });

    expect(content.summary).toContain('这是整个视频的主要内容和核心结论');
    expect(content.highlights).toEqual([
      '优先选择轻量方案，安装前先确认系统相关要求。',
      '使用桌面快捷方式，双击即可直接启动应用。',
      '演示未覆盖兼容性，实际使用前应先自行验证。'
    ]);
    expect(content.highlights.join('\n')).not.toMatch(/\[\d{1,3}:\d{2}/);
  });

  it('整篇使用加粗伪标题分节时，同样按实操/亮点优先级抽取且不泄漏时间戳', () => {
    const content = extractPosterContent({
      title: '粗体层级回归',
      markdown: `# 视频总结

**核心概要**
这份总结说明了工具的定位、适用人群以及最终结论。

**逐节深度拆解**
- [00:05] 开场先介绍已有方案存在的问题。
- [00:40] 接着演示新工具的基本用法。

**实操清单与避坑总结**
- 安装前先确认 APK 与系统架构相互兼容。
- 首次启动时只开启必要的后台常驻选项。
- 演示速度不代表所有应用，仍需自行实测。
`
    });

    expect(content.summary).toContain('这份总结说明了工具的定位');
    expect(content.highlights).toEqual([
      '安装前先确认 APK 与系统架构相互兼容。',
      '首次启动时只开启必要的后台常驻选项。',
      '演示速度不代表所有应用，仍需自行实测。'
    ]);
  });

  it('核心摘要中的无标点短句不被当作标题丢弃', () => {
    const content = extractPosterContent({
      title: '短摘要',
      markdown: `## 核心摘要
这个工具确实值得一试

## 亮点与总结
- 双击就能启动，不用再等模拟器加载。
- 设置项只有三项，界面非常克制。
- 演示没有覆盖兼容性和内存占用。
`
    });

    expect(content.summary).toBe('这个工具确实值得一试');
    expect(content.highlights).toEqual([
      '双击就能启动，不用再等模拟器加载。',
      '设置项只有三项，界面非常克制。',
      '演示没有覆盖兼容性和内存占用。'
    ]);
  });

  it('编辑成纯文本的短行仍用于摘要和亮点，不退化成空占位', () => {
    const content = extractPosterContent({
      title: '编辑后的纯文本',
      markdown: `支持多开
安装很快
占用很低`
    });

    expect(content.summary).toBe('支持多开');
    expect(content.highlights).toEqual(['安装很快', '占用很低']);
  });

  it.each(['热评补充', '弹幕与网友反馈', '商业推广提醒', '赞助商说明', '推广片段'])(
    '同义评论/推广章节「%s」被排除，且只保留两条真实亮点不拉噪声补足',
    (auxTitle) => {
      const content = extractPosterContent({
        title: '辅助章节回归',
        markdown: `## 核心摘要
这段摘要完整说明了视频的背景、核心做法与结论，方便观众快速了解全貌。

## ${auxTitle}
- 网友反馈启动失败，并质疑安装体积与宣传不符。

## 亮点与总结
- 双击就能启动，不用再等模拟器加载。
- 设置项只有三项，界面非常克制。
`
      });

      expect(content.highlights).toEqual([
        '双击就能启动，不用再等模拟器加载。',
        '设置项只有三项，界面非常克制。'
      ]);
      expect(content.highlights.join('\n')).not.toMatch(/网友|质疑|宣传不符/);
    }
  );

  it('无外侧尾管道的 GFM 表格整块跳过，原始管道符不泄漏进摘要', () => {
    const content = extractPosterContent({
      title: '表格回归',
      markdown: `## 核心摘要
| 对比维度 | 实际表现与结论
| --- | ---
| 安装速度 | 比传统模拟器明显更快，双击即可启动
| 设置数量 | 只有开机自启、后台常驻和共享目录三项
`
    });

    expect(content.summary).not.toContain('|');
    expect(content.summary).not.toContain('安装速度');
    expect(content.summary).not.toContain('共享目录');
  });

  it('null 标题安全回退为默认标题', () => {
    const content = extractPosterContent({
      title: null as unknown as string,
      markdown: '## 核心摘要\n这里是一段足够长的有效摘要内容，确保不会被当作标题过滤。'
    });
    expect(content.title).toBe('视频总结');
    expect(content.summary).toContain('足够长的有效摘要');
  });

  it('统一跳过 ~~~、四反引号、0-3 空格围栏与缩进代码块中的标题和列表', () => {
    const content = extractPosterContent({
      title: '围栏回归',
      markdown: `## 核心摘要
真正留在摘要里的内容，不应混入任何代码块里的标题或列表文字。

~~~text
## 波浪围栏里的标题
- 波浪围栏里的要点
~~~

\`\`\`\`markdown
\`\`\`txt
## 四反引号里的标题
- [00:10] 四反引号里的列表
\`\`\`
\`\`\`\`

   ~~~text
## 三空格缩进围栏里的标题
- 三空格缩进围栏里的要点
   ~~~

    ## 四空格缩进代码标题
    - [00:20] 四空格缩进代码列表

## 亮点与总结
- 这是真正的第一条亮点，不来自代码块。
- 这是真正的第二条亮点，不来自代码块。
- 这是真正的第三条亮点，不来自代码块。
`
    });

    expect(content.summary).toContain('真正留在摘要里的内容');
    expect(content.highlights).toEqual([
      '这是真正的第一条亮点，不来自代码块。',
      '这是真正的第二条亮点，不来自代码块。',
      '这是真正的第三条亮点，不来自代码块。'
    ]);
    expect([content.summary, ...content.highlights].join('\n')).not.toMatch(/围栏|代码标题|代码列表|波浪围栏|三空格/);
  });
});

describe('分享海报：行内清洗与折行', () => {
  it('行内清洗应移除强调、图片、链接与 HTML 标签并解码实体', () => {
    expect(
      cleanInlineMarkdown('**重点** 见 ![图](http://x/a.png) [原视频](https://b23.tv/x) <b>加粗</b> &amp; `code` ~~旧~~')
    ).toBe('重点 见 原视频 加粗 & code 旧');
  });

  it('折行按像素宽度贪心排布并保留英文单词整体', () => {
    const lines = wrapTextByWidth('hello world again', 70, measure, 5);
    expect(lines).toEqual(['hello world', 'again']);
    expect(lines.every((line) => measure(line) <= 70)).toBe(true);
    // CJK 可以在任意字之间断行。
    expect(wrapTextByWidth('你好世界', 20, measure, 5)).toEqual(['你好', '世界']);
  });

  it('超过最大行数时末行加省略号且不超宽', () => {
    const lines = wrapTextByWidth('一二三四五六七八九十十一十二', 50, measure, 2);
    expect(lines).toHaveLength(2);
    expect(lines[1].endsWith('…')).toBe(true);
    expect(lines.every((line) => measure(line) <= 50)).toBe(true);
  });

  it('单个超长英文词应按字符拆开', () => {
    const lines = wrapTextByWidth('abcdefghij', 36, measure, 1);
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('…')).toBe(true);
    expect(measure(lines[0])).toBeLessThanOrEqual(36);
    expect(lines[0].length).toBeGreaterThan(2);
  });

  it('宽度充足时完整保留文本并压缩空白', () => {
    expect(wrapTextByWidth('  hello   world  ', 1000, measure, 2)).toEqual(['hello world']);
    expect(wrapTextByWidth('', 100, measure, 2)).toEqual([]);
  });

  it('中文收尾标点放不下时带前字换行，不悬挂越界也不产生只剩标点的孤行', () => {
    const lines = wrapTextByWidth('一二三四五。六七八九十', 50, measure, 5);
    expect(lines).toEqual(['一二三四', '五。六七八', '九十']);
    expect(lines[1]).not.toMatch(/^[，。、；：？！）】」』》”’…]/);
    // 每行实测宽度必须都 <= maxWidth，不再允许收尾标点以悬挂名义挤出卡片。
    expect(lines.every((line) => measure(line) <= 50)).toBe(true);
  });

  it('中文开启标点不会孤零零留在上一行行尾', () => {
    const lines = wrapTextByWidth('一二三四五（六七八九十', 60, measure, 5);
    expect(lines).toEqual(['一二三四五', '（六七八九十']);
    expect(lines[0]).not.toMatch(/[（(【「『《〈“‘]$/);
  });

  it('收尾标点溢出时移动行尾文字，标题与摘要所有行均实测不越界', () => {
    const cjk62 = (text: string): number =>
      Array.from(text).reduce((sum, ch) => sum + (/[\x00-\xff]/.test(ch) ? 31.5 : 62), 0);
    const title = `${'测'.repeat(30)}？！`;
    const titleLines = wrapTextByWidth(title, 936, cjk62, 2);
    expect(titleLines.length).toBeLessThanOrEqual(2);
    expect(titleLines.every((line) => cjk62(line) <= 936)).toBe(true);
    expect(titleLines[1].endsWith('…')).toBe(true);
    // 恰好两行多出收尾标点时，带前字移动后可完整保留在宽度内。
    const fittingTitle = `${'测'.repeat(15)}？！`;
    const fittingLines = wrapTextByWidth(fittingTitle, 936, cjk62, 2);
    expect(fittingLines.join('')).toBe(fittingTitle);
    expect(fittingLines.every((line) => cjk62(line) <= 936)).toBe(true);

    const summary = `${'测'.repeat(20)}……”`;
    const summaryLines = wrapTextByWidth(summary, 848, cjk62, 5);
    expect(summaryLines.join('')).toBe(summary);
    expect(summaryLines.every((line) => cjk62(line) <= 848)).toBe(true);
    expect(summaryLines.every((line) => !/^[，。、；：？！）】」』》”’…—,.!?;:]+/.test(line))).toBe(true);
  });

  it('连续收尾标点拥挤时整体随前字换行，且不产生越界行', () => {
    const lines = wrapTextByWidth('测'.repeat(5) + '？！', 186, (text) => Array.from(text).length * 62, 5);
    expect(lines.join('')).toBe('测'.repeat(5) + '？！');
    expect(lines.every((line) => Array.from(line).length * 62 <= 186)).toBe(true);
    expect(lines[lines.length - 1]).toMatch(/测？！$/);
  });

  it('海报渲染入口对 null/空总结给出明确错误而不是访问异常', async () => {
    await expect(renderSummaryPoster(null as never)).rejects.toThrow('当前没有可生成海报的总结内容');
    await expect(renderSummaryPoster({ markdown: '' } as never)).rejects.toThrow(
      '当前没有可生成海报的总结内容'
    );
    await expect(renderSummaryPoster({ markdown: null } as never)).rejects.toThrow(
      '当前没有可生成海报的总结内容'
    );
  });

  it('formatPosterMathText 将 LaTeX 与半 LaTeX 积分/根号转为易读纯文本，绝不露出裸花括号或误伤价格', () => {
    expect(formatPosterMathText('周期函数结论：∫_a^{a+T} f(x)dx = ∫_0^T f(x)dx')).toBe(
      '周期函数结论：∫[a→a+T] f(x)dx = ∫[0→T] f(x)dx'
    );
    expect(
      formatPosterMathText('证明 $\\int_0^\\pi x f(\\sin x)\\,dx = \\frac{\\pi}{2}\\int_0^\\pi f(\\sin x)\\,dx$')
    ).toBe('证明 ∫[0→π] x f(sin x) dx = π/2 ∫[0→π] f(sin x) dx');
    expect(formatPosterMathText('计算 $\\int_0^{n\\pi} \\sqrt{1+\\sin 2x}\\,dx$')).toBe(
      '计算 ∫[0→nπ] √(1+sin 2x) dx'
    );
    expect(formatPosterMathText('特价 $100和$200 均可使用')).toBe('特价 $100和$200 均可使用');
    // 紧贴无空格上限不贪婪吞字；\( f(\sin x) \) 内含括号不截断；同句 Windows 路径不受反斜杠替换误伤
    expect(formatPosterMathText('∫_0^πf(x) 与 ∫_0^∞e^{-x}dx 和 ∫_-a^a f(x)dx')).toBe(
      '∫[0→π] f(x) 与 ∫[0→∞] e^(-x)dx 和 ∫[-a→a] f(x)dx'
    );
    expect(formatPosterMathText('恒等式 \\( f(\\sin x) = \\cos x \\) 成立')).toBe(
      '恒等式 f(sin x) = cos x 成立'
    );
    expect(formatPosterMathText('文件 C:\\Users\\demo 对应积分 ∫_0^π f(x)dx')).toBe(
      '文件 C:\\Users\\demo 对应积分 ∫[0→π] f(x)dx'
    );
  });

  it('课程总结直通与 Markdown 兜底导出海报均绝不抓「板书1」或「画面参考：」，并展示本课主题与真实结论', () => {
    const courseNote: CourseNote = {
      bvid: 'BV1CAxaeHEeH',
      cid: 1,
      title: '定积分的换元法（下）：对称区间奇偶性、周期函数积分与分段函数换元',
      sections: [
        {
          title: '1. 对称区间上奇偶函数的定积分结论',
          level: 1,
          time: { start: '00:00', end: '03:30', startSeconds: 0, endSeconds: 210 },
          blocks: [
            {
              type: 'video_frame',
              src: '',
              timestampMs: 185000,
              alt: '对称区间上奇函数积分为零、偶函数积分为二倍零到a的结论及几何解释',
              annotations: []
            },
            {
              type: 'paragraph',
              children: [
                { type: 'time', text: '00:00', seconds: 0 },
                { type: 'text', text: '奇偶函数定积分结论：', bold: true }
              ]
            },
            {
              type: 'board',
              id: '1',
              label: '板书1',
              lines: [
                [
                  { type: 'text', text: '若 ' },
                  { type: 'inline_math', latex: 'f(x)' },
                  { type: 'text', text: ' 在 ' },
                  { type: 'inline_math', latex: '[-a,a]' },
                  { type: 'text', text: ' 连续：奇函数积分为 0，偶函数为 ' },
                  { type: 'inline_math', latex: '2\\int_0^a f(x)\\,dx' }
                ]
              ]
            },
            {
              type: 'paragraph',
              children: [
                {
                  type: 'text',
                  text: '对称区间求定积分前先判奇偶性，奇函数部分直接归零，偶函数折半乘二大幅化简计算。'
                }
              ]
            }
          ]
        },
        {
          title: '2. 区间再现与三角换元结论',
          level: 1,
          time: { start: '14:20', end: '24:10', startSeconds: 860, endSeconds: 1450 },
          blocks: [
            {
              type: 'video_frame',
              src: '',
              timestampMs: 1120000,
              alt: '三角换元证明过程',
              annotations: []
            },
            {
              type: 'paragraph',
              children: [
                { type: 'text', text: '在 ' },
                { type: 'inline_math', latex: '[0,\\pi]' },
                { type: 'text', text: ' 上令 ' },
                { type: 'inline_math', latex: 't=\\pi-x' },
                { type: 'text', text: ' 可把被积函数中的因子 ' },
                { type: 'inline_math', latex: 'x' },
                { type: 'text', text: ' 消去，得到 ' },
                {
                  type: 'inline_math',
                  latex: '\\int_0^\\pi x f(\\sin x)\\,dx = \\frac{\\pi}{2}\\int_0^\\pi f(\\sin x)\\,dx'
                },
                { type: 'text', text: '。' }
              ]
            }
          ]
        },
        {
          title: '3. 周期函数定积分的两个结论',
          level: 1,
          time: { start: '29:00', end: '35:15', startSeconds: 1740, endSeconds: 2115 },
          blocks: [
            {
              type: 'video_frame',
              src: '',
              timestampMs: 2050000,
              alt: '周期函数定积分结论：∫_A^{A+T} f = ∫_0^T f 的求导证明及 n 个周期结论',
              annotations: []
            },
            {
              type: 'paragraph',
              children: [
                { type: 'time', text: '29:00', seconds: 1740 },
                { type: 'text', text: '任意一个周期上的定积分与起点无关：', bold: true }
              ]
            },
            {
              type: 'board',
              id: '2',
              label: '板书2',
              lines: [
                [{ type: 'display_math', latex: '\\int_a^{a+T} f(x)\\,dx = \\int_0^T f(x)\\,dx' }]
              ]
            }
          ]
        },
        {
          title: '评论区勘误 / 课代表补充',
          level: 1,
          blocks: [
            {
              type: 'paragraph',
              children: [{ type: 'text', text: '热评网友提醒黑板第 3 行漏了个负号。' }]
            }
          ]
        }
      ]
    };

    const md = courseNoteToMarkdown(courseNote);

    // 1) 结构化直通路径（实际点击「分享海报」所走路径）
    const structured = extractPosterContent({
      markdown: md,
      title: '《高等数学》全程教学视频 2.0版【宋浩老师】',
      courseNote
    });
    expect(structured.title).toContain('定积分的换元法（下）');
    expect(structured.summary).not.toBe('板书1');
    expect(structured.summary).toContain('对称区间上奇偶函数的定积分结论');
    expect(structured.highlights.length).toBeGreaterThanOrEqual(3);
    const allStructured = [structured.summary, ...structured.highlights].join('\n');
    expect(allStructured).not.toContain('画面参考');
    expect(allStructured).not.toMatch(/^板书\d+$/m);
    expect(allStructured).not.toContain('热评网友');
    expect(allStructured).not.toContain('_{');
    expect(allStructured).not.toContain('^{');
    expect(allStructured).toContain('∫[a→a+T]');

    // 2) 仅走通用 Markdown 兜底路径时也绝不再抓取「板书1」和「画面参考：」
    const fallback = extractPosterContent({
      markdown: md,
      title: '《高等数学》全程教学视频 2.0版【宋浩老师】'
    });
    expect(fallback.summary).not.toBe('板书1');
    const allFallback = [fallback.summary, ...fallback.highlights].join('\n');
    expect(allFallback).not.toContain('画面参考');
    expect(allFallback).not.toContain('热评网友');
  });
});
