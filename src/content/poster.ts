import {
  POSTER_LAYOUT,
  extractPosterContent,
  wrapTextByWidth,
  type PosterRenderInput
} from '../shared/poster';
import { formatSeconds } from '../shared/time';

const SANS = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif';
const LATIN = '"Segoe UI", "Helvetica Neue", Arial, sans-serif';
const SERIF = 'Georgia, "Times New Roman", serif';

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function drawSparkle(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  color: string
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.beginPath();
  const points = 8;
  for (let i = 0; i < points; i++) {
    // 四角星：长短半径交替，四个尖角指向上下左右。
    const angle = (Math.PI / 4) * i - Math.PI / 2;
    const r = i % 2 === 0 ? radius : radius * 0.28;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function drawBackground(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const base = ctx.createLinearGradient(0, 0, w, h);
  base.addColorStop(0, '#fffaf4');
  base.addColorStop(0.52, '#fff5f1');
  base.addColorStop(1, '#ffe9ed');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);

  // 右上角晨光感的暖粉光晕，与左下角淡杏色呼应。
  const glow = ctx.createRadialGradient(w - 40, -40, 20, w - 40, -40, 560);
  glow.addColorStop(0, 'rgba(255,153,184,0.34)');
  glow.addColorStop(0.45, 'rgba(255,196,208,0.17)');
  glow.addColorStop(1, 'rgba(255,220,225,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  const warm = ctx.createRadialGradient(20, h - 10, 10, 20, h - 10, 440);
  warm.addColorStop(0, 'rgba(255,207,158,0.24)');
  warm.addColorStop(1, 'rgba(255,207,158,0)');
  ctx.fillStyle = warm;
  ctx.fillRect(0, 0, w, h);

  // 轻盈的同心弧线作为背景节奏，不与正文争夺注意力。
  ctx.save();
  ctx.strokeStyle = 'rgba(238,121,154,0.12)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(w - 42, 10, 236, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(238,121,154,0.075)';
  ctx.beginPath();
  ctx.arc(w - 42, 10, 310, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // 极淡的内描边，让分享图边缘更有纸张边饰的完整感。
  ctx.save();
  roundedRectPath(ctx, 26, 26, w - 52, h - 52, 42);
  ctx.strokeStyle = 'rgba(255,255,255,0.72)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

function formatPosterDate(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    date = new Date();
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}.${m}.${d}`;
}

function displayUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (!/^https?:$/.test(parsed.protocol)) return '';
    const host = parsed.hostname.replace(/^www\./i, '');
    const pathname = parsed.pathname.replace(/\/+$/g, '');
    return `${host}${pathname}`.slice(0, 72);
  } catch {
    return raw.replace(/^https?:\/\//i, '').split(/[?#]/)[0].replace(/\/+$/g, '').slice(0, 72);
  }
}

/**
 * 把任意已完成的 AI Markdown 总结渲染成一张 1080×1440 的分享海报。
 * 纯 Canvas 2D 绘制，不依赖网络图片或外部字体资源。
 */
export async function renderSummaryPoster(input: PosterRenderInput): Promise<Blob> {
  if (!input || typeof input.markdown !== 'string' || !input.markdown.trim()) {
    throw new Error('当前没有可生成海报的总结内容');
  }
  if (typeof document === 'undefined') {
    throw new Error('当前环境不支持 Canvas 海报渲染');
  }

  const { width: W, height: H, margin: M, contentWidth: C } = POSTER_LAYOUT;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器无法初始化 Canvas 2D，海报生成失败');

  const content = extractPosterContent(input);
  drawBackground(ctx, W, H);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';

  // ── 顶部品牌签与日期 ──
  const pillY = 64;
  const pillH = 52;
  const brandText = input.courseNote ? 'BILI AI · 课程笔记' : 'BILI AI · 视频笔记';
  ctx.font = `700 25px ${SANS}`;
  const brandWidth = ctx.measureText(brandText).width;
  const pillX = M;
  const pillW = brandWidth + 86;
  const pillGradient = ctx.createLinearGradient(pillX, pillY, pillX + pillW, pillY + pillH);
  pillGradient.addColorStop(0, '#f05a88');
  pillGradient.addColorStop(1, '#d83b70');
  roundedRectPath(ctx, pillX, pillY, pillW, pillH, 26);
  ctx.fillStyle = pillGradient;
  ctx.fill();
  drawSparkle(ctx, pillX + 31, pillY + pillH / 2, 9, '#ffffff');
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText(brandText, pillX + 52, pillY + pillH / 2 + 1);

  ctx.font = `600 24px ${LATIN}`;
  ctx.fillStyle = '#967580';
  ctx.textAlign = 'right';
  ctx.fillText(formatPosterDate(input.generatedAt ?? new Date()), W - M, pillY + pillH / 2 + 1);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  // ── 标题（最多两行） ──
  const titleFont = `700 62px ${SANS}`;
  const titleLineHeight = 82;
  const titleTop = 152;
  ctx.font = titleFont;
  const measure = (text: string): number => ctx.measureText(text).width;
  const titleLines = wrapTextByWidth(content.title, C, measure, 2);
  ctx.fillStyle = '#251a20';
  titleLines.forEach((line, index) => {
    ctx.fillText(line, M, titleTop + index * titleLineHeight);
  });
  let cursorY = titleTop + Math.max(titleLines.length, 1) * titleLineHeight;

  // ── 视频元信息（单行，自动省略） ──
  const metaParts: string[] = [];
  const owner = input.ownerName?.trim();
  if (owner) metaParts.push(`UP 主 · ${owner}`);
  if (typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec > 0) {
    metaParts.push(formatSeconds(input.durationSec));
  }
  if (input.sourceLabel) metaParts.push(input.sourceLabel);
  if (input.modelLabel) metaParts.push(input.modelLabel);
  if (metaParts.length === 0) metaParts.push('AI 视频笔记');

  const metaTop = cursorY + 8;
  const metaLineHeight = 40;
  ctx.font = `500 27px ${SANS}`;
  ctx.beginPath();
  ctx.arc(M + 5, metaTop + metaLineHeight / 2, 4, 0, Math.PI * 2);
  ctx.fillStyle = '#ee6b91';
  ctx.fill();
  ctx.fillStyle = '#7a5d68';
  const metaLine = wrapTextByWidth(metaParts.join('  ·  '), C - 22, measure, 1)[0] || '';
  ctx.fillText(metaLine, M + 22, metaTop);
  cursorY = metaTop + metaLineHeight;

  // ── 品牌色渐变分隔线 ──
  const dividerY = cursorY + 26;
  const divider = ctx.createLinearGradient(M, 0, W - M, 0);
  divider.addColorStop(0, '#f27e9f');
  divider.addColorStop(0.45, 'rgba(242,126,159,0.38)');
  divider.addColorStop(1, 'rgba(242,126,159,0)');
  ctx.strokeStyle = divider;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(M, dividerY);
  ctx.lineTo(W - M, dividerY);
  ctx.stroke();

  // ── 核心摘要卡片 ──
  const cardX = M;
  const cardW = C;
  const cardTop = dividerY + 30;
  const cardPadTop = 32;
  const labelFont = `700 26px ${SANS}`;
  const labelLineHeight = 36;
  const summaryFont = `600 33px ${SANS}`;
  const summaryLineHeight = 53;
  const cardPadX = 44;
  const cardPadBottom = 32;

  ctx.font = summaryFont;
  const summaryLines = wrapTextByWidth(content.summary, cardW - cardPadX * 2, measure, 5);
  const cardH =
    cardPadTop + labelLineHeight + 14 + Math.max(summaryLines.length, 1) * summaryLineHeight + cardPadBottom;

  // 柔和投影 + 半透明白纸，叠在暖粉背景上保持层次。
  ctx.save();
  roundedRectPath(ctx, cardX, cardTop, cardW, cardH, 32);
  ctx.fillStyle = 'rgba(255,255,255,0.84)';
  ctx.shadowColor = 'rgba(176,80,108,0.17)';
  ctx.shadowBlur = 38;
  ctx.shadowOffsetY = 16;
  ctx.fill();
  ctx.restore();
  roundedRectPath(ctx, cardX, cardTop, cardW, cardH, 32);
  ctx.strokeStyle = 'rgba(240,139,165,0.28)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // 卡片右上角淡粉引号作为编辑感装饰。
  ctx.save();
  ctx.font = `700 178px ${SERIF}`;
  ctx.fillStyle = 'rgba(240,137,168,0.105)';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText('“', W - M - 32, cardTop - 24);
  ctx.restore();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  // 卡片左侧渐变小竖条 + 标签。
  const accent = ctx.createLinearGradient(0, cardTop + 34, 0, cardTop + 66);
  accent.addColorStop(0, '#fb7299');
  accent.addColorStop(1, '#f6a26f');
  roundedRectPath(ctx, cardX + 22, cardTop + 34, 5, 30, 2.5);
  ctx.fillStyle = accent;
  ctx.fill();

  ctx.font = labelFont;
  ctx.fillStyle = '#c63b69';
  ctx.fillText('核心摘要', cardX + cardPadX, cardTop + cardPadTop);

  const summaryTop = cardTop + cardPadTop + labelLineHeight + 14;
  ctx.font = summaryFont;
  ctx.fillStyle = '#312229';
  summaryLines.forEach((line, index) => {
    ctx.fillText(line, cardX + cardPadX, summaryTop + index * summaryLineHeight);
  });
  const cardBottom = cardTop + cardH;

  // ── 亮点速览 ──
  let contentBottom = cardBottom;
  const highlights = content.highlights;
  if (highlights.length > 0) {
    const headingTop = cardBottom + 38;
    const headingFont = `700 26px ${SANS}`;
    ctx.font = headingFont;
    ctx.fillStyle = '#c63b69';
    ctx.fillText('亮点速览', M, headingTop);
    const headingWidth = ctx.measureText('亮点速览').width;

    const countText = `${highlights.length} 个要点`;
    ctx.font = `600 22px ${SANS}`;
    const countWidth = ctx.measureText(countText).width;
    ctx.fillStyle = '#9a7884';
    ctx.textAlign = 'right';
    ctx.fillText(countText, W - M, headingTop + 3);
    ctx.textAlign = 'left';

    const ruleStart = M + headingWidth + 20;
    const ruleEnd = W - M - countWidth - 20;
    if (ruleEnd > ruleStart + 20) {
      const rule = ctx.createLinearGradient(ruleStart, 0, ruleEnd, 0);
      rule.addColorStop(0, 'rgba(235,145,169,0.1)');
      rule.addColorStop(0.5, 'rgba(235,145,169,0.42)');
      rule.addColorStop(1, 'rgba(235,145,169,0.1)');
      ctx.strokeStyle = rule;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(ruleStart, headingTop + 18);
      ctx.lineTo(ruleEnd, headingTop + 18);
      ctx.stroke();
    }

    const itemFont = `500 31px ${SANS}`;
    const itemLineHeight = 49;
    const itemGap = 18;
    const badgeRadius = 24;
    const badgeCenterX = M + badgeRadius;
    const textX = M + 68;
    const textWidth = W - M - textX;
    let itemTop = headingTop + 52;

    highlights.forEach((highlight, index) => {
      ctx.font = itemFont;
      const lines = wrapTextByWidth(highlight, textWidth, measure, 2);
      const textHeight = Math.max(lines.length, 1) * itemLineHeight;

      // 数字徽章与首行文字的光学中心对齐。
      const badgeCY = itemTop + 25;
      ctx.beginPath();
      ctx.arc(badgeCenterX, badgeCY, badgeRadius, 0, Math.PI * 2);
      ctx.fillStyle = '#fce0e8';
      ctx.fill();
      ctx.strokeStyle = 'rgba(233,106,142,0.22)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.font = `700 21px ${LATIN}`;
      ctx.fillStyle = '#bb3764';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(index + 1).padStart(2, '0'), badgeCenterX, badgeCY + 1);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';

      ctx.font = itemFont;
      ctx.fillStyle = '#302329';
      lines.forEach((line, lineIndex) => {
        ctx.fillText(line, textX, itemTop + lineIndex * itemLineHeight);
      });

      itemTop += textHeight;
      if (index < highlights.length - 1) {
        // 要点之间用极淡的短分隔线收束节奏，最后一条之后不加。
        ctx.strokeStyle = 'rgba(151,103,119,0.13)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(textX, itemTop + itemGap / 2);
        ctx.lineTo(W - M, itemTop + itemGap / 2);
        ctx.stroke();
        itemTop += itemGap;
      }
    });
    contentBottom = itemTop;
  }

  // ── 页脚：来源地址与出品署名 ──
  const footerTop = Math.max(1378, contentBottom + 34);
  ctx.strokeStyle = 'rgba(138,92,108,0.16)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(M, footerTop - 16);
  ctx.lineTo(W - M, footerTop - 16);
  ctx.stroke();

  const footerLeftRaw =
    (input.url && displayUrl(input.url)) ||
    (input.sourceLabel ? `来源 · ${input.sourceLabel}` : 'Bili AI 总结助手 · 视频笔记');
  ctx.font = `600 23px ${SANS}`;
  const footerRight = '由 Bili AI 总结助手生成';
  const footerRightWidth = ctx.measureText(footerRight).width;
  const footerLeftWidth = Math.max(160, W - M * 2 - footerRightWidth - 28);
  ctx.font = `500 23px ${SANS}`;
  ctx.fillStyle = '#8a6b77';
  const footerLeft = wrapTextByWidth(footerLeftRaw, footerLeftWidth, measure, 1)[0] || '';
  ctx.fillText(footerLeft, M, footerTop);

  ctx.font = `600 23px ${SANS}`;
  ctx.fillStyle = '#987783';
  ctx.textAlign = 'right';
  ctx.fillText(footerRight, W - M, footerTop);
  ctx.textAlign = 'left';

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('浏览器未能生成 PNG 图片'));
    }, 'image/png');
  });
}
