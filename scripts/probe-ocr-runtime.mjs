import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extPath = path.join(rootDir, 'dist');
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-ocr-probe-'));
const batchDir = path.join(rootDir, 'test-artifacts', 'v030');
fs.mkdirSync(batchDir, { recursive: true });
let context;
try {
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'msedge', headless: false,
    args: ['--window-size=1280,820', `--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`]
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  console.log('SW', sw.url());
  const source = await context.newPage();
  // 模拟 B 站 videoshot 实际返回的 480×270 双帧雪碧图。
  await source.setViewportSize({ width: 960, height: 270 });
  await source.setContent(`<!doctype html><html><body style="margin:0;background:#fff"><div style="display:flex;width:960px;height:270px"><div style="width:480px;height:270px;box-sizing:border-box;padding:30px 34px;color:#111;font-family:'Microsoft YaHei',sans-serif"><div style="font-size:27px;font-weight:700;line-height:1.3">勾股定理 课堂笔记</div><div style="font-size:24px;margin-top:22px;line-height:1.5">a² + b² = c²<br>勾三股四弦五</div></div><div style="width:480px;height:270px;box-sizing:border-box;padding:30px 34px;color:#111;font-family:'Microsoft YaHei',sans-serif"><div style="font-size:27px;font-weight:700;line-height:1.3">课堂小结</div><div style="font-size:24px;margin-top:22px;line-height:1.5">直角三角形<br>两直角边平方和</div></div></div></body></html>`);
  const png = await source.screenshot({ type: 'png' });
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  fs.writeFileSync(path.join(batchDir, 'ocr-fixture.png'), png);
  const result = await sw.evaluate(async ({ dataUrl: url }) => {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: [chrome.offscreen.Reason.WORKERS], justification: '验证本地 OCR 引擎和中文训练数据加载' });
    return await chrome.runtime.sendMessage({ type: 'OFFSCREEN_OCR_SPRITES', target: 'offscreen', sprites: [{ dataUrl: url, frames: [{ id: 'ocr-fixture-1', seconds: 12, sx: 0, sy: 0, sw: 480, sh: 270 }, { id: 'ocr-fixture-2', seconds: 45, sx: 480, sy: 0, sw: 480, sh: 270 }] }] });
  }, { dataUrl });
  console.log('OCR_RESULT', JSON.stringify(result));
  fs.writeFileSync(path.join(batchDir, 'ocr-result.json'), JSON.stringify(result, null, 2));
  const first = result?.frames?.find((f) => f.id === 'ocr-fixture-1')?.text || '';
  const second = result?.frames?.find((f) => f.id === 'ocr-fixture-2')?.text || '';
  console.log('FIRST', JSON.stringify(first));
  console.log('SECOND', JSON.stringify(second));
  const ok = result?.ok === true && result.frames.length === 2 && /勾股定理/.test(first) && /课堂|笔记/.test(first) && (/a\s*[²2?]\s*\+\s*b/.test(first) || /c\s*[²2?]/.test(first)) && /课堂小结/.test(second) && /直角三角形/.test(second);
  console.log(ok ? 'OCR_PASS' : 'OCR_FAIL');
  process.exitCode = ok ? 0 : 1;
} finally {
  await context?.close().catch(() => {});
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
