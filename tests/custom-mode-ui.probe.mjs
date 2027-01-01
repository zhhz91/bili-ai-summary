/**
 * 真实 Edge 浏览器探针：模式悬停说明 + 自定义模板选项可见且可点选。
 * 用法：node tests/custom-mode-ui.probe.mjs [screenshot.png]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-custom-ui-'));
const outFile = path.join(tmpDir, 'drawer.js');
const inlineCssPlugin = {
  name: 'inline-css',
  setup(b) {
    b.onResolve({ filter: /\?inline$/ }, (args) => ({ path: args.path, namespace: 'inline-css' }));
    b.onLoad({ filter: /.*/, namespace: 'inline-css' }, (args) => {
      const clean = args.path.replace(/\?inline$/, '');
      const filePath = clean.startsWith('.')
        ? path.resolve(rootDir, 'src/content', clean)
        : path.resolve(rootDir, 'node_modules', clean);
      return {
        contents: `export default ${JSON.stringify(fs.readFileSync(filePath, 'utf8'))};`,
        loader: 'js'
      };
    });
  }
};
await build({
  stdin: {
    contents: "import { SummaryDrawer } from './src/content/drawer.ts'; window.__SummaryDrawer = SummaryDrawer;",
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

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setContent('<!doctype html><html><body style="margin:0;background:#e9eef5"><div style="height:1200px"></div></body></html>');
  await page.addScriptTag({ path: outFile });
  await page.evaluate(() => {
    window.__calls = [];
    const proxy = new Proxy({}, {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined;
        return (...args) => window.__calls.push([prop, ...args]);
      }
    });
    const d = new window.__SummaryDrawer(proxy);
    window.__d = d;
    d.mount();
    d.open();
    d.setProfiles([{ id: 'p1', name: '默认方案', baseUrl: 'https://example.com/v1', apiKey: 'k', model: 'demo-model' }], 'p1');
    d.setMode('standard');
    d.setContext({ bvid: 'BV1test', aid: 1, cid: 1, page: 1, totalPages: 1, title: '测试视频', ownerName: 'up', duration: 120, partTitle: 'p', desc: '', tname: '', source: 'subtitle', subtitleCount: 0, subtitles: [], comments: [], truncated: false, isLoggedIn: false, formattedContent: '' });
    window.__shadow = () => document.getElementById('bili-ai-summary-drawer-host').shadowRoot;
  });
  await page.waitForTimeout(100);

  await page.locator('#drawer-mode-btn').hover();
  await page.waitForTimeout(180);
  const hover = await page.evaluate(() => {
    const sh = window.__shadow();
    const menu = sh.querySelector('#drawer-mode-menu');
    const style = getComputedStyle(menu);
    const items = Array.from(menu.querySelectorAll('.mode-menu-btn')).map((b) => b.innerText.replace(/\s+/g, ' ').trim());
    const anyDetailVisible = Array.from(menu.querySelectorAll('.mode-menu-detail')).some((d) => getComputedStyle(d).visibility === 'visible');
    const hasTip = Boolean(menu.querySelector('.mode-guide-tip'));
    return { opacity: Number(style.opacity), visibility: style.visibility, items, anyDetailVisible, hasTip };
  });
  check('悬停模式按钮时只显示分支模式列表（不提前展开说明、无底部提示）', hover.opacity >= 0.99 && hover.visibility === 'visible' && !hover.anyDetailVisible && !hover.hasTip, JSON.stringify(hover));
  check('默认正常刷视频大类列出 4 种分支模式', hover.items.length === 4 && ['深度总结', '标准总结', '省流总结', '自定义总结'].every((n) => hover.items.some((r) => r.includes(n))), JSON.stringify(hover.items));
  console.log('  分支模式：', hover.items.join(' / '));

  // 下移悬停某具体模式才展开该模式的功能说明
  await page.locator('.mode-menu-btn[data-mode-id="detailed"]').hover();
  await page.waitForTimeout(180);
  const detailHover = await page.evaluate(() => {
    const sh = window.__shadow();
    const details = Array.from(sh.querySelectorAll('.mode-menu-detail'));
    const visible = details.filter((d) => getComputedStyle(d).visibility === 'visible');
    return { count: visible.length, text: visible[0]?.innerText.replace(/\s+/g, ' ').trim() || '' };
  });
  check('下移悬停具体模式时仅展开该模式的功能说明', detailHover.count === 1 && detailHover.text.includes('深度总结'), JSON.stringify(detailHover));

  await page.screenshot({ path: process.argv[2] || path.join(tmpDir, 'hover.png') });
  await page.mouse.move(600, 400);
  await page.waitForTimeout(420);
  const hiddenAfter = await page.evaluate(() => getComputedStyle(window.__shadow().querySelector('#drawer-mode-menu')).visibility);
  check('鼠标移开后分支菜单收起', hiddenAfter === 'hidden', `visibility=${hiddenAfter}`);

  // 真实鼠标切换大类：默认进入学习标准模式；切回正常刷视频时恢复此前选择的标准总结。
  await page.locator('[data-mode-group="study"]').click();
  await page.waitForTimeout(120);
  const studyMode = await page.evaluate(() => {
    const sh = window.__shadow();
    const root = sh.querySelector('.drawer-root');
    const menu = sh.querySelector('#drawer-mode-menu');
    return {
      group: root?.dataset.summaryModeGroup,
      mode: root?.dataset.summaryMode,
      options: Array.from(menu?.querySelectorAll('.mode-menu-btn[data-mode-id]') || []).map((b) => [b.dataset.modeId, b.textContent.trim()]),
      activeGroup: sh.querySelector('.mode-group-btn.active')?.dataset.modeGroup,
      pressed: sh.querySelector('.mode-group-btn[data-mode-group="study"]')?.getAttribute('aria-pressed'),
      calls: window.__calls.filter((c) => c[0] === 'onModeChange').map((c) => c.slice(1))
    };
  });
  check('点击学习模式默认进入标准模式（classroom）', studyMode.group === 'study' && studyMode.mode === 'classroom' && studyMode.activeGroup === 'study' && studyMode.pressed === 'true', JSON.stringify(studyMode));
  check('学习模式子模式只含标准模式与自定义模式', JSON.stringify(studyMode.options.map((o) => o[0])) === JSON.stringify(['classroom', 'custom']), JSON.stringify(studyMode.options));
  check('大类切换回调携带模式与大类', JSON.stringify(studyMode.calls.at(-1)) === JSON.stringify(['classroom', 'study']), JSON.stringify(studyMode.calls));

  await page.locator('[data-mode-group="browse"]').click();
  await page.waitForTimeout(120);
  const backBrowse = await page.evaluate(() => {
    const sh = window.__shadow();
    return {
      group: sh.querySelector('.drawer-root')?.dataset.summaryModeGroup,
      mode: sh.querySelector('.drawer-root')?.dataset.summaryMode,
      options: Array.from(sh.querySelectorAll('#drawer-mode-menu .mode-menu-btn[data-mode-id]')).map((b) => b.dataset.modeId),
      calls: window.__calls.filter((c) => c[0] === 'onModeChange').map((c) => c.slice(1))
    };
  });
  check('正常刷视频切回首回此前标准总结并保留四模式', backBrowse.group === 'browse' && backBrowse.mode === 'standard' && JSON.stringify(backBrowse.options) === JSON.stringify(['detailed', 'standard', 'brief', 'custom']), JSON.stringify(backBrowse));
  check('切回正常刷视频仍由真实点击触发回调', JSON.stringify(backBrowse.calls.at(-1)) === JSON.stringify(['standard', 'browse']), JSON.stringify(backBrowse.calls));

  // 先验证空列表状态：点击自定义不弹确认框、不触发 onModeChange，而是展示空状态与「去设置制作模板」按钮
  await page.locator('#drawer-mode-btn').click();
  await page.waitForTimeout(120);
  const callsBeforeCustom = await page.evaluate(() => window.__calls.filter((c) => c[0] === 'onModeChange').length);
  await page.locator('.mode-menu-btn[data-mode-id="custom"]').click();
  await page.waitForTimeout(120);
  const emptyCustom = await page.evaluate(() => {
    const sh = window.__shadow();
    const bar = sh.querySelector('#drawer-custom-template-bar');
    return {
      hidden: bar.hidden,
      btnCount: bar.querySelectorAll('[data-custom-preset-id]').length,
      hasManageBtn: Boolean(bar.querySelector('[data-custom-bar-action="manage"]')),
      callsAfter: window.__calls.filter((c) => c[0] === 'onModeChange').length,
      text: bar.innerText
    };
  });
  check('未建模板时选自定义只展开模板栏（不提前触发生成）并显示去设置制作按钮', emptyCustom.hidden === false && emptyCustom.btnCount === 0 && emptyCustom.hasManageBtn && emptyCustom.callsAfter === callsBeforeCustom, JSON.stringify(emptyCustom));

  // 注入用户自行创建的 2 个模板后再点选，验证只展示用户模板且点击才触发对应模板回调
  await page.evaluate(() => {
    window.__d.setCustomTemplates([
      { id: 'tpl_eli5', label: '通俗拆解', shortDesc: '用生活比喻讲清技术原理', prompt: '用比喻总结', createdAt: 1, updatedAt: 1 },
      { id: 'tpl_pit', label: '避坑清单', shortDesc: '重点标出踩坑点与排查办法', prompt: '列出避坑点', createdAt: 2, updatedAt: 2 }
    ], 'tpl_eli5');
  });
  await page.waitForTimeout(100);
  const userTpls = await page.evaluate(() => {
    const sh = window.__shadow();
    const bar = sh.querySelector('#drawer-custom-template-bar');
    const buttons = Array.from(bar.querySelectorAll('[data-custom-preset-id]'));
    return {
      labels: buttons.map((b) => b.innerText.trim()),
      desc: sh.querySelector('#drawer-custom-preset-desc').innerText
    };
  });
  check('模板栏仅展示用户自行创建的模板（无内置预设）', JSON.stringify(userTpls.labels) === JSON.stringify(['通俗拆解', '避坑清单']), JSON.stringify(userTpls));

  await page.locator('[data-custom-preset-id="tpl_pit"]').click();
  await page.waitForTimeout(100);
  const picked = await page.evaluate(() => {
    const sh = window.__shadow();
    return {
      calls: window.__calls.filter((c) => c[0] === 'onCustomPromptPresetChange'),
      activeId: sh.querySelector('.custom-preset-btn.active')?.dataset.customPresetId,
      desc: sh.querySelector('#drawer-custom-preset-desc').innerText,
      checked: sh.querySelector('[data-custom-preset-id="tpl_pit"]')?.getAttribute('aria-checked')
    };
  });
  check('真实点击用户模板「避坑清单」才触发回调并更新高亮/说明', picked.calls.length === 1 && picked.calls[0][1] === 'tpl_pit' && picked.activeId === 'tpl_pit' && picked.checked === 'true' && picked.desc.includes('踩坑点'), JSON.stringify(picked));
  await page.screenshot({ path: process.argv[3] || path.join(tmpDir, 'custom.png') });
  check('无非预期页面异常', errors.length === 0, errors.join('; '));
} finally {
  await browser.close();
}
if (failed) process.exitCode = 1;
