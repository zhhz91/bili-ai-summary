import { describe, expect, it } from 'vitest';
import { formatSubtitlesForPrompt } from '../src/background/bilibili';
import type { SubtitleSegment } from '../src/shared/types';

describe('字幕时间轴分段（标准模式）与逐秒精度（深度笔记模式）', () => {
  it('标准模式（segment）按视频时长动态分段合并以节省 Token', () => {
    const subs: SubtitleSegment[] = [
      { from: 1.2, to: 3.1, content: '大家好欢迎来到本期视频' },
      { from: 3.5, to: 6.0, content: '今天我们聊聊浏览器扩展开发' },
      { from: 8.2, to: 11.0, content: '第一步是配置 Manifest V3' },
      { from: 31.0, to: 34.0, content: '最后来看实机演示效果' }
    ];

    const res = formatSubtitlesForPrompt(subs, 32000, 'segment');
    expect(res.truncated).toBe(false);
    // 1.2s 与 3.5s 在 6 秒短视频窗口内合并到 [00:01]
    expect(res.text).toContain('[00:01] 大家好欢迎来到本期视频 今天我们聊聊浏览器扩展开发');
    expect(res.text).toContain('[00:08] 第一步是配置 Manifest V3');
    expect(res.text).toContain('[00:31] 最后来看实机演示效果');
  });

  it('深度笔记模式（second）逐条保留精确到秒的 [MM:SS] 时间戳，仅合并同一秒内碎片', () => {
    const subs: SubtitleSegment[] = [
      { from: 1.1, to: 1.7, content: '大家好' },
      { from: 1.8, to: 3.1, content: '欢迎来到本期视频' },
      { from: 3.5, to: 6.0, content: '今天我们聊聊浏览器扩展开发' },
      { from: 8.2, to: 11.0, content: '第一步是配置 Manifest V3' }
    ];

    const res = formatSubtitlesForPrompt(subs, 32000, 'second');
    expect(res.truncated).toBe(false);
    expect(res.text).toContain('[00:01] 大家好 欢迎来到本期视频');
    expect(res.text).toContain('[00:03] 今天我们聊聊浏览器扩展开发');
    expect(res.text).toContain('[00:08] 第一步是配置 Manifest V3');
  });

  it('深度笔记模式超出逐秒预算时自动阶梯轻度合并而不丢内容', () => {
    const subs: SubtitleSegment[] = [];
    for (let i = 0; i < 60; i++) {
      subs.push({
        from: i * 2,
        to: i * 2 + 1.8,
        content: `第${i + 1}句讲解内容`
      });
    }

    const res = formatSubtitlesForPrompt(subs, 820, 'second');
    expect(res.truncated).toBe(false);
    expect(res.text.length).toBeLessThanOrEqual(820);
    expect(res.text).toContain('第1句讲解内容');
    expect(res.text).toContain('第60句讲解内容');
  });

  it('字幕超过最大字符限制时自动采样压缩并标记 truncated', () => {
    const subs: SubtitleSegment[] = [];
    for (let i = 0; i < 200; i++) {
      subs.push({
        from: i * 30,
        to: i * 30 + 25,
        content: `这是第 ${i + 1} 段较长的讲解内容，用于模拟一小时以上的超长知识类视频字幕数据。`
      });
    }

    const res = formatSubtitlesForPrompt(subs, 1200, 'segment');
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(1200);
    expect(res.text).toContain('[00:00]');
  });
});
