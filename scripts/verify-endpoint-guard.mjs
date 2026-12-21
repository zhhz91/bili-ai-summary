/**
 * 真实 Edge 设置页安全验收：
 * 1. 输入局域网/公网明文 HTTP 模型地址后，保存被拒绝且持久化配置未被污染；
 * 2. 点击“测试连接”在申请权限和发起请求前被拦截，显示可读错误；
 * 3. manifest 不再声明任意 HTTP 可选权限。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extPath = path.resolve(rootDir, process.env.EXT_PATH || 'dist');
const settingsKey = 'bili_ai_summary_settings_v1';
const manifest = JSON.parse(fs.readFileSync(path.join(extPath, 'manifest.json'), 'utf8'));
const packageVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;

function assert(cond, message) {
  if (!cond) throw new Error(`[ENDPOINT GUARD FAILED] ${message}`);
}

assert(manifest.version === packageVersion, `manifest 版本 ${manifest.version} 应与 package.json ${packageVersion} 一致`);
assert(
  manifest.optional_host_permissions?.includes('https://*/*') &&
    manifest.optional_host_permissions?.includes('http://localhost/*') &&
    manifest.optional_host_permissions?.includes('http://127.0.0.1/*') &&
    !manifest.optional_host_permissions.includes('http://*/*'),
  'dist manifest 的可选主机权限不符合安全收口要求'
);

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-endpoint-guard-'));
const ctx = await chromium.launchPersistentContext(userDataDir, {
  channel: 'msedge',
  headless: false,
  args: [
    '--window-size=1100,860',
    `--disable-extensions-except=${extPath}`,
    `--load-extension=${extPath}`
  ]
});

try {
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = new URL(sw.url()).host;
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  await page.goto(`chrome-extension://${extensionId}/options.html`, {
    waitUntil: 'load',
    timeout: 20000
  });
  await page.waitForSelector('#save-btn', { timeout: 15000 });
  await page.waitForSelector('#base-url', { timeout: 15000 });

  const readStored = () =>
    sw.evaluate(async (key) => JSON.stringify((await chrome.storage.local.get(key))[key] ?? null), settingsKey);
  const before = await readStored();

  const unsafeUrls = ['http://192.168.1.8:11434/v1', 'http://api.example.com/v1'];
  const attempts = [];
  for (const unsafeUrl of unsafeUrls) {
    await page.fill('#base-url', unsafeUrl);
    await page.click('#save-btn');
    await page.waitForFunction(
      () => document.querySelector('#status-banner')?.textContent?.includes('配置未保存'),
      undefined,
      { timeout: 5000 }
    );
    const saveBanner = (await page.locator('#status-banner').textContent())?.trim() ?? '';
    assert(saveBanner.includes('明文 HTTP'), `保存提示未说明明文 HTTP 风险：${saveBanner}`);
    const afterSave = await readStored();
    assert(afterSave === before, `被拒绝的地址仍写入持久化存储：${unsafeUrl}`);

    await page.fill('#base-url', unsafeUrl);
    await page.click('#test-btn');
    await page.waitForFunction(
      () => document.querySelector('#status-banner')?.textContent?.includes('无法测试连接'),
      undefined,
      { timeout: 5000 }
    );
    const testBanner = (await page.locator('#status-banner').textContent())?.trim() ?? '';
    assert(testBanner.includes('明文 HTTP'), `测试提示未说明明文 HTTP 风险：${testBanner}`);
    assert((await readStored()) === before, `测试被拒绝后存储发生变化：${unsafeUrl}`);
    attempts.push({ unsafeUrl, saveBanner, testBanner });
  }

  assert(pageErrors.length === 0, `设置页脚本报错：${pageErrors.join(' | ')}`);
  console.log(
    JSON.stringify(
      {
        ok: true,
        extensionId,
        manifestVersion: manifest.version,
        storageUnchanged: true,
        pageErrors: pageErrors.length,
        attempts
      },
      null,
      2
    )
  );
} finally {
  await ctx.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
