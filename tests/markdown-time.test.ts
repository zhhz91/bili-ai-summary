import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/shared/markdown';
import { formatSeconds, parseTimestampToSeconds } from '../src/shared/time';

describe('时间戳工具与安全 Markdown 渲染', () => {
  it('正确格式化与解析 MM:SS 及 H:MM:SS（含中文冒号）', () => {
    expect(formatSeconds(0)).toBe('00:00');
    expect(formatSeconds(135)).toBe('02:15');
    expect(formatSeconds(3725)).toBe('1:02:05');

    expect(parseTimestampToSeconds('02:15')).toBe(135);
    expect(parseTimestampToSeconds('02：15')).toBe(135);
    expect(parseTimestampToSeconds('1:02:05')).toBe(3725);
    expect(parseTimestampToSeconds('12:99')).toBeNull();
  });

  it('将各类时间戳格式（含超出标称时长、反引号、多时间点、裸时间戳）全部转为可点击按钮', () => {
    const html = renderMarkdown(
      [
        '## 核心要点',
        '- [00:09] 开场',
        '- [01:29] 超出 78 秒标称时长也应渲染为按钮',
        '- `[02:20]` 反引号包裹的时间戳',
        '- 多个时间点 [01:02, 03:39]',
        '- 区间 [04:10-04:56] 以及裸时间戳 05:12 和 **06:00**',
        '- 结尾总结 【1:05:10】'
      ].join('\n'),
      78
    );

    expect(html).toContain('<h2>核心要点</h2>');
    expect(html).toContain('data-seconds="9" title="点击跳转至 00:09">00:09</button>');
    expect(html).toContain('data-seconds="89" title="点击跳转至 01:29">01:29</button>');
    expect(html).toContain('data-seconds="140" title="点击跳转至 02:20">02:20</button>');
    expect(html).toContain('data-seconds="62" title="点击跳转至 01:02">01:02</button>');
    expect(html).toContain('data-seconds="219" title="点击跳转至 03:39">03:39</button>');
    expect(html).toContain('data-seconds="250" title="点击跳转至 04:10">04:10 - 04:56</button>');
    expect(html).toContain('data-seconds="312" title="点击跳转至 05:12">05:12</button>');
    expect(html).toContain('<strong><button type="button" class="bili-ai-ts" data-seconds="360"');
    expect(html).toContain('data-seconds="3910" title="点击跳转至 1:05:10">1:05:10</button>');
  });

  it('不会误替换代码块、链接 URL、比例和日期后的时钟时间', () => {
    const html = renderMarkdown(
      '发布于 2026-12-12 07:07:41，画幅 16:9，参考 [文档](https://example.com:8080/a) 与 `const t = "01:29"`'
    );
    expect(html).not.toContain('data-seconds="25661"');
    expect(html).toContain('16:9');
    expect(html).toContain('href="https://example.com:8080/a"');
    expect(html).toContain('<code>const t = &quot;01:29&quot;</code>');
  });

  it('自动将连续相同时间戳的列表项合并为单个时间戳分组', () => {
    const html = renderMarkdown(
      [
        '- **客户端速率优化** [00:00]：局限性说明',
        '- **网页端直链流程** [00:00]：分享获取链接',
        '- **解析台操作** [00:25]：填入动态校验码',
        '- **多线程下载器** [00:25]：修改默认保存路径',
        '- **避坑提醒** [00:51]：落盘时不要删任务'
      ].join('\n')
    );

    // 00:00 和 00:25 各自只应保留一个按钮，并包裹成 ts-group-item
    expect(html.match(/data-seconds="0"/g)?.length).toBe(1);
    expect(html.match(/data-seconds="25"/g)?.length).toBe(1);
    expect(html.match(/data-seconds="51"/g)?.length).toBe(1);
    expect(html).toContain('class="ts-group-item"');
    expect(html).toContain('<strong>客户端速率优化</strong>：局限性说明');
    expect(html).toContain('<strong>多线程下载器</strong>：修改默认保存路径');
  });

  it('支持渲染 Markdown 表格、五六级标题并保护下划线标识符不被误判为粗体', () => {
    const md = [
      '##### 细粒度对比',
      '查看 window.__INITIAL_STATE__ 字段：',
      '',
      '| 模式 | 时间精度 | 说明 |',
      '| --- | --- | --- |',
      '| 标准总结 | 分段 | 见 [00:15] |',
      '| 深度笔记 | 逐秒 | 见 [01:02] |'
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<h4>细粒度对比</h4>');
    expect(html).toContain('window.__INITIAL_STATE__');
    expect(html).not.toContain('<strong>INITIAL</strong>');
    expect(html).toContain('<div class="md-table-wrap"><table>');
    expect(html).toContain('<th>模式</th>');
    expect(html).toContain('data-seconds="15"');
    expect(html).toContain('data-seconds="62"');
  });

  it('同时间戳合并时自动清理残留的空加粗标签', () => {
    const html = renderMarkdown(
      [
        '- **[00:25]** 第一步操作',
        '- **[00:25]** 第二步操作'
      ].join('\n')
    );
    expect(html).not.toContain('<strong></strong>');
    expect(html).toContain('第一步操作');
    expect(html).toContain('第二步操作');
  });

  it('对潜在 XSS 脚本标签与危险链接进行严格转义', () => {
    const html = renderMarkdown(
      '<script>alert(1)</script> [点我](javascript:alert(2)) `<span>code</span>`'
    );
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('<code>&lt;span&gt;code&lt;/span&gt;</code>');
  });

  it('链接属性会规范化并转义引号与查询参数，不产生属性注入或双重转义', () => {
    const html = renderMarkdown(
      '[正常](https://good.example/a?x=1&y=2&copy=3) ' +
        '[引号](https://good.example/a?x=1"onmouseover="alert(1)) ' +
        '[脚本](javascript:alert(1)) [坏地址](https://[invalid)'
    );
    expect(html).toContain(
      'href="https://good.example/a?x=1&amp;y=2&amp;copy=3" target="_blank" rel="noopener noreferrer">正常</a>'
    );
    expect(html).not.toContain('&amp;amp;');
    expect(html).not.toContain('href="javascript:');
    // 引号只能是属性分隔符或转义后的实体，不能形成 onmouseover 属性
    expect(html).not.toMatch(/\sonmouseover\s*=\s*["']/i);
    expect(html).not.toContain('<a href="https://[invalid"');
  });

  it('统一保护 ~~~、四反引号、0-3 空格围栏和缩进代码块，不解析其中的标题或时间按钮', () => {
    const html = renderMarkdown(
      [
        '~~~python',
        '# 12:30 定时任务',
        '## 注释不是标题',
        '- [00:10] 日志',
        '~~~',
        '````markdown',
        '```js',
        'const x = "01:29";',
        '```',
        '````',
        '   ~~~~text',
        '## 三空格缩进围栏里的标题',
        '   ~~~~',
        '',
        '    ## 四空格缩进代码标题',
        '    - [00:20] 缩进日志',
        '',
        '正常正文 [01:30]'
      ].join('\n')
    );

    expect(html).toContain(
      '<pre data-lang="python"><code># 12:30 定时任务\n## 注释不是标题\n- [00:10] 日志</code></pre>'
    );
    expect(html).toContain('<pre data-lang="markdown"><code>```js\nconst x = &quot;01:29&quot;;\n```</code></pre>');
    expect(html).toContain('<pre data-lang="text"><code>## 三空格缩进围栏里的标题</code></pre>');
    expect(html).toContain('<pre><code>## 四空格缩进代码标题\n- [00:20] 缩进日志</code></pre>');
    expect(html).not.toContain('<h1>');
    expect(html).not.toContain('注释不是标题</h2>');
    expect(html.match(/data-seconds=/g)?.length).toBe(1);
    expect(html).toContain('data-seconds="90"');
  });

  it('表格中反斜杠转义的管道符留在单元格内，不丢列不错列', () => {
    const html = renderMarkdown(
      ['| 项 | 值 |', '| --- | --- |', '| 1\\|2 | **x** |'].join('\n')
    );
    expect(html).toContain('<th>项</th><th>值</th>');
    expect(html).toContain('<td>1|2</td><td><strong>x</strong></td>');
  });

  it('链接 URL 中成对的圆括号保持完整，多重嵌套也可解析', () => {
    const html = renderMarkdown(
      '[维基](https://en.wikipedia.org/wiki/Python_(programming_language)) ' +
        '[嵌套](https://example.com/a_(b_(c))?d=1)'
    );
    expect(html).toContain(
      'href="https://en.wikipedia.org/wiki/Python_(programming_language)" target="_blank" rel="noopener noreferrer">维基</a>'
    );
    expect(html).toContain(
      'href="https://example.com/a_(b_(c))?d=1" target="_blank" rel="noopener noreferrer">嵌套</a>'
    );
    expect(html).not.toContain('</a>)');
  });
});
