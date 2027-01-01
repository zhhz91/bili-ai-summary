/**
 * 真实浏览器（Edge + Playwright）顶部工具区自动隐藏探针。
 * 直接打包 src 源码与样式，驱动真实 Shadow DOM 指针/滚轮/键盘焦点，不依赖 dist。
 * 用法：node tests/ui-chrome-autohide.probe.mjs
 * 可选：设置 AUTOHIDE_SHOTS_DIR 保存宽/窄屏收起前后截图供人工复核。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-chrome-probe-'));
const outFile = path.join(tmpDir, 'drawer-bundle.js');
const shotDir = process.env.AUTOHIDE_SHOTS_DIR ? path.resolve(process.env.AUTOHIDE_SHOTS_DIR) : '';
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

const inlineCssPlugin = {
  name: 'inline-css',
  setup(b) {
    b.onResolve({ filter: /\?inline$/ }, (args) => ({ path: args.path, namespace: 'inline-css' }));
    b.onLoad({ filter: /.*/, namespace: 'inline-css' }, (args) => {
      const clean = args.path.replace(/\?inline$/, '');
      const filePath = clean.startsWith('.')
        ? path.resolve(path.dirname(path.join(rootDir, 'src/content/__probe__')), clean)
        : path.resolve(rootDir, 'node_modules', clean);
      return { contents: `export default ${JSON.stringify(fs.readFileSync(filePath, 'utf8'))};`, loader: 'js' };
    });
  }
};

await build({
  stdin: {
    contents: ["import { SummaryDrawer } from './src/content/drawer.ts';", 'window.__ui = { SummaryDrawer };'].join('\n'),
    resolveDir: rootDir,
    loader: 'ts'
  },
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  outfile: outFile,
  plugins: [inlineCssPlugin],
  logLevel: 'silent'
});

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#eef2f7;min-height:3000px"><div style="padding:40px;font:16px/1.6 sans-serif;color:#334155">自动隐藏测试背景页</div></body></html>`);
  await page.addScriptTag({ path: outFile });

  await page.evaluate(() => {
    const paragraph =
      '长视频中的关键概念需要分步骤理解：先确认输入与目标，再检查中间过程是否符合约束，最后用小例子验证结论。逐字稿里的时间点与口述结论要分开记录，避免把举例误当成普遍规律。';
    const sections = Array.from({ length: 12 }, (_, i) => {
      const n = i + 1;
      return [
        `## 第${n}节 知识点${n}`,
        '',
        `${paragraph}${paragraph}`,
        '',
        `- **来自第 ${n} 节的要点**：记录原始时间点、前提和限制条件，再把结论整理成可复习的检查清单。`,
        `- **补充说明 ${n}**：遇到相互矛盾的材料时，保留原始证据并标注差异，不要只摘抄一句结论。`,
        '',
        '> 这一节留一道思考题：如果条件改变，原来的结论还成立吗？请回到字幕定位具体片段。',
        ''
      ].join('\n');
    }).join('\n');
    window.__longMarkdown = `# 长视频课堂笔记：自动隐藏顶部工具栏\n\n${sections}`;

    const calls = [];
    const callbacks = new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          return (...args) => {
            calls.push([prop, ...args]);
            if (prop === 'onSaveEditedMarkdown') return Promise.resolve(true);
            return undefined;
          };
        }
      }
    );
    window.__calls = calls;
    const ctx = {
      bvid: 'BVCHROMETEST',
      aid: 1,
      cid: 1,
      page: 1,
      totalPages: 1,
      title: '长视频课堂笔记：自动隐藏顶部工具栏，把纵向空间留给正文',
      ownerName: '测试UP',
      duration: 1800,
      partTitle: '完整课程',
      desc: '',
      tname: '',
      source: 'subtitle',
      subtitleCount: 64,
      subtitles: [
        { from: 0, to: 4, content: '第一段字幕用于构造来源标签' },
        { from: 4, to: 8, content: '第二段字幕用于构造来源标签' }
      ],
      comments: [],
      truncated: false,
      isLoggedIn: true,
      formattedContent: 'x'
    };
    const d = new window.__ui.SummaryDrawer(callbacks);
    window.__drawer = d;
    window.__shadow = () => document.getElementById('bili-ai-summary-drawer-host').shadowRoot;
    d.mount();
    d.open();
    d.setProfiles([{ id: 'p1', name: 'P1', baseUrl: 'http://localhost:1', apiKey: 'k', model: 'm' }], 'p1');
    d.setContext(ctx);
    d.setState({
      kind: 'done',
      markdown: window.__longMarkdown,
      durationMs: 3200,
      usage: { promptTokens: 1200, completionTokens: 2400, totalTokens: 3600 },
      modelLabel: '测试模型'
    });
    window.__metrics = () => {
      const sh = window.__shadow();
      const root = sh.querySelector('.drawer-root');
      const chrome = sh.querySelector('#drawer-top-chrome');
      const inner = sh.querySelector('.drawer-top-chrome-inner');
      const body = sh.querySelector('#drawer-body');
      const peek = sh.querySelector('#drawer-chrome-peek');
      const hideBtn = sh.querySelector('#drawer-chrome-hide-btn');
      const zone = sh.querySelector('#drawer-chrome-reveal-zone');
      const tocTop = sh.querySelector('#drawer-toc-top');
      const regenBtn = sh.querySelector('#drawer-footer-actions [data-action="regenerate"]');
      const moreBtn = sh.querySelector('#drawer-footer-more-btn');
      const tabsWrap = sh.querySelector('.footer-tab-group');
      const footer = sh.querySelector('.drawer-footer');
      const themeBtn = sh.querySelector('#drawer-theme-btn');
      const stats = sh.querySelector('#drawer-footer-stats');
      const metaBar = sh.querySelector('#drawer-meta-bar');
      const rect = chrome.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      const topRect = tocTop.getBoundingClientRect();
      const regenRect = regenBtn ? regenBtn.getBoundingClientRect() : null;
      const moreRect = moreBtn ? moreBtn.getBoundingClientRect() : null;
      const tabsRect = tabsWrap ? tabsWrap.getBoundingClientRect() : null;
      const footerRect = footer ? footer.getBoundingClientRect() : null;
      const statsRect = stats.getBoundingClientRect();
      const peekRect = peek.getBoundingClientRect();
      const hideRect = hideBtn.getBoundingClientRect();
      return {
        collapsed: root.classList.contains('chrome-collapsed'),
        manualHidden: root.classList.contains('chrome-manual-hidden'),
        scrollTop: Math.round(body.scrollTop),
        maxScroll: Math.round(body.scrollHeight - body.clientHeight),
        clientHeight: Math.round(body.clientHeight),
        chromeHeight: Math.round(rect.height * 10) / 10,
        chromeTop: Math.round(rect.top * 10) / 10,
        peekDisplay: getComputedStyle(peek).display,
        zoneDisplay: getComputedStyle(zone).display,
        visibility: getComputedStyle(inner).visibility,
        pointerEvents: getComputedStyle(chrome).pointerEvents,
        opacity: getComputedStyle(chrome).opacity,
        inert: chrome.hasAttribute('inert'),
        ariaHidden: chrome.getAttribute('aria-hidden'),
        paddingTop: Math.round(parseFloat(getComputedStyle(body).paddingTop) * 10) / 10,
        activeId: sh.activeElement?.id || '',
        tocOpen: sh.querySelector('#drawer-nav-popover').classList.contains('open'),
        tocVisible: Boolean(sh.querySelector('#drawer-nav-ear') && getComputedStyle(sh.querySelector('#drawer-nav-ear')).display !== 'none'),
        tocCount: sh.querySelectorAll('#drawer-nav-popover button[data-toc-id]').length,
        peekBg: getComputedStyle(peek).backgroundColor,
        peekColor: getComputedStyle(peek).color,
        peekLabel: peek.textContent?.trim() || '',
        peekPressed: peek.getAttribute('aria-pressed'),
        peekWidth: Math.round(peekRect.width * 10) / 10,
        peekLeft: Math.round(peekRect.left * 10) / 10,
        peekRight: Math.round(peekRect.right * 10) / 10,
        hideBtnText: hideBtn.textContent?.trim() || '',
        hideBtnDisplay: getComputedStyle(hideBtn).display,
        hideBtnWidth: Math.round(hideRect.width * 10) / 10,
        hideBtnLeft: Math.round(hideRect.left * 10) / 10,
        hideBtnRight: Math.round(hideRect.right * 10) / 10,
        rootLeft: Math.round(rootRect.left * 10) / 10,
        rootRight: Math.round(rootRect.right * 10) / 10,
        chromeWidth: Math.round(rect.width * 10) / 10,
        topRight: Math.round(topRect.right * 10) / 10,
        topText: tocTop.textContent?.trim() || '',
        topAriaLabel: tocTop.getAttribute('aria-label') || '',
        topWidth: Math.round(topRect.width * 10) / 10,
        topHeight: Math.round(topRect.height * 10) / 10,
        topLeft: Math.round(topRect.left * 10) / 10,
        topTop: Math.round(topRect.top * 10) / 10,
        topBottom: Math.round(topRect.bottom * 10) / 10,
        topInFooter: Boolean(tocTop.closest('.drawer-footer')),
        topInTocBar: Boolean(tocTop.closest('#drawer-toc-bar')),
        topVisible: topRect.width > 0 && topRect.height > 0 && getComputedStyle(tocTop).display !== 'none' && getComputedStyle(tocTop).visibility !== 'hidden' && getComputedStyle(tocTop).pointerEvents !== 'none',
        tabsInFooter: Boolean(tabsWrap && tabsWrap.closest('.drawer-footer') && sh.querySelectorAll('.control-bar .tab-group').length === 0),
        tabsRight: tabsRect ? Math.round(tabsRect.right * 10) / 10 : null,
        hasThemeBtn: Boolean(themeBtn),
        footerHeight: footerRect ? Math.round(footerRect.height * 10) / 10 : 0,
        regenLeft: regenRect ? Math.round(regenRect.left * 10) / 10 : null,
        regenTop: regenRect ? Math.round(regenRect.top * 10) / 10 : null,
        regenBottom: regenRect ? Math.round(regenRect.bottom * 10) / 10 : null,
        moreLeft: moreRect ? Math.round(moreRect.left * 10) / 10 : null,
        moreRight: moreRect ? Math.round(moreRect.right * 10) / 10 : null,
        moreTop: moreRect ? Math.round(moreRect.top * 10) / 10 : null,
        topBg: getComputedStyle(tocTop).backgroundColor,
        topColor: getComputedStyle(tocTop).color,
        statsText: stats ? stats.textContent?.trim() || '' : '',
        statsInFooter: Boolean(stats && stats.closest('.drawer-footer')),
        controlBarCount: sh.querySelectorAll('.control-bar').length,
        statsVisible: statsRect.width > 0 && statsRect.height > 0 && getComputedStyle(stats).display !== 'none' && getComputedStyle(stats).visibility !== 'hidden',
        statsLeft: Math.round(statsRect.left * 10) / 10,
        statsRight: Math.round(statsRect.right * 10) / 10,
        statsTop: Math.round(statsRect.top * 10) / 10,
        statsBottom: Math.round(statsRect.bottom * 10) / 10,
        footerTop: footerRect ? Math.round(footerRect.top * 10) / 10 : 0,
        footerBottom: footerRect ? Math.round(footerRect.bottom * 10) / 10 : 0,
        modeBarTop: Math.round(sh.querySelector('#drawer-summary-mode-bar').getBoundingClientRect().top * 10) / 10,
        footerStatsCount: sh.querySelectorAll('#drawer-footer-stats, .footer-stats').length,
        metaBadgeCount: metaBar.querySelectorAll('.meta-badges, .pill').length,
        metaText: metaBar.textContent?.replace(/\s+/g, ' ').trim() || '',
        headingTops: [...body.querySelectorAll('h2')].slice(0, 12).map((el) => Math.round(el.getBoundingClientRect().top * 10) / 10)
      };
    };
  });

  const wait = (ms) => page.waitForTimeout(ms);
  const metrics = () => page.evaluate(() => window.__metrics());
  const anchorDrift = (a, b) => Math.max(...a.headingTops.map((top, i) => Math.abs(top - b.headingTops[i])));
  const shot = async (name) => {
    if (shotDir) await page.screenshot({ path: path.join(shotDir, name) });
  };
  const peekPoint = [1220, 15];
  const bodyPoint = [1200, 500];

  // ============ 1. 初始状态：完整顶部区可见，正文可滚动 ============
  await wait(350);
  const initial = await metrics();
  check(
    'initial: 顶部工具区完整展开且可滚动',
    !initial.collapsed && initial.chromeHeight > 140 && initial.maxScroll > 1000 && initial.peekDisplay === 'none' && initial.paddingTop === 16,
    JSON.stringify(initial)
  );
  check('toc: 长笔记生成多节目录', initial.tocVisible && initial.tocCount >= 6, `count=${initial.tocCount}`);
  check(
    'toc: 回顶图标按钮含无障碍标签且点击面积达标',
    initial.topAriaLabel === '回到顶部' && initial.topWidth >= 24 && initial.topHeight >= 24 && initial.topInFooter,
    JSON.stringify({ ariaLabel: initial.topAriaLabel, width: initial.topWidth, height: initial.topHeight, inFooter: initial.topInFooter })
  );
  check(
    'footer-scheme-a: 视图标签已移到底栏左侧、暗色按钮已移除，单行排列回顶/重新生成/更多',
    initial.topInFooter && !initial.topInTocBar && initial.tabsInFooter && !initial.hasThemeBtn && initial.footerHeight <= 48 && initial.tabsRight !== null && initial.regenLeft !== null && initial.moreLeft !== null && initial.topLeft >= initial.tabsRight - 1 && initial.topLeft < initial.regenLeft && initial.regenLeft < initial.moreLeft && initial.moreRight <= initial.rootRight + 1 && Math.abs(initial.topTop - initial.regenTop) <= 2 && Math.abs(initial.topBottom - initial.regenBottom) <= 2,
    JSON.stringify({ inFooter: initial.topInFooter, tabsInFooter: initial.tabsInFooter, hasThemeBtn: initial.hasThemeBtn, footerH: initial.footerHeight, tabsRight: initial.tabsRight, top: [initial.topLeft, initial.topRight], regenLeft: initial.regenLeft, more: [initial.moreLeft, initial.moreRight], rootRight: initial.rootRight })
  );
  check(
    'usage: 顶部控制条已移除，字数与 token 已移至底栏中间不重叠',
    initial.statsInFooter && initial.controlBarCount === 0 && initial.statsVisible && /\d+\s*字/.test(initial.statsText) && /3600 tokens/.test(initial.statsText) && initial.footerStatsCount === 1 && initial.statsLeft >= initial.tabsRight - 1 && initial.statsRight <= initial.topLeft + 1 && initial.statsTop >= initial.footerTop && initial.statsBottom <= initial.footerBottom + 0.5,
    JSON.stringify({ text: initial.statsText, inFooter: initial.statsInFooter, controlBarCount: initial.controlBarCount, tabsRight: initial.tabsRight, stats: [initial.statsLeft, initial.statsRight], topLeft: initial.topLeft, footerY: [initial.footerTop, initial.footerBottom] })
  );
  check(
    'meta: 普通视频标题栏不再显示字幕来源/UP主/时长等辅助徽章行',
    initial.metaBadgeCount === 0 && initial.metaText === '长视频课堂笔记：自动隐藏顶部工具栏，把纵向空间留给正文',
    JSON.stringify({ badges: initial.metaBadgeCount, text: initial.metaText })
  );
  const metaVariants = await page.evaluate(() => {
    const d = window.__drawer;
    const bar = () => window.__shadow().querySelector('#drawer-meta-bar');
    const read = () => ({
      badges: bar().querySelectorAll('.meta-badges, .pill').length,
      text: bar().textContent?.replace(/\s+/g, ' ').trim() || '',
      actions: bar().querySelectorAll('[data-action="return-current-video"]').length
    });
    d.setForeignHistory(true);
    const foreign = read();
    d.setForeignHistory(false);
    d.setSpecialReport({ kind: 'series', title: '系列课程总纲测试标题', badge: '系列课程总纲（3 集）', subtitle: 'UP 主：测试UP' });
    const special = read();
    d.setSpecialReport(null);
    return { foreign, special };
  });
  check(
    'meta: 历史回看仍可一键返回当前视频，且特殊报告同样只保留标题行',
    metaVariants.foreign.actions === 1 && metaVariants.foreign.badges === 0 && metaVariants.foreign.text.includes('返回当前视频') && metaVariants.special.badges === 0 && metaVariants.special.text === '系列课程总纲测试标题',
    JSON.stringify(metaVariants)
  );
  await page.mouse.move(...bodyPoint);
  await shot('01-width440-expanded.png');

  // ============ 2. 真实滚轮向下：顶部收起，正文可见高度增加 ============
  await page.mouse.wheel(0, 700);
  await wait(420);
  const collapsed = await metrics();
  const heightGain = collapsed.clientHeight - initial.clientHeight;
  check(
    'scroll-down: 向下滚动后顶部 chrome 自动收起',
    collapsed.collapsed && collapsed.scrollTop > 300 && collapsed.chromeHeight <= 0.5 && collapsed.chromeTop <= 0.5,
    JSON.stringify(collapsed)
  );
  check(
    'scroll-down: 正文视口实际增高，顶部工具区释放纵向空间',
    heightGain >= 120 && collapsed.paddingTop === 16 && collapsed.chromeHeight <= 0.5,
    `gain=${heightGain}px before=${initial.clientHeight} after=${collapsed.clientHeight} chrome=${initial.chromeHeight}->${collapsed.chromeHeight}`
  );
  // 滚轮本身应把正文上移 700px；收起顶栏只能补偿视口变化，不能在这 700px 之外再多跳。
  const collapseDrift = anchorDrift({ headingTops: initial.headingTops.map((top) => top - 700) }, collapsed);
  check(
    'scroll-down: 收起时补偿滚动位置，正在读的正文不在屏幕上跳动',
    collapseDrift <= 1.5 && collapsed.scrollTop <= initial.scrollTop + 700 - initial.chromeHeight + 3,
    `anchorDrift=${collapseDrift}px scrollTop=${initial.scrollTop}->${collapsed.scrollTop} chromeH=${initial.chromeHeight}`
  );
  check(
    'scroll-down: 收起后顶部控件不可交互并脱离无障碍树，小胶囊与顶部热区出现',
    collapsed.inert && collapsed.ariaHidden === 'true' && collapsed.pointerEvents === 'none' && collapsed.visibility === 'hidden' && collapsed.peekDisplay === 'flex' && collapsed.zoneDisplay === 'block',
    JSON.stringify({ inert: collapsed.inert, ariaHidden: collapsed.ariaHidden, visibility: collapsed.visibility, peek: collapsed.peekDisplay })
  );
  check(
    'auto-hide: 自动收起顶部栏后，底栏回到顶部按钮仍可见、可点击',
    collapsed.topVisible && collapsed.topInFooter && collapsed.topBottom <= 900 && collapsed.topTop >= 0 && collapsed.topLeft >= collapsed.rootLeft,
    JSON.stringify({ visible: collapsed.topVisible, top: [collapsed.topLeft, collapsed.topTop, collapsed.topRight, collapsed.topBottom] })
  );
  await shot('02-width440-collapsed.png');

  // 停顿不会误唤出；收起状态稳定
  await wait(650);
  const stableCollapsed = await metrics();
  check('stable: 无操作时保持收起、无回弹', stableCollapsed.collapsed && stableCollapsed.chromeHeight <= 0.5 && stableCollapsed.scrollTop === collapsed.scrollTop);

  // ============ 3. 悬停顶部小胶囊：唤出并保持；移回正文后延迟收起 ============
  await page.mouse.move(...peekPoint);
  await wait(420);
  const hovered = await metrics();
  check(
    'hover-reveal: 鼠标移到顶部小胶囊后工具区重新展开',
    !hovered.collapsed && hovered.chromeHeight >= initial.chromeHeight - 2 && hovered.peekDisplay === 'none' && !hovered.inert && hovered.ariaHidden === null,
    JSON.stringify({ collapsed: hovered.collapsed, chromeH: hovered.chromeHeight, peek: hovered.peekDisplay, inert: hovered.inert })
  );
  const revealDrift = anchorDrift(collapsed, hovered);
  check(
    'hover-reveal: 唤出时补偿滚动位置，正文不被工具区压下去',
    revealDrift <= 1.5 && hovered.scrollTop >= collapsed.scrollTop + hovered.chromeHeight - 2,
    `anchorDrift=${revealDrift}px scrollTop=${collapsed.scrollTop}->${hovered.scrollTop} chromeH=${hovered.chromeHeight}`
  );
  await shot('03-width440-hover-revealed.png');
  await wait(750);
  const stillHovered = await metrics();
  check('hover-hold: 指针停留在顶部区域期间不会自动收起', !stillHovered.collapsed && stillHovered.chromeHeight > 140);

  await page.mouse.move(...bodyPoint);
  await wait(180);
  const justLeft = await metrics();
  check('hover-leave: 刚离开顶部时短暂保留，避免来不及点击', !justLeft.collapsed && justLeft.chromeHeight > 140);
  await wait(720);
  const afterLeave = await metrics();
  check('hover-leave: 鼠标回到正文后约半秒自动再次收起，阅读锚点无偏移', afterLeave.collapsed && afterLeave.chromeHeight <= 0.5 && afterLeave.scrollTop === collapsed.scrollTop && anchorDrift(afterLeave, collapsed) <= 1.5);

  // ============ 4. 向上滚动立即唤出；不误触回弹；再向下滚动再收起 ============
  await page.mouse.wheel(0, -170);
  await wait(430);
  const scrolledUp = await metrics();
  check(
    'scroll-up: 向上滚动立即恢复顶部工具区',
    !scrolledUp.collapsed && scrolledUp.chromeHeight >= initial.chromeHeight - 2 && scrolledUp.scrollTop > collapsed.scrollTop && scrolledUp.scrollTop < collapsed.scrollTop + initial.chromeHeight,
    JSON.stringify({ collapsed: scrolledUp.collapsed, top: scrolledUp.scrollTop, chromeH: scrolledUp.chromeHeight })
  );
  await wait(750);
  const upSettled = await metrics();
  check('scroll-up-stable: 向上唤出后停住，不被布局变化或滚动锚定反噬', !upSettled.collapsed && upSettled.chromeHeight >= initial.chromeHeight - 2 && upSettled.scrollTop === scrolledUp.scrollTop);

  await page.mouse.wheel(0, 170);
  await wait(430);
  const downAgain = await metrics();
  check('scroll-down-again: 再次向下滚动可稳定再次收起，回到同一阅读锚点', downAgain.collapsed && downAgain.scrollTop === collapsed.scrollTop && downAgain.chromeHeight <= 0.5 && anchorDrift(downAgain, collapsed) <= 1.5);

  // ============ 5. 回到顶部后始终展开，指针离开也不会隐藏 ============
  await page.mouse.wheel(0, -5000);
  await wait(650);
  const atTop = await metrics();
  check('top: 滚回顶部后顶部工具区完整展开', !atTop.collapsed && atTop.scrollTop === 0 && atTop.chromeHeight >= initial.chromeHeight - 2);
  await page.mouse.move(1220, 45);
  await wait(100);
  await page.mouse.move(1200, 600);
  await wait(750);
  const topAfterLeave = await metrics();
  check('top: 位于顶部时离开工具区不会隐藏', !topAfterLeave.collapsed && topAfterLeave.scrollTop === 0 && topAfterLeave.chromeHeight > 140);

  // ============ 6. 键盘可达性：焦点进入“顶部栏”胶囊即展开并移到首个控件；焦点在工具区内保持；失焦再收起 ============
  await page.mouse.move(...bodyPoint);
  await page.mouse.wheel(0, 720);
  await wait(430);
  const deepForKeyboard = await metrics();
  check('keyboard-setup: 再次滚动后为收起态', deepForKeyboard.collapsed && deepForKeyboard.scrollTop > 300);
  await page.evaluate(() => window.__shadow().querySelector('#drawer-chrome-peek').focus());
  await wait(430);
  const focused = await metrics();
  check(
    'keyboard: 键盘聚焦“顶部栏”胶囊后自动展开并把焦点交给顶部首个控件',
    !focused.collapsed && focused.chromeHeight > 140 && focused.activeId === 'drawer-profile-select' && anchorDrift(deepForKeyboard, focused) <= 1.5,
    JSON.stringify({ collapsed: focused.collapsed, activeId: focused.activeId, chromeH: focused.chromeHeight, anchorDrift: anchorDrift(deepForKeyboard, focused) })
  );
  await wait(750);
  const focusHeld = await metrics();
  check('keyboard: 焦点仍在工具区内时不会自动收起', !focusHeld.collapsed && focusHeld.activeId === 'drawer-profile-select');
  await page.evaluate(() => window.__shadow().activeElement?.blur?.());
  await wait(200);
  const blurred = await metrics();
  check('keyboard: 焦点移出顶部区域后自动收起、阅读锚点无偏移且正文仍可读', blurred.collapsed && blurred.chromeHeight <= 0.5 && blurred.scrollTop > 300 && anchorDrift(blurred, deepForKeyboard) <= 1.5);

  // ============ 6b. 双模式：执行显式“点击隐藏顶部抽屉”后固定隐藏，悬停 / 上滑 / 聚焦都不自动展开；点胶囊恢复模式一 ============
  await page.evaluate(() => window.__shadow().querySelector('#drawer-body').scrollTo({ top: 0, behavior: 'instant' }));
  await wait(450);
  await page.mouse.move(...bodyPoint);
  const manualReady = await metrics();
  check(
    'manual-entry: 展开时有明确可见的手动隐藏按钮',
    !manualReady.collapsed && !manualReady.manualHidden && manualReady.hideBtnDisplay !== 'none' && manualReady.hideBtnText === '点击隐藏顶部抽屉' && manualReady.hideBtnWidth > 100 && manualReady.hideBtnLeft >= manualReady.rootLeft && manualReady.hideBtnRight <= manualReady.rootRight,
    JSON.stringify({ text: manualReady.hideBtnText, width: manualReady.hideBtnWidth, left: manualReady.hideBtnLeft, right: manualReady.hideBtnRight })
  );
  await page.locator('#drawer-chrome-hide-btn').click();
  await wait(450);
  const manualTop = await metrics();
  check(
    'manual-hide: 点击后固定隐藏，顶部控件 inert，焦点与主操作入口交给常驻胶囊',
    manualTop.manualHidden && manualTop.collapsed && manualTop.chromeHeight <= 0.5 && manualTop.inert && manualTop.ariaHidden === 'true' && manualTop.pointerEvents === 'none' && manualTop.activeId === 'drawer-chrome-peek' && manualTop.peekDisplay === 'flex' && manualTop.peekLabel === '顶部栏 · 点击恢复' && manualTop.peekPressed === 'true' && manualTop.zoneDisplay === 'none',
    JSON.stringify({ manual: manualTop.manualHidden, collapsed: manualTop.collapsed, active: manualTop.activeId, label: manualTop.peekLabel, pressed: manualTop.peekPressed, zone: manualTop.zoneDisplay })
  );
  check(
    'manual-hide: 主动固定隐藏顶部栏后，底栏回到顶部按钮仍然可见且在重新生成按钮左侧',
    manualTop.topVisible && manualTop.topInFooter && manualTop.topLeft < manualTop.regenLeft && manualTop.topLeft >= manualTop.rootLeft && manualTop.topBottom <= 900,
    JSON.stringify({ visible: manualTop.topVisible, top: [manualTop.topLeft, manualTop.topTop, manualTop.topRight, manualTop.topBottom], regenLeft: manualTop.regenLeft })
  );
  await shot('06-width440-manual-hidden.png');

  // 悬停胶囊、等待、失焦/重新聚焦均不得自动展开
  await page.mouse.move(...peekPoint);
  await wait(520);
  const manualHovered = await metrics();
  check(
    'manual-hover-blocked: 指针移到顶部胶囊上也保持固定隐藏，不自动唤出',
    manualHovered.manualHidden && manualHovered.collapsed && manualHovered.chromeHeight <= 0.5 && manualHovered.peekDisplay === 'flex' && manualHovered.zoneDisplay === 'none' && manualHovered.activeId === 'drawer-chrome-peek',
    JSON.stringify({ collapsed: manualHovered.collapsed, chromeH: manualHovered.chromeHeight, peek: manualHovered.peekDisplay, zone: manualHovered.zoneDisplay })
  );
  await wait(700);
  const manualSettled = await metrics();
  check('manual-hover-stable: 停留与停顿不会破坏固定隐藏状态', manualSettled.manualHidden && manualSettled.collapsed && manualSettled.chromeHeight <= 0.5 && manualSettled.activeId === 'drawer-chrome-peek');
  await page.evaluate(() => window.__shadow().querySelector('#drawer-chrome-peek').blur());
  await wait(120);
  await page.evaluate(() => window.__shadow().querySelector('#drawer-chrome-peek').focus());
  await wait(520);
  const manualRefocused = await metrics();
  check(
    'manual-focus-blocked: 固定隐藏时键盘焦点重新进入胶囊也不会自动展开（需明确激活）',
    manualRefocused.manualHidden && manualRefocused.collapsed && manualRefocused.chromeHeight <= 0.5 && manualRefocused.activeId === 'drawer-chrome-peek',
    JSON.stringify({ collapsed: manualRefocused.collapsed, active: manualRefocused.activeId })
  );

  // 向下、向上、滚回顶部均不唤出
  await page.mouse.move(...bodyPoint);
  await page.mouse.wheel(0, 700);
  await wait(450);
  const manualDown = await metrics();
  check(
    'manual-scroll-down: 固定隐藏下正文正常向下滚动，顶部保持收起',
    manualDown.manualHidden && manualDown.collapsed && manualDown.chromeHeight <= 0.5 && manualDown.scrollTop > 500 && manualDown.zoneDisplay === 'none',
    JSON.stringify({ scrollTop: manualDown.scrollTop, collapsed: manualDown.collapsed })
  );
  await page.mouse.wheel(0, -240);
  await wait(500);
  const manualUp = await metrics();
  check(
    'manual-scroll-up-blocked: 固定隐藏下向上滚动（远离顶部）不唤出顶部',
    manualUp.manualHidden && manualUp.collapsed && manualUp.chromeHeight <= 0.5 && manualUp.scrollTop < manualDown.scrollTop && manualUp.scrollTop > 100 && manualUp.peekDisplay === 'flex',
    JSON.stringify({ from: manualDown.scrollTop, to: manualUp.scrollTop, collapsed: manualUp.collapsed })
  );
  // 主动隐藏顶部栏时，直接点击底栏「回到顶部」也应回到正文顶部，且不破坏固定隐藏模式。
  await page.locator('#drawer-toc-top').click();
  await page.waitForFunction(() => Math.round(window.__shadow().querySelector('#drawer-body')?.scrollTop || 0) <= 5, null, { timeout: 2500 });
  await wait(500);
  const manualAtTop = await metrics();
  check(
    'manual-top-button: 顶部主动隐藏时，底栏回到顶部按钮可把正文滚回顶部，且顶部仍保持固定隐藏',
    manualAtTop.manualHidden && manualAtTop.collapsed && manualAtTop.chromeHeight <= 0.5 && manualAtTop.scrollTop === 0 && manualAtTop.peekDisplay === 'flex' && manualAtTop.topVisible && manualAtTop.activeId === 'drawer-toc-top',
    JSON.stringify({ scrollTop: manualAtTop.scrollTop, collapsed: manualAtTop.collapsed, active: manualAtTop.activeId, topVisible: manualAtTop.topVisible })
  );

  // 键盘激活（Enter）也能恢复，并把焦点交给首个控件，避免固定隐藏成为键盘死路
  await page.evaluate(() => window.__shadow().querySelector('#drawer-chrome-peek').focus());
  await wait(120);
  await page.keyboard.press('Enter');
  await wait(450);
  const kbRestoredFromManual = await metrics();
  check(
    'manual-keyboard-restore: 固定隐藏时按 Enter 激活胶囊，恢复模式一同并聚焦首个控件',
    !kbRestoredFromManual.manualHidden && !kbRestoredFromManual.collapsed && kbRestoredFromManual.chromeHeight >= initial.chromeHeight - 2 && kbRestoredFromManual.activeId === 'drawer-profile-select' && kbRestoredFromManual.peekLabel === '顶部栏' && kbRestoredFromManual.peekPressed === null,
    JSON.stringify({ manual: kbRestoredFromManual.manualHidden, collapsed: kbRestoredFromManual.collapsed, active: kbRestoredFromManual.activeId, label: kbRestoredFromManual.peekLabel })
  );
  // 再固定隐藏一次，继续验证鼠标点击恢复路径
  await page.locator('#drawer-chrome-hide-btn').click();
  await wait(450);

  // 再点击同一常驻胶囊：退出模式二、展开并回到模式一
  await page.locator('#drawer-chrome-peek').click();
  await wait(450);
  const restoredFromManual = await metrics();
  check(
    'manual-click-restore: 再次点击胶囊后展开、恢复自动模式提示且焦点不锁在顶栏',
    !restoredFromManual.manualHidden && !restoredFromManual.collapsed && restoredFromManual.chromeHeight >= initial.chromeHeight - 2 && !restoredFromManual.inert && restoredFromManual.ariaHidden === null && restoredFromManual.activeId === '' && restoredFromManual.peekLabel === '顶部栏' && restoredFromManual.peekPressed === null,
    JSON.stringify({ manual: restoredFromManual.manualHidden, collapsed: restoredFromManual.collapsed, active: restoredFromManual.activeId, label: restoredFromManual.peekLabel, pressed: restoredFromManual.peekPressed })
  );
  await page.mouse.move(...bodyPoint);
  await page.mouse.wheel(0, 720);
  await wait(450);
  const autoAgainDown = await metrics();
  check(
    'manual-restored-auto-down: 恢复模式一后继续向下滚仍会自动收起',
    !autoAgainDown.manualHidden && autoAgainDown.collapsed && autoAgainDown.chromeHeight <= 0.5 && autoAgainDown.peekLabel === '顶部栏' && autoAgainDown.zoneDisplay === 'block',
    JSON.stringify({ manual: autoAgainDown.manualHidden, collapsed: autoAgainDown.collapsed, zone: autoAgainDown.zoneDisplay })
  );

  // 阅读中途手动隐藏：补偿滚动让正文不跳；恢复后锚点仍稳定
  await page.mouse.move(...peekPoint);
  await wait(450);
  await page.mouse.move(...bodyPoint);
  const preDeepManual = await metrics();
  check('manual-deep-setup: 回到自动模式后向上滚动唤出，且读数已偏离顶部', !preDeepManual.manualHidden && !preDeepManual.collapsed && preDeepManual.scrollTop > 300, JSON.stringify({ top: preDeepManual.scrollTop, collapsed: preDeepManual.collapsed }));
  await page.locator('#drawer-chrome-hide-btn').click();
  await wait(450);
  const deepManual = await metrics();
  check(
    'manual-deep-anchor: 阅读中途点击固定隐藏，滚位补偿后当前段落不跳动',
    deepManual.manualHidden && deepManual.collapsed && deepManual.chromeHeight <= 0.5 && deepManual.activeId === 'drawer-chrome-peek' && anchorDrift(preDeepManual, deepManual) <= 1.5,
    `anchorDrift=${anchorDrift(preDeepManual, deepManual)}px top=${preDeepManual.scrollTop}->${deepManual.scrollTop}`
  );
  await page.mouse.move(...bodyPoint);
  await page.mouse.wheel(0, 160);
  await wait(450);
  await page.mouse.wheel(0, -160);
  await wait(450);
  const deepStillHidden = await metrics();
  check('manual-deep-scroll-blocked: 阅读中途固定隐藏后往返滚动仍不唤出', deepStillHidden.manualHidden && deepStillHidden.collapsed && deepStillHidden.chromeHeight <= 0.5);
  await page.locator('#drawer-chrome-peek').click();
  await wait(450);
  const deepRestored = await metrics();
  check(
    'manual-deep-restore: 点击胶囊恢复模式一，展开后段落锚点仍不跳动且焦点不锁在顶栏',
    !deepRestored.manualHidden && !deepRestored.collapsed && deepRestored.chromeHeight >= initial.chromeHeight - 2 && deepRestored.activeId === '' && anchorDrift(preDeepManual, deepRestored) <= 1.5,
    `anchorDrift=${anchorDrift(preDeepManual, deepRestored)}px top=${deepManual.scrollTop}->${deepRestored.scrollTop} chromeH=${deepRestored.chromeHeight}`
  );
  await shot('07-width440-manual-restored.png');
  await page.mouse.move(...bodyPoint);
  await page.mouse.wheel(0, 720);
  await wait(450);
  const afterDeepAutoDown = await metrics();
  check('manual-deep-auto-again: 阅读中途恢复后，模式一自动隐藏依旧生效', !afterDeepAutoDown.manualHidden && afterDeepAutoDown.collapsed && afterDeepAutoDown.chromeHeight <= 0.5);
  // 自动收起顶部栏时直接点底栏回顶按钮：应平滑回到顶部并恢复自动模式下的完整顶栏，
  // 不被第一帧向上滚动触发的顶栏补偿打断。
  await page.locator('#drawer-toc-top').click();
  await page.waitForFunction(() => Math.round(window.__shadow().querySelector('#drawer-body')?.scrollTop || 0) <= 5, null, { timeout: 2500 });
  await wait(500);
  const autoReturnTop = await metrics();
  check(
    'auto-top-button: 自动收起时点底栏回到顶部可真正回顶，并展开顶栏且不残留隐藏模式',
    autoReturnTop.scrollTop === 0 && autoReturnTop.topVisible && autoReturnTop.topInFooter && !autoReturnTop.collapsed && !autoReturnTop.manualHidden && autoReturnTop.chromeHeight >= initial.chromeHeight - 2,
    JSON.stringify({ scrollTop: autoReturnTop.scrollTop, collapsed: autoReturnTop.collapsed, manualHidden: autoReturnTop.manualHidden, chromeH: autoReturnTop.chromeHeight, topVisible: autoReturnTop.topVisible })
  );

  // ============ 7. 章节目录：悬停展开后可打开目录并跳转；指针仍在顶部时不被滚走；离开后收起 ============
  await page.mouse.move(...peekPoint);
  await wait(400);
  await page.locator('#drawer-nav-ear').click();
  await wait(120);
  const tocOpened = await metrics();
  check('toc: 唤出后可打开完整目录且浮层不被顶部容器裁切', tocOpened.tocOpen && !tocOpened.collapsed, JSON.stringify({ open: tocOpened.tocOpen, collapsed: tocOpened.collapsed }));
  const lastTocBtn = page.locator('#drawer-nav-popover button[data-toc-id]').last();
  const tocBtnCount = await lastTocBtn.count();
  check('toc: 浮层含可点击章节', (await lastTocBtn.isVisible()) && tocBtnCount >= 1, `count=${tocBtnCount}`);
  const beforeJump = await metrics();
  await lastTocBtn.click();
  // 从顶部跳到末尾约 3800px，等平滑滚动完全落定再记录锚点。
  await wait(1600);
  const jumped = await metrics();
  check(
    'toc: 点击后正文跳到较深章节并关闭目录，顶部可顺势收起不挡阅读',
    jumped.scrollTop > beforeJump.scrollTop + 300 && jumped.scrollTop > 1000 && !jumped.tocOpen && (jumped.collapsed ? jumped.chromeHeight <= 0.5 : jumped.chromeHeight > 140),
    JSON.stringify({ from: beforeJump.scrollTop, to: jumped.scrollTop, collapsed: jumped.collapsed, chromeH: jumped.chromeHeight, tocOpen: jumped.tocOpen, active: jumped.activeId })
  );
  await page.mouse.move(...bodyPoint);
  await wait(750);
  const afterTocLeave = await metrics();
  check('toc: 离开顶部后再次自动收起，正文保留跳转位置', afterTocLeave.collapsed && afterTocLeave.scrollTop === jumped.scrollTop && afterTocLeave.chromeHeight <= 0.5);

  // ============ 8. 宽屏（640）与暗色：同样收起并让出空间，胶囊配色保持可读 ============
  await page.evaluate(() => {
    const body = window.__shadow().querySelector('#drawer-body');
    body.scrollTo({ top: 0, behavior: 'instant' });
  });
  await wait(400);
  await page.evaluate(() => {
    window.__drawer.setWidth(640);
    window.__drawer.setDarkTheme(true);
  });
  await wait(400);
  await page.mouse.move(1160, 500);
  const wideInitial = await metrics();
  await shot('04-width640-dark-expanded.png');
  await page.mouse.wheel(0, 720);
  await wait(430);
  const wideCollapsed = await metrics();
  await shot('05-width640-dark-collapsed.png');
  check(
    'wide-dark: 640px 全屏宽屏下仍能自动收起并增加正文高度',
    wideInitial.collapsed === false && wideCollapsed.collapsed && wideCollapsed.chromeHeight <= 0.5 && wideCollapsed.clientHeight - wideInitial.clientHeight >= 120 && wideCollapsed.peekDisplay === 'flex',
    `gain=${wideCollapsed.clientHeight - wideInitial.clientHeight}px chrome=${wideInitial.chromeHeight}->${wideCollapsed.chromeHeight}`
  );
  check(
    'wide-dark: 暗色下“顶部栏”胶囊有实体背景与可读文字，不透明丢失',
    wideCollapsed.peekBg !== 'rgba(0, 0, 0, 0)' && wideCollapsed.peekBg !== 'transparent' && wideCollapsed.peekColor !== wideCollapsed.peekBg,
    `bg=${wideCollapsed.peekBg} color=${wideCollapsed.peekColor}`
  );

  // ============ 9. 窄抽屉（360）：顶部包裹层不得把长目录撑出视口 ============
  await page.evaluate(() => {
    window.__drawer.setWidth(360);
    window.__drawer.setDarkTheme(false);
    window.__shadow().querySelector('#drawer-body').scrollTo({ top: 0, behavior: 'instant' });
  });
  await wait(400);
  const narrow = await metrics();
  check(
    'narrow: 360px 抽屉下顶部工具区不横向溢出，底栏单行不换行且无溢出（窄屏自动隐藏统计）',
    !narrow.collapsed && narrow.chromeHeight > 140 && narrow.chromeWidth <= 361 && narrow.topInFooter && narrow.tabsInFooter && !narrow.hasThemeBtn && narrow.controlBarCount === 0 && !narrow.statsVisible && narrow.footerHeight <= 48 && narrow.topVisible && narrow.topLeft >= narrow.tabsRight - 1 && narrow.topRight <= narrow.rootRight + 1 && narrow.topLeft < narrow.regenLeft && narrow.regenLeft < narrow.moreLeft && narrow.moreRight <= narrow.rootRight + 1 && narrow.hideBtnLeft >= narrow.rootLeft && narrow.hideBtnRight <= narrow.rootRight,
    JSON.stringify({ root: [narrow.rootLeft, narrow.rootRight], chromeWidth: narrow.chromeWidth, footerH: narrow.footerHeight, statsVisible: narrow.statsVisible, tabsRight: narrow.tabsRight, top: [narrow.topLeft, narrow.topRight], regenLeft: narrow.regenLeft, more: [narrow.moreLeft, narrow.moreRight], hideBtn: [narrow.hideBtnLeft, narrow.hideBtnRight] })
  );
  await page.locator('#drawer-chrome-hide-btn').click();
  await wait(450);
  const narrowManual = await metrics();
  await shot('08-width360-manual-hidden.png');
  check(
    'narrow-manual: 360px 下固定隐藏后的恢复胶囊完整可点、不横向溢出，顶部控件保持 inert',
    narrowManual.manualHidden && narrowManual.collapsed && narrowManual.chromeHeight <= 0.5 && narrowManual.peekDisplay === 'flex' && narrowManual.peekLabel === '顶部栏 · 点击恢复' && narrowManual.peekLeft >= narrowManual.rootLeft && narrowManual.peekRight <= narrowManual.rootRight && narrowManual.activeId === 'drawer-chrome-peek',
    JSON.stringify({ root: [narrowManual.rootLeft, narrowManual.rootRight], peek: [narrowManual.peekLeft, narrowManual.peekRight], label: narrowManual.peekLabel, active: narrowManual.activeId })
  );
  await page.locator('#drawer-chrome-peek').click();
  await wait(420);
  const narrowRestored = await metrics();
  check(
    'narrow-restore: 窄屏点击胶囊恢复模式一后顶栏与新增按钮仍在抽屉内，焦点不锁顶栏',
    !narrowRestored.manualHidden && !narrowRestored.collapsed && narrowRestored.chromeHeight >= initial.chromeHeight - 2 && narrowRestored.chromeWidth <= 361 && narrowRestored.peekLabel === '顶部栏' && narrowRestored.activeId === '',
    JSON.stringify({ width: narrowRestored.chromeWidth, height: narrowRestored.chromeHeight, label: narrowRestored.peekLabel, active: narrowRestored.activeId })
  );

  check('no unexpected runtime page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== TOP CHROME AUTO-HIDE PROBE: ${results.length - failed.length}/${results.length} passed ===`);
  if (shotDir) console.log(`Screenshots: ${shotDir}`);
  if (failed.length) {
    for (const f of failed) console.log(`FAILED: ${f.name} ${f.detail}`);
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
