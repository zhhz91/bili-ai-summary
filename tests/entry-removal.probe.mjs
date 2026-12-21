/**
 * 真实 Edge 入口回归：加载 dist 扩展，在明确为合成的 B 站播放页夹具上验证
 * 视频工具栏只有一个粉色「AI 总结」按钮，旧的蓝色「AI 视频总结」入口及其样式不再挂载。
 * 用法：npm run build && node tests/entry-removal.probe.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extPath = path.resolve(rootDir, 'dist');
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-entry-removal-'));
const fixture = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>合成单入口夹具（非真实视频）</title></head>
<body>
  <div id="app">
    <div class="video-toolbar-container">
      <div class="video-toolbar-left-main">
        <div class="video-toolbar-left"><button id="synthetic-like">合成点赞</button></div>
      </div>
    </div>
    <div class="bpx-player-video-wrap"><video></video></div>
  </div>
</body></html>`;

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
  await ctx.route('https://www.bilibili.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fixture })
  );
  const page = ctx.pages()[0] || (await ctx.newPage());
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto('https://www.bilibili.com/video/BV1jNC1zUEaf/', { waitUntil: 'load', timeout: 20000 });
  await page.waitForSelector('#bili-ai-summary-trigger-btn', { timeout: 15000 });
  await page.waitForTimeout(650);

  const result = await page.evaluate(() => {
    const toolbar = document.querySelector('.video-toolbar-left-main');
    const buttons = toolbar ? Array.from(toolbar.querySelectorAll('button')) : [];
    const pink = document.getElementById('bili-ai-summary-trigger-btn');
    const style = pink ? getComputedStyle(pink) : null;
    const extensionButtons = buttons.filter(
      (button) => button.id.startsWith('bili-ai-') || /AI 总结|AI 视频总结|收起助手/.test(button.textContent ?? '')
    );
    return {
      ids: extensionButtons.map((button) => button.id),
      labels: extensionButtons.map((button) => button.textContent?.trim()),
      legacyNodes: document.querySelectorAll('#bili-ai-native-trigger-btn, [class*="bili-ai-native"]').length,
      nativeStyleNodes: Array.from(document.querySelectorAll('style')).filter((el) =>
        el.textContent?.includes('bili-ai-native-trigger')
      ).length,
      pinkCount: document.querySelectorAll('#bili-ai-summary-trigger-btn').length,
      color: style?.color ?? '',
      background: style?.backgroundColor ?? '',
      hostPresent: Boolean(document.getElementById('bili-ai-summary-drawer-host'))
    };
  });

  assert.equal(result.pinkCount, 1, '页面应只有一个粉色扩展入口');
  assert.deepEqual(result.labels, ['AI 总结'], '视频工具栏只挂载扩展的粉色 AI 总结按钮');
  assert.equal(result.legacyNodes, 0, '旧蓝色按钮 DOM 不应存在');
  assert.equal(result.nativeStyleNodes, 0, '旧蓝色按钮样式不应注入');
  assert.ok(result.color.includes('251, 114, 153') || result.background.includes('251, 114, 153'), '入口保留粉色视觉');
  assert.equal(result.hostPresent, true, '既有抽屉仍应正常挂载');
  assert.deepEqual(errors, [], '页面无未捕获脚本错误');
  console.log('PASS 真实 Edge 单入口回归', JSON.stringify(result));
} finally {
  await ctx.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
