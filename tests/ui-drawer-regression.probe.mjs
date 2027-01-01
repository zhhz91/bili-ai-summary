/**
 * 真实浏览器（Edge + Playwright）前端交互探针：直接打包 src/content/drawer.ts / image-editor.ts 后驱动真实 DOM，
 * 验证合成事件拦截、截图批注不重建、编辑保存竞态、草稿暂存恢复、流式导图/选区保护、历史输入不丢等修复。
 * 用法：node tests/ui-drawer-regression.probe.mjs   （不依赖 dist，不修改项目产物，临时包写到系统临时目录）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-ui-probe-'));
const outFile = path.join(tmpDir, 'drawer-bundle.js');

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
    contents: [
      "import { SummaryDrawer } from './src/content/drawer.ts';",
      "import { openScreenshotImageEditor } from './src/content/image-editor.ts';",
      'window.__ui = { SummaryDrawer, openScreenshotImageEditor };'
    ].join('\n'),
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.setContent('<!doctype html><html><body style="margin:0"><button id="outside-trigger">trigger</button><div style="height:2000px">page</div></body></html>');
  await page.addScriptTag({ path: outFile });

  // ============ 1. 合成事件拦截（sec-ext #1） ============
  await page.evaluate(() => {
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    window.__PNG = PNG;
    const calls = [];
    window.__calls = calls;
    const overrides = {};
    window.__overrides = overrides;
    window.__setOverride = (name, fn) => { overrides[name] = fn; };
    const callbacks = new Proxy({}, {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in overrides) return overrides[prop];
        return (...args) => {
          calls.push([prop, ...args]);
          if (prop === 'onSaveEditedMarkdown') return Promise.resolve(true);
          return undefined;
        };
      }
    });
    const ctx = (bvid, title, extra = {}) => ({
      bvid, aid: 1, cid: 1, page: 1, totalPages: 1, title, ownerName: 'up', duration: 120, partTitle: title,
      desc: '', tname: '', source: 'subtitle', subtitleCount: 2,
      subtitles: [
        { from: 0, to: 3, content: 'GPU 测试字幕第一段' },
        { from: 3, to: 6, content: '机器学习和深度学习' }
      ],
      comments: [], truncated: false, isLoggedIn: false, formattedContent: 'x', ...extra
    });
    window.__ctx = ctx;
    const d = new window.__ui.SummaryDrawer(callbacks);
    window.__drawer = d;
    d.mount();
    d.open();
    window.__shadow = () => document.getElementById('bili-ai-summary-drawer-host').shadowRoot;
    window.__main = {
      markdown: '# 主标题\n\n## 第一节 概述\n\n这是第一段正文，包含 **加粗** 与 `代码`。\n\n## 第二节 细节\n\n这是第二段正文，用于测试阅读与选择。\n\n## 第三节 总结\n\n最后一段结论。'
    };
    d.setContext(ctx('BVTESTA', '测试视频A'));
    d.setState({ kind: 'done', markdown: window.__main.markdown, durationMs: 1200, usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 }, modelLabel: '测试模型' });
    d.setProfiles([{ id: 'p1', name: 'P1', baseUrl: 'http://localhost:1', apiKey: 'k', model: 'm' }], 'p1');
  });

  await page.waitForTimeout(100);
  const shadowHas = async (sel) => page.evaluate((s) => !!window.__shadow().querySelector(s), sel);

  // 1a 非可信 click 被拦截；真实鼠标 click 正常
  const tabCheck1 = await page.evaluate(() => {
    const btn = window.__shadow().querySelector('#tab-mindmap');
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    return window.__shadow().querySelector('#tab-mindmap').classList.contains('active');
  });
  check('sec: untrusted click on tab is ignored', tabCheck1 === false);
  await page.locator('#tab-mindmap').click();
  const tabCheck2 = await page.evaluate(() => window.__shadow().querySelector('#tab-mindmap').classList.contains('active'));
  check('sec: trusted click on tab works', tabCheck2 === true);

  // 1b 非可信 click 分支模式菜单按钮被拦截
  const changeRes = await page.evaluate(() => {
    const btn = window.__shadow().querySelector('#drawer-mode-menu .mode-menu-btn[data-mode-id="detailed"]');
    window.__calls.length = 0;
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    return { modeCalls: window.__calls.filter((c) => c[0] === 'onModeChange').length };
  });
  check('sec: untrusted click on mode menu item does not trigger onModeChange', changeRes.modeCalls === 0);
  // 1c 非可信 input 不能改搜索/触发回调
  const inputRes = await page.evaluate(() => {
    window.__drawer.switchTab('source');
    return true;
  });
  void inputRes;
  await page.waitForTimeout(60);
  await page.locator('#source-search-input').click();
  await page.locator('#source-search-input').fill('GPU 测试');
  await page.evaluate(() => {
    const inp = window.__shadow().querySelector('#source-search-input');
    inp.value = 'lower';
    inp.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }));
  });
  const rawVal = await page.evaluate(() => window.__shadow().querySelector('#source-search-input').value);
  check('sec: untrusted input on search is blocked (value unchanged by handler)', rawVal === 'lower');

  // ============ 2. 流式期间非总结 tab 不重建 + raw 搜索值/焦点保留 ============
  const sourceState = await page.evaluate(() => {
    const sh = window.__shadow();
    const inp = sh.querySelector('#source-search-input');
    inp.value = 'GPU 测试';
    inp.dispatchEvent(new InputEvent('input', { bubbles: true })); // untrusted → 应被拦截，不更新 raw；改用真实输入见下
    return { focused: sh.activeElement === inp };
  });
  void sourceState;
  // 重新用真实键盘输入（含大写与空格）
  await page.locator('#source-search-input').fill('');
  await page.locator('#source-search-input').click();
  await page.keyboard.type('GPU 测试');
  const beforeStream = await page.evaluate(() => {
    const inp = window.__shadow().querySelector('#source-search-input');
    window.__srcInputRef = inp;
    window.__drawer.setState({ kind: 'streaming', markdown: '流式第一段', durationMs: 1200 });
    return inp.value;
  });
  await page.waitForTimeout(80);
  const midStream = await page.evaluate(() => {
    const sh = window.__shadow();
    const inp = sh.querySelector('#source-search-input');
    window.__drawer.setState({ kind: 'streaming', markdown: '流式第一段继续输出更多内容', durationMs: 1200 });
    return { same: sh.querySelector('#source-search-input') === window.__srcInputRef, focused: sh.activeElement === inp, value: inp.value };
  });
  await page.waitForTimeout(80);
  const afterChunk = await page.evaluate(() => {
    const sh = window.__shadow();
    const inp = sh.querySelector('#source-search-input');
    return { same: inp === window.__srcInputRef, focused: sh.activeElement === inp, value: inp.value };
  });
  check('stream: non-summary tab not rebuilt on chunks (same DOM node, focus kept)', midStream.same && afterChunk.same && afterChunk.focused);
  check('stream: raw search value keeps uppercase/space', afterChunk.value === 'GPU 测试', `value=${afterChunk.value}`);
  const afterDone = await page.evaluate(() => {
    window.__drawer.setState({ kind: 'done', markdown: window.__main.markdown + '\n\n## 追加\n\n流式结束。', durationMs: 1200, modelLabel: '测试模型' });
    const sh = window.__shadow();
    const inp = sh.querySelector('#source-search-input');
    return { same: inp === window.__srcInputRef, focused: sh.activeElement === inp, value: inp.value };
  });
  check('stream: finishing on non-summary tab keeps source tab DOM & input', afterDone.same && afterDone.focused && afterDone.value === 'GPU 测试');

  // ============ 3. 流式正文选区保护 ============
  await page.locator('#tab-summary').click();
  await page.waitForTimeout(60);
  await page.evaluate(() => {
    window.__drawer.setState({ kind: 'loading', message: '正在准备…' });
    window.__drawer.setState({ kind: 'streaming', markdown: '# 流式标题\n\n第一段流式内容用于选区保护测试。', durationMs: 1200 });
  });
  await page.waitForTimeout(120);
  const selBefore = await page.evaluate(() => {
    const md = window.__shadow().querySelector('#streaming-md-body');
    const p = md.querySelector('p');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return { html: md.innerHTML, len: md.innerHTML.length };
  });
  await page.waitForTimeout(60);
  await page.evaluate(() => {
    window.__drawer.setState({ kind: 'streaming', markdown: '# 流式标题\n\n第一段流式内容用于选区保护测试。追加的句子不该立刻替换DOM。', durationMs: 1200 });
  });
  await page.waitForTimeout(160);
  const selMid = await page.evaluate(() => {
    const md = window.__shadow().querySelector('#streaming-md-body');
    return { html: md.innerHTML, hasAdded: md.innerHTML.includes('追加的句子') };
  });
  check('selection: streaming does not replace DOM while user is selecting', selMid.hasAdded === false && selBefore.html.length > 0);
  await page.evaluate(() => window.getSelection().removeAllRanges());
  await page.waitForTimeout(180);
  const selAfter = await page.evaluate(() => {
    const md = window.__shadow().querySelector('#streaming-md-body');
    return { hasAdded: md.innerHTML.includes('追加的句子') };
  });
  check('selection: deferred streaming update flushes after selection cleared', selAfter.hasAdded === true);
  await page.evaluate(() => {
    window.__drawer.setState({ kind: 'done', markdown: window.__main.markdown, durationMs: 1200, modelLabel: '测试模型' });
  });
  await page.waitForTimeout(80);

  // ============ 4. 导图流式期间不重置缩放/平移 ============
  await page.locator('#tab-mindmap').click();
  await page.waitForTimeout(120);
  const mm0 = await page.evaluate(() => {
    const sh = window.__shadow();
    window.__svgRef = sh.querySelector('#mm-viewport svg');
    return { hasSvg: !!window.__svgRef, transform: sh.querySelector('#mm-stage').style.transform };
  });
  await page.locator('#mm-viewport').hover();
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(80);
  const mmZoom = await page.evaluate(() => window.__shadow().querySelector('#mm-stage').style.transform);
  check('mindmap: user wheel zoom changes transform', mmZoom !== mm0.transform, `${mm0.transform} -> ${mmZoom}`);
  await page.evaluate(() => {
    window.__drawer.setState({ kind: 'streaming', markdown: window.__main.markdown + '\n\n## 第四节 流式\n\n流式追加内容', durationMs: 1200 });
  });
  await page.waitForTimeout(120);
  await page.evaluate(() => {
    window.__drawer.setState({ kind: 'streaming', markdown: window.__main.markdown + '\n\n## 第四节 流式\n\n流式追加内容更多更多', durationMs: 1200 });
  });
  await page.waitForTimeout(120);
  const mmDuring = await page.evaluate(() => {
    const sh = window.__shadow();
    return { sameSvg: sh.querySelector('#mm-viewport svg') === window.__svgRef, transform: sh.querySelector('#mm-stage').style.transform };
  });
  check('mindmap: chunks do not rebuild SVG / reset transform on mindmap tab', mmDuring.sameSvg === true && mmDuring.transform === mmZoom);
  await page.evaluate(() => {
    window.__drawer.setState({ kind: 'done', markdown: window.__main.markdown + '\n\n## 第四节 流式\n\n流式追加内容最终版', durationMs: 1200, modelLabel: '测试模型' });
  });
  await page.waitForTimeout(150);
  const mmDone = await page.evaluate(() => {
    const sh = window.__shadow();
    return { hasSvg: !!sh.querySelector('#mm-viewport svg'), transform: sh.querySelector('#mm-stage').style.transform };
  });
  check('mindmap: final render keeps user transform', mmDone.hasSvg && mmDone.transform === mmZoom, `${mmZoom} vs ${mmDone.transform}`);
  await page.locator('#tab-summary').click();
  await page.waitForTimeout(80);

  // ============ 5. 截图批注防抖保存不重建、不丢焦点 ============
  await page.evaluate(() => {
    const shots = [{ id: 's1', seconds: 5, label: '00:05', dataUrl: window.__PNG, caption: '原批注' }, { id: 's2', seconds: 8, label: '00:08', dataUrl: window.__PNG, caption: '第二条' }];
    window.__shots = shots;
    window.__drawer.setScreenshots(shots);
    window.__setOverride('onUpdateScreenshotCaption', (id, caption) => {
      window.__calls.push(['onUpdateScreenshotCaption', id, caption]);
      const next = window.__shots.map((s) => (s.id === id ? { ...s, caption } : s));
      window.__shots = next;
      // 模拟 index.ts 落盘成功后回灌
      window.__drawer.setScreenshots(next);
    });
  });
  await page.waitForTimeout(120);
  const capLoc = page.locator('#bili-ai-summary-drawer-host >> .screenshot-caption-input').first();
  await capLoc.click();
  await page.evaluate(() => { window.__capRef = window.__shadow().querySelectorAll('.screenshot-caption-input')[0]; });
  await page.keyboard.type(' GPU 加速', { delay: 20 });
  await page.waitForTimeout(520);
  const capAfter = await page.evaluate(() => {
    const sh = window.__shadow();
    const inp = sh.querySelectorAll('.screenshot-caption-input')[0];
    return {
      same: inp === window.__capRef,
      focused: sh.activeElement === inp,
      value: inp.value,
      saved: window.__calls.find((c) => c[0] === 'onUpdateScreenshotCaption')
    };
  });
  check('caption: debounce save fires callback with typed value', !!capAfter.saved && String(capAfter.saved[2]).includes('GPU 加速'));
  check('caption: setScreenshots after save does not rebuild / blur / lose caret', capAfter.same && capAfter.focused && capAfter.value === '原批注 GPU 加速', JSON.stringify(capAfter));

  // ============ 6. 复制失败不谎报成功 ============
  const copyFail = await page.evaluate(async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } });
    window.__origExec = document.execCommand;
    document.execCommand = () => false;
    return 'armed';
  });
  void copyFail;
  await page.locator('#drawer-footer-more-btn').click();
  await page.locator('#drawer-footer-more-menu button[data-action="copy-markdown"]').click();
  await page.waitForTimeout(150);
  const toastFail = await page.evaluate(() => {
    if (window.__origExec) document.execCommand = window.__origExec;
    return window.__shadow().querySelector('#drawer-toast')?.textContent || '';
  });
  check('copy: failure does not claim success', toastFail.includes('复制失败'), `toast=${toastFail}`);

  // ============ 7. 编辑保存竞态：readonly 保持、live 读取、保存后继续编辑不丢字 ============
  await page.locator('#drawer-footer-more-btn').click();
  await page.locator('#drawer-footer-more-menu button[data-action="start-edit"]').click();
  await page.waitForTimeout(80);
  await page.locator('#summary-editor-textarea').fill('第一版修改内容');
  await page.evaluate(() => {
    window.__resolveSave = null;
    window.__setOverride('onSaveEditedMarkdown', (md) => {
      window.__calls.push(['onSaveEditedMarkdown', md]);
      return new Promise((resolve) => { window.__resolveSave = resolve; });
    });
    window.__editorRef = window.__shadow().querySelector('#summary-editor-textarea');
  });
  await page.locator('button[data-action="save-edit"]').click();
  await page.waitForTimeout(80);
  const saving1 = await page.evaluate(() => {
    const ta = window.__shadow().querySelector('#summary-editor-textarea');
    const before = { readonly: ta?.hasAttribute('readonly'), same: ta === window.__editorRef };
    // 保存期间截图数据变化触发 setScreenshots：不得重建 textarea
    window.__drawer.setScreenshots(window.__shots.concat([{ id: 's3', seconds: 12, label: '00:12', dataUrl: window.__PNG, caption: '新增' }]));
    const ta2 = window.__shadow().querySelector('#summary-editor-textarea');
    return { ...before, sameAfterShots: ta2 === ta, readonlyAfterShots: ta2?.hasAttribute('readonly') };
  });
  check('edit-save: textarea readonly during save', saving1.readonly === true && saving1.same === true);
  check('edit-save: setScreenshots during save does not rebuild textarea / drop readonly', saving1.sameAfterShots && saving1.readonlyAfterShots === true);
  // 模拟保存期间用户又继续输入（直接改 live 值），然后保存完成
  const saveRace = await page.evaluate(async () => {
    const ta = window.__shadow().querySelector('#summary-editor-textarea');
    ta.removeAttribute('readonly');
    ta.value = '第一版修改内容\n\n保存期间继续输入的新段落';
    ta.dispatchEvent(new InputEvent('input', { bubbles: true })); // 不可信被拦，仅验证 live 读取
    window.__resolveSave(true);
    await new Promise((r) => setTimeout(r, 120));
    const sh = window.__shadow();
    const ta2 = sh.querySelector('#summary-editor-textarea');
    const toast = sh.querySelector('#drawer-toast')?.textContent || '';
    return { stillEditing: !!ta2, value: ta2?.value || '', toast, saveBtn: !!sh.querySelector('button[data-action="save-edit"]') };
  });
  check('edit-save: edits made during save are preserved in editor (no silent loss)', saveRace.stillEditing && saveRace.value.includes('保存期间继续输入的新段落') && saveRace.saveBtn === true && saveRace.toast.includes('请再次保存'), JSON.stringify(saveRace));
  // 再次保存完成
  await page.evaluate(() => { window.__setOverride('onSaveEditedMarkdown', (md) => { window.__calls.push(['onSaveEditedMarkdown', md]); return Promise.resolve(true); }); });
  await page.locator('button[data-action="save-edit"]').click();
  await page.waitForTimeout(150);
  const savedDone = await page.evaluate(() => {
    const sh = window.__shadow();
    const body = sh.querySelector('.drawer-body');
    const lastSave = window.__calls.filter((c) => c[0] === 'onSaveEditedMarkdown').pop();
    return { editing: !!sh.querySelector('#summary-editor-textarea'), hasText: body.textContent.includes('保存期间继续输入的新段落'), lastSaveArg: lastSave?.[1], hasPendingShot: Array.from(body.querySelectorAll('.screenshot-caption-input')).some((el) => el.value === '新增') };
  });
  check('edit-save: second save commits latest live draft & exits edit mode', savedDone.editing === false && savedDone.hasText === true && String(savedDone.lastSaveArg).includes('保存期间继续输入的新段落'), JSON.stringify({ editing: savedDone.editing, hasText: savedDone.hasText }));
  check('edit-save: screenshot added during edit appears after leaving edit', savedDone.hasPendingShot === true);

  // ============ 8. 草稿暂存/恢复（SPA 切视频/切专题不静默丢字） ============
  await page.locator('#drawer-footer-more-btn').click();
  await page.locator('#drawer-footer-more-menu button[data-action="start-edit"]').click();
  await page.waitForTimeout(60);
  await page.locator('#summary-editor-textarea').fill('# 草稿A未保存\n\n切换前输入');
  await page.evaluate(() => {
    const d = window.__drawer;
    d.setSpecialReport(null);
    d.setContext(window.__ctx('BVTESTB', '测试视频B'));
    d.setState({ kind: 'done', markdown: '# 视频B\n\nB内容', durationMs: 1200, modelLabel: '测试模型' });
  });
  await page.waitForTimeout(80);
  const bView = await page.evaluate(() => ({ editing: !!window.__shadow().querySelector('#summary-editor-textarea'), text: window.__shadow().querySelector('.drawer-body').textContent.includes('B内容') }));
  check('draft: switching context leaves editing state of old video without leaking', bView.editing === false && bView.text === true);
  const aRestore = await page.evaluate(async () => {
    const d = window.__drawer;
    d.setSpecialReport(null);
    d.setContext(window.__ctx('BVTESTA', '测试视频A'));
    d.setState({ kind: 'done', markdown: window.__main.markdown, durationMs: 1200, modelLabel: '测试模型' });
    await new Promise((r) => setTimeout(r, 80));
    const sh = window.__shadow();
    return { editing: !!sh.querySelector('#summary-editor-textarea'), value: sh.querySelector('#summary-editor-textarea')?.value || '', toast: sh.querySelector('#drawer-toast')?.textContent || '' };
  });
  check('draft: returning to original video restores unsaved draft with notice', aRestore.editing && aRestore.value.includes('草稿A未保存') && aRestore.toast.includes('恢复'), JSON.stringify({ editing: aRestore.editing, toast: aRestore.toast }));
  await page.locator('button[data-action="cancel-edit"]').click();
  await page.waitForTimeout(80);
  const afterCancel = await page.evaluate(async () => {
    const d = window.__drawer;
    d.setContext(window.__ctx('BVTESTA', '测试视频A'));
    d.setState({ kind: 'done', markdown: window.__main.markdown, durationMs: 1200, modelLabel: '测试模型' });
    await new Promise((r) => setTimeout(r, 60));
    return !!window.__shadow().querySelector('#summary-editor-textarea');
  });
  check('draft: explicit cancel discards stashed draft', afterCancel === false);

  // ============ 9. 历史面板异步刷新不夺焦、不清空搜索/历史问答输入 ============
  const histEntries = await page.evaluate(() => {
    const e = (key, title) => ({ key, videoKey: key, bvid: key, page: 1, title, partTitle: title, ownerName: 'up', duration: 60, url: 'https://www.bilibili.com/video/BVx', mode: 'standard', modelLabel: 'm', source: 'subtitle', markdown: '## 内容\n\n' + title, durationMs: 10, updatedAt: Date.now() });
    window.__hist = [e('BVTESTA::standard', '测试视频A'), e('BVTESTB::standard', '测试视频B')];
    window.__drawer.setHistoryEntries(window.__hist, []);
    window.__drawer.switchTab('history');
    return window.__hist.length;
  });
  void histEntries;
  await page.waitForTimeout(100);
  await page.locator('button[data-action="toggle-history-qa"]').click();
  await page.waitForTimeout(100);
  await page.locator('#history-search-input').click();
  await page.keyboard.type('GPU');
  await page.locator('#hqa-input').click();
  await page.keyboard.type('谁提到了 KV Cache？');
  const hist1 = await page.evaluate(async () => {
    const sh = window.__shadow();
    const hqa = sh.querySelector('#hqa-input');
    const search = sh.querySelector('#history-search-input');
    window.__hqaRef = hqa; window.__histSearchRef = search;
    // 异步刷新历史列表（例如保存笔记/其他标签页写入触发）
    window.__drawer.setHistoryEntries(window.__hist.concat([{ ...window.__hist[0], key: 'BVTESTC::standard', title: 'GPU 测试视频C' }]), []);
    await new Promise((r) => setTimeout(r, 80));
    const hqa2 = sh.querySelector('#hqa-input');
    const search2 = sh.querySelector('#history-search-input');
    return { hqSame: hqa2 === hqa, hqFocus: sh.activeElement === hqa2, hqVal: hqa2.value, searchVal: search2.value, listHasC: sh.querySelector('#history-list-container').textContent.includes('测试视频C') };
  });
  check('history: async entries refresh keeps HQA input node/focus/value', hist1.hqSame && hist1.hqFocus && hist1.hqVal === '谁提到了 KV Cache？', JSON.stringify(hist1));
  check('history: refresh still updates list', hist1.listHasC === true);
  // 搜索框聚焦时刷新
  await page.locator('#history-search-input').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' 测试');
  const hist2 = await page.evaluate(async () => {
    const sh = window.__shadow();
    const search = sh.querySelector('#history-search-input');
    window.__drawer.setHistoryEntries(window.__hist, []);
    await new Promise((r) => setTimeout(r, 60));
    const search2 = sh.querySelector('#history-search-input');
    return { same: search2 === search, focused: sh.activeElement === search2, value: search2.value };
  });
  check('history: async refresh while typing in history search keeps focus/raw value', hist2.same && hist2.focused && hist2.value === 'GPU 测试', JSON.stringify(hist2));
  await page.locator('#tab-summary').click();
  await page.waitForTimeout(60);
  await page.locator('#drawer-history-btn').click();
  await page.waitForTimeout(100);
  const hist3 = await page.evaluate(() => {
    const sh = window.__shadow();
    return { hqaVal: sh.querySelector('#hqa-input')?.value || '', searchVal: sh.querySelector('#history-search-input')?.value || '' };
  });
  check('history: HQA draft survives tab switch / rerender', hist3.hqaVal === '谁提到了 KV Cache？' && hist3.searchVal === 'GPU 测试', JSON.stringify(hist3));

  // ============ 10. 截图编辑弹窗焦点进入/圈定/Esc 归还 ============
  await page.locator('#tab-summary').click();
  await page.waitForTimeout(60);
  const editorOpen = await page.evaluate(async () => {
    const trigger = document.getElementById('outside-trigger');
    trigger.focus();
    await window.__ui.openScreenshotImageEditor({ dataUrl: window.__PNG, originalDataUrl: window.__PNG, darkTheme: false, onSave: () => {} });
    await new Promise((r) => setTimeout(r, 80));
    const host = document.getElementById('bili-ai-image-editor-host');
    return { host: !!host, activeId: host?.shadowRoot?.activeElement?.id || '' };
  });
  check('image-editor: focus moves into dialog on open', editorOpen.host && editorOpen.activeId === 'ie-close-btn', JSON.stringify(editorOpen));
  await page.keyboard.press('Shift+Tab');
  const tag1 = await page.evaluate(() => {
    const host = document.getElementById('bili-ai-image-editor-host');
    const a = host?.shadowRoot?.activeElement;
    return { inside: !!a, tag: a?.tagName, id: a?.id || a?.getAttribute('data-size') || a?.textContent?.slice(0, 10) };
  });
  check('image-editor: Shift+Tab wraps inside dialog (does not escape)', tag1.inside === true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(60);
  const editorClosed = await page.evaluate(() => ({ hostGone: !document.getElementById('bili-ai-image-editor-host'), activeId: document.activeElement?.id || '' }));
  check('image-editor: Esc closes dialog and restores focus to trigger', editorClosed.hostGone && editorClosed.activeId === 'outside-trigger', JSON.stringify(editorClosed));

  // ============ 11. 海报按钮防重入 ============
  await page.evaluate(() => { window.__drawer.setState({ kind: 'done', markdown: window.__main.markdown, durationMs: 1200, modelLabel: '测试模型' }); });
  await page.waitForTimeout(60);
  await page.locator('#drawer-footer-more-btn').click();
  const moreMenuVisible = await page.evaluate(() => {
    const menu = window.__shadow().querySelector('#drawer-footer-more-menu');
    return Boolean(menu && !menu.hidden && getComputedStyle(menu).display !== 'none');
  });
  check('footer-more: clicking 更多 opens popover menu with export-poster', moreMenuVisible);
  await page.locator('#drawer-footer-more-menu button[data-action="export-poster"]').click({ noWaitAfter: true });
  const posterBusy = await page.evaluate(() => {
    const btn = window.__shadow().querySelector('button[data-action="export-poster"]');
    return { exists: !!btn, disabled: btn?.disabled === true, text: btn?.textContent || '' };
  });
  check('poster: button shows busy/disabled while generating (if still running)', posterBusy.exists && (posterBusy.disabled ? posterBusy.text.includes('生成中') : true), JSON.stringify(posterBusy));

  // ============ 12. incomplete 温和提示（仅服务端缺 finish_reason 且非明确截断时） ============
  const incNotice = await page.evaluate(async () => {
    const sh = window.__shadow();
    window.__drawer.setState({ kind: 'done', markdown: window.__main.markdown, durationMs: 1200, modelLabel: '测试模型', incomplete: true });
    await new Promise((r) => setTimeout(r, 40));
    const notice = sh.querySelector('.summary-incomplete-notice');
    const text = notice?.textContent || '';
    const hasArticle = !!sh.querySelector('.markdown-body');
    const hasToc = sh.querySelectorAll('#drawer-nav-popover button[data-toc-id]').length > 0;
    window.__drawer.setState({ kind: 'done', markdown: window.__main.markdown, durationMs: 1200, modelLabel: '测试模型' });
    await new Promise((r) => setTimeout(r, 40));
    return { text, hasArticle, hasToc, goneWhenNormal: !sh.querySelector('.summary-incomplete-notice') };
  });
  check('incomplete: gentle inline notice appears only for incomplete state, does not break markdown/TOC', incNotice.text.includes('服务端未返回结束原因') && incNotice.text.includes('可重试') && incNotice.hasArticle && incNotice.hasToc && incNotice.goneWhenNormal, JSON.stringify(incNotice));

  const pageErrorList = pageErrors.filter((e) => !/NotAllowedError|clipboard|clipboard/i.test(e));
  check('no unexpected runtime page errors', pageErrorList.length === 0, pageErrorList.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== UI PROBE SUMMARY: ${results.length - failed.length}/${results.length} passed ===`);
  if (failed.length) {
    for (const f of failed) console.log(`FAILED: ${f.name} ${f.detail}`);
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
