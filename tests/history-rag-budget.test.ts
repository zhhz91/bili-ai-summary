import { describe, expect, it } from 'vitest';
import { retrieveRelevantHistoryAndBookmarks } from '../src/shared/history-rag';
import type { SavedHighlightItem, SummaryHistoryEntry } from '../src/shared/types';

function h(id: string, title: string, markdown: string, duration = 300): SummaryHistoryEntry {
  return {
    key: `${id}::standard`,
    videoKey: id,
    bvid: id,
    page: 1,
    title,
    partTitle: '',
    ownerName: `UP-${id}`,
    duration,
    url: `https://www.bilibili.com/video/${id}/`,
    mode: 'standard',
    modelLabel: '模型',
    source: 'subtitle',
    markdown,
    durationMs: 1000,
    updatedAt: 1000
  };
}

function b(id: string, title: string, text: string, note = ''): SavedHighlightItem {
  return {
    id,
    videoKey: `BV${id}#p1`,
    bvid: `BV${id}`,
    page: 1,
    title,
    ownerName: `UP-${id}`,
    url: `https://www.bilibili.com/video/BV${id}/`,
    seconds: 12,
    timeLabel: '00:12',
    text,
    note,
    createdAt: 1000
  };
}

describe('history-rag 统一字符硬预算', () => {
  const history = [
    h('BVq1', '量子计算详解', `量子计算 量子计算 量子计算 ${'甲'.repeat(2600)}`),
    h('BVq2', '量子计算入门', '量子计算 的简要笔记。'),
    h('BVq3', '无关主题', `无关内容 ${'乙'.repeat(1200)}`)
  ];
  const bookmarks = [
    b('a1', '量子计算收藏重点', `量子计算正文 ${'丙'.repeat(1800)}`, '这是必须优先保留的个人批注'),
    b('a2', '量子计算补充收藏', '较短的收藏要点'),
    b('a3', '无关收藏', `无关收藏 ${'丁'.repeat(900)}`)
  ];

  it('任意预算下 contextPrompt 长度严格不超过 maxChars，首块/超长首条不得越界', () => {
    for (const budget of [0, 1, 10, 40, 80, 120, 200, 333, 500, 1000, 2500, 5000, 100000]) {
      const r = retrieveRelevantHistoryAndBookmarks('量子计算', history, bookmarks, { maxChars: budget });
      expect(r.contextPrompt.length, `budget=${budget}`).toBeLessThanOrEqual(budget);
      for (const item of [...r.matchedHistory, ...r.matchedBookmarks]) {
        expect(item).toBeDefined();
      }
      // matched 数组必须只包含实际写进提示词的条目。
      for (const item of r.matchedBookmarks) {
        expect(r.contextPrompt).toContain(item.title);
        expect(r.contextPrompt).toContain(item.note);
      }
      for (const item of r.matchedHistory) {
        expect(r.contextPrompt).toContain(item.title);
      }
      expect(r.contextPrompt.length > 0).toBe(r.matchedHistory.length + r.matchedBookmarks.length > 0);
    }
  });

  it('预算连最小第一条头部都放不下时返回空且不截坏头部', () => {
    const r = retrieveRelevantHistoryAndBookmarks('量子计算', history, bookmarks, { maxChars: 30 });
    expect(r.contextPrompt.length).toBeLessThanOrEqual(30);
    expect(r.matchedHistory).toEqual([]);
    expect(r.matchedBookmarks).toEqual([]);
    expect(r.contextPrompt).toBe('');
  });

  it('非法/负数/零预算安全返回空；小数向下取整为硬上限', () => {
    for (const maxChars of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const r = retrieveRelevantHistoryAndBookmarks('量子计算', history, bookmarks, { maxChars });
      expect(r.contextPrompt).toBe('');
      expect(r.matchedHistory).toEqual([]);
      expect(r.matchedBookmarks).toEqual([]);
    }
    const r = retrieveRelevantHistoryAndBookmarks('量子计算', history, bookmarks, { maxChars: 321.99 });
    expect(r.contextPrompt.length).toBeLessThanOrEqual(321);
  });

  it('按相关度优先：预算只够高相关条目时截断正文并保留其批注，不装低相关条目冒充 matched', () => {
    const top = bookmarks[0];
    const fullLen = retrieveRelevantHistoryAndBookmarks('量子计算收藏重点', [], [top], { maxChars: 100000 }).contextPrompt.length;
    const budget = fullLen - 300;
    const r = retrieveRelevantHistoryAndBookmarks('量子计算收藏重点', [], [top], { maxChars: budget });
    expect(r.contextPrompt.length).toBeLessThanOrEqual(budget);
    expect(r.matchedBookmarks).toEqual([top]);
    expect(r.contextPrompt).toContain(top.title);
    expect(r.contextPrompt).toContain(top.note);
    expect(r.contextPrompt).toContain('…');
    expect(r.contextPrompt).not.toContain(top.text);
  });

  it('多个收藏都相关时，高相关长条目截断占用预算后，低相关项不进入 matchedBookmarks', () => {
    const top = b('top', '量子计算专题', `量子计算 量子计算 量子计算 ${'核'.repeat(2000)}`, '重点批注');
    const low = b('low', '量子计算顺带提过', '短内容');
    const fullLen = retrieveRelevantHistoryAndBookmarks('量子计算专题', [], [top, low], { maxChars: 100000 }).contextPrompt.length;
    const budget = Math.min(fullLen - 10, 700);
    const r = retrieveRelevantHistoryAndBookmarks('量子计算专题', [], [top, low], { maxChars: budget });
    expect(r.contextPrompt.length).toBeLessThanOrEqual(budget);
    expect(r.matchedBookmarks.map((x) => x.id)).toEqual(['top']);
    expect(r.contextPrompt).toContain(top.note);
    expect(r.contextPrompt).not.toContain(low.title);
  });

  it('历史只在真实纳入后进入 matchedHistory；长历史截断后低相关篇目不虚报', () => {
    const top = h('BVtop', '量子计算 专题详解', `量子计算 量子计算 量子计算 ${'史'.repeat(2600)}`);
    const low = h('BVlow', '量子计算 小记', '量子计算小记');
    const fullLen = retrieveRelevantHistoryAndBookmarks('量子计算 专题详解', [top, low], [], { maxChars: 100000 }).contextPrompt.length;
    const budget = Math.min(fullLen - 10, 800);
    const r = retrieveRelevantHistoryAndBookmarks('量子计算 专题详解', [top, low], [], { maxChars: budget });
    expect(r.contextPrompt.length).toBeLessThanOrEqual(budget);
    expect(r.matchedHistory.map((x) => x.bvid)).toEqual(['BVtop']);
    expect(r.contextPrompt).toContain(top.title);
    expect(r.contextPrompt).not.toContain(low.title);
    expect(r.contextPrompt).toContain('…');
  });

  it('预算充足时完整保留历史与收藏且无省略号；配额上限单独生效', () => {
    const r = retrieveRelevantHistoryAndBookmarks('量子计算', history, bookmarks, {
      maxChars: 100000,
      maxHistory: 2,
      maxBookmarks: 2
    });
    expect(r.matchedHistory.length).toBeLessThanOrEqual(2);
    expect(r.matchedBookmarks).toEqual([bookmarks[0], bookmarks[1]]);
    expect(r.contextPrompt).toContain(bookmarks[0].text);
    expect(r.contextPrompt).not.toContain(bookmarks[2].title);
    expect(r.contextPrompt).not.toContain('…');
  });

  it('只有历史没有收藏、或只有收藏没有历史时同样受同一硬预算约束', () => {
    const onlyHistory = retrieveRelevantHistoryAndBookmarks('量子计算', history, [], { maxChars: 600 });
    expect(onlyHistory.contextPrompt.length).toBeLessThanOrEqual(600);
    expect(onlyHistory.matchedBookmarks).toEqual([]);
    const onlyBookmarks = retrieveRelevantHistoryAndBookmarks('量子计算', [], bookmarks, { maxChars: 600 });
    expect(onlyBookmarks.contextPrompt.length).toBeLessThanOrEqual(600);
    expect(onlyBookmarks.matchedHistory).toEqual([]);
    for (const item of onlyHistory.matchedHistory) expect(onlyHistory.contextPrompt).toContain(item.title);
    for (const item of onlyBookmarks.matchedBookmarks) expect(onlyBookmarks.contextPrompt).toContain(item.title);
  });
});
