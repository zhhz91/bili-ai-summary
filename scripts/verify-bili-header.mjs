/**
 * 真实 Microsoft Edge 端到端回归测试：
 * 验证在「B 站视频主包 video.*.js 延迟 5.5 秒（慢网/慢水合场景）」、正常播放页、
 * 以及「B 站首页悬停 AI 省流徽章 + 速览浮层拖动/调大小」下：
 * 1. 水合完成前扩展向 #app 内部写入的节点数为 0；
 * 2. 水合完成后顶栏 #biliMainHeader 100% 完整渲染（非空白、非死骨架、含搜索框/登录/菜单）；
 * 3. 页面控制台无 bili-header.umd.js nextSibling / video.js style 崩溃报错；
 * 4. 扩展「AI 总结」按钮正确挂载在三连栏、点击可展开抽屉；
 * 5. 首页卡片悬停可浮现 Shadow DOM 徽章（不改 #app 任何卡片 DOM），速览浮层支持拖动与调整大小。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { ANDOWS_REAL_HISTORY } from '../tests/fixtures/andows-real-history.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extPath = path.resolve(rootDir, 'dist');
const artifactDir = path.resolve(rootDir, 'test-artifacts');
fs.mkdirSync(artifactDir, { recursive: true });

if (!fs.existsSync(path.join(extPath, 'manifest.json'))) {
  console.error('[E2E] dist/manifest.json 不存在，请先执行 npm run build');
  process.exit(1);
}

const TEST_VIDEO_URL = process.env.BILI_TEST_VIDEO_URL || 'https://www.bilibili.com/video/BV1jNC1zUEaf/';
const DELAY_MS = Number(process.env.BILI_HYDRATION_DELAY_MS || 5500);
// 可选：E2E_ONLY=hydration,home-hover,home-flow,bangumi,background,summary,real-poster
// summary 只用明确标注的合成夹具验证目录/滚动；real-poster 用真实保存的历史检验实际导出。
// 不设置时默认跑完整 7 项回归。
const E2E_CASES = [
  ['hydration', testDelayedVideoHydration],
  ['home-hover', testHomeHoverAndDrag],
  ['home-flow', testHomeToNewTabVideoFlow],
  ['bangumi', testBangumiInlineMount],
  ['background', testBackgroundTabAndNarrowRecHover],
  ['summary', testSummaryTocNavigation],
  ['real-poster', testRealHistoryPoster]
];

function assert(cond, message) {
  if (!cond) {
    throw new Error(`[ASSERTION FAILED] ${message}`);
  }
}

async function withEdgeContext(tag, fn) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `bili-e2e-${tag}-`));
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: 'msedge',
    headless: false,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,820',
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`
    ]
  });
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function testDelayedVideoHydration() {
  console.log(`\n[1/7] 真实 Edge 延迟水合测试（延迟 video.*.js ${DELAY_MS}ms）...`);
  return withEdgeContext('delayed-video', async (ctx) => {
    const page = ctx.pages()[0] || (await ctx.newPage());
    const consoleErrors = [];
    const pageErrors = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
    });

    let delayedVideoJs = false;
    await page.route('**/jinkela/video/video.*.js', async (route) => {
      delayedVideoJs = true;
      await new Promise((r) => setTimeout(r, DELAY_MS));
      await route.continue();
    });

    // 在水合进行期间持续采样，验证扩展绝未提前往 #app 内部写任何节点
    await page.addInitScript(() => {
      window.__earlyAppViolations = [];
      const checkEarly = () => {
        const app = document.getElementById('app');
        if (!app || !app.hasAttribute('data-server-rendered')) return;
        const extInsideApp = app.querySelectorAll(
          '#bili-ai-summary-trigger-btn, .bili-ai-card-preview-btn, .bili-ai-card-host, #bili-ai-progress-markers-layer, #bili-ai-sponsor-skip-overlay'
        );
        if (extInsideApp.length > 0) {
          window.__earlyAppViolations.push({
            t: Math.round(performance.now()),
            count: extInsideApp.length,
            tags: Array.from(extInsideApp).map((el) => el.id || el.className)
          });
        }
      };
      setInterval(checkEarly, 150);
    });

    await page.goto(TEST_VIDEO_URL, { waitUntil: 'load', timeout: 45000 });

    // 等到水合完成且扩展按钮出现（最长等 DELAY_MS + 14s）
    const deadline = Date.now() + DELAY_MS + 14000;
    while (Date.now() < deadline) {
      const ready = await page.evaluate(() => {
        const app = document.getElementById('app');
        const stillSsr = app?.hasAttribute('data-server-rendered') ?? false;
        const hasNav = Boolean(document.querySelector('#biliMainHeader .nav-search-input'));
        const hasBtn = Boolean(document.getElementById('bili-ai-summary-trigger-btn'));
        return !stillSsr && hasNav && hasBtn;
      });
      if (ready) break;
      await page.waitForTimeout(350);
    }

    await page.waitForTimeout(1200);

    const result = await page.evaluate(() => {
      const app = document.getElementById('app');
      const header = document.getElementById('biliMainHeader');
      const bar = document.querySelector('#biliMainHeader .bili-header__bar');
      const btn = document.getElementById('bili-ai-summary-trigger-btn');
      const cardInjectedCount = document.querySelectorAll('.bili-ai-card-preview-btn, .bili-ai-card-host').length;
      return {
        stillSsr: app?.hasAttribute('data-server-rendered') ?? null,
        earlyViolations: window.__earlyAppViolations || [],
        headerExists: Boolean(header),
        headerHtmlLen: header ? header.innerHTML.trim().length : 0,
        headerText: header ? (header.innerText || '').trim() : '',
        headerHeight: header ? Math.round(header.getBoundingClientRect().height) : 0,
        barVisible: bar ? getComputedStyle(bar).visibility === 'visible' && getComputedStyle(bar).opacity !== '0' : false,
        hasNavSearchInput: Boolean(document.querySelector('#biliMainHeader .nav-search-input')),
        hasClientHeaderRoot: Boolean(document.querySelector('#biliMainHeader .bili-header--mini, #biliMainHeader .bili-header__menu')),
        hasExtBtn: Boolean(btn),
        extBtnParentClass: btn?.parentElement?.className || null,
        cardInjectedCount
      };
    });

    const shotDelayed = path.join(artifactDir, 'e2e-video-delayed-hydration.png');
    await page.screenshot({ path: shotDelayed, fullPage: false });

    // 点击「AI 总结」按钮验证侧滑抽屉可正常打开
    if (result.hasExtBtn) {
      await page.click('#bili-ai-summary-trigger-btn');
      await page.waitForTimeout(500);
    }
    const drawerOpened = await page.evaluate(() => {
      const host = document.getElementById('bili-ai-summary-drawer-host');
      const root = host?.shadowRoot?.querySelector('.drawer-root');
      return Boolean(root?.classList.contains('open'));
    });

    const shotDrawer = path.join(artifactDir, 'e2e-video-drawer-open.png');
    await page.screenshot({ path: shotDrawer, fullPage: false });

    const fatalHeaderErrors = consoleErrors.filter(
      (msg) =>
        msg.includes('bili-header.umd.js') ||
        msg.includes("reading 'nextSibling'") ||
        msg.includes("reading 'style'")
    );

    console.log('  delayedVideoJs:', delayedVideoJs);
    console.log('  result:', JSON.stringify(result, null, 2));
    console.log('  drawerOpened:', drawerOpened);
    console.log('  fatalHeaderErrors:', fatalHeaderErrors);
    console.log('  pageErrors:', pageErrors);
    console.log('  screenshots:', shotDelayed, '|', shotDrawer);

    assert(delayedVideoJs, '未能拦截到 B 站 video.*.js 进行延迟水合测试');
    assert(
      result.earlyViolations.length === 0,
      `在 SSR 未水合完成前向 #app 写入了扩展节点: ${JSON.stringify(result.earlyViolations)}`
    );
    assert(result.cardInjectedCount === 0, `不得向 #app 卡片内注入 DOM，检测到 ${result.cardInjectedCount} 个`);
    assert(result.stillSsr === false, '#app 仍停留在 data-server-rendered 状态');
    assert(result.headerExists && result.headerHeight >= 56, `顶栏高度异常: ${result.headerHeight}`);
    assert(
      result.headerHtmlLen > 25000 && result.headerText.length >= 35,
      `顶栏内容异常/疑似白屏或残废骨架: htmlLen=${result.headerHtmlLen}, textLen=${result.headerText.length}`
    );
    assert(result.hasNavSearchInput, '顶栏缺少客户端搜索框 .nav-search-input（顶栏未完成水合）');
    assert(result.hasClientHeaderRoot, '顶栏未挂载客户端微前端根节点 (.bili-header--mini / .bili-header__menu)');
    assert(result.barVisible, '顶栏 .bili-header__bar 不可见');
    assert(
      fatalHeaderErrors.length === 0,
      `控制台出现水合/顶栏崩溃报错: ${JSON.stringify(fatalHeaderErrors)}`
    );
    assert(result.hasExtBtn, '水合完成后「AI 总结」按钮未挂载');
    assert(drawerOpened, '点击「AI 总结」按钮后抽屉未能正常展开');
    console.log('  [PASS] 延迟水合与顶栏完整渲染验证通过！');
    return { shotDelayed, shotDrawer };
  });
}

async function testHomeHoverAndDrag() {
  console.log('\n[2/7] 真实 Edge 首页零侵入悬停徽章 & 速览浮层拖动/缩放测试...');
  return withEdgeContext('home-hover', async (ctx) => {
    const page = ctx.pages()[0] || (await ctx.newPage());
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto('https://www.bilibili.com/', { waitUntil: 'load', timeout: 45000 });
    await page.waitForTimeout(3000);

    // 验证首页零 #app 卡片污染且顶栏正常（首页顶栏容器为 .bili-header）
    const homeCheck = await page.evaluate(() => {
      const h = document.getElementById('biliMainHeader') || document.querySelector('.bili-header');
      const cardInjected = document.querySelectorAll('.bili-ai-card-preview-btn, .bili-ai-card-host').length;
      const firstCover = document.querySelector('.bili-video-card__image, .bili-video-card__cover, .bili-cover-card');
      const rect = firstCover ? firstCover.getBoundingClientRect().toJSON() : null;
      return {
        headerTextLen: h ? (h.innerText || '').trim().length : 0,
        hasNavSearch: Boolean(document.querySelector('.bili-header .nav-search-input, #biliMainHeader .nav-search-input')),
        cardInjected,
        coverRect: rect
      };
    });

    assert(homeCheck.cardInjected === 0, `首页向 #app 卡片写入了节点: ${homeCheck.cardInjected}`);
    assert(homeCheck.headerTextLen >= 30 && homeCheck.hasNavSearch, '首页顶栏渲染异常');
    assert(Boolean(homeCheck.coverRect), '首页未找到视频卡片封面');

    // 将鼠标移动到首张视频卡片封面，验证 Shadow DOM 悬停徽章可见
    const cx = Math.round(homeCheck.coverRect.left + homeCheck.coverRect.width / 2);
    const cy = Math.round(homeCheck.coverRect.top + homeCheck.coverRect.height / 2);
    await page.mouse.move(cx, cy, { steps: 6 });
    await page.waitForTimeout(350);

    const badgeState = await page.evaluate(() => {
      const host = document.getElementById('bili-ai-browse-assistant-host');
      const btn = host?.shadowRoot?.getElementById('ba-hover-badge');
      if (!btn) return { exists: false };
      const r = btn.getBoundingClientRect().toJSON();
      return {
        exists: true,
        visible: btn.classList.contains('visible'),
        rect: r
      };
    });

    assert(badgeState.exists && badgeState.visible, `首页悬停卡片未显示 Shadow DOM 徽章: ${JSON.stringify(badgeState)}`);

    // 点击悬停徽章打开 3 秒速览浮层，并测试标题栏拖动 + 右下角缩放
    await page.mouse.click(
      Math.round(badgeState.rect.left + badgeState.rect.width / 2),
      Math.round(badgeState.rect.top + badgeState.rect.height / 2)
    );
    await page.waitForTimeout(450);

    const popBefore = await page.evaluate(() => {
      const host = document.getElementById('bili-ai-browse-assistant-host');
      const pop = host?.shadowRoot?.getElementById('ba-popover');
      const head = host?.shadowRoot?.getElementById('ba-pop-drag-head');
      const handle = host?.shadowRoot?.getElementById('ba-pop-resize-handle');
      if (!pop || !head || !handle) return null;
      return {
        open: pop.classList.contains('open'),
        popRect: pop.getBoundingClientRect().toJSON(),
        headRect: head.getBoundingClientRect().toJSON(),
        handleRect: handle.getBoundingClientRect().toJSON()
      };
    });
    assert(popBefore && popBefore.open, '点击 AI 省流徽章后速览浮层未打开');

    // 拖动标题栏移动 (-80, +60)
    const hx = Math.round(popBefore.headRect.left + 80);
    const hy = Math.round(popBefore.headRect.top + popBefore.headRect.height / 2);
    await page.mouse.move(hx, hy);
    await page.mouse.down();
    await page.mouse.move(hx + 70, hy + 50, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);

    const popAfterDrag = await page.evaluate(() => {
      const host = document.getElementById('bili-ai-browse-assistant-host');
      const pop = host?.shadowRoot?.getElementById('ba-popover');
      const handle = host?.shadowRoot?.getElementById('ba-pop-resize-handle');
      return {
        popRect: pop?.getBoundingClientRect().toJSON(),
        handleRect: handle?.getBoundingClientRect().toJSON()
      };
    });

    const movedX = Math.abs((popAfterDrag.popRect?.left ?? 0) - popBefore.popRect.left);
    const movedY = Math.abs((popAfterDrag.popRect?.top ?? 0) - popBefore.popRect.top);
    assert(movedX >= 20 || movedY >= 20, `速览浮层拖动无效: dx=${movedX}, dy=${movedY}`);

    // 拖拽右下角放大 (+70, +60)
    const rx = Math.round(popAfterDrag.handleRect.left + popAfterDrag.handleRect.width / 2);
    const ry = Math.round(popAfterDrag.handleRect.top + popAfterDrag.handleRect.height / 2);
    await page.mouse.move(rx, ry);
    await page.mouse.down();
    await page.mouse.move(rx + 70, ry + 60, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);

    const popAfterResize = await page.evaluate(() => {
      const host = document.getElementById('bili-ai-browse-assistant-host');
      const pop = host?.shadowRoot?.getElementById('ba-popover');
      return pop?.getBoundingClientRect().toJSON();
    });

    assert(
      (popAfterResize?.width ?? 0) > popAfterDrag.popRect.width + 20,
      `速览浮层右下角缩放无效: before=${popAfterDrag.popRect.width}, after=${popAfterResize?.width}`
    );

    const shotHome = path.join(artifactDir, 'e2e-home-popover-dragged.png');
    await page.screenshot({ path: shotHome, fullPage: false });

    const fatalErrors = consoleErrors.filter((m) => m.includes('bili-header') || m.includes('nextSibling'));
    assert(fatalErrors.length === 0, `首页控制台存在顶栏报错: ${JSON.stringify(fatalErrors)}`);

    console.log('  drag delta:', { movedX: Math.round(movedX), movedY: Math.round(movedY) });
    console.log('  resize width:', Math.round(popAfterDrag.popRect.width), '->', Math.round(popAfterResize.width));
    console.log('  screenshot:', shotHome);
    console.log('  [PASS] 首页零侵入徽章与速览浮层拖动缩放验证通过！');
    return { shotHome };
  });
}

async function testHomeToNewTabVideoFlow() {
  console.log('\n[3/7] 真实 Edge 首页点击卡片新标签页打开视频（叠加 6s 慢水合）测试...');
  return withEdgeContext('home-to-video-tab', async (ctx) => {
    const homePage = ctx.pages()[0] || (await ctx.newPage());
    await homePage.goto('https://www.bilibili.com/', { waitUntil: 'load', timeout: 45000 });
    await homePage.waitForTimeout(2500);

    // 在整个上下文拦截新开标签页的 video.*.js 延迟 6 秒，真实模拟用户首页点开视频慢水合场景
    await ctx.route('**/jinkela/video/video.*.js', async (route) => {
      await new Promise((r) => setTimeout(r, 6000));
      await route.continue();
    });

    const newPagePromise = ctx.waitForEvent('page', { timeout: 15000 });
    const clickedHref = await homePage.evaluate(() => {
      const link = document.querySelector('.bili-video-card a[href*="/video/BV"]');
      if (!link) return null;
      link.click();
      return link.href;
    });
    assert(Boolean(clickedHref), '首页未找到可点击的 /video/BV 卡片链接');

    const videoPage = await newPagePromise;
    const videoErrors = [];
    videoPage.on('console', (m) => {
      if (m.type() === 'error') videoErrors.push(m.text());
    });

    await videoPage.waitForLoadState('load', { timeout: 45000 });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const ok = await videoPage.evaluate(() => {
        const app = document.getElementById('app');
        const stillSsr = app?.hasAttribute('data-server-rendered') ?? false;
        const hasNav = Boolean(document.querySelector('#biliMainHeader .nav-search-input'));
        const hasBtn = Boolean(document.getElementById('bili-ai-summary-trigger-btn'));
        return !stillSsr && hasNav && hasBtn;
      });
      if (ok) break;
      await videoPage.waitForTimeout(400);
    }
    await videoPage.waitForTimeout(1000);

    const check = await videoPage.evaluate(() => {
      const h = document.getElementById('biliMainHeader');
      return {
        url: window.location.href,
        stillSsr: document.getElementById('app')?.hasAttribute('data-server-rendered') ?? null,
        headerHtmlLen: h ? h.innerHTML.trim().length : 0,
        headerTextLen: h ? (h.innerText || '').trim().length : 0,
        hasNavSearchInput: Boolean(document.querySelector('#biliMainHeader .nav-search-input')),
        hasExtBtn: Boolean(document.getElementById('bili-ai-summary-trigger-btn')),
        cardInjectedCount: document.querySelectorAll('.bili-ai-card-preview-btn, .bili-ai-card-host').length
      };
    });

    const shotNewTab = path.join(artifactDir, 'e2e-home-to-video-newtab.png');
    await videoPage.screenshot({ path: shotNewTab, fullPage: false });

    const fatalErrors = videoErrors.filter(
      (m) => m.includes('bili-header.umd.js') || m.includes("reading 'nextSibling'") || m.includes("reading 'style'")
    );

    console.log('  opened from home:', check);
    console.log('  fatalErrors:', fatalErrors);
    console.log('  screenshot:', shotNewTab);

    assert(check.stillSsr === false, '新标签页视频未完成水合');
    assert(check.headerHtmlLen > 25000 && check.headerTextLen >= 35 && check.hasNavSearchInput, '从首页打开的新标签页顶栏渲染异常');
    assert(check.hasExtBtn, '新标签页「AI 总结」按钮未挂载');
    assert(check.cardInjectedCount === 0, '新标签页不应向 #app 卡片注入节点');
    assert(fatalErrors.length === 0, `新标签页存在顶栏崩溃错误: ${JSON.stringify(fatalErrors)}`);
    console.log('  [PASS] 首页点击卡片新标签页打开视频（6s 慢水合）顶栏完整验证通过！');
    return { shotNewTab };
  });
}

async function testBangumiInlineMount() {
  console.log('\n[4/7] 真实 Edge 番剧播放页顶栏完整 & 工具栏内联挂载测试...');
  return withEdgeContext('bangumi', async (ctx) => {
    const page = ctx.pages()[0] || (await ctx.newPage());
    const errors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    await page.goto('https://www.bilibili.com/bangumi/play/ss28281', {
      waitUntil: 'load',
      timeout: 45000
    });

    const deadline = Date.now() + 14000;
    while (Date.now() < deadline) {
      const ok = await page.evaluate(() => {
        const btn = document.getElementById('bili-ai-summary-trigger-btn');
        return Boolean(btn && !btn.classList.contains('bili-ai-fallback-dock'));
      });
      if (ok) break;
      await page.waitForTimeout(350);
    }
    await page.waitForTimeout(800);

    const check = await page.evaluate(() => {
      const h = document.getElementById('biliMainHeader');
      const btn = document.getElementById('bili-ai-summary-trigger-btn');
      return {
        headerHtmlLen: h ? h.innerHTML.trim().length : 0,
        headerTextLen: h ? (h.innerText || '').trim().length : 0,
        hasNavInput: Boolean(document.querySelector('#biliMainHeader .nav-search-input')),
        hasExtBtn: Boolean(btn),
        isFallbackDock: btn?.classList.contains('bili-ai-fallback-dock') ?? null,
        extBtnParentClass: btn?.parentElement?.className || null
      };
    });

    const shotBangumi = path.join(artifactDir, 'e2e-bangumi-inline.png');
    await page.screenshot({ path: shotBangumi, fullPage: false });

    const fatalErrors = errors.filter(
      (m) => m.includes('bili-header.umd.js') || m.includes("reading 'nextSibling'") || m.includes("reading 'style'")
    );
    console.log('  bangumi:', check);
    console.log('  screenshot:', shotBangumi);

    assert(check.headerHtmlLen > 25000 && check.headerTextLen >= 35 && check.hasNavInput, '番剧页顶栏渲染异常');
    assert(check.hasExtBtn && !check.isFallbackDock, `番剧页按钮未内联挂载到三连栏: ${JSON.stringify(check)}`);
    assert(fatalErrors.length === 0, `番剧页控制台存在顶栏崩溃错误: ${JSON.stringify(fatalErrors)}`);
    console.log('  [PASS] 番剧页顶栏完整且按钮成功内联挂载！');
    return { shotBangumi };
  });
}

async function testBackgroundTabAndNarrowRecHover() {
  console.log('\n[5/7] 真实 Edge 后台标签页延迟水合 + 切前台挂载 + 窄屏推荐卡片悬停测试...');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-e2e-bgtab-'));
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: 'msedge',
    headless: false,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--window-size=960,760',
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`
    ]
  });

  try {
    const tab1 = ctx.pages()[0] || (await ctx.newPage());
    await tab1.goto('https://www.bilibili.com/', { waitUntil: 'load', timeout: 45000 });

    await ctx.route('**/jinkela/video/video.*.js', async (route) => {
      await new Promise((r) => setTimeout(r, 5000));
      await route.continue();
    });

    const tab2 = await ctx.newPage();
    const tab2Errors = [];
    tab2.on('console', (m) => {
      if (m.type() === 'error') tab2Errors.push(m.text());
    });
    await tab2.addInitScript(() => {
      window.__earlyBgViolations = 0;
      setInterval(() => {
        const app = document.getElementById('app');
        if (app?.hasAttribute('data-server-rendered') && document.getElementById('bili-ai-summary-trigger-btn')) {
          window.__earlyBgViolations++;
        }
      }, 150);
    });

    const navPromise = tab2.goto(TEST_VIDEO_URL, { waitUntil: 'load', timeout: 45000 });
    await tab1.bringToFront();
    await navPromise;
    await tab1.waitForTimeout(3000);

    // 切到前台后等待水合与按钮挂载完成
    await tab2.bringToFront();
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      const ok = await tab2.evaluate(() => {
        const app = document.getElementById('app');
        const stillSsr = app?.hasAttribute('data-server-rendered') ?? false;
        const hasNav = Boolean(document.querySelector('#biliMainHeader .nav-search-input'));
        const hasBtn = Boolean(document.getElementById('bili-ai-summary-trigger-btn'));
        return !stillSsr && hasNav && hasBtn;
      });
      if (ok) break;
      await tab2.waitForTimeout(400);
    }
    await tab2.waitForTimeout(800);

    // 未登录环境下 B 站可能弹出二维码登录遮罩，先关闭再悬停右侧推荐卡片
    await tab2.evaluate(() => {
      const closeBtn = document.querySelector('.bili-mini-close-icon');
      if (closeBtn instanceof HTMLElement) closeBtn.click();
    });
    await tab2.waitForTimeout(200);

    // 悬停右侧推荐视频卡片，验证 Shadow DOM 徽章可见且零 #app 卡片污染
    await tab2.evaluate(() => {
      document.querySelector('.video-page-card-small .pic-box')?.scrollIntoView({ block: 'center' });
    });
    await tab2.waitForTimeout(250);
    const recRect = await tab2.evaluate(() =>
      document.querySelector('.video-page-card-small .pic-box')?.getBoundingClientRect().toJSON()
    );
    let recBadgeVisible = false;
    if (recRect) {
      await tab2.mouse.move(
        Math.round(recRect.left + recRect.width / 2),
        Math.round(recRect.top + recRect.height / 2),
        { steps: 5 }
      );
      await tab2.waitForTimeout(350);
      recBadgeVisible = await tab2.evaluate(() => {
        const host = document.getElementById('bili-ai-browse-assistant-host');
        return Boolean(host?.shadowRoot?.getElementById('ba-hover-badge')?.classList.contains('visible'));
      });
    }

    const check = await tab2.evaluate(() => {
      const h = document.getElementById('biliMainHeader');
      return {
        earlyBgViolations: window.__earlyBgViolations || 0,
        stillSsr: document.getElementById('app')?.hasAttribute('data-server-rendered') ?? null,
        headerHtmlLen: h ? h.innerHTML.trim().length : 0,
        headerTextLen: h ? (h.innerText || '').trim().length : 0,
        hasNavInput: Boolean(document.querySelector('#biliMainHeader .nav-search-input')),
        hasExtBtn: Boolean(document.getElementById('bili-ai-summary-trigger-btn')),
        cardInjectedCount: document.querySelectorAll('.bili-ai-card-preview-btn, .bili-ai-card-host').length
      };
    });

    const shotNarrow = path.join(artifactDir, 'e2e-bgtab-narrow-rec.png');
    await tab2.screenshot({ path: shotNarrow, fullPage: false });

    const fatalErrors = tab2Errors.filter(
      (m) => m.includes('bili-header.umd.js') || m.includes("reading 'nextSibling'") || m.includes("reading 'style'")
    );
    console.log('  bgTab+narrow:', { ...check, recBadgeVisible });
    console.log('  screenshot:', shotNarrow);

    assert(check.earlyBgViolations === 0, `后台标签页在未水合前违规写入: ${check.earlyBgViolations}`);
    assert(check.stillSsr === false && check.headerHtmlLen > 25000 && check.hasNavInput, '后台标签切前台后顶栏异常');
    assert(check.hasExtBtn, '后台标签切前台后「AI 总结」按钮未挂载');
    assert(check.cardInjectedCount === 0, '视频页右侧推荐卡片存在违规 DOM 注入');
    assert(recBadgeVisible, '视频页右侧推荐卡片悬停未显示 Shadow DOM AI 省流徽章');
    assert(fatalErrors.length === 0, `控制台存在顶栏崩溃错误: ${JSON.stringify(fatalErrors)}`);
    console.log('  [PASS] 后台标签页 + 960px 窄屏 + 推荐卡片悬停验证通过！');
    return { shotNarrow };
  } finally {
    await ctx.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function testSummaryTocNavigation() {
  console.log('\n[6/7] 真实 Edge 合成回归夹具：长总结目录弹窗、跳转与回顶测试...');
  return withEdgeContext('summary-toc', async (ctx) => {
    // 1. 获取扩展 ID 并预置一条明确标注为合成的多级长文夹具。
    // 该夹具只覆盖目录滚动/嵌套缩进，不能作为真实摘要或海报质量的验收依据；
    // 真实保存历史走下方独立的 real-poster 用例。
    let sw = ctx.serviceWorkers()[0];
    if (!sw) {
      sw = await ctx.waitForEvent('serviceworker', { timeout: 10000 });
    }
    const extId = new URL(sw.url()).hostname;

    const seedPage = await ctx.newPage();
    await seedPage.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load', timeout: 20000 });
    await seedPage.evaluate(async () => {
      const filler = (label) =>
        Array.from(
          { length: 7 },
          (_, i) =>
            `- [0${i}:15] **${label}检查点 ${i + 1}**：这是人工合成的滚动测试数据，核对目录定位、高亮同步与抽屉滚动距离，确认外层页面位置保持不变。`
        ).join('\n');

      const longMarkdown = [
        '## 核心摘要',
        '这是一份仅用于自动化回归的人工合成测试长文，用来验证章节跳转与平滑滚动，不代表任何真实视频。',
        '',
        '## 主要内容',
        '### 00:30 目录定位',
        filler('目录定位'),
        '',
        '### 01:45 高亮同步',
        filler('高亮同步'),
        '',
        '### 02:50 外层页面零滚动',
        filler('零滚动'),
        '',
        '## 亮点与总结',
        filler('滚动回顶'),
        '',
        '## 附录 A / 合成夹具',
        '- 本段仅用于把文章撑到可滚动长度，不是视频内容。',
        '',
        '## 附录 B / 末章定位',
        filler('末章定位')
      ].join('\n');

      await chrome.storage.local.set({
        bili_ai_summary_history_v1: [
          {
            key: 'BV1jNC1zUEaf#p1::standard',
            videoKey: 'BV1jNC1zUEaf#p1',
            bvid: 'BV1jNC1zUEaf',
            page: 1,
            partTitle: 'P1 · 合成回归夹具',
            title: '【E2E 合成夹具】长总结目录与滚动验证（非真实视频内容）',
            ownerName: '自动化回归夹具',
            duration: 250,
            url: 'https://www.bilibili.com/video/BV1jNC1zUEaf/',
            mode: 'standard',
            source: 'fallback',
            modelLabel: '合成测试数据（非模型输出）',
            markdown: longMarkdown,
            durationMs: 1,
            updatedAt: Date.now()
          }
        ]
      });
    });
    await seedPage.close();

    // 2. 打开视频页，等安全水合并点开「AI 总结」抽屉
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(TEST_VIDEO_URL, { waitUntil: 'load', timeout: 45000 });
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      const ready = await page.evaluate(() => Boolean(document.getElementById('bili-ai-summary-trigger-btn')));
      if (ready) break;
      await page.waitForTimeout(350);
    }
    await page.waitForTimeout(500);
    await page.click('#bili-ai-summary-trigger-btn');
    await page.waitForTimeout(700);

    const initialToc = await page.evaluate(() => {
      const host = document.getElementById('bili-ai-summary-drawer-host');
      const shadow = host?.shadowRoot;
      const toggle = shadow?.getElementById('drawer-nav-ear');
      const body = shadow?.getElementById('drawer-body');
      const popItems = shadow ? Array.from(shadow.querySelectorAll('#drawer-nav-popover .toc-item')) : [];
      const stats = shadow?.getElementById('drawer-footer-stats');
      const tabsWrap = shadow?.querySelector('.footer-tab-group');
      const topBtn = shadow?.getElementById('drawer-toc-top');
      const regenBtn = shadow?.querySelector('#drawer-footer-actions [data-action="regenerate"]');
      const moreBtn = shadow?.getElementById('drawer-footer-more-btn');
      const tabsRect = tabsWrap?.getBoundingClientRect();
      const statsRect = stats?.getBoundingClientRect();
      const topRect = topBtn?.getBoundingClientRect();
      const regenRect = regenBtn?.getBoundingClientRect();
      const moreRect = moreBtn?.getBoundingClientRect();
      return {
        hasHorizontalChipBar: Boolean(shadow?.getElementById('drawer-toc-bar')),
        hasControlBar: Boolean(shadow?.querySelector('.control-bar')),
        hasThemeBtn: Boolean(shadow?.getElementById('drawer-theme-btn')),
        tabsInFooter: Boolean(shadow?.querySelector('.drawer-footer .footer-tab-group')),
        toggleText: toggle?.textContent?.trim() || '',
        itemCount: popItems.length,
        itemTexts: popItems.map((c) => c.textContent?.trim()),
        statsText: stats?.textContent?.trim() || '',
        statsInFooter: Boolean(shadow?.querySelector('.drawer-footer #drawer-footer-stats')),
        statsBetweenControls: Boolean(tabsRect && statsRect && topRect && statsRect.left >= tabsRect.right - 1 && statsRect.right <= topRect.left + 1),
        topInFooter: Boolean(shadow?.querySelector('.drawer-footer #drawer-toc-top')),
        topLeftOfRegen: Boolean(topRect && regenRect && moreRect && topRect.left < regenRect.left && regenRect.left < moreRect.left && Math.abs(topRect.top - regenRect.top) <= 2),
        bodyScrollHeight: body?.scrollHeight || 0,
        bodyClientHeight: body?.clientHeight || 0,
        bodyScrollTop: body?.scrollTop || 0
      };
    });

    assert(!initialToc.hasHorizontalChipBar, '横向章节胶囊栏应已移除（避免与左侧目录重复）');
    assert(!initialToc.hasControlBar, '顶部空控制条应已移除');
    assert(!initialToc.hasThemeBtn, '底栏暗色/白色切换按钮应已移除（统一到扩展设置页）');
    assert(initialToc.tabsInFooter, `视图切换标签应位于底栏左侧: ${JSON.stringify(initialToc)}`);
    assert(initialToc.itemCount >= 6, `左侧目录章节数量异常: ${JSON.stringify(initialToc)}`);
    assert(
      initialToc.statsInFooter && initialToc.statsBetweenControls && /\d+\s*字/.test(initialToc.statsText),
      `字数/token 统计未位于底栏中间（标签与回顶按钮之间）: ${JSON.stringify(initialToc)}`
    );
    assert(
      initialToc.topInFooter && initialToc.topLeftOfRegen,
      `回到顶部未位于底栏重新生成左侧: ${JSON.stringify(initialToc)}`
    );
    assert(
      initialToc.bodyScrollHeight > initialToc.bodyClientHeight + 300,
      `测试总结正文未超出可视高度，无法验证滚动: ${JSON.stringify(initialToc)}`
    );

    // 3. 点击「目录」按钮展开完整多级章节大纲浮层并截图
    await page.locator('#drawer-nav-ear').click();
    await page.waitForTimeout(300);

    const popOpenState = await page.evaluate(() => {
      const shadow = document.getElementById('bili-ai-summary-drawer-host')?.shadowRoot;
      const pop = shadow?.getElementById('drawer-nav-popover');
      const items = pop ? Array.from(pop.querySelectorAll('.toc-item')) : [];
      return {
        open: Boolean(pop?.classList.contains('open')),
        itemCount: items.length,
        hasSubDepth: items.some((el) => el.classList.contains('depth-1'))
      };
    });
    assert(popOpenState.open && popOpenState.itemCount >= 6 && popOpenState.hasSubDepth, `目录浮层展开或缩进异常: ${JSON.stringify(popOpenState)}`);

    const shotTocOpen = path.join(artifactDir, 'e2e-summary-toc-popover.png');
    await page.screenshot({ path: shotTocOpen, fullPage: false });

    // 4. 点击目录中最后一项（评论区课代表 & 勘误辟谣），验证抽屉内部精准滚动且外层主页面未偏移
    const outerYBefore = await page.evaluate(() => window.scrollY);
    await page.locator('#drawer-nav-popover .toc-item').last().click();
    await page.waitForTimeout(750);

    const afterJump = await page.evaluate(() => {
      const shadow = document.getElementById('bili-ai-summary-drawer-host')?.shadowRoot;
      const pop = shadow?.getElementById('drawer-nav-popover');
      const body = shadow?.getElementById('drawer-body');
      const topBtn = shadow?.getElementById('drawer-toc-top');
      const activeItem = shadow?.querySelector('#drawer-nav-popover .toc-item.active');
      const headings = body ? Array.from(body.querySelectorAll('.markdown-body h2, .markdown-body h3')) : [];
      const lastHeading = headings[headings.length - 1];
      const relTop =
        body && lastHeading
          ? Math.round(lastHeading.getBoundingClientRect().top - body.getBoundingClientRect().top)
          : null;
      return {
        outerYAfter: window.scrollY,
        popClosed: !pop?.classList.contains('open'),
        bodyScrollTop: Math.round(body?.scrollTop || 0),
        lastHeadingRelTop: relTop,
        topBtnScrolled: Boolean(topBtn?.classList.contains('scrolled')),
        activeItemText: activeItem?.textContent?.trim() || ''
      };
    });

    const shotTocJumped = path.join(artifactDir, 'e2e-summary-toc-jumped.png');
    await page.screenshot({ path: shotTocJumped, fullPage: false });

    assert(afterJump.popClosed, '点击目录章节后浮层未自动收起');
    assert(afterJump.bodyScrollTop > 400, `点击底部章节后抽屉未滚动: scrollTop=${afterJump.bodyScrollTop}`);
    assert(
      Math.abs(afterJump.outerYAfter - outerYBefore) <= 2,
      `抽屉章节跳转误滚了外层 B 站页面: ${outerYBefore} -> ${afterJump.outerYAfter}`
    );
    assert(afterJump.topBtnScrolled, '向下滚动后回到顶部按钮未激活');
    assert(
      afterJump.activeItemText.includes('末章定位'),
      `点击末节后左侧目录高亮未停留在目标章节: activeItemText=${afterJump.activeItemText}`
    );

    // 5. 长笔记向下跳转后顶部栏会自动收起；此时底栏的「↑ 回到顶部」仍应可见可点，
    //    无需先唤出顶部工具区，直接点击即可平滑回到顶部。
    const peekBox = await page.locator('#drawer-chrome-peek').boundingBox();
    assert(peekBox, '顶部工具区收起后缺少可唤出的「顶部栏」胶囊');
    const topBtnBox = await page.locator('#drawer-toc-top').boundingBox();
    assert(topBtnBox && topBtnBox.width > 0 && topBtnBox.height > 0, '顶部栏自动收起后底栏回到顶部按钮不可见');
    await page.locator('#drawer-toc-top').click();
    const topDeadline = Date.now() + 2500;
    let scrollTopAfterBack = 9999;
    while (Date.now() < topDeadline) {
      scrollTopAfterBack = await page.evaluate(() => {
        const shadow = document.getElementById('bili-ai-summary-drawer-host')?.shadowRoot;
        return Math.round(shadow?.getElementById('drawer-body')?.scrollTop || 0);
      });
      if (scrollTopAfterBack <= 5) break;
      await page.waitForTimeout(120);
    }
    assert(scrollTopAfterBack <= 10, `点击回到顶部后未回到顶部: scrollTop=${scrollTopAfterBack}`);

    // 6. 打开「更多 ▾」菜单并触发「分享海报」检查按钮布局与下载链路。
    // 这里导出的是明确标注的合成测试数据，文件名也带 fixture，不能用于验收海报正文质量。
    await page.locator('#drawer-footer-more-btn').click();
    await page.waitForTimeout(160);
    const posterButtonLayout = await page.evaluate(() => {
      const shadow = document.getElementById('bili-ai-summary-drawer-host')?.shadowRoot;
      const root = shadow?.querySelector('.drawer-root');
      const footer = shadow?.querySelector('.drawer-footer');
      const menu = shadow?.getElementById('drawer-footer-more-menu');
      const btn = menu?.querySelector('[data-action="export-poster"]');
      if (!root || !footer || !menu || !btn) return null;
      const rootRect = root.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const btnRect = btn.getBoundingClientRect();
      const btnStyle = getComputedStyle(btn);
      return {
        label: btn.textContent?.trim() || '',
        menuOpen: !menu.hidden && menuRect.width > 0 && menuRect.height > 0,
        menuAboveFooter: menuRect.bottom <= footerRect.top + 2,
        menuInsideRoot: menuRect.left >= rootRect.left - 1 && menuRect.right <= rootRect.right + 1 && menuRect.top >= rootRect.top - 1,
        itemCount: menu.querySelectorAll('button[data-action]').length,
        visible: btnRect.width > 0 && btnRect.height > 0 && btnStyle.display !== 'none' && btnStyle.visibility !== 'hidden'
      };
    });
    assert(
      posterButtonLayout?.label === '分享海报' && posterButtonLayout.menuOpen && posterButtonLayout.menuAboveFooter && posterButtonLayout.menuInsideRoot && posterButtonLayout.itemCount === 4 && posterButtonLayout.visible,
      `更多菜单或分享海报按钮布局异常: ${JSON.stringify(posterButtonLayout)}`
    );

    const shotMoreOpen = path.join(artifactDir, 'e2e-summary-toc-fixture-more-open.png');
    await page.screenshot({ path: shotMoreOpen, fullPage: false });

    const [posterDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }),
      page.locator('#drawer-footer-more-menu [data-action="export-poster"]').click()
    ]);
    const shotPoster = path.join(artifactDir, 'e2e-summary-toc-fixture-poster.png');
    await posterDownload.saveAs(shotPoster);
    const suggestedFilename = posterDownload.suggestedFilename();
    const posterBuf = fs.readFileSync(shotPoster);
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const isPng = posterBuf.length > 24 && posterBuf.subarray(0, 8).equals(pngSignature);
    const posterWidth = isPng ? posterBuf.readUInt32BE(16) : 0;
    const posterHeight = isPng ? posterBuf.readUInt32BE(20) : 0;
    assert(isPng, `下载的分享海报不是有效 PNG: bytes=${posterBuf.length}`);
    assert(posterWidth === 1080 && posterHeight === 1440, `分享海报尺寸异常: ${posterWidth}×${posterHeight}`);
    assert(posterBuf.length > 30000, `分享海报文件过小，可能为空白画布: bytes=${posterBuf.length}`);
    assert(suggestedFilename.includes('分享海报') && suggestedFilename.endsWith('.png'), `下载文件名异常: ${suggestedFilename}`);
    await page.waitForTimeout(260);
    const shotPosterFooter = path.join(artifactDir, 'e2e-summary-toc-fixture-footer.png');
    await page.screenshot({ path: shotPosterFooter, fullPage: false });

    console.log('  toc initial:', initialToc);
    console.log('  toc afterJump:', afterJump, '| backToTop:', scrollTopAfterBack);
    console.log('  screenshots:', shotTocOpen, '|', shotTocJumped);
    console.log(
      '  poster:',
      JSON.stringify({ ...posterButtonLayout, suggestedFilename, posterWidth, posterHeight, posterBytes: posterBuf.length })
    );
    console.log('  synthetic fixture poster (not a product-quality poster):', shotPoster);
    console.log('  [PASS] 合成夹具的目录弹窗、一键直达、零误滚外层页、回顶与导出链路全部通过！');
    return { shotTocOpen, shotTocJumped, shotPoster, shotPosterFooter };
  });
}

/**
 * 用从本机 Edge 历史导出的真实 Andows 总结走完整界面链路：
 * 真实扩展上下文预置历史 → 点击 B 站视频页挂载按钮 → 校验抽屉展示的是真实正文
 * → 实际点击「分享海报」并检查下载的 1080×1440 PNG。
 *
 * 这里不再生成任何演示摘要；海报内容由下游 renderSummaryPoster 从真实 markdown 提炼。
 */
async function testRealHistoryPoster() {
  console.log('\n[7/7] 真实 Edge 已保存真实历史 → 界面导出分享海报回归...');
  assert(
    ANDOWS_REAL_HISTORY.key === 'BV1jNC1zUEaf#p1::standard' &&
      ANDOWS_REAL_HISTORY.markdown.length === 1109 &&
      ANDOWS_REAL_HISTORY.markdown.includes('轻量化开源项目 Andows') &&
      ANDOWS_REAL_HISTORY.markdown.includes('评论区勘误 / 课代表补充') &&
      !/(亮点总结要点|详细展开该章节|人工合成)/.test(ANDOWS_REAL_HISTORY.markdown),
    '真实历史夹具被替换或不是预期的 Andows 原始总结'
  );

  return withEdgeContext('real-history-poster', async (ctx) => {
    let sw = ctx.serviceWorkers()[0];
    if (!sw) {
      sw = await ctx.waitForEvent('serviceworker', { timeout: 10000 });
    }
    const extId = new URL(sw.url()).hostname;

    // 1. 使用实际保存的 markdown / 模型名 / token 用量 / 视频元数据，仅刷新时间戳。
    const seedPage = await ctx.newPage();
    await seedPage.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'load', timeout: 20000 });
    await seedPage.evaluate(async (record) => {
      await chrome.storage.local.set({ bili_ai_summary_history_v1: [record] });
    }, { ...ANDOWS_REAL_HISTORY, updatedAt: Date.now() });
    await seedPage.close();

    // 2. 打开真实 B 站视频页，点击扩展按钮，等真实历史被恢复并渲染。
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(TEST_VIDEO_URL, { waitUntil: 'load', timeout: 45000 });
    const mountDeadline = Date.now() + 18000;
    let mounted = false;
    while (Date.now() < mountDeadline) {
      mounted = await page.evaluate(() => Boolean(document.getElementById('bili-ai-summary-trigger-btn')));
      if (mounted) break;
      await page.waitForTimeout(350);
    }
    assert(mounted, '真实历史海报用例：B 站视频页未挂载扩展按钮');
    await page.waitForTimeout(500);
    await page.click('#bili-ai-summary-trigger-btn');
    await page.waitForFunction(
      () => {
        const shadow = document.getElementById('bili-ai-summary-drawer-host')?.shadowRoot;
        const md = shadow?.querySelector('#drawer-body .markdown-body');
        return Boolean(md && md.textContent?.includes('轻量化开源项目 Andows'));
      },
      null,
      { timeout: 15000 }
    );
    await page.waitForTimeout(450);

    // 3. 证明屏幕上展示的是实际保存的正文，而不是合成 filler。
    const realView = await page.evaluate(() => {
      const shadow = document.getElementById('bili-ai-summary-drawer-host')?.shadowRoot;
      const body = shadow?.getElementById('drawer-body');
      const md = body?.querySelector('.markdown-body');
      const text = (md?.textContent || '').replace(/\s+/g, ' ').trim();
      const headings = md ? Array.from(md.querySelectorAll('h2')).map((h) => h.textContent?.replace(/\s+/g, ' ').trim()) : [];
      const exportBtn = shadow?.querySelector('[data-action="export-poster"]');
      return {
        bodyLength: text.length,
        headings,
        hasAndows: text.includes('自行开发了轻量化开源项目 Andows'),
        hasInstall: text.includes('双击后直接快速安装并迅速启动'),
        hasEclipses: text.includes('评论区勘误 / 课代表补充'),
        hasFakeFiller: /亮点总结要点|详细展开该章节|人工合成/.test(text),
        exportLabel: exportBtn?.textContent?.trim() || '',
        bodyScrollHeight: body?.scrollHeight || 0,
        bodyClientHeight: body?.clientHeight || 0
      };
    });
    assert(realView.hasAndows && realView.hasInstall && realView.hasEclipses, `抽屉未展示真实保存的 Andows 正文: ${JSON.stringify(realView)}`);
    assert(!realView.hasFakeFiller, `抽屉仍显示合成测试文字: ${JSON.stringify(realView)}`);
    assert(
      realView.headings.length === 5 &&
        realView.headings.includes('核心摘要') &&
        realView.headings.includes('主要内容') &&
        realView.headings.includes('亮点与总结') &&
        realView.headings.includes('评论区勘误 / 课代表补充（可选）') &&
        realView.headings.includes('广告 / 恰饭片段提醒（可选）'),
      `真实正文的五个章节未完整渲染: ${JSON.stringify(realView.headings)}`
    );
    assert(realView.exportLabel === '分享海报', `真实历史抽屉缺少分享海报按钮: ${realView.exportLabel}`);
    assert(realView.bodyScrollHeight > realView.bodyClientHeight, `真实正文未超出一屏，无法确认完整滚动展示: ${JSON.stringify(realView)}`);

    const shotDrawer = path.join(artifactDir, 'e2e-real-history-drawer.png');
    await page.screenshot({ path: shotDrawer, fullPage: false });

    // 4. 打开「更多 ▾」菜单并实际点击 UI 导出，校验下载文件（写回主海报产物路径）。
    await page.locator('#drawer-footer-more-btn').click();
    await page.waitForTimeout(160);
    const shotRealMoreOpen = path.join(artifactDir, 'e2e-real-history-more-open.png');
    await page.screenshot({ path: shotRealMoreOpen, fullPage: false });
    const [posterDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }),
      page.locator('#drawer-footer-more-menu [data-action="export-poster"]').click()
    ]);
    const shotPoster = path.join(artifactDir, 'e2e-summary-poster.png');
    await posterDownload.saveAs(shotPoster);
    const suggestedFilename = posterDownload.suggestedFilename();
    const posterBuf = fs.readFileSync(shotPoster);
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const isPng = posterBuf.length > 24 && posterBuf.subarray(0, 8).equals(pngSignature);
    const posterWidth = isPng ? posterBuf.readUInt32BE(16) : 0;
    const posterHeight = isPng ? posterBuf.readUInt32BE(20) : 0;
    const sha256 = createHash('sha256').update(posterBuf).digest('hex');
    assert(isPng, `真实历史下载的分享海报不是有效 PNG: bytes=${posterBuf.length}`);
    assert(posterWidth === 1080 && posterHeight === 1440, `真实历史分享海报尺寸异常: ${posterWidth}×${posterHeight}`);
    assert(posterBuf.length > 30000, `真实历史分享海报文件过小，可能为空白画布: bytes=${posterBuf.length}`);
    assert(
      suggestedFilename.includes('Andows') && suggestedFilename.includes('分享海报') && suggestedFilename.endsWith('.png'),
      `真实历史下载文件名异常: ${suggestedFilename}`
    );
    assert(!suggestedFilename.includes('夹具'), `真实历史导出误用了合成夹具标题: ${suggestedFilename}`);
    await page.waitForTimeout(260);
    const shotPosterFooter = path.join(artifactDir, 'e2e-summary-poster-footer.png');
    await page.screenshot({ path: shotPosterFooter, fullPage: false });

    console.log('  real history view:', JSON.stringify(realView));
    console.log('  screenshots:', shotDrawer, '|', shotPosterFooter);
    console.log(
      '  real poster:',
      JSON.stringify({ suggestedFilename, posterWidth, posterHeight, posterBytes: posterBuf.length, sha256 })
    );
    console.log('  real poster file:', shotPoster);
    console.log('  [PASS] 真实保存历史的抽屉渲染与 UI 海报导出完成（PNG 内容需目视验收）！');
    return { shotDrawer, shotPoster, shotPosterFooter };
  });
}

(async () => {
  try {
    const only = new Set(
      (process.env.E2E_ONLY || '')
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
    );
    const selected = only.size ? E2E_CASES.filter(([name]) => only.has(name)) : E2E_CASES;
    if (selected.length === 0) {
      throw new Error(`E2E_ONLY 未匹配任何用例，可选值: ${E2E_CASES.map(([name]) => name).join(', ')}`);
    }
    for (const [, runCase] of selected) {
      await runCase();
    }
    console.log(`\n[ALL E2E PASSED] 真实 Microsoft Edge ${selected.length} 项端到端回归测试全部通过！`);
  } catch (err) {
    console.error('\n[E2E FAILED]', err);
    process.exit(1);
  }
})();
