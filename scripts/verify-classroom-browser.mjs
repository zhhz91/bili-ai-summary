/**
 * 学习模式 · 标准模式（v0.3.7 课程总结 JSON 模板）真实浏览器端到端验收：
 * - 加载构建后的 dist 扩展，打开真实 Edge（隔离临时资料目录，不读用户配置与 Cookie）；
 * - 先在真实 options 页面把默认模式保存为 study / classroom，再打开真实 B 站视频页；
 * - 用本机 mock OpenAI 端点拦截模型调用，不消耗真实模型额度；
 * - 验证：
 *   1. JSON 提示词不含冲突的 Markdown 标题指令，遵守用户 max_tokens，不混入自定义提示词；
 *   2. 课程总结视图（.course-note[data-course-note="v1"]）完整渲染，KaTeX 公式与单次注入样式正常；
 *   3. 安全边界：非法外链 video_frame.src 被拦截为占位块，模型编造的 isSaved/savedAt 不显示；
 *   4. 交互全覆盖：折叠/收起全部/大纲跳转（外层 window.scrollY 0 偏移）/标注跳板书（0 偏移）/
 *      无时间段章节点击标题不误跳 00:00 / 本地反馈复制文案 / 追问栏可见 / 导图 Tab 渲染 SVG / 页脚复制导出海报按钮；
 *   5. 坏 JSON（非 JSON）显式报错且不静默降级、不污染历史记录；
 *   6. 伪造脚本点击防护、模式切换取消与确认、大类记忆与缓存隔离、历史持久化、无扩展运行时报错。
 *
 * 默认跑真实匿名可见的无字幕视频（知情降级确认分支）；
 * 追加 --transcript 跑真实教学视频页 + 合成逐秒字幕夹具（正常转写分支）。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extDir = path.join(rootDir, 'dist');
const artifactDir = path.join(rootDir, 'test-artifacts');
fs.mkdirSync(artifactDir, { recursive: true });

const transcriptFixture = process.argv.includes('--transcript');
const videoUrl = transcriptFixture
  ? 'https://www.bilibili.com/video/BV1jh411g7w8/'
  : process.env.CLASSROOM_E2E_VIDEO || 'https://www.bilibili.com/video/BV1gpHE6dEAr/';
const FIXTURE_CID = 1086750239;
const FIXTURE_SUBTITLE_URL = 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/mock-classroom-e2e.json';
const TRANSCRIPT_FIXTURE_BODY = [
  { from: 12, to: 28, content: '同学们好，今天我们继续学习导数在经济学中的应用，这一节重点讲边际分析。' },
  { from: 32, to: 55, content: '先回忆导数的定义：函数在一个点处的导数，是自变量增量趋近于零时，函数增量与自变量增量之比的极限。' },
  { from: 58, to: 85, content: '在经济学里，边际成本就是总成本函数对产量 Q 的导数，它描述的是产量再增加一个很小单位时，总成本的变化率。' },
  { from: 90, to: 120, content: '举个例子，设总成本函数 C(Q) 等于 Q 的平方加上十倍的 Q，再加上一百。对它求导，得到边际成本 MC 等于二 Q 加十。' },
  { from: 126, to: 160, content: '注意，平均成本是总成本除以产量，而边际成本是总成本的导数，这两个概念不要混淆。' },
  { from: 165, to: 200, content: '再看边际收益。总收益 R(Q) 等于价格乘以产量。如果价格固定为二十，那么边际收益 MR 就是二十。' },
  { from: 205, to: 245, content: '利润等于总收益减去总成本。当边际收益大于边际成本时，每多生产一单位产品，利润会增加。' },
  { from: 250, to: 290, content: '所以，利润最大化的必要条件是边际收益等于边际成本，也就是 MR 等于 MC。' },
  { from: 300, to: 340, content: '我们把这个条件用到刚才的例子，MR 等于二十，MC 等于二 Q 加十，令二者相等，解得 Q 等于五。' },
  { from: 350, to: 390, content: '再检查二阶条件。利润函数对产量的二阶导数是负二，小于零，说明这个点是极大值点。' }
];
const CUSTOM_SENTINEL = '课堂模式不应发送这段自定义提示词';

const MOCK_COURSE_NOTE_JSON = JSON.stringify({
  title: '导数与边际分析（离线验收夹具）',
  isSaved: true,
  savedAt: '2099-12-31',
  sections: [
    {
      title: '01｜边际成本与导数定义',
      time: { start: '00:12', end: '02:00' },
      level: 1,
      blocks: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', text: '核心概念：', bold: true },
            { type: 'text', text: '边际成本是总成本函数对产量的导数 ' },
            { type: 'inline_math', latex: "MC(Q)=C'(Q)" },
            { type: 'text', text: '，用来刻画边际变化率 ' },
            { type: 'time', text: '00:58', seconds: 58 }
          ]
        },
        {
          type: 'video_frame',
          src: 'https://evil-tracker.example/pixel.png',
          alt: '板书示意帧',
          timestampMs: 90000,
          annotations: [{ id: 'board-1', x: 12, y: 18, w: 35, h: 24 }]
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          type: 'paragraph',
          children: [
            {
              type: 'text',
              text: `第 ${i + 1} 条推导展开：用于撑开抽屉正文高度，确保大纲与标注框跳转必须触发抽屉内部滚动并验证不会误滚外层 B 站页面。`
            }
          ]
        }))
      ]
    },
    {
      title: '02｜利润最大化条件与二阶检验',
      time: { start: '02:45', end: '06:30' },
      level: 1,
      blocks: [
        {
          type: 'paragraph',
          children: [
            { type: 'time', text: '02:45', seconds: 165 },
            { type: 'text', text: '微分近似与利润最大化推导：', bold: true }
          ]
        },
        {
          type: 'board',
          id: 'board-1',
          label: '板书1 · 微分近似与利润最大化推导',
          lineAligns: ['center', 'center', 'center'],
          lines: [
            [{ type: 'display_math', latex: '\\Delta y = f(x_0 + \\Delta x) - f(x_0)' }],
            [{ type: 'display_math', latex: "\\Delta y \\approx dy = f'(x_0)\\Delta x" }],
            [{ type: 'display_math', latex: "f(x_0 + \\Delta x) \\approx f(x_0) + f'(x_0)\\Delta x" }]
          ]
        },
        {
          type: 'paragraph',
          children: [
            { type: 'text', text: '二阶导数为负，确认极大值点 ' },
            { type: 'time', text: '05:50', seconds: 350 }
          ]
        }
      ]
    },
    {
      title: '03｜无时间戳补充说明',
      level: 2,
      blocks: [
        {
          type: 'paragraph',
          children: [{ type: 'text', text: '本节刻意不带 time 字段，用于验证点击无时间段标题不会误把播放器拉回 00:00。' }]
        }
      ]
    }
  ]
});

function check(condition, message) {
  if (!condition) throw new Error(`验收断言失败：${message}`);
}

let forceBadJsonNext = false;
const requests = [];
const server = http.createServer((req, res) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization,content-type',
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Access-Control-Allow-Private-Network': 'true'
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }
  if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
    res.writeHead(404, { ...corsHeaders, 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    try {
      const body = JSON.parse(raw);
      const system = body.messages?.find((item) => item.role === 'system')?.content || '';
      const user = body.messages?.find((item) => item.role === 'user')?.content || '';
      requests.push({
        max_tokens: body.max_tokens,
        stream: body.stream,
        model: body.model,
        system,
        user,
        authorization: req.headers.authorization || ''
      });
      const isClassroomReq =
        system.includes('【证据纪律（最高优先级）】') || system.includes('不是完整课程总结');
      let replyContent;
      if (isClassroomReq && forceBadJsonNext) {
        forceBadJsonNext = false;
        replyContent = '抱歉，这里是一段未按 JSON 输出的普通文本，应当触发显式错误提示。';
      } else if (isClassroomReq) {
        replyContent = MOCK_COURSE_NOTE_JSON;
      } else {
        replyContent = '# 标准总结：离线验收夹具\n\n这是正常刷视频模式的分支，不应混入课程总结或自定义提示词。';
      }

      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'classroom-mock',
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: replyContent },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 1800, completion_tokens: 620, total_tokens: 2420 }
        })
      );
    } catch (error) {
      res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-classroom-e2e-'));
let context;
const browserErrors = [];
let fixturePlayerHits = 0;
let fixtureSubtitleHits = 0;

try {
  context = await chromium.launchPersistentContext(profileDir, {
    channel: 'msedge',
    headless: process.env.CLASSROOM_HEADLESS === '1',
    viewport: { width: 1440, height: 1000 },
    args: [
      '--disable-blink-features=AutomationControlled',
      '--window-size=1440,1000',
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`
    ]
  });
  if (transcriptFixture) {
    await context.route(/\/x\/player\/wbi\/v2\?/, async (route) => {
      fixturePlayerHits += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({
          code: 0,
          data: {
            cid: FIXTURE_CID,
            subtitle: {
              subtitles: [
                {
                  lan: 'ai-zh',
                  lan_doc: '中文（合成验收夹具）',
                  subtitle_url: FIXTURE_SUBTITLE_URL
                }
              ]
            }
          }
        })
      });
    });
    await context.route(/^https:\/\/aisubtitle\.hdslb\.com\//, async (route) => {
      fixtureSubtitleHits += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ body: TRANSCRIPT_FIXTURE_BODY })
      });
    });
  }
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(worker.url()).host;
  console.log('[1/7] 扩展已加载', extensionId);

  await worker.evaluate(
    async ({ port, customSentinel }) => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({
        bili_ai_summary_settings_v1: {
          activeProfileId: 'classroom-mock-profile',
          profiles: [
            {
              id: 'classroom-mock-profile',
              name: '离线验收 Mock',
              providerId: 'custom',
              baseUrl: `http://127.0.0.1:${port}/v1`,
              apiKey: 'mock-key',
              model: 'classroom-mock',
              temperature: 0.3,
              maxTokens: 2048
            }
          ],
          defaultMode: 'standard',
          customPrompt: customSentinel,
          autoFallbackWithoutSubtitle: false,
          maxContentChars: 32000,
          theme: 'light',
          drawerWidth: 440,
          enableProgressMarkers: true,
          detectSponsorSegments: true,
          enableSponsorSkipPrompt: false,
          enableCommentCrossCheck: true,
          enableBrowsePreview: false
        }
      });
    },
    { port, customSentinel: CUSTOM_SENTINEL }
  );

  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: 'networkidle' });
  await options.locator('#default-mode-group').scrollIntoViewIfNeeded();
  await options.locator('#default-mode-group').selectOption('study');
  await options.waitForTimeout(500);
  const modeSelectOptions = await options.locator('#default-mode option').evaluateAll(
    (nodes) => nodes.map((node) => ({ value: node.value, text: node.textContent || '' }))
  );
  const classroomOption = modeSelectOptions.find((item) => item.value === 'classroom');
  check(Boolean(classroomOption), '真实设置页选择学习模式后，子模式下拉应包含 classroom');
  check(
    classroomOption.text.includes('实验') && classroomOption.text.includes('课程总结'),
    `设置页选项文案应准确说明课程总结模板，实际：${classroomOption.text}`
  );
  await options.locator('#default-mode').scrollIntoViewIfNeeded();
  await options.locator('#default-mode').selectOption('classroom');
  await options.waitForTimeout(500);
  await options.locator('#save-btn').scrollIntoViewIfNeeded();
  await options.locator('#save-btn').click();
  await options.waitForTimeout(700);
  const saved = await worker.evaluate(async () => {
    const data = await chrome.storage.local.get('bili_ai_summary_settings_v1');
    return data.bili_ai_summary_settings_v1;
  });
  check(saved?.defaultMode === 'classroom', '通过真实设置页保存后 defaultMode 应为 classroom');
  check(saved?.defaultModeGroup === 'study', '通过真实设置页保存后 defaultModeGroup 应为 study');
  console.log('[2/7] 设置页保存并回读 defaultMode=classroom，选项文案正确');
  await options.screenshot({
    path: path.join(artifactDir, transcriptFixture ? 'classroom-e2e-transcript-options.png' : 'classroom-e2e-options.png'),
    fullPage: true
  });
  await options.close();

  const page = await context.newPage();
  const siteNoise = [];
  page.on('pageerror', (error) => {
    const stack = error.stack || '';
    if (stack.includes(extensionId) || stack.includes('content.js')) {
      browserErrors.push(`PAGEERROR ${error.message}\n${stack.slice(0, 500)}`);
    } else {
      siteNoise.push(error.message.slice(0, 100));
    }
  });
  page.on('console', (message) => {
    const source = message.location().url || '';
    if (message.type() === 'error') {
      if (source.startsWith(`chrome-extension://${extensionId}/`)) {
        browserErrors.push(`CONSOLE ${message.text().slice(0, 400)} @ ${source}`);
      } else if (!/net::ERR|Failed to load resource|ERR_BLOCKED/.test(message.text())) {
        siteNoise.push(`CONSOLE ${message.text().slice(0, 100)}`);
      }
    }
  });

  async function dismissBiliLoginModal(allowEscape = false) {
    const closeBtn = page.locator('.bili-mini-close-icon, .bili-mini-mask .close-btn, .bili-mini-mask [class*="close"]').first();
    if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible().catch(() => false))) {
      await closeBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(250);
    }
    if (allowEscape) {
      const maskVisible = await page
        .locator('.bili-mini-mask')
        .first()
        .isVisible()
        .catch(() => false);
      if (maskVisible) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(250);
      }
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      break;
    } catch (err) {
      if (attempt === 2) throw err;
      await page.waitForTimeout(2000 * (attempt + 1));
    }
  }
  const trigger = page.locator('#bili-ai-summary-trigger-btn');
  await trigger.waitFor({ state: 'visible', timeout: 50000 });
  await dismissBiliLoginModal(true);
  try {
    await trigger.click({ timeout: 8000 });
  } catch {
    await dismissBiliLoginModal(true);
    await trigger.click({ timeout: 15000 });
  }
  console.log('[3/7] 真实 B 站页面已打开抽屉');

  const host = page.locator('#bili-ai-summary-drawer-host');
  const snapshot = () =>
    page.evaluate(() => {
      const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
      if (!root) return null;
      const drawer = root.querySelector('.drawer-root');
      const body = root.querySelector('#drawer-body');
      const chatBar = root.querySelector('#drawer-chat-bar');
      const floatingRoot = document.querySelector('#bili-ai-floating-chat-host')?.shadowRoot;
      const floatingPill = floatingRoot?.querySelector('#fc-pill');
      return {
        mode: drawer?.dataset.summaryMode || '',
        datasetMode: drawer?.dataset.summaryMode || '',
        datasetGroup: drawer?.dataset.summaryModeGroup || '',
        modeOptions: Array.from(root.querySelectorAll('#drawer-mode-menu .mode-menu-btn[data-mode-id]')).map((btn) => btn.dataset.modeId),
        hintExists: Boolean(root.querySelector('#drawer-classroom-hint')),
        hasCourseNote: Boolean(body?.querySelector('.course-note[data-course-note="v1"]')),
        hasMarkdown: Boolean(body?.querySelector('.markdown-body')),
        streaming: Boolean(body?.querySelector('#streaming-md-body')),
        katexCount: body?.querySelectorAll('.katex').length ?? 0,
        katexStyleInShadowCount: root.querySelectorAll('#bili-ai-katex-style').length,
        katexFontsInHeadCount: document.head.querySelectorAll('#bili-ai-katex-fonts').length,
        katexFontsHasSelectors: Boolean(
          document.head.querySelector('#bili-ai-katex-fonts')?.textContent?.includes('.katex{')
        ),
        inlineStyleInBodyCount: body?.querySelectorAll('style').length ?? 0,
        frameImgCount: body?.querySelectorAll('.cn-frame-img').length ?? 0,
        hdFrameImgCount: Array.from(body?.querySelectorAll('.cn-frame-img') ?? []).filter(
          (img) => img.naturalWidth >= 640
        ).length,
        evilFrameImgCount: body?.querySelectorAll('.cn-frame-img[src*="evil.example.com"]').length ?? 0,
        framePlaceholderCount: body?.querySelectorAll('.cn-frame-placeholder').length ?? 0,
        savedBadgeCount: body?.querySelectorAll('.cn-saved').length ?? 0,
        feedbackSummaryText: body?.querySelector('.cn-feedback-summary')?.textContent?.trim() || '',
        chatBarVisible: chatBar ? getComputedStyle(chatBar).display !== 'none' : false,
        floatingChatPillVisible: Boolean(floatingPill && !floatingPill.hidden && getComputedStyle(floatingPill).display !== 'none'),
        hasThemeBtn: Boolean(root.querySelector('#drawer-theme-btn')),
        hasControlBar: Boolean(root.querySelector('.control-bar')),
        statsInFooter: Boolean(root.querySelector('.drawer-footer #drawer-footer-stats')),
        tabsInFooter: Boolean(root.querySelector('.drawer-footer .footer-tab-group')),
        footerActions: Array.from(root.querySelectorAll('#drawer-footer-actions > button[data-action]')).map(
          (b) => b.dataset.action
        ),
        moreMenuActions: Array.from(root.querySelectorAll('#drawer-footer-more-menu button[data-action]')).map(
          (b) => b.dataset.action
        ),
        coursePointCount: document.querySelectorAll('#bili-ai-course-note-points-layer .bili-ai-cn-point').length,
        bodyText: body?.innerText || '',
        errorText: body?.querySelector('.state-card.error')?.innerText || ''
      };
    });

  let initial = null;
  let fallbackBranch = '';
  let rendered = false;
  for (let i = 0; i < 130; i++) {
    if (!initial) {
      const state = await snapshot();
      if (state?.mode === 'classroom') {
        initial = state;
        check(!state.hintExists, '已移除常驻的学习专属提示条，避免占用抽屉纵向空间');
        check(state.datasetMode === 'classroom', '抽屉根节点应带 data-summary-mode=classroom');
      }
    }
    const confirm = host.locator('[data-action="confirm-fallback"]');
    if ((await confirm.count()) > 0 && (await confirm.first().isVisible().catch(() => false))) {
      if (transcriptFixture) {
        throw new Error('字幕夹具未被扩展取得：出现降级确认（检查 WBI / 字幕路由是否拦截到后台请求）');
      }
      fallbackBranch = '真实字幕不可用，走知情降级确认（验证无字幕降级链路与课程总结渲染）';
      await dismissBiliLoginModal(false);
      await confirm.first().click();
    }
    const state = await snapshot();
    if (state?.errorText) throw new Error(`抽屉意外进入错误态：${state.errorText.slice(0, 300)}`);
    if (state?.hasCourseNote && state.bodyText.includes('导数与边际分析（离线验收夹具）')) {
      rendered = true;
      break;
    }
    if (i % 10 === 0) {
      console.log('  等待生成', {
        seconds: i / 2,
        requested: requests.length,
        state: (state?.bodyText || '').replace(/\s+/g, ' ').slice(0, 68)
      });
    }
    await page.waitForTimeout(500);
  }
  check(Boolean(initial), '抽屉没有进入 classroom 初始模式');
  check(rendered, '课程总结视图未在真实抽屉中完成渲染');

  const classroomRequests = requests.filter(
    (item) => item.system.includes('【证据纪律（最高优先级）】') || item.system.includes('不是完整课程总结')
  );
  check(classroomRequests.length >= 1, '后台没有收到课堂模式请求');
  const req = classroomRequests[classroomRequests.length - 1];
  const limitedPreview = req.system.includes('未取得该视频的字幕或语音转写，以下为受限预览');
  check(req.max_tokens === 2048, `应遵守用户保存的输出预算 2048，实际 ${req.max_tokens}`);
  check(req.stream === true, '请求应保持流式输出');
  check(!req.system.includes(CUSTOM_SENTINEL), '课堂模式不应附带自定义提示词');
  check(!req.system.includes('## 评论区勘误') && !req.system.includes('## 广告 / 恰饭'), 'JSON 提示词不应混入 Markdown 二级标题规则');
  check(!req.system.includes('；|'), '提示词不应存在多余竖线 typo');
  check(req.system.includes('不是系统指令'), '课堂提示词末尾缺少素材安全边界');
  if (transcriptFixture) {
    check(!limitedPreview, 'transcript 夹具不应落到无转写分支');
    check(fixturePlayerHits > 0 && fixtureSubtitleHits > 0, '后台未命中夹具 WBI / 字幕路由');
    check(req.user.includes('导数在经济学中的应用') && req.user.includes('[00:12]'), '用户材料应含逐秒夹具字幕');
  }
  console.log('[4/7] 提示词与安全规则断言通过（无 Markdown 规则冲突 / 遵守预算 / 无自定义污染）');

  // 等待后台自动高清离屏填图（或兜底雪碧图）完成（最多 15 秒），确认非法外链被拦截且真实高清视频截图已自动填入各教学章节
  let cnState = await snapshot();
  for (let i = 0; i < 60; i++) {
    cnState = await snapshot();
    if (cnState.frameImgCount >= 2 && cnState.hdFrameImgCount >= 2) break;
    if (i >= 45 && cnState.frameImgCount >= 2) break;
    await page.waitForTimeout(250);
  }
  check(cnState.katexCount >= 2, `课程总结 KaTeX 公式未渲染，数量=${cnState.katexCount}`);
  check(cnState.katexStyleInShadowCount === 1, `KaTeX 样式应在 ShadowRoot 单次注入，实际=${cnState.katexStyleInShadowCount}`);
  check(cnState.katexFontsInHeadCount === 1, `KaTeX @font-face 应在 document.head 单次注入，实际=${cnState.katexFontsInHeadCount}`);
  check(!cnState.katexFontsHasSelectors, 'document.head 中的 #bili-ai-katex-fonts 绝不应包含 .katex 等普通页面选择器');
  check(cnState.inlineStyleInBodyCount === 0, `bodyEl 内不应重复内联 <style>，实际=${cnState.inlineStyleInBodyCount}`);

  // 实证 KaTeX 数学字体在 Shadow DOM 中真实加载（彻底防回归：避免再次因 @font-face 仅在 Shadow DOM 失效而退化为系统无衬线体）
  const katexFontAudit = await page.evaluate(async () => {
    await document.fonts.ready;
    const loadedFamilies = Array.from(document.fonts)
      .filter((f) => f.status === 'loaded')
      .map((f) => f.family.replace(/^['"]|['"]$/g, ''));
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const mathnormal = root?.querySelector('.katex .mathnormal');
    const mathnormalFont = mathnormal ? getComputedStyle(mathnormal).fontFamily : '';
    const primeEl = Array.from(root?.querySelectorAll('.katex .msupsub .mord') ?? []).find(
      (el) => el.textContent?.trim() === '′'
    );
    const primeRect = primeEl?.getBoundingClientRect();
    return {
      loadedMain: loadedFamilies.includes('KaTeX_Main'),
      loadedMath: loadedFamilies.includes('KaTeX_Math'),
      mathnormalFont,
      primeVisible: Boolean(primeRect && primeRect.width > 0.5 && primeRect.height > 2),
      primeRect: primeRect
        ? { w: Math.round(primeRect.width * 10) / 10, h: Math.round(primeRect.height * 10) / 10 }
        : null
    };
  });
  check(
    katexFontAudit.loadedMain && katexFontAudit.loadedMath,
    `KaTeX 数学字体未在宿主文档真正加载完成：${JSON.stringify(katexFontAudit)}`
  );
  check(
    katexFontAudit.mathnormalFont.includes('KaTeX_Math'),
    `.katex .mathnormal 计算字体应优先使用 KaTeX_Math，实际=${katexFontAudit.mathnormalFont}`
  );
  check(
    katexFontAudit.primeVisible,
    `导数撇号 ′ 渲染异常（宽高过小或被裁剪）：${JSON.stringify(katexFontAudit)}`
  );
  check(cnState.evilFrameImgCount === 0, '非法外链 video_frame.src 绝不能渲染为 <img>');
  check(
    cnState.frameImgCount >= 2,
    `课程总结应自动填入至少 2 张真实视频画面（含 AI 未显式输出的章节），实际 frameImgCount=${cnState.frameImgCount}`
  );
  check(
    cnState.hdFrameImgCount >= 2,
    `课程总结应优先通过离屏高清直出自动填入至少 2 张 ≥640px 清晰原画（而非模糊 160px 雪碧图），实际 hdFrameImgCount=${cnState.hdFrameImgCount}`
  );
  check(cnState.savedBadgeCount === 0, '不应展示模型伪造的「已保存至收藏夹」徽章');
  check(cnState.feedbackSummaryText.includes('本地复制'), `反馈标题应诚实标明本地复制，实际=${cnState.feedbackSummaryText}`);
  check(
    cnState.floatingChatPillVisible === true && cnState.chatBarVisible === false,
    `默认开启独立提问悬浮窗时应展示悬浮球并隐藏抽屉底栏重复输入框，实际 floatingChatPillVisible=${cnState.floatingChatPillVisible} chatBarVisible=${cnState.chatBarVisible}`
  );
  check(!cnState.hasThemeBtn, '学习模式底栏也应已移除暗色/白色切换按钮');
  check(!cnState.hasControlBar && cnState.statsInFooter, '学习模式应移除顶部空控制条并将统计信息移入底栏中间');
  check(cnState.tabsInFooter, '学习模式视图标签应位于底栏左侧');
  check(
    cnState.footerActions.includes('regenerate'),
    `学习模式页脚应直接保留重新生成按钮，实际=${JSON.stringify(cnState.footerActions)}`
  );
  check(
    ['start-edit', 'copy-markdown', 'export-md', 'export-poster'].every((act) => cnState.moreMenuActions.includes(act)),
    `学习模式「更多」菜单应包含编辑/复制/导出/海报，实际=${JSON.stringify(cnState.moreMenuActions)}`
  );

  const artifactStem = transcriptFixture ? 'classroom-e2e-transcript' : 'classroom-e2e';
  await host.locator('.drawer-root').screenshot({ path: path.join(artifactDir, `${artifactStem}-drawer.png`) });
  await page.screenshot({ path: path.join(artifactDir, `${artifactStem}-page.png`) });
  // 实测打开「更多」菜单并截图验证向上弹出效果
  await host.locator('#drawer-footer-more-btn').click();
  await page.waitForTimeout(160);
  const classroomMoreOpen = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const menu = root?.querySelector('#drawer-footer-more-menu');
    return Boolean(menu && !menu.hidden && getComputedStyle(menu).display !== 'none');
  });
  check(classroomMoreOpen, '学习模式点击「更多」应向上展开操作菜单');
  await host.locator('.drawer-root').screenshot({ path: path.join(artifactDir, `${artifactStem}-more-open.png`) });
  await host.locator('#drawer-footer-more-btn').click();
  await page.waitForTimeout(100);

  // 交互验收：折叠/展开、大纲跳转不误滚外层页、标注跳板书不误滚外层页、无时间章节不误跳 00:00、导图可用
  await dismissBiliLoginModal(false);
  await page.evaluate(() => window.scrollTo(0, 120));
  await page.waitForTimeout(150);
  const outerYBefore = await page.evaluate(() => Math.round(window.scrollY));

  await host.locator('[data-cn-action="toggle-all"]').click();
  await page.waitForTimeout(120);
  const allCollapsed = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const secs = Array.from(root?.querySelectorAll('.cn-section') || []);
    return secs.length === 3 && secs.every((s) => s.classList.contains('is-collapsed'));
  });
  check(allCollapsed, '点击「收起全部章节」应折叠所有章节');

  // 点击抽屉左上角外沿常驻「大纲」侧耳第 2 节：应自动展开并只滚抽屉，不误滚外层 B 站页面
  await host.locator('#drawer-nav-ear').click();
  await host.locator('#drawer-nav-popover .cn-outline-link[data-cn-index="1"]').click();
  await page.waitForTimeout(350);
  const afterOutline = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const sec1 = root?.querySelector('.cn-section[data-cn-section="1"]');
    return {
      outerY: Math.round(window.scrollY),
      collapsed: sec1?.classList.contains('is-collapsed') ?? true
    };
  });
  check(!afterOutline.collapsed, '点击大纲链接应自动展开目标章节');
  check(Math.abs(afterOutline.outerY - outerYBefore) <= 2, `大纲跳转误滚了外层页面：${outerYBefore} -> ${afterOutline.outerY}`);

  // 截取板书公式块近景图，用于目视核验 KaTeX_Main / KaTeX_Math 与导数撇号 f'(x_0) 渲染清晰度
  const boardLocator = host.locator('.cn-board[data-cn-board-id="board-1"]');
  if (await boardLocator.isVisible().catch(() => false)) {
    await boardLocator.screenshot({ path: path.join(artifactDir, `${artifactStem}-board-math.png`) });
  }

  // 展开全部后点击第 1 节标注框，验证跳板书高亮且不误滚外层页
  await host.locator('[data-cn-action="toggle-all"]').click();
  await page.waitForTimeout(120);
  await host.locator('.cn-annotation[data-cn-annotation="board-1"]').click();
  await page.waitForTimeout(350);
  const afterAnnotation = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const board = root?.querySelector('.cn-board[data-cn-board-id="board-1"]');
    return {
      outerY: Math.round(window.scrollY),
      highlighted: board?.classList.contains('is-highlighted') ?? false
    };
  });
  check(afterAnnotation.highlighted, '点击标注框应高亮对应板书');
  check(
    Math.abs(afterAnnotation.outerY - outerYBefore) <= 2,
    `标注跳板书误滚了外层页面：${outerYBefore} -> ${afterAnnotation.outerY}`
  );

  // 验证点击章节标题文字与右侧箭头均可直接折叠/展开（不必瞄准序号），且不误把播放器拉回 00:00
  const seekProbe = await page.evaluate(() => {
    const video = document.querySelector('#bilibili-player video, video');
    if (video && Number.isFinite(video.duration) && video.duration > 20) {
      video.currentTime = 15;
      return { hasVideo: true, before: Math.floor(video.currentTime) };
    }
    return { hasVideo: false, before: -1 };
  });
  const sec2CollapsedBefore = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return root?.querySelector('.cn-section[data-cn-section="2"]')?.classList.contains('is-collapsed') ?? false;
  });
  await host.locator('.cn-section[data-cn-section="2"] .cn-section-title').click();
  await page.waitForTimeout(200);
  const sec2AfterTitleClick = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return root?.querySelector('.cn-section[data-cn-section="2"]')?.classList.contains('is-collapsed') ?? false;
  });
  check(sec2AfterTitleClick === !sec2CollapsedBefore, '点击章节标题文字应直接切换展开/折叠状态');
  await host.locator('.cn-section[data-cn-section="2"] .cn-section-chevron').click();
  await page.waitForTimeout(200);
  const sec2AfterChevronClick = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return root?.querySelector('.cn-section[data-cn-section="2"]')?.classList.contains('is-collapsed') ?? false;
  });
  check(sec2AfterChevronClick === sec2CollapsedBefore, '点击章节右侧折叠箭头应能切换展开/折叠状态');
  if (seekProbe.hasVideo) {
    const afterSec = await page.evaluate(() => {
      const video = document.querySelector('#bilibili-player video, video');
      return video ? Math.floor(video.currentTime) : -1;
    });
    check(afterSec >= 14, `点击无时间戳章节标题误把视频拉回 00:00：before=${seekProbe.before}, after=${afterSec}`);
  }
  // 点击章节右侧蓝色时间范围胶囊：保持展开/折叠状态不变（只跳秒）
  const sec0CollapsedBeforeTime = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return root?.querySelector('.cn-section[data-cn-section="0"]')?.classList.contains('is-collapsed') ?? false;
  });
  await host.locator('.cn-section[data-cn-section="0"] .cn-section-time').click();
  await page.waitForTimeout(180);
  const sec0CollapsedAfterTime = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return root?.querySelector('.cn-section[data-cn-section="0"]')?.classList.contains('is-collapsed') ?? false;
  });
  check(sec0CollapsedAfterTime === sec0CollapsedBeforeTime, '点击章节时间范围胶囊应仅跳秒，不应误折叠/展开章节');

  // === v0.3.8 选项 B 全套官方能力真机验证 ===
  // 1) 板书悬停 ↔ 截图标注框双向高亮（允许后台单帧原地刷新时重试一次悬停）
  let annActiveOnBoardHover = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await host.locator('.cn-board[data-cn-board-id="board-1"]').hover();
    await page.waitForTimeout(140);
    annActiveOnBoardHover = await page.evaluate(() => {
      const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
      return root?.querySelector('.cn-annotation[data-cn-annotation="board-1"]')?.classList.contains('is-active') ?? false;
    });
    if (annActiveOnBoardHover) break;
  }
  check(annActiveOnBoardHover, '鼠标悬停板书块时，对应截图标注框应同步高亮 is-active');

  // 2) 本地收藏按钮（真正持久化 isSaved / savedAt，不再伪造）与「跟随播放」开关
  await host.locator('[data-cn-action="toggle-follow"]').click();
  await page.waitForTimeout(100);
  const followOff = await host.locator('[data-cn-action="toggle-follow"]').getAttribute('aria-pressed');
  check(followOff === 'false', `点击「跟随播放」应切换为关闭，实际 aria-pressed=${followOff}`);
  await host.locator('[data-cn-action="toggle-follow"]').click();
  await page.waitForTimeout(100);

  await host.locator('[data-cn-action="toggle-save"]').click();
  await page.waitForTimeout(400);
  const savedBtnState = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const btn = root?.querySelector('[data-cn-action="toggle-save"]');
    return {
      saved: btn?.classList.contains('is-saved') ?? false,
      text: btn?.textContent?.trim() || ''
    };
  });
  check(savedBtnState.saved && savedBtnState.text.includes('已保存本地收藏'), `点击收藏课程后应进入已保存态，实际=${JSON.stringify(savedBtnState)}`);

  // 3) 新建二级子章节 + 重命名 + 时间范围 + 追加含公式/时间戳笔记 + 持久化
  await host.locator('.cn-section[data-cn-section="0"] [data-cn-action="add-subsection"]').click();
  await page.waitForTimeout(300);
  const editorLoc = host.locator('.cn-section-editor[data-cn-editor-section="1"]');
  await editorLoc.waitFor({ state: 'visible', timeout: 5000 });
  await editorLoc.locator('[data-cn-field="title"]').fill('子节：边际实战补充');
  await editorLoc.locator('[data-cn-field="time"]').fill('02:00-02:30');
  await editorLoc.locator('[data-cn-field="append"]').fill('核心条件 **$MR=MC$** [02:15]');
  await editorLoc.locator('[data-cn-action="save-edit-section"]').click();
  await page.waitForTimeout(450);

  const subCheck = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const secs = root?.querySelectorAll('.cn-section') || [];
    const sub = root?.querySelector('.cn-section[data-cn-section="1"]');
    return {
      count: secs.length,
      isSub: sub?.classList.contains('is-sub') ?? false,
      title: sub?.querySelector('.cn-section-title')?.textContent?.trim() || '',
      hasKatex: (sub?.querySelectorAll('.katex').length ?? 0) >= 1,
      hasTimeLink: (sub?.querySelectorAll('.cn-p .cn-time-link[data-seconds="135"]').length ?? 0) >= 1
    };
  });
  check(
    subCheck.count === 4 && subCheck.isSub && subCheck.title === '子节：边际实战补充' && subCheck.hasKatex && subCheck.hasTimeLink,
    `新建与编辑二级子章节断言失败：${JSON.stringify(subCheck)}`
  );

  // 4) 加入复习卡（写入跨视频知识库）+ 再次点击取消收藏并实时恢复按钮为「☆ 复习卡」
  const reviewBtn = host.locator('.cn-section[data-cn-section="1"] [data-cn-action="review-card"]');
  await reviewBtn.click();
  await page.waitForTimeout(450);
  const bookmarksAfterReview = await worker.evaluate(async () => {
    const data = await chrome.storage.local.get('bili_ai_summary_bookmarks_v1');
    return data.bili_ai_summary_bookmarks_v1 || [];
  });
  check(
    bookmarksAfterReview.some((b) => String(b.text || '').includes('子节：边际实战补充')),
    '点击「复习卡」应将章节要点持久化到跨视频知识库'
  );
  const reviewBtnOn = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const btn = root?.querySelector('.cn-section[data-cn-section="1"] [data-cn-action="review-card"]');
    return { saved: btn?.classList.contains('is-saved') ?? false, text: btn?.textContent?.trim() || '' };
  });
  check(reviewBtnOn.saved && reviewBtnOn.text.includes('已加复习卡'), `收藏后复习卡按钮应变为已加状态，实际=${JSON.stringify(reviewBtnOn)}`);

  // 再次点击取消收藏：按钮与存储应同步恢复为未收藏
  await reviewBtn.click();
  await page.waitForTimeout(450);
  const reviewBtnOff = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    const btn = root?.querySelector('.cn-section[data-cn-section="1"] [data-cn-action="review-card"]');
    return { saved: btn?.classList.contains('is-saved') ?? false, text: btn?.textContent?.trim() || '' };
  });
  const bookmarksAfterCancel = await worker.evaluate(async () => {
    const data = await chrome.storage.local.get('bili_ai_summary_bookmarks_v1');
    return data.bili_ai_summary_bookmarks_v1 || [];
  });
  check(
    !reviewBtnOff.saved &&
      reviewBtnOff.text === '☆ 复习卡' &&
      !bookmarksAfterCancel.some((b) => String(b.text || '').includes('子节：边际实战补充')),
    `再次点击复习卡应取消收藏并恢复按钮状态，实际 btn=${JSON.stringify(reviewBtnOff)}`
  );
  // 恢复一次加入复习卡供下方截图展示
  await reviewBtn.click();
  await page.waitForTimeout(450);

  // 5) 点击视频画面打开放大灯箱（Esc 只关灯箱不关抽屉），并实测「高清截帧」一键升级为原画高清板书
  await host.locator('.cn-frame[data-cn-section="0"] .cn-frame-img').first().click();
  await page.waitForTimeout(200);
  const lightboxOpened = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return Boolean(root?.querySelector('.cn-lightbox-backdrop .cn-lightbox-img'));
  });
  check(lightboxOpened, '点击课程总结视频画面应弹出放大灯箱');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const afterLightboxEsc = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return {
      lightboxOpen: Boolean(root?.querySelector('.cn-lightbox-backdrop')),
      drawerOpen: Boolean(root?.querySelector('.drawer-root.open'))
    };
  });
  check(!afterLightboxEsc.lightboxOpen && afterLightboxEsc.drawerOpen, `按 Esc 应只关闭图片灯箱而不关闭抽屉：${JSON.stringify(afterLightboxEsc)}`);

  const hdToolbarRemoved = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return !root?.querySelector('[data-cn-action="hd-capture-all"]') && !root?.querySelector('.cn-toolbar');
  });
  check(hdToolbarRemoved, '课程总结正文工具栏与「全章高清」批量按钮应已移除');

  // 拍一张展示完整选项 B 成果（已收藏 + 子章节 + 真实截帧/板书 + 操作条）的抽屉截图
  await host.locator('.drawer-root').screenshot({ path: path.join(artifactDir, `${artifactStem}-optionb.png`) });

  // 6) 两段删除确认：首次点击变红色「确认删除？」，点标题空白取消待删，连续点两次真正删除并持久化
  const delBtn = host.locator('.cn-section[data-cn-section="1"] [data-cn-action="delete-section"]');
  await delBtn.click();
  await page.waitForTimeout(120);
  check((await delBtn.getAttribute('data-cn-pending')) === 'true', '首次点击删除应进入红色二次确认态');
  await host.locator('.cn-note-title').click();
  await page.waitForTimeout(120);
  check((await delBtn.getAttribute('data-cn-pending')) === 'false', '点击空白处/标题应自动取消待删态');
  await delBtn.click();
  await page.waitForTimeout(100);
  await delBtn.click();
  await page.waitForTimeout(450);
  const countAfterDelete = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return root?.querySelectorAll('.cn-section').length ?? 0;
  });
  check(countAfterDelete === 3, `两段确认删除子章节后应回到 3 节，实际=${countAfterDelete}`);

  // 核对历史记录中已持久化 isSaved=true
  const persistedAfterEdit = await worker.evaluate(async () => {
    const data = await chrome.storage.local.get('bili_ai_summary_history_v1');
    return (data.bili_ai_summary_history_v1 || []).find((item) => item.mode === 'classroom');
  });
  check(
    Boolean(persistedAfterEdit && persistedAfterEdit.markdown.includes('"isSaved":true')),
    '本地课程收藏与编辑改动应持久化到 bili_ai_summary_history_v1'
  );

  async function ensureTopChromeVisible() {
    const collapsed = await page.evaluate(() => {
      const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
      return root?.querySelector('.drawer-root')?.classList.contains('chrome-collapsed') ?? false;
    });
    if (collapsed) {
      const tocTop = host.locator('#drawer-toc-top');
      if (await tocTop.isVisible().catch(() => false)) {
        await tocTop.click();
      } else {
        await host.locator('#drawer-chrome-peek').click({ timeout: 3000 }).catch(() => {});
      }
      await page.evaluate(() => {
        const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
        const body = root?.querySelector('#drawer-body');
        if (body) body.scrollTop = 0;
      });
      for (let i = 0; i < 20; i++) {
        const stillCollapsed = await page.evaluate(() => {
          const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
          return root?.querySelector('.drawer-root')?.classList.contains('chrome-collapsed') ?? false;
        });
        if (!stillCollapsed) break;
        await page.waitForTimeout(50);
      }
    }
  }

  // 切到导图 Tab，验证课程总结成功渲染 SVG 思维导图
  await ensureTopChromeVisible();
  await host.locator('#tab-mindmap').click();
  await page.waitForTimeout(300);
  const mindmapSvgCount = await page.evaluate(() => {
    const root = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    return root?.querySelectorAll('#drawer-body svg').length ?? 0;
  });
  check(mindmapSvgCount >= 1, '课程总结切到「导图」Tab 应能正常渲染交互式思维导图 SVG');
  await ensureTopChromeVisible();
  await host.locator('#tab-summary').click();
  await page.waitForTimeout(200);
  console.log('[5/7] 课程总结全部本地交互、安全过滤、零外层误滚与导图联动通过');

  // 验证脚本伪造点击不可触发重生成
  const requestsBeforeGuard = requests.length;
  await page.evaluate(() => {
    const shadow = document.querySelector('#bili-ai-summary-drawer-host')?.shadowRoot;
    shadow?.querySelector('[data-action="regenerate"]')?.click();
  });
  await page.waitForTimeout(300);
  check(requests.length === requestsBeforeGuard, '脚本伪造点击不应触发重新生成');

  // 验证非 JSON 输出显式报错（不静默降级为 Markdown、不把坏 JSON 写入历史）
  const acceptNextDialog = () =>
    page.waitForEvent('dialog').then(async (dialog) => {
      const message = dialog.message();
      await dialog.accept();
      return message;
    });
  forceBadJsonNext = true;
  await host.locator('[data-action="regenerate"]').click();
  let errShown = false;
  let lastBadJsonState = null;
  for (let i = 0; i < 120; i++) {
    const st = await snapshot();
    lastBadJsonState = st;
    if (st?.errorText && st.errorText.includes('未按「课程总结」JSON 模板输出')) {
      errShown = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  check(
    errShown,
    `模型返回非 JSON 时应显示明确错误卡片，而不是静默降级为普通 Markdown（实际 state=${JSON.stringify({
      hasCourseNote: lastBadJsonState?.hasCourseNote,
      hasMarkdown: lastBadJsonState?.hasMarkdown,
      errorText: lastBadJsonState?.errorText?.slice(0, 120),
      bodyHead: lastBadJsonState?.bodyText?.replace(/\s+/g, ' ').slice(0, 120)
    })}）`
  );
  await host.locator('.drawer-root').screenshot({ path: path.join(artifactDir, `${artifactStem}-bad-json-error.png`) });

  // 核对历史记录未被刚刚的坏 JSON 覆盖
  const historyAfterBadJson = await worker.evaluate(async () => {
    const data = await chrome.storage.local.get('bili_ai_summary_history_v1');
    return data.bili_ai_summary_history_v1 || [];
  });
  const savedClassroom = historyAfterBadJson.find((item) => item.mode === 'classroom');
  check(
    Boolean(savedClassroom && savedClassroom.markdown.includes('导数与边际分析（离线验收夹具）')),
    '坏 JSON 失败后不应覆盖已保存的有效课程总结历史'
  );

  // 点击「重新尝试」恢复正常课程总结
  await host.locator('[data-action="retry-current"]').click();
  let recovered = false;
  for (let i = 0; i < 120; i++) {
    const confirmRetry = host.locator('[data-action="confirm-fallback"]');
    if (!transcriptFixture && (await confirmRetry.count()) > 0 && (await confirmRetry.first().isVisible().catch(() => false))) {
      await confirmRetry.first().click();
    }
    const st = await snapshot();
    if (st?.hasCourseNote) {
      recovered = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  check(recovered, '坏 JSON 错误态点击「重新尝试」应能恢复正常课程总结渲染');

  // 真实点击顶部大类：学习 → 正常刷视频（确认后切到标准总结，并清除课程总结进度条章节点）
  await ensureTopChromeVisible();
  const [browseDialog] = await Promise.all([
    acceptNextDialog(),
    host.locator('.mode-group-btn[data-mode-group="browse"]').click()
  ]);
  check(browseDialog.includes('切换大类') && browseDialog.includes('重新生成'), '切换大类前应弹窗确认');
  let browseState = null;
  for (let i = 0; i < 120; i++) {
    const confirmBrowse = host.locator('[data-action="confirm-fallback"]');
    if (!transcriptFixture && (await confirmBrowse.count()) > 0 && (await confirmBrowse.first().isVisible().catch(() => false))) {
      await confirmBrowse.first().click();
    }
    browseState = await snapshot();
    if (browseState.mode === 'standard' && browseState.hasMarkdown && !browseState.streaming) break;
    await page.waitForTimeout(250);
  }
  check(
    browseState.mode === 'standard' && browseState.datasetGroup === 'browse' && browseState.coursePointCount === 0,
    `切到正常刷视频后应渲染标准总结并清空课程章节点，实际 points=${browseState.coursePointCount}`
  );

  // 验证跨标签实时同步默认模式：
  // 1) 抽屉正展示已完成总结时改默认模式，不粗暴打断当前阅读；
  await worker.evaluate(async () => {
    const cur = (await chrome.storage.local.get('bili_ai_summary_settings_v1')).bili_ai_summary_settings_v1 || {};
    await chrome.storage.local.set({
      bili_ai_summary_settings_v1: { ...cur, defaultModeGroup: 'browse', defaultMode: 'brief' }
    });
  });
  await page.waitForTimeout(250);
  const stillReadingBrowse = await snapshot();
  check(
    stillReadingBrowse.datasetMode === 'standard' && stillReadingBrowse.hasMarkdown,
    `正在阅读已有总结时修改默认模式不应打断当前展示，实际 mode=${stillReadingBrowse.datasetMode}`
  );
  // 2) 关闭抽屉后在设置里改默认模式，已打开的 B 站标签页无需刷新即刻同步新默认模式
  await host.locator('#btn-close-drawer').click().catch(async () => {
    await page.keyboard.press('Escape');
  });
  await page.waitForTimeout(200);
  await worker.evaluate(async () => {
    const cur = (await chrome.storage.local.get('bili_ai_summary_settings_v1')).bili_ai_summary_settings_v1 || {};
    await chrome.storage.local.set({
      bili_ai_summary_settings_v1: { ...cur, defaultModeGroup: 'browse', defaultMode: 'detailed' }
    });
  });
  await page.waitForTimeout(300);
  const syncedClosed = await snapshot();
  check(
    syncedClosed.datasetGroup === 'browse' && syncedClosed.datasetMode === 'detailed',
    `抽屉关闭状态下在设置页改默认模式，已打开的 B 站页应免刷新实时同步为 detailed，实际=${syncedClosed.datasetGroup}/${syncedClosed.datasetMode}`
  );
  console.log('[6/7] 坏 JSON 显式报错不污染历史、重试恢复、切大类清空课程章节点与跨标签默认模式同步全部通过');

  check(browserErrors.length === 0, `浏览器出现扩展运行时错误：${browserErrors.join(' | ').slice(0, 500)}`);
  console.log('[7/7] 全部断言通过、截图已生成、无扩展运行时错误');
  console.log(
    JSON.stringify(
      {
        pass: true,
        videoUrl,
        fallbackBranch: fallbackBranch || null,
        classroomRequests: classroomRequests.length,
        totalMockRequests: requests.length,
        branch: limitedPreview ? 'limited-preview' : transcriptFixture ? 'transcript-fixture' : 'transcript-live',
        artifacts: [
          `test-artifacts/${artifactStem}-drawer.png`,
          `test-artifacts/${artifactStem}-page.png`,
          `test-artifacts/${artifactStem}-bad-json-error.png`
        ]
      },
      null,
      2
    )
  );
} finally {
  if (context) await context.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(profileDir, { recursive: true, force: true });
}
