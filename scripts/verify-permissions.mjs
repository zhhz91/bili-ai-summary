/**
 * 真实 Edge 权限烟测：
 * 1. 扩展能加载新 manifest；
 * 2. 常驻主机权限只包含 B 站/音视频域名，不含任意 HTTPS/HTTP；
 * 3. 任意模型域名在用户未授权前不被视为已授权，且 optional_host_permissions 已声明。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
// EXT_PATH 可指向发布 ZIP 的解压目录，用同一套真实 Edge 烟测复核最终上传包。
const extPath = path.resolve(rootDir, process.env.EXT_PATH || 'dist');
const manifest = JSON.parse(fs.readFileSync(path.join(extPath, 'manifest.json'), 'utf8'));

function assert(cond, message) {
  if (!cond) throw new Error(`[PERMISSION SMOKE FAILED] ${message}`);
}

assert(
  manifest.optional_host_permissions?.includes('https://*/*') &&
    manifest.optional_host_permissions?.includes('http://localhost/*') &&
    manifest.optional_host_permissions?.includes('http://127.0.0.1/*'),
  'dist manifest 缺少按需 HTTPS 或回环 HTTP 权限'
);
assert(
  !manifest.optional_host_permissions.includes('http://*/*'),
  'dist manifest 仍申请任意明文 HTTP 主机权限'
);
assert(
  !manifest.host_permissions.includes('https://*/*'),
  'dist manifest 的常驻权限仍包含任意 HTTPS 主机'
);

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-permission-smoke-'));
const ctx = await chromium.launchPersistentContext(userDataDir, {
  channel: 'msedge',
  headless: false,
  args: [
    '--window-size=1100,760',
    `--disable-extensions-except=${extPath}`,
    `--load-extension=${extPath}`
  ]
});

try {
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = new URL(sw.url()).host;

  const workerState = await sw.evaluate(async () => {
    const manifest = chrome.runtime.getManifest();
    const all = await chrome.permissions.getAll();
    return {
      requiredOrigins: all.origins ?? [],
      declaredHosts: manifest.host_permissions ?? [],
      optionalHosts: manifest.optional_host_permissions ?? [],
      hasArbitraryHttps: await chrome.permissions.contains({
        origins: ['https://api.deepseek.com/*']
      }),
      hasLocalHttp: await chrome.permissions.contains({
        origins: ['http://127.0.0.1/*']
      })
    };
  });

  assert(
    workerState.requiredOrigins.every((origin) =>
      /^https:\/\/(\*\.)?([a-z0-9-]+\.)*(bilibili\.com|hdslb\.com|bilivideo\.com|bilivideo\.cn)\/\*$/.test(
        origin
      )
    ),
    `出现 B 站以外的常驻主机权限：${JSON.stringify(workerState.requiredOrigins)}`
  );
  for (const origin of manifest.host_permissions) {
    assert(
      workerState.requiredOrigins.includes(origin),
      `manifest 声明的常驻权限未生效：${origin}`
    );
  }
  assert(workerState.hasArbitraryHttps === false, '任意 HTTPS 接口在安装后被默认授权');
  assert(workerState.hasLocalHttp === false, '本机 HTTP 接口在安装后被默认授权');

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  await page.goto(`chrome-extension://${extensionId}/options.html`, {
    waitUntil: 'load',
    timeout: 20000
  });
  await page.waitForSelector('#save-btn', { timeout: 15000 });
  assert(pageErrors.length === 0, `设置页脚本报错：${pageErrors.join(' | ')}`);
  const uiTitle = await page.title();

  console.log(
    JSON.stringify(
      {
        ok: true,
        extensionId,
        title: uiTitle,
        requiredOrigins: workerState.requiredOrigins,
        optionalHostPermissions: workerState.optionalHosts,
        arbitraryHttpsGrantedByDefault: workerState.hasArbitraryHttps,
        localHttpGrantedByDefault: workerState.hasLocalHttp,
        settingsPageErrors: pageErrors.length
      },
      null,
      2
    )
  );
} finally {
  await ctx.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
