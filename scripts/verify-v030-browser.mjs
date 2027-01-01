/**
 * v0.3.0 真实 Edge 扩展验收：
 * 1. 全新安装的 options 页展示首次配置向导；
 * 2. 推荐输出预算可一键填入，并即时更新预算引导；
 * 3. 向导中测试连接会经过真实 background service worker 发出请求，
 *    成功时渲染逐项体检报告、自动保存并收起向导；
 * 4. 第二次测试模拟 401，报告鉴权失败与修复建议，不把错误伪装成成功；
 * 5. 自动续写/画面文字证据等新偏好在 UI 中修改后真实持久化。
 * 仅拦截发往固定假接口 URL 的测试请求，不访问真实模型，也不发送真实密钥。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extPath = path.join(rootDir, 'dist');
const artifactDir = path.join(rootDir, 'test-artifacts', 'v030');
fs.mkdirSync(artifactDir, { recursive: true });
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-v030-browser-'));
const STORAGE_KEY = 'bili_ai_summary_settings_v1';
const MOCK_URL = 'https://api.bilibili.com/v1/chat/completions';
const records = [];
let mockMode = 'ok';
let context;

function assert(cond, message) {
  if (!cond) throw new Error(`[v0.3.0 browser assertion failed] ${message}`);
}

try {
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'msedge',
    headless: false,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,900',
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`
    ]
  });
  const mockHits = [];
  await context.route(MOCK_URL, async (route) => {
    const request = route.request();
    mockHits.push({ method: request.method(), headers: request.headers(), body: request.postData() });
    if (mockMode === 'ok') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ choices: [{ message: { content: 'OK' } }] })
      });
    } else {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ error: { message: 'probe rejected test key' } })
      });
    }
  });

  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  const extensionId = new URL(sw.url()).host;
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  await page.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#setup-wizard');
  await page.screenshot({ path: path.join(artifactDir, 'wizard-fresh.png'), fullPage: true });

  const wizardText = await page.locator('#setup-wizard').innerText();
  assert(/首次配置向导/.test(wizardText) && /3 步上手/.test(wizardText) && /选一个服务商/.test(wizardText) && /测试连接/.test(wizardText), '首次安装应有三步向导和测试连接说明');
  const initialGuidance = await page.locator('#budget-guidance').innerText();
  assert(initialGuidance.includes('3072') && initialGuidance.includes('标准总结'), '默认应推荐标准总结 3072 tokens');
  records.push({ check: 'fresh-wizard', ok: true });

  await page.selectOption('#budget-preset-select', '6144');
  await page.click('#apply-budget-btn');
  assert((await page.inputValue('#max-tokens')) === '6144', '填入推荐值后输入框应为 6144');
  const guidanceAfter = await page.locator('#budget-guidance').innerText();
  assert(guidanceAfter.includes('不低于') && guidanceAfter.includes('标准总结') && guidanceAfter.includes('6144'), '预算引导应按默认模式重新判断并显示 6144 达标');
  records.push({ check: 'budget-recommendation-apply', ok: true });

  await page.fill('#base-url', 'https://api.bilibili.com/v1');
  await page.fill('#api-key', 'sk-local-probe-not-real');
  await page.fill('#model-name', 'probe-model');
  await page.click('#test-btn');
  await page.waitForSelector('#connection-report.ok', { timeout: 20000 });
  await page.waitForFunction(() => {
    const el = document.querySelector('#status-banner');
    return el && /连接成功/.test(el.textContent || '');
  }, null, { timeout: 10000 });
  const reportText = await page.locator('#connection-report').innerText();
  assert(['配置完整性', '接口连通', 'API Key 鉴权', '模型响应', '返回预览'].every((label) => reportText.includes(label)), '成功报告应展示配置/接口连通/鉴权/模型响应/返回预览五项');
  assert(mockHits.length === 1, `应只发出一次测试请求，实际 ${mockHits.length}`);
  const firstCall = mockHits[0];
  assert(firstCall.method === 'POST', '测试请求应为 POST');
  assert(firstCall.headers.authorization === 'Bearer sk-local-probe-not-real', '测试请求应携带配置的鉴权头');
  const callBody = JSON.parse(firstCall.body || '{}');
  assert(callBody.model === 'probe-model' && callBody.max_tokens === 16, '测试请求应使用填写的模型与轻量参数');
  await page.waitForFunction(() => !document.querySelector('#setup-wizard'), null, { timeout: 10000 });
  const savedAfterSuccess = await sw.evaluate(async (key) => (await chrome.storage.local.get(key))[key], STORAGE_KEY);
  assert(savedAfterSuccess.onboardingCompleted === true, '连接通过后 wizard 完成标记应持久化');
  assert(savedAfterSuccess.profiles[0].baseUrl === 'https://api.bilibili.com/v1', '接口地址应自动保存');
  assert(savedAfterSuccess.profiles[0].model === 'probe-model', '模型名应自动保存');
  assert(savedAfterSuccess.profiles[0].apiKey === 'sk-local-probe-not-real', '测试密钥应自动保存');
  assert(savedAfterSuccess.profiles[0].maxTokens === 6144, '套用的推荐预算应随自动保存生效');
  assert(savedAfterSuccess.defaultModeGroup === 'browse' && savedAfterSuccess.defaultMode === 'standard', '首次配置默认应为正常刷视频模式 → 标准总结');
  await page.screenshot({ path: path.join(artifactDir, 'wizard-success.png'), fullPage: true });
  records.push({ check: 'connection-success-and-autosave', ok: true });

  mockMode = 'auth';
  await page.click('#test-btn');
  await page.waitForSelector('#connection-report.failed', { timeout: 20000 });
  await page.waitForFunction(() => {
    const el = document.querySelector('#status-banner');
    return el && /鉴权失败/.test(el.textContent || '');
  }, null, { timeout: 10000 });
  assert(mockHits.length === 2, `失败诊断应再发一次请求，实际累计 ${mockHits.length}`);
  const failedText = await page.locator('#connection-report').innerText();
  const failedBanner = await page.locator('#status-banner').innerText();
  assert(failedText.includes('API Key 未通过身份验证'), '401 报告应定位到 API Key 鉴权失败');
  assert(failedBanner.includes('鉴权失败') && failedBanner.includes('probe rejected test key'), '401 横幅应保留服务端原因便于排查');
  assert(failedText.includes('API Key'), '401 报告应给出 API Key 修复建议');
  assert(!failedText.includes('回复可用'), '401 时不应声称模型回复成功');
  records.push({ check: 'connection-401-diagnostics', ok: true });

  const beforePrefs = savedAfterSuccess;
  assert(beforePrefs.continuationMode === 'auto' && beforePrefs.maxContinuations === 2 && beforePrefs.enableVisualEvidence === false, '新偏好默认值应为自动续写/最多 2 次/视觉证据关闭');
  await page.selectOption('#continuation-mode', 'off');
  await page.waitForFunction(async (key) => ((await chrome.storage.local.get(key))[key]?.continuationMode) === 'off', STORAGE_KEY, { timeout: 5000 });
  await page.waitForSelector('#continuation-mode');
  await page.selectOption('#max-continuations', '3');
  await page.waitForFunction(async (key) => ((await chrome.storage.local.get(key))[key]?.maxContinuations) === 3, STORAGE_KEY, { timeout: 5000 });
  await page.waitForSelector('#enable-visual-evidence');
  await page.check('#enable-visual-evidence');
  await page.waitForFunction(async (key) => ((await chrome.storage.local.get(key))[key]?.enableVisualEvidence) === true, STORAGE_KEY, { timeout: 5000 });
  const savedPrefs = await sw.evaluate(async (key) => (await chrome.storage.local.get(key))[key], STORAGE_KEY);
  assert(savedPrefs.continuationMode === 'off' && savedPrefs.maxContinuations === 3 && savedPrefs.enableVisualEvidence === true, '续写与视觉证据偏好应真实写入 chrome.storage');
  await page.screenshot({ path: path.join(artifactDir, 'preferences-saved.png'), fullPage: true });
  records.push({ check: 'preference-persistence', ok: true });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#continuation-mode');
  assert((await page.$('#setup-wizard')) === null, '重新加载后已完成向导不应再次出现');
  assert((await page.inputValue('#continuation-mode')) === 'off', '重新加载后续写偏好应保持关闭');
  assert((await page.inputValue('#max-continuations')) === '3', '重新加载后续写上限应保持 3');
  assert(await page.isChecked('#enable-visual-evidence'), '重新加载后画面证据开关应保持开启');
  records.push({ check: 'preference-reload', ok: true });

  // 两大使用场景：初始默认正常刷视频/标准总结；顶栏徽章与双大类卡片可直达切换并原地提示；切回或点恢复初始默认均持久化。
  assert(
    (await page.locator('#jump-default-mode-btn').innerText()).includes('正常刷视频模式 · 标准总结'),
    '设置页顶栏默认模式快捷胶囊初始应显示正常刷视频模式 · 标准总结'
  );
  await page.locator('#jump-default-mode-btn').click();
  await page.locator('#default-mode-group').scrollIntoViewIfNeeded();
  assert((await page.inputValue('#default-mode-group')) === 'browse' && (await page.inputValue('#default-mode')) === 'standard', '设置页初始应显示正常刷视频模式与标准总结');
  assert((await page.locator('.default-mode-origin-tag').count()) === 1, '处于初始默认模式时应显示「当前为初始默认」标识');
  assert(JSON.stringify(await page.locator('#default-mode option').evaluateAll((nodes) => nodes.map((n) => n.value))) === JSON.stringify(['detailed', 'standard', 'brief', 'custom']), '正常刷视频应只列深度/标准/省流/自定义总结');
  // 通过直观大类卡片切换到学习模式
  await page.locator('.default-group-card[data-default-group="study"]').click();
  await page.waitForFunction(async (key) => {
    const saved = (await chrome.storage.local.get(key))[key];
    return saved?.defaultModeGroup === 'study' && saved?.defaultMode === 'classroom';
  }, STORAGE_KEY, { timeout: 5000 });
  await page.waitForSelector('#default-mode-group');
  assert((await page.inputValue('#default-mode-group')) === 'study' && (await page.inputValue('#default-mode')) === 'classroom', '切换学习模式后应自动选中课堂标准模式');
  assert(
    (await page.locator('#prefs-status-banner').innerText()).includes('学习模式 · 标准模式'),
    '在总结行为偏好卡片内修改默认模式后应原地显示保存反馈'
  );
  assert((await page.locator('#reset-default-mode-btn').isVisible()), '改为非初始默认模式后应提供「恢复初始默认」按钮');
  assert(JSON.stringify(await page.locator('#default-mode option').evaluateAll((nodes) => nodes.map((n) => n.value))) === JSON.stringify(['classroom', 'custom']), '学习模式应只列标准模式与自定义模式');
  const studyGuidance = await page.locator('#budget-guidance').innerText();
  assert(studyGuidance.includes('学习标准模式') && studyGuidance.includes('6144'), '学习标准模式预算引导应使用新名称与 6144 推荐值');
  await page.selectOption('#default-mode', 'custom');
  await page.waitForFunction(async (key) => {
    const saved = (await chrome.storage.local.get(key))[key];
    return saved?.defaultModeGroup === 'study' && saved?.defaultMode === 'custom';
  }, STORAGE_KEY, { timeout: 5000 });
  await page.evaluate(async (key) => {
    const saved = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({
      [key]: {
        ...saved,
        customTemplates: [
          {
            id: 'tpl_study_demo',
            label: '复习提纲',
            shortDesc: '提炼知识点与易错题',
            prompt: '请按知识点与易错题整理复习提纲。',
            createdAt: 1,
            updatedAt: 1
          }
        ],
        customPromptPresetId: 'tpl_study_demo'
      }
    });
  }, STORAGE_KEY);
  await page.waitForSelector('#default-custom-preset');
  await page.selectOption('#default-custom-preset', 'tpl_study_demo');
  await page.waitForFunction(async (key) => {
    const saved = (await chrome.storage.local.get(key))[key];
    return saved?.customPromptPresetId === 'tpl_study_demo';
  }, STORAGE_KEY, { timeout: 5000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#default-mode-group');
  assert((await page.inputValue('#default-mode-group')) === 'study' && (await page.inputValue('#default-mode')) === 'custom', '重新加载后应保留学习模式 → 自定义模式');
  assert((await page.inputValue('#default-custom-preset')) === 'tpl_study_demo', '重新加载后应保留默认自定义模板');
  await page.screenshot({ path: path.join(artifactDir, 'mode-groups-study-custom.png'), fullPage: true });
  // 点击「恢复初始默认」一键回到正常刷视频模式 · 标准总结
  await page.locator('#reset-default-mode-btn').scrollIntoViewIfNeeded();
  await page.locator('#reset-default-mode-btn').click();
  await page.waitForFunction(async (key) => {
    const saved = (await chrome.storage.local.get(key))[key];
    return saved?.defaultModeGroup === 'browse' && saved?.defaultMode === 'standard';
  }, STORAGE_KEY, { timeout: 5000 });
  await page.waitForSelector('#default-mode-group');
  assert((await page.inputValue('#default-mode')) === 'standard', '点击恢复初始默认应回到正常刷视频模式 · 标准总结');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#default-mode-group');
  assert((await page.inputValue('#default-mode-group')) === 'browse' && (await page.inputValue('#default-mode')) === 'standard', '重新加载后应保留正常刷视频模式 → 标准总结');
  await page.screenshot({ path: path.join(artifactDir, 'mode-groups-browse-standard.png'), fullPage: true });
  records.push({ check: 'mode-group-settings-persistence', ok: true });

  assert(pageErrors.length === 0, `options 页面不应有未捕获错误：${pageErrors.join(' | ')}`);
  // 浏览器可能为被故意触发的 401 网络请求记录一条资源错误；排除该预期后页面控制台应为空。
  const unexpectedConsole = consoleErrors.filter((text) => !/401|Unauthorized/i.test(text));
  assert(unexpectedConsole.length === 0, `options 页面不应有未预期的控制台错误：${unexpectedConsole.join(' | ')}`);
  records.push({ check: 'page-errors-clean', ok: true, mockHits: mockHits.length, consoleErrors });
  fs.writeFileSync(path.join(artifactDir, 'browser-result.json'), JSON.stringify({ ok: true, records }, null, 2));
  console.log('V030_BROWSER_PASS', JSON.stringify(records));
} finally {
  await context?.close().catch(() => {});
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
