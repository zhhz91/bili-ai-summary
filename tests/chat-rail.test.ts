import { describe, expect, it } from 'vitest';
import {
  buildChatTurnRailItems,
  findActiveTurnIndex,
  renderChatTurnRailButtonsHtml
} from '../src/shared/chat-rail';
import type { ChatTurn } from '../src/shared/types';

describe('多轮追问左侧刻度导航条（chat-rail）', () => {
  it('buildChatTurnRailItems 仅提取用户提问、压平换行、截断超长文本并标记图片', () => {
    const longQ = '为什么这里要把变量替换为 u 呢？' + '详细推导步骤说明'.repeat(12);
    const history: ChatTurn[] = [
      { role: 'user', content: '  第一轮\n\t什么是定积分？ ', createdAt: 1 },
      { role: 'assistant', content: '定积分是面积极限。', createdAt: 2 },
      { role: 'user', content: '', images: ['data:image/jpeg;base64,AAA='], createdAt: 3 },
      { role: 'assistant', content: '已收到图片。', createdAt: 4 },
      { role: 'user', content: longQ, createdAt: 5 }
    ];

    const items = buildChatTurnRailItems(history);
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({
      index: 0,
      label: '第 1 轮',
      preview: '第一轮 什么是定积分？',
      hasImages: false
    });
    expect(items[1]).toEqual({
      index: 1,
      label: '第 2 轮',
      preview: '附带图片提问',
      hasImages: true
    });
    expect(items[2].index).toBe(2);
    expect(items[2].label).toBe('第 3 轮');
    expect(items[2].preview.length).toBeLessThanOrEqual(64);
    expect(items[2].preview.endsWith('…')).toBe(true);
  });

  it('findActiveTurnIndex 正确跟随滚动容器顶部基准线', () => {
    expect(findActiveTurnIndex([], 0)).toBe(-1);
    const positions = [
      { index: 0, top: -420 },
      { index: 1, top: -180 },
      { index: 2, top: 20 },
      { index: 3, top: 280 }
    ];
    expect(findActiveTurnIndex(positions, 0, 36)).toBe(2);
    expect(findActiveTurnIndex([{ index: 0, top: 150 }, { index: 1, top: 400 }], 0, 36)).toBe(0);
    expect(
      findActiveTurnIndex([{ index: 0, top: -500 }, { index: 1, top: -200 }], 0, 36)
    ).toBe(1);
  });

  it('renderChatTurnRailButtonsHtml 严格转义属性并正确标记激活态', () => {
    const items = buildChatTurnRailItems([
      { role: 'user', content: '<script>alert("x")</script>', createdAt: 1 },
      { role: 'user', content: '第二问', images: ['data:image/png;base64,AA=='], createdAt: 2 }
    ]);
    const html = renderChatTurnRailButtonsHtml(items, {
      className: 'fc-turn-tick',
      dataAttr: 'data-fc-rail-turn',
      activeIndex: 1
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(html).toContain('data-fc-rail-turn="0"');
    expect(html).toContain('class="fc-turn-tick is-active" data-fc-rail-turn="1"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('data-turn-images="1"');
  });
});
