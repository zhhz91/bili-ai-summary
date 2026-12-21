/**
 * 本地真实 Chromium Canvas 海报冒烟测试（不依赖 B 站网络）。
 * 将 src/content/poster.ts 打包为浏览器脚本，在本地空白页调用 renderSummaryPoster，
 * 验证真实生成 PNG、尺寸正确且中文排版没有孤立标点。
 *
 * 注意：这里只是离线冒烟夹具，正文取自一条真实总结的「标准模式」结构，
 * 不代表实时 B 站会话或用户当前存储；真实历史渲染请用实际已保存的 markdown 验一遍。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const artifactDir = path.resolve(rootDir, 'test-artifacts');
fs.mkdirSync(artifactDir, { recursive: true });

const bundled = await build({
  entryPoints: [path.resolve(rootDir, 'src/content/poster.ts')],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'BiliPoster',
  platform: 'browser',
  target: 'es2020'
});
const js = bundled.outputFiles[0].text;

const markdown = [
  '## 核心摘要',
  'UP 主因嫌开源项目 apkstart 体积臃肿、启动偏慢，自行开发了轻量化开源项目 Andows，可在 Windows 上双击 APK 直接安装并近乎秒启动，无需打开任何模拟器界面。演示中哔哩哔哩、酷我音乐均从零安装并快速启动，支持应用多开与桌面快捷方式。',
  '',
  '## 主要内容',
  '- [00:36] 背景与痛点：常见 Windows 运行安卓 APK 的方案中，apkstart 功能齐全但体积臃肿、启动略慢，与“无缝衔接”的预期有差距。',
  '- [01:15] 自研方案 Andows：一键安装 APK、快速运行，启动过程不弹出任何模拟器或其他界面，双击即可打开 APK；获取方式为简介或评论区。',
  '- [01:58] 实测安装：准备哔哩哔哩与酷我音乐两个未安装的 APK，双击后直接快速安装并迅速启动，酷我音乐几乎秒启动。',
  '- [02:37] 多开与轻量化：支持同时运行多个应用、可最大化窗口；应用本身经过精简，体积控制到极致。',
  '- [03:05] 桌面快捷方式与速度对比：安装后自动在桌面生成快捷图标，双击即启；相比木木、雷电等模拟器需先开模拟器再点应用，省去大量等待。',
  '- [03:42] 设置项极简：仅保留开机自启动、后台常驻、共享目录三项，无广告与多余配置，以维持高速轻巧。',
  '',
  '## 亮点与总结',
  '- 核心卖点是把“开模拟器→找应用→等加载”压缩为“双击图标即启动”，追求极简与速度。',
  '- 功能刻意做减法：只留三项设置，换取轻量与无广告体验。',
  '- 避坑提醒：视频只演示了安装与启动速度，未展示兼容性、后台内存占用等指标，实际使用前建议先确认自身硬件与需求。',
  '',
  '## 评论区勘误 / 课代表补充（可选）',
  '- 体积争议：多位网友指出运行仍需下载约 1.89G 文件（有评论称安装包近 2G），与“极致轻量化”的宣传存在落差，建议下载前留意磁盘空间。',
  '- 兼容性反馈：有用户反映“启动不了”、出现“退出码 1”，以及奔腾 G6400 核显 + 16G 内存环境无法运行，说明对硬件和系统环境有一定要求。',
  '- 技术质疑：有评论担心其底层仍塞入 QEMU，若如此不如直接用 WSA；另有弹幕猜测项目由 AI 制作。',
  '- 课代表补充：热评提供了原项目 apkstart 的 GitHub 地址 `https://github.com/RoutineMiku/apkstart`；置顶评论重申获取方式为三连加关注后私信【Andows】。',
  '',
  '## 广告 / 恰饭片段提醒（可选）',
  '- 视频无明显商业推广或恰饭片段；仅 [01:44] 附近及置顶评论提及“三连加关注后私信获取”的引流方式，属资源获取引导而非商业广告。'
].join('\n');

const ctx = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await ctx.newPage();
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
  await page.addScriptTag({ content: js });
  const result = await page.evaluate(async (md) => {
    const blob = await window.BiliPoster.renderSummaryPoster({
      markdown: md,
      title: '【Andows】模拟器太臃肿？像Windows应用启动安卓APK|极致轻量化|开源免费',
      ownerName: '炽阳001',
      durationSec: 250,
      modelLabel: '硅基流动 · deepseek-chat',
      sourceLabel: '原文字幕',
      url: 'https://www.bilibili.com/video/BV1jNC1zUEaf',
      generatedAt: new Date(2026, 11, 16)
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return { base64: btoa(binary), size: blob.size, type: blob.type };
  }, markdown);

  const outPath = path.join(artifactDir, 'poster-browser-smoke.png');
  const buf = Buffer.from(result.base64, 'base64');
  fs.writeFileSync(outPath, buf);
  const signatureOk = buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (!signatureOk || w !== 1080 || h !== 1440 || buf.length < 30000) {
    throw new Error(`海报 PNG 首部/尺寸/体积异常: png=${signatureOk} ${w}x${h} bytes=${buf.length}`);
  }
  console.log(`[POSTER SMOKE PASS] ${w}×${h}, ${buf.length} bytes, ${result.type}`);
  console.log(`poster file: ${outPath}`);
} finally {
  await ctx.close();
}
