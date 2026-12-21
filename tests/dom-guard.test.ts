import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateHydrationSafety, type HydrationSnapshot } from '../src/content/dom-guard';

function makeSafeSnapshot(overrides: Partial<HydrationSnapshot> = {}): HydrationSnapshot {
  return {
    readyState: 'complete',
    visibilityState: 'visible',
    hasSsrMarker: false,
    headerExists: true,
    headerHtmlLength: 35500,
    headerIsSsrSkeleton: false,
    headerHasClientContent: true,
    hasPlayerReady: true,
    ...overrides
  };
}

describe('B 站 Vue SSR 水合安全门禁 (dom-guard)', () => {
  it('完全水合且客户端顶栏与播放器就绪时放行', () => {
    expect(evaluateHydrationSafety(makeSafeSnapshot(), { requireVideoReady: true })).toBe(true);
  });

  it('只要仍存在 data-server-rendered 标记，无论其他条件如何一律禁止写入', () => {
    expect(
      evaluateHydrationSafety(makeSafeSnapshot({ hasSsrMarker: true }), {
        requireVideoReady: true
      })
    ).toBe(false);
    expect(
      evaluateHydrationSafety(makeSafeSnapshot({ hasSsrMarker: true }), {
        requireVideoReady: false
      })
    ).toBe(false);
  });

  it('顶栏仍为 SSR 静态骨架或尚未加载客户端元素时一律禁止写入', () => {
    expect(
      evaluateHydrationSafety(
        makeSafeSnapshot({
          headerIsSsrSkeleton: true,
          headerHasClientContent: false,
          headerHtmlLength: 20167
        }),
        { requireVideoReady: true }
      )
    ).toBe(false);

    expect(
      evaluateHydrationSafety(
        makeSafeSnapshot({
          headerHtmlLength: 0,
          headerHasClientContent: false
        }),
        { requireVideoReady: true }
      )
    ).toBe(false);
  });

  it('页面仍在 loading/interactive 或后台隐藏标签页时禁止写入', () => {
    expect(
      evaluateHydrationSafety(makeSafeSnapshot({ readyState: 'interactive' }), {
        requireVideoReady: true
      })
    ).toBe(false);
    expect(
      evaluateHydrationSafety(makeSafeSnapshot({ visibilityState: 'hidden' }), {
        requireVideoReady: true
      })
    ).toBe(false);
  });

  it('视频播放页要求播放器真实挂载完成；非视频页不要求播放器', () => {
    expect(
      evaluateHydrationSafety(makeSafeSnapshot({ hasPlayerReady: false }), {
        requireVideoReady: true
      })
    ).toBe(false);
    expect(
      evaluateHydrationSafety(makeSafeSnapshot({ hasPlayerReady: false }), {
        requireVideoReady: false
      })
    ).toBe(true);
  });

  it('无 #biliMainHeader 的纯 CSR 特殊页面在非 SSR 且播放器就绪时放行', () => {
    expect(
      evaluateHydrationSafety(
        makeSafeSnapshot({
          headerExists: false,
          headerHtmlLength: 0,
          headerHasClientContent: false
        }),
        { requireVideoReady: true }
      )
    ).toBe(true);
  });

  it('防退化结构检查：browse-assistant.ts 不得向 B 站卡片插入 DOM，index.ts 不得存在超时强行放行后门', () => {
    const rootDir = path.resolve(__dirname, '..');
    const browseSrc = fs.readFileSync(
      path.join(rootDir, 'src/content/browse-assistant.ts'),
      'utf8'
    );
    const indexSrc = fs.readFileSync(path.join(rootDir, 'src/content/index.ts'), 'utf8');
    const buttonSrc = fs.readFileSync(path.join(rootDir, 'src/content/button.ts'), 'utf8');

    // browse-assistant 必须零污染 #app 卡片
    expect(browseSrc).not.toContain('cover.appendChild');
    expect(browseSrc).not.toContain('bili-ai-card-host');
    expect(browseSrc).not.toContain('cover.style.position');

    // index.ts 不得再出现旧版超时强行退出循环的后门
    expect(indexSrc).not.toContain('Date.now() + 4500');
    expect(indexSrc).not.toContain('waitForBiliHydrated');
    expect(indexSrc).toContain('waitForBiliAppSafeToMutate');

    // button.ts 必须调用统一门禁
    expect(buttonSrc).toContain('canMutateBiliAppDom');
  });
});
