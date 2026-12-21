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

  await page.locator('#drawer-mode-select').hover();
  await page.waitForTimeout(150);
  const hover = await page.evaluate(() => {
    const sh = window.__shadow();
    const guide = sh.querySelector('#drawer-mode-guide');
    const style = getComputedStyle(guide);
    const rows = Array.from(guide.querySelectorAll('.mode-guide-row')).map((r) => r.innerText.replace(/\s+/g, ' ').trim());
    return { display: style.display, visibility: style.visibility, rows, text: guide.innerText };
  });
  check('悬停模式下拉时显示说明浮层', hover.display === 'block' && hover.visibility === 'visible', `display=${hover.display}`);
  check('默认正常刷视频大类说明覆盖 4 种模式，且不只显示当前选项', hover.rows.length === 4 && ['深度总结', '标准总结', '省流总结', '自定义总结'].every((n) => hover.rows.some((r) => r.includes(n))), JSON.stringify(hover.rows));
  console.log('  说明文案：', hover.rows.join(' / '));

  await page.screenshot({ path: process.argv[2] || path.join(tmpDir, 'hover.png') });
  await page.mouse.move(600, 400);
  await page.waitForTimeout(100);
  const hiddenAfter = await page.evaluate(() => getComputedStyle(window.__shadow().querySelector('#drawer-mode-guide')).display);
  check('鼠标移开后说明浮层收起', hiddenAfter === 'none', `display=${hiddenAfter}`);

  // 真实鼠标切换大类：默认进入学习标准模式；切回正常刷视频时恢复此前选择的标准总结。
  await page.locator('[data-mode-group="study"]').click();
  await page.waitForTimeout(120);
  const studyMode = await page.evaluate(() => {
    const sh = window.__shadow();
    const root = sh.querySelector('.drawer-root');
    const select = sh.querySelector('#drawer-mode-select');
    return {
      group: root?.dataset.summaryModeGroup,
      mode: select?.value,
      options: Array.from(select?.options || []).map((o) => [o.value, o.textContent]),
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
      mode: sh.querySelector('#drawer-mode-select')?.value,
      options: Array.from(sh.querySelector('#drawer-mode-select').options).map((o) => o.value),
      calls: window.__calls.filter((c) => c[0] === 'onModeChange').map((c) => c.slice(1))
    };
  });
  check('正常刷视频切回首回此前标准总结并保留四模式', backBrowse.group === 'browse' && backBrowse.mode === 'standard' && JSON.stringify(backBrowse.options) === JSON.stringify(['detailed', 'standard', 'brief', 'custom']), JSON.stringify(backBrowse));
  check('切回正常刷视频仍由真实点击触发回调', JSON.stringify(backBrowse.calls.at(-1)) === JSON.stringify(['standard', 'browse']), JSON.stringify(backBrowse.calls));

  // 原生 select 必须用真实鼠标/键盘：Playwright selectOption 派发的是非可信事件，会被扩展的 Shadow DOM 安全门正确拦截。
  await page.locator('#drawer-mode-select').click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
  const custom = await page.evaluate(() => {
    const sh = window.__shadow();
    const bar = sh.querySelector('#drawer-custom-template-bar');
    const buttons = Array.from(bar.querySelectorAll('[data-custom-preset-id]'));
    return {
      hidden: bar.hidden,
      mode: window.__d.getMode?.() || window.__calls.filter((c) => c[0] === 'onModeChange').at(-1)?.[1],
      btnCount: buttons.length,
      labels: buttons.map((b) => b.innerText.trim()),
      activeId: buttons.find((b) => b.classList.contains('active'))?.dataset.customPresetId,
      desc: sh.querySelector('#drawer-custom-preset-desc').innerText
    };
  });
  check('选中自定义后立即显示模板选项栏', custom.hidden === false && custom.btnCount === 4, JSON.stringify(custom.labels));
  check('默认高亮「我的提示词」并显示说明', custom.activeId === 'mine' && custom.desc.includes('我的提示词：'), custom.desc);

  await page.locator('[data-custom-preset-id="study"]').click();
  await page.waitForTimeout(100);
  const study = await page.evaluate(() => {
    const sh = window.__shadow();
    return {
      calls: window.__calls.filter((c) => c[0] === 'onCustomPromptPresetChange'),
      activeId: sh.querySelector('.custom-preset-btn.active')?.dataset.customPresetId,
      desc: sh.querySelector('#drawer-custom-preset-desc').innerText,
      checked: sh.querySelector('[data-custom-preset-id="study"]')?.getAttribute('aria-checked')
    };
  });
  check('真实点击「学习提纲」触发回调并更新高亮/说明', study.calls.length === 1 && study.calls[0][1] === 'study' && study.activeId === 'study' && study.checked === 'true' && study.desc.includes('教材'), JSON.stringify(study));
  await page.screenshot({ path: process.argv[3] || path.join(tmpDir, 'custom.png') });
  check('无非预期页面异常', errors.length === 0, errors.join('; '));
} finally {
  await browser.close();
}
if (failed) process.exitCode = 1;
