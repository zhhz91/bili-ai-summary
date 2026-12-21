import { describe, expect, it } from 'vitest';
import {
  abbreviateTocChip,
  buildNormalizedTocItems,
  findActiveTocId,
  normalizeHeadingLabel
} from '../src/shared/toc';

describe('总结章节目录提取与 Scroll Spy (toc)', () => {
  it('能清洗标题空白、前导 # 与末尾冒号', () => {
    expect(normalizeHeadingLabel('  ##  核心摘要： ')).toBe('核心摘要');
    expect(normalizeHeadingLabel('01:20   架构  设计\u200B:')).toBe('01:20 架构 设计');
  });

  it('能为横向快捷胶囊生成合理的省略短标题', () => {
    expect(abbreviateTocChip('核心摘要')).toBe('核心摘要');
    expect(abbreviateTocChip('评论区课代表 & 勘误辟谣汇总', 10)).toBe('评论区课代表 &…');
  });

  it('能按最小标题级别归一化缩进层级，并保持附加区块为顶层', () => {
    const items = buildNormalizedTocItems([
      { id: 'toc-0', text: '弹幕高能', level: 2, kind: 'danmaku' },
      { id: 'toc-1', text: '核心摘要', level: 2, kind: 'heading' },
      { id: 'toc-2', text: '主要内容', level: 2, kind: 'heading' },
      { id: 'toc-3', text: '01:20 环境准备', level: 3, kind: 'heading' },
      { id: 'toc-4', text: '安装注意事项', level: 4, kind: 'heading' },
      { id: 'toc-5', text: '   ', level: 2, kind: 'heading' },
      { id: 'toc-6', text: '延伸追问', level: 2, kind: 'chat' }
    ]);

    expect(items.map((i) => ({ id: i.id, depth: i.depth, text: i.text }))).toEqual([
      { id: 'toc-0', depth: 0, text: '弹幕高能' },
      { id: 'toc-1', depth: 0, text: '核心摘要' },
      { id: 'toc-2', depth: 0, text: '主要内容' },
      { id: 'toc-3', depth: 1, text: '01:20 环境准备' },
      { id: 'toc-4', depth: 2, text: '安装注意事项' },
      { id: 'toc-6', depth: 0, text: '延伸追问' }
    ]);
  });

  it('Scroll Spy 能根据相对顶部距离准确选中当前阅读章节', () => {
    const positions = [
      { id: 'toc-0', relativeTop: -420 },
      { id: 'toc-1', relativeTop: -110 },
      { id: 'toc-2', relativeTop: 32 },
      { id: 'toc-3', relativeTop: 380 }
    ];
    expect(findActiveTocId(positions, 56)).toBe('toc-2');
    expect(findActiveTocId(positions, 56, true)).toBe('toc-3');
    expect(
      findActiveTocId(
        [
          { id: 'toc-0', relativeTop: 120 },
          { id: 'toc-1', relativeTop: 400 }
        ],
        56
      )
    ).toBe('toc-0');
    expect(findActiveTocId([])).toBeNull();
  });
});
