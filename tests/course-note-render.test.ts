import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensureKatexStyleInShadow,
  normalizeLatexPrimes,
  normalizePseudoLatexToTex,
  renderCourseNoteHtml,
  renderCourseNoteOutlineListHtml,
  renderCourseNoteTitleHtml,
  splitKatexCss,
  stripLeadingSectionNumber
} from '../src/content/course-note';
import { planBoardCandidateTimestamps, scoreBoardFrameRgba } from '../src/content/course-frames';
import type { CourseNote } from '../src/shared/course-note-model';

/** 构造轻量级模拟 Document / ShadowRoot，在 node 环境中验证字体与样式的单次分离注入。 */
function createMockDom() {
  const headChildren: Array<{ id: string; textContent: string; tagName: string }> = [];
  const shadowChildren: Array<{ id: string; textContent: string; tagName: string }> = [];

  const doc = {
    head: {
      appendChild(el: { id: string; textContent: string; tagName: string }) {
        headChildren.push(el);
        return el;
      }
    },
    documentElement: null,
    createElement(tagName: string) {
      return { id: '', textContent: '', tagName: tagName.toUpperCase() };
    },
    getElementById(id: string) {
      return headChildren.find((el) => el.id === id) ?? null;
    }
  };

  const shadow = {
    ownerDocument: doc,
    appendChild(el: { id: string; textContent: string; tagName: string }) {
      shadowChildren.push(el);
      return el;
    },
    getElementById(id: string) {
      return shadowChildren.find((el) => el.id === id) ?? null;
    }
  };

  return {
    doc,
    shadow: shadow as unknown as ShadowRoot,
    headChildren,
    shadowChildren
  };
}

describe('课程总结 KaTeX 字体注入与公式排版', () => {
  it('splitKatexCss 完整剥离真实 katex.min.css 的全部 20 个 @font-face，且字体块不含普通选择器', () => {
    const rawCss = fs.readFileSync(
      path.resolve(process.cwd(), 'node_modules/katex/dist/katex.min.css'),
      'utf8'
    );
    const { fontFaceCss, rulesCss } = splitKatexCss(rawCss);
    const fontFaceBlocks = fontFaceCss.match(/@font-face\s*\{[^}]*\}/g) ?? [];

    expect(fontFaceBlocks.length).toBe(20);
    expect(fontFaceCss).toContain('font-family:KaTeX_Main');
    expect(fontFaceCss).toContain('font-family:KaTeX_Math');
    // 宿主文档 <head> 仅接收纯 @font-face 声明，绝不泄漏任何 .katex 选择器污染 B 站页面
    expect(fontFaceCss.replace(/@font-face\s*\{[^}]*\}/g, '').trim()).toBe('');
    expect(rulesCss).not.toContain('@font-face');
    expect(rulesCss).toContain('.katex{');
    expect(rulesCss).toContain('.katex .mathnormal{');
  });

  it('ensureKatexStyleInShadow 把 @font-face 单次注入宿主 document.head，排版规则单次注入 ShadowRoot', () => {
    const rawCss = fs.readFileSync(
      path.resolve(process.cwd(), 'node_modules/katex/dist/katex.min.css'),
      'utf8'
    );
    const { shadow, headChildren, shadowChildren } = createMockDom();

    ensureKatexStyleInShadow(shadow, rawCss);
    ensureKatexStyleInShadow(shadow, rawCss);

    expect(headChildren).toHaveLength(1);
    expect(headChildren[0].id).toBe('bili-ai-katex-fonts');
    expect(headChildren[0].textContent).toContain('@font-face');
    expect(headChildren[0].textContent).toContain('KaTeX_Math');
    expect(headChildren[0].textContent).not.toContain('.katex{');

    expect(shadowChildren).toHaveLength(1);
    expect(shadowChildren[0].id).toBe('bili-ai-katex-style');
    expect(shadowChildren[0].textContent).toContain('.katex');
    expect(shadowChildren[0].textContent).not.toContain('@font-face');
  });

  it('normalizeLatexPrimes 规整 Unicode 撇号与中文单引号导数，且不破坏 \\text{} 与 ^ 上标语法', () => {
    expect(normalizeLatexPrimes("f'(x_0)")).toBe("f'(x_0)");
    expect(normalizeLatexPrimes('f′(x_0)')).toBe("f'(x_0)");
    expect(normalizeLatexPrimes('f″(x_0)')).toBe("f''(x_0)");
    expect(normalizeLatexPrimes('f‴(x)')).toBe("f'''(x)");
    expect(normalizeLatexPrimes('f’(x_0) + g‘(x_0) + h＇(x_0)')).toBe("f'(x_0) + g'(x_0) + h'(x_0)");
    expect(normalizeLatexPrimes('(f+g)′(x)')).toBe("(f+g)'(x)");
    // 保护显式上标与文本宏内部
    expect(normalizeLatexPrimes('f^{\\prime}(x_0)')).toBe('f^{\\prime}(x_0)');
    expect(normalizeLatexPrimes('f^{′}(x_0)')).toBe('f^{′}(x_0)');
    expect(normalizeLatexPrimes("\\text{f’s derivative} = f’(x_0)")).toBe("\\text{f’s derivative} = f'(x_0)");
  });

  it("renderCourseNoteHtml 将 f'(x_0) 与 f′(x_0) 均渲染为标准 KaTeX 上标导数", () => {
    const note: CourseNote = {
      title: '微分近似计算',
      bvid: 'BV1test',
      cid: 1,
      sections: [
        {
          title: '01｜微分近似公式',
          level: 1,
          blocks: [
            {
              type: 'board',
              id: 'board-1',
              label: '板书 1',
              lines: [
                [{ type: 'display_math', latex: "\\Delta y \\approx dy = f'(x_0)\\Delta x" }],
                [{ type: 'display_math', latex: 'f(x_0 + \\Delta x) \\approx f(x_0) + f′(x_0)\\Delta x' }]
              ]
            }
          ]
        }
      ]
    };
    const html = renderCourseNoteHtml(note);
    // 两个公式的导数都应渲染为 KaTeX msupsub 上标 prime（′），而不是普通基线字符
    const msupsubPrimeMatches = html.match(/class="msupsub"[\s\S]{0,360}?′/g) ?? [];
    expect(msupsubPrimeMatches.length).toBe(2);
    expect(html).toContain('class="mord mathnormal"');
    // 官方风格圆形序号徽章应从 board-1 提取纯数字 1
    expect(html).toContain('<span class="cn-board-badge">1</span>');
  });

  it('官方课程总结版式：锚点段带小旗时间徽章，紧跟锚点段的已加载截图不重复渲染冗余 caption', () => {
    const note: CourseNote = {
      title: '映射的概念',
      bvid: 'BV1test',
      cid: 1,
      sections: [
        {
          title: '映射的概念',
          time: { start: '00:00', end: '08:16', startSeconds: 0, endSeconds: 496 },
          level: 1,
          blocks: [
            {
              type: 'video_frame',
              src: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
              frameQuality: 'hd',
              timestampMs: 327000,
              alt: '映射定义板书',
              annotations: [{ id: 'board-1', x: 5, y: 20, w: 90, h: 55 }]
            },
            {
              type: 'paragraph',
              children: [
                { type: 'time', text: '02:38', seconds: 158 },
                { type: 'text', text: '映射的定义：', bold: true }
              ]
            },
            {
              type: 'board',
              id: 'board-1',
              label: '板书1',
              lines: [[{ type: 'display_math', latex: 'f:X\\to Y' }]]
            }
          ]
        }
      ]
    };
    const html = renderCourseNoteHtml(note);
    expect(html).toContain('00:00 ~ 08:16');
    expect(html).toContain('class="cn-p is-anchor-line"');
    expect(html).toContain('class="cn-flag-icon"');
    expect(html).toContain('<span class="cn-annotation-badge">1</span>');
    expect(html).not.toContain('class="cn-frame-cap"');
    expect(html).not.toContain('预览 · 点此高清');
  });

  it('手动截图即使紧邻下一段锚点，仍保留可跳转的 ⚑ MM:SS 说明条与备注', () => {
    const note: CourseNote = {
      title: '实操演示',
      bvid: 'BV1test',
      cid: 1,
      sections: [
        {
          title: '材料准备',
          level: 1,
          blocks: [
            {
              type: 'video_frame',
              src: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
              frameQuality: 'hd',
              timestampMs: 154000,
              alt: '手动截图：在学证明页',
              annotations: []
            },
            {
              type: 'paragraph',
              children: [
                { type: 'time', text: '03:10', seconds: 190 },
                { type: 'text', text: '下一步：', bold: true }
              ]
            }
          ]
        }
      ]
    };
    const html = renderCourseNoteHtml(note);
    expect(html).toContain('class="cn-frame-cap"');
    expect(html).toContain('02:34');
    expect(html).toContain('手动截图：在学证明页');
  });

  it('planBoardCandidateTimestamps 纠偏过早开讲时间戳并输出去重候选列表', () => {
    // 00:00~05:20（320s）章节里 AI 给了 01:00（60s，前 18%）：应自动补充中后段完整板书候选
    const earlyCands = planBoardCandidateTimestamps(60, 0, 320, 1800);
    expect(earlyCands).toHaveLength(3);
    expect(earlyCands[0]).toBe(60);
    expect(earlyCands[1]).toBeGreaterThanOrEqual(200);
    expect(earlyCands[2]).toBeGreaterThanOrEqual(260);

    // 已经位于中后段（240s）时围绕目标局部微调
    const midCands = planBoardCandidateTimestamps(240, 0, 320, 1800);
    expect(midCands).toHaveLength(3);
    expect(midCands[0]).toBeLessThan(240);
    expect(midCands[1]).toBe(240);
    expect(midCands[2]).toBeGreaterThan(240);
  });

  it('scoreBoardFrameRgba 准确区分满屏清晰板书 > 空黑板 > 纯色淡出/大面积肤色遮挡', () => {
    const w = 160;
    const h = 90;
    const makeSolid = (r: number, g: number, b: number) => {
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        buf[i * 4] = r;
        buf[i * 4 + 1] = g;
        buf[i * 4 + 2] = b;
        buf[i * 4 + 3] = 255;
      }
      return buf;
    };

    const blankBoard = makeSolid(42, 46, 48);
    const fullBoard = makeSolid(42, 46, 48);
    // 在 8 列黑板区域绘制高对比白色粉笔笔画
    for (let y = 16; y < 70; y += 6) {
      for (let x = 10; x < 150; x += 4) {
        const idx = (y * w + x) * 4;
        fullBoard[idx] = 235;
        fullBoard[idx + 1] = 240;
        fullBoard[idx + 2] = 235;
      }
    }
    const occludedSkin = makeSolid(190, 130, 95);

    const sFull = scoreBoardFrameRgba(fullBoard, w, h);
    const sBlank = scoreBoardFrameRgba(blankBoard, w, h);
    const sSkin = scoreBoardFrameRgba(occludedSkin, w, h);

    expect(sFull.score).toBeGreaterThan(sBlank.score);
    expect(sFull.activeCols).toBeGreaterThanOrEqual(6);
    expect(sBlank.score).toBeGreaterThan(sSkin.score);
  });

  it('stripLeadingSectionNumber 去掉重复前置序号且不误伤版本号与分节符', () => {
    expect(stripLeadingSectionNumber('4. 三角换元证明：sin 与 cos 的积分相等')).toBe(
      '三角换元证明：sin 与 cos 的积分相等'
    );
    expect(stripLeadingSectionNumber('7. 周期函数定积分的两个结论')).toBe('周期函数定积分的两个结论');
    expect(stripLeadingSectionNumber('5、证明结论')).toBe('证明结论');
    expect(stripLeadingSectionNumber('2.0版高等数学课程')).toBe('2.0版高等数学课程');
    expect(stripLeadingSectionNumber('01｜边际成本与导数定义')).toBe('01｜边际成本与导数定义');
  });

  it('大纲与章节标题渲染：去重序号、无原生 ol 重复编号，且把裸数学积分/根号与 $...$ 转为 KaTeX', () => {
    expect(normalizePseudoLatexToTex('∫_0^{nπ} √(1+sin2x) dx')).toContain('\\int');
    expect(normalizePseudoLatexToTex('∫_0^{nπ} √(1+sin2x) dx')).toContain('\\sqrt{1+\\sin 2x}');
    expect(normalizePseudoLatexToTex('∫_0^π x sin x/(1+cos²x) dx')).toContain('\\cos ^{2}x');

    // 普通中英文标题、版本号、蛇形标识符与价格绝不误伤
    expect(renderCourseNoteTitleHtml('三角换元证明：sin 与 cos 的积分相等')).toBe(
      '三角换元证明：sin 与 cos 的积分相等'
    );
    expect(renderCourseNoteTitleHtml('04｜Python + Node 双语言流式摄取')).toBe(
      '04｜Python + Node 双语言流式摄取'
    );
    expect(renderCourseNoteTitleHtml('配置项 my_var_name 价格 $100和$200')).toBe(
      '配置项 my_var_name 价格 $100和$200'
    );
    // 单字母前缀编程标识符与 Windows 路径绝不误伤，同时 \(...\) 内含括号能完整匹配
    expect(renderCourseNoteTitleHtml('调用 a_get() 与 t_start 和 C:\\Users\\test')).toBe(
      '调用 a_get() 与 t_start 和 C:\\Users\\test'
    );
    const parenLatexHtml = renderCourseNoteTitleHtml('公式 \\( f(\\sin x) = \\cos x \\) 推导');
    expect(parenLatexHtml).toContain('class="katex"');
    expect(parenLatexHtml).not.toContain('\\(');
    expect(parenLatexHtml).not.toContain('\\)');
    // 复习卡中的双 $$...$$ 块级公式也应完整脱壳渲染为 KaTeX，不残留外层 $
    const doubleDollarHtml = renderCourseNoteTitleHtml('板书1：$$\\int_{-a}^{a} f(x)\\,dx = 2\\int_0^a f(x)\\,dx$$');
    expect(doubleDollarHtml).toContain('class="katex"');
    expect(doubleDollarHtml).not.toContain('$');

    // 真实高数大纲中模型裸输出的积分与根号表达式直接渲染为 KaTeX，不留裸 `_0^{nπ}` / `√(`
    const note: CourseNote = {
      title: '定积分的换元法（下）',
      bvid: 'BV1CAxaeHEeH',
      cid: 1,
      sections: [
        {
          title: '4. 三角换元证明：sin 与 cos 的积分相等',
          time: { start: '12:00', end: '18:30', startSeconds: 720, endSeconds: 1110 },
          level: 1,
          blocks: []
        },
        {
          title: '5. 证明 ∫_0^π x f(sin x)dx = (π/2)∫_0^π f(sin x)dx',
          level: 2,
          blocks: []
        },
        {
          title: '6. 应用：计算 ∫_0^π x sin x/(1+cos²x) dx',
          level: 2,
          blocks: []
        },
        {
          title: '7. 周期函数定积分的两个结论',
          level: 1,
          blocks: []
        },
        {
          title: '8. 周期函数结论的应用：∫_0^{nπ} √(1+sin2x) dx',
          level: 2,
          blocks: []
        },
        {
          title: '9. 显式 LaTeX：$\\int_0^\\pi f(\\sin x)\\,dx$',
          level: 2,
          blocks: []
        }
      ]
    };
    const bodyHtml = renderCourseNoteHtml(note);
    // 正文工具栏已移除旧大纲，改由抽屉左上角外沿常驻「大纲」侧耳浮层渲染
    expect(bodyHtml).not.toContain('class="cn-outline"');
    expect(bodyHtml).not.toContain('∫_0^{nπ}');
    expect(bodyHtml).not.toContain('∫_0^π');
    expect(bodyHtml).not.toContain('√(1+sin2x)');

    const html = renderCourseNoteOutlineListHtml(note);
    // 绝不出现「1. 4.」或「4. 7.」重复序号
    expect(html).not.toContain('1.</span><span class="cn-outline-text">4.');
    expect(html).not.toContain('4.</span><span class="cn-outline-text">7.');
    // 绝不把裸 LaTeX 花括号或下划线直接吐在标题里
    expect(html).not.toContain('∫_0^{nπ}');
    expect(html).not.toContain('∫_0^π');
    expect(html).not.toContain('√(1+sin2x)');
    // 所有数学标题都由 KaTeX 渲染出 .katex DOM，且包含时间锚点与正确序号槽位
    expect((html.match(/class="cn-outline-text"[\s\S]*?class="katex"/g) ?? []).length).toBeGreaterThanOrEqual(1);
    expect(html).toContain('<span class="cn-outline-time">12:00</span>');
    expect(html).toContain('<span class="cn-outline-no">1.</span>');
  });

  it('历史缓存中「评论区勘误 / 课代表补充」若误带 00:00 时间范围，大纲与章节卡片均隐藏该误导时间戳', () => {
    const note: CourseNote = {
      title: '测试视频',
      bvid: 'BV1test',
      cid: 2,
      sections: [
        {
          title: 'Orca 是什么',
          level: 1,
          time: { start: '00:00', end: '02:41', startSeconds: 0, endSeconds: 161 },
          blocks: []
        },
        {
          title: '评论区勘误 / 课代表补充',
          level: 1,
          time: { start: '00:00', end: '11:40', startSeconds: 0, endSeconds: 700 },
          blocks: []
        }
      ]
    };

    const bodyHtml = renderCourseNoteHtml(note);
    expect(bodyHtml).toContain('data-cn-section="0" data-cn-level="1" data-cn-start="0" data-cn-end="161"');
    expect(bodyHtml).toContain('data-cn-section="1" data-cn-level="1" data-cn-start="" data-cn-end=""');
    expect(bodyHtml).toContain('00:00 ~ 02:41');
    expect(bodyHtml).not.toContain('00:00 ~ 11:40');

    const outlineHtml = renderCourseNoteOutlineListHtml(note);
    expect(outlineHtml).toContain('<span class="cn-outline-text">Orca 是什么</span><span class="cn-outline-time">00:00</span>');
    expect(outlineHtml).toContain('<span class="cn-outline-text">评论区勘误 / 课代表补充</span></button>');
  });
});
