import katex from 'katex';
import katexCss from 'katex/dist/katex.min.css?inline';
import { escapeHtml } from '../shared/markdown';
import {
  formatCourseNoteTime,
  sanitizeCourseNoteImageSrc,
  serializeCourseNoteChildren,
  shouldDisplayCourseNoteSectionTime,
  type CourseNote,
  type CourseNoteBlock,
  type CourseNoteChild,
  type CourseNoteSection
} from '../shared/course-note-model';

const KATEX_STYLE_ID = 'bili-ai-katex-style';
const KATEX_FONT_STYLE_ID = 'bili-ai-katex-fonts';
const FONT_FACE_BLOCK_REGEX = /@font-face\s*\{[^}]*\}/g;

/**
 * 将 KaTeX CSS 拆分为「纯 @font-face 字体声明」与「排版样式规则」两部分：
 * Chromium/Edge 会忽略 Shadow DOM 内部的 @font-face 规则，必须把字体声明挂到宿主文档 <head>，
 * 同时从 ShadowRoot 内剔除重复的 @font-face，避免双倍保留 ~300KB base64 字体文本。
 */
export function splitKatexCss(rawCss: string): { fontFaceCss: string; rulesCss: string } {
  const fontFaces = rawCss.match(FONT_FACE_BLOCK_REGEX) ?? [];
  return {
    fontFaceCss: fontFaces.join(''),
    rulesCss: rawCss.replace(FONT_FACE_BLOCK_REGEX, '')
  };
}

let cachedKatexCssParts: { fontFaceCss: string; rulesCss: string } | null = null;

function getKatexCssParts(): { fontFaceCss: string; rulesCss: string } {
  if (!cachedKatexCssParts) {
    cachedKatexCssParts = splitKatexCss(katexCss);
  }
  return cachedKatexCssParts;
}

/**
 * 仅按需单次注入 KaTeX 字体（到宿主文档 <head>，仅含 @font-face，零页面样式污染）
 * 与 KaTeX 排版规则（到 ShadowRoot），保证 Shadow DOM 内公式真正加载 KaTeX_Main / KaTeX_Math 数学字体。
 */
export function ensureKatexStyleInShadow(shadow: ShadowRoot, cssOverride?: string): void {
  const { fontFaceCss, rulesCss } =
    typeof cssOverride === 'string' ? splitKatexCss(cssOverride) : getKatexCssParts();
  const ownerDoc = shadow.ownerDocument || (typeof document !== 'undefined' ? document : null);

  if (ownerDoc && fontFaceCss && !ownerDoc.getElementById(KATEX_FONT_STYLE_ID)) {
    const fontStyleEl = ownerDoc.createElement('style');
    fontStyleEl.id = KATEX_FONT_STYLE_ID;
    fontStyleEl.textContent = fontFaceCss;
    (ownerDoc.head || ownerDoc.documentElement)?.appendChild(fontStyleEl);
  }

  if (!shadow.getElementById(KATEX_STYLE_ID)) {
    const styleEl = (ownerDoc || document).createElement('style');
    styleEl.id = KATEX_STYLE_ID;
    styleEl.textContent = rulesCss || cssOverride || katexCss;
    shadow.appendChild(styleEl);
  }
}

const TEXT_MACRO_REGEX = /\\(?:text|textrm|textbf|textit|texttt|textsf|mbox)\s*\{(?:[^{}]|\{[^{}]*\})*\}/g;

function normalizePrimesSegment(segment: string): string {
  // 仅规整紧跟在数学符号/右括号/导数撇号之后的 Unicode 撇号或中文/全角单引号，不触碰 `^` 后的上标语法。
  return segment.replace(
    /([A-Za-z0-9)\]}'’‘＇′″‴])([′″‴＇’‘]+)/g,
    (_full, prefix: string, primes: string) => {
      const normalized = primes
        .replace(/‴/g, "'''")
        .replace(/″/g, "''")
        .replace(/[′＇’‘]/g, "'");
      return `${prefix}${normalized}`;
    }
  );
}

/**
 * 将模型偶发输出的 Unicode 撇号/中文单引号导数（如 `f′(x_0)`、`f’(x_0)`、`f″(x)`）
 * 规整为标准 TeX 导数 `f'(x_0)` / `f''(x)`，确保走 KaTeX 标准上标导数排版；跳过 `\text{...}` 内部文本。
 */
export function normalizeLatexPrimes(latex: string): string {
  if (!/[′″‴＇’‘]/.test(latex)) return latex;
  let result = '';
  let lastIndex = 0;
  TEXT_MACRO_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEXT_MACRO_REGEX.exec(latex)) !== null) {
    if (match.index > lastIndex) {
      result += normalizePrimesSegment(latex.slice(lastIndex, match.index));
    }
    result += match[0];
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < latex.length) {
    result += normalizePrimesSegment(latex.slice(lastIndex));
  }
  return result;
}

/** 把秒数转成 mm:ss（超过一小时显示 h:mm:ss）。 */
export function formatCourseNoteClock(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function renderMath(latex: string, display: boolean): string {
  const normalizedLatex = normalizeLatexPrimes(latex);
  try {
    const html = katex.renderToString(normalizedLatex, {
      displayMode: display,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'html'
    });
    return `<span class="cn-math ${display ? 'cn-math-display' : 'cn-math-inline'}">${html}</span>`;
  } catch {
    return `<code class="cn-math-fallback">${escapeHtml(latex)}</code>`;
  }
}

/**
 * 剥离模型偶发在章节标题前重复写的「1. / 4. / 7、」序号（面板左侧已有自动编号），
 * 同时保留「2.0版」「01｜xxx」等非重复编号文本。
 */
export function stripLeadingSectionNumber(title: string): string {
  const trimmed = title.trim();
  const stripped = trimmed.replace(/^\d{1,2}\s*[.、．]\s*(?=[^\d\s])/, '').trim();
  return stripped || trimmed;
}

const UNICODE_LATEX_SYMBOL_MAP: Record<string, string> = {
  '∫': '\\int',
  '∬': '\\iint',
  '∭': '\\iiint',
  '∮': '\\oint',
  '∑': '\\sum',
  '∏': '\\prod',
  '∞': '\\infty',
  'π': '\\pi',
  'α': '\\alpha',
  'β': '\\beta',
  'γ': '\\gamma',
  'θ': '\\theta',
  'λ': '\\lambda',
  'μ': '\\mu',
  'σ': '\\sigma',
  'φ': '\\varphi',
  'ω': '\\omega',
  'Δ': '\\Delta',
  'δ': '\\delta',
  'ε': '\\varepsilon',
  'ξ': '\\xi',
  '≤': '\\le',
  '≥': '\\ge',
  '≠': '\\ne',
  '≈': '\\approx',
  '±': '\\pm',
  '×': '\\times',
  '·': '\\cdot',
  '→': '\\to',
  '∈': '\\in'
};

function replaceBalancedRadicals(input: string, marker: '√' | '∛', replacementPrefix: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] === marker) {
      let j = i + 1;
      while (j < input.length && input[j] === ' ') j++;
      if (input[j] === '(') {
        let depth = 0;
        let k = j;
        for (; k < input.length; k++) {
          if (input[k] === '(') depth++;
          else if (input[k] === ')') {
            depth--;
            if (depth === 0) break;
          }
        }
        if (k < input.length && depth === 0) {
          const inner = replaceBalancedRadicals(input.slice(j + 1, k), marker, replacementPrefix);
          out += `${replacementPrefix}{${inner}}`;
          i = k + 1;
          continue;
        }
      }
      const simple = input.slice(j).match(/^(\\[A-Za-z]+|[A-Za-z0-9π]+)/);
      if (simple) {
        out += `${replacementPrefix}{${simple[1]}}`;
        i = j + simple[1].length;
        continue;
      }
    }
    out += input[i];
    i++;
  }
  return out;
}

/** 将标题中模型常见的半 LaTeX 数学简写（如 `∫_0^{nπ} √(1+sin2x) dx`、`cos²x`、`y=∛(x²)`）转为标准 KaTeX 公式。 */
export function normalizePseudoLatexToTex(expr: string): string {
  let s = normalizeLatexPrimes(expr.trim());
  // 1) 平衡括号根号：∛(...) / √(...)
  s = replaceBalancedRadicals(s, '∛', '\\sqrt[3]');
  s = replaceBalancedRadicals(s, '√', '\\sqrt');
  // 2) Unicode 上下标
  s = s
    .replace(/⁻¹/g, '^{-1}')
    .replace(/⁰/g, '^{0}')
    .replace(/¹/g, '^{1}')
    .replace(/²/g, '^{2}')
    .replace(/³/g, '^{3}')
    .replace(/⁴/g, '^{4}')
    .replace(/[₀₁₂₃₄₅₆₇₈₉]/g, (ch) => `_${ch.charCodeAt(0) - 0x2080}`);
  // 3) 紧跟在 _ 或 ^ 后的单符号希腊/无穷大用花括号包紧（例如 ∫_0^π -> ∫_0^{\pi}）
  s = s.replace(/([_^])\s*([π∞αβγθλμσφωΔδεξ])/g, (_m, op: string, sym: string) => {
    const cmd = UNICODE_LATEX_SYMBOL_MAP[sym];
    return cmd ? `${op}{${cmd}}` : `${op}${sym}`;
  });
  // 4) 其余数学符号与希腊字母映射为 LaTeX 命令
  s = s.replace(/[∫∬∭∮∑∏∞παβγθλμσφωΔδεξ≤≥≠≈±×·→∈]/g, (ch) => {
    const cmd = UNICODE_LATEX_SYMBOL_MAP[ch];
    return cmd ? `${cmd} ` : ch;
  });
  // 5) 常见初等数学函数正体化（避免 arcsin 被拆成 arc\sin；支持 sin2x / cos^{2}x）
  s = s.replace(
    /(?<![\\A-Za-z])(arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|ln|log|lg|exp|lim|max|min|sup|inf)(?![A-Za-z])/g,
    '\\$1 '
  );
  // 6) 微分算子 dx / dt / du 前补细空格，提升积分式可读性
  s = s.replace(/(\s|\)|})d([xyztuv])(?![A-Za-z])/g, '$1\\,d$2');
  // 7) 防止裸 % 被 TeX 当作注释吞掉后半句
  s = s.replace(/(?<!\\)%/g, '\\%');
  return s.replace(/\s{2,}/g, ' ').trim();
}

const STRONG_MATH_TRIGGER_REGEX =
  /[∫∬∭∮∑∏√∛∞²³⁴₀-₉≈≠≤≥±→∈]|\\[A-Za-z]{2,}|[_^]\{[^}]+\}|(?<![A-Za-z0-9])[A-Za-z∫∑∏)\]}](?:_[\dA-Za-zπ∞](?![A-Za-z])|\^[\dA-Za-zπ∞+\-])|(?<![A-Za-z])[A-Za-z][′'’]{1,3}\s*\(/;
const PURE_SNAKE_IDENT_REGEX = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]{2,})+$/;
const URL_LIKE_REGEX = /https?:\/\/|^[A-Za-z]:\\/i;
const CJK_SPLIT_REGEX = /([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+)/;
const EXPLICIT_INLINE_MATH_REGEX =
  /\$\$(?!\s)([^$\n]+?)(?<!\s)\$\$|\\\[((?:[^\\\n]|\\[^\]])+?)\\\]|(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$|\\\(((?:[^\\\n]|\\[^)])+?)\\\)/g;

function looksLikeMathSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed || trimmed.length > 140) return false;
  if (URL_LIKE_REGEX.test(trimmed)) return false;
  if (PURE_SNAKE_IDENT_REGEX.test(trimmed)) return false;
  if (STRONG_MATH_TRIGGER_REGEX.test(trimmed)) return true;
  if (/[α-ωΑ-ΩπΔδλεξθφ]/.test(trimmed) && /[=+\-*/^_()]/.test(trimmed)) return true;
  return false;
}

function renderPlainTitleChunkWithAutoMath(chunk: string): string {
  if (!chunk) return '';
  const parts = chunk.split(CJK_SPLIT_REGEX);
  return parts
    .map((part) => {
      if (!part || CJK_SPLIT_REGEX.test(part)) return escapeHtml(part);
      if (!looksLikeMathSegment(part)) return escapeHtml(part);
      const lead = part.match(/^\s*/)?.[0] ?? '';
      const trail = part.match(/\s*$/)?.[0] ?? '';
      const core = part.trim();
      return `${escapeHtml(lead)}${renderMath(normalizePseudoLatexToTex(core), false)}${escapeHtml(trail)}`;
    })
    .join('');
}

/**
 * 渲染课程总结的大纲、章节标题、主标题与板书标题 HTML：
 * 1) 优先将显式 `$...$` / `\(...\)` 行内 LaTeX 渲染为 KaTeX 公式（排除 `$100` 等纯金额）；
 * 2) 自动识别并把模型未包 `$` 的数学表达式（如 `∫_0^{nπ} √(1+sin2x) dx`、`f'(x_0)`）归一化为 KaTeX 公式，
 *    同时保持纯中文与普通英文短语（如 `sin 与 cos`、`Python + Node`、`2.0版`）原样不变。
 */
export function renderCourseNoteTitleHtml(rawTitle: string): string {
  if (!rawTitle) return '';
  let result = '';
  let lastIndex = 0;
  EXPLICIT_INLINE_MATH_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXPLICIT_INLINE_MATH_REGEX.exec(rawTitle)) !== null) {
    const rawLatex = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim();
    // 跳过单 `$100` 等纯金额，以及不含 `\text` 却跨越中文字符的误配对 `$100和$200`
    if (
      match[3] !== undefined &&
      (/^\d[\d,.]*$/.test(rawLatex) || (CJK_REGEX.test(rawLatex) && !/\\text\b/.test(rawLatex)))
    ) {
      continue;
    }
    if (match.index > lastIndex) {
      result += renderPlainTitleChunkWithAutoMath(rawTitle.slice(lastIndex, match.index));
    }
    result += renderMath(normalizePseudoLatexToTex(rawLatex), false);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < rawTitle.length) {
    result += renderPlainTitleChunkWithAutoMath(rawTitle.slice(lastIndex));
  }
  return result;
}

const TIME_FLAG_SVG =
  '<svg class="cn-flag-icon" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="M2.6 1.4a.6.6 0 0 1 .6.6v.4h5.6a.45.45 0 0 1 .36.72L7.85 4.85l1.31 1.73a.45.45 0 0 1-.36.72H3.2v3.1a.6.6 0 1 1-1.2 0V2a.6.6 0 0 1 .6-.6z"/></svg>';

/** 从 board.id（如 "board-1" / "b2" / "1"）提取纯序号用于圆形蓝色徽章，贴合官方「① 板书1」视觉。 */
function formatBoardBadgeNumber(rawId: string, fallbackIndex: number): string {
  const m = rawId.match(/(\d+)/);
  return m ? m[1] : String(fallbackIndex + 1);
}

function renderChild(child: CourseNoteChild, withFlag = false): string {
  if (child.type === 'text') {
    const text = renderCourseNoteTitleHtml(child.text);
    return child.bold ? `<strong>${text}</strong>` : text;
  }
  if (child.type === 'time') {
    const seconds = Number.isFinite(child.seconds) ? child.seconds : 0;
    return `<button type="button" class="cn-time-link${withFlag ? ' is-anchor-time' : ''}" data-seconds="${seconds}" title="跳转到 ${escapeHtml(child.text)}">${withFlag ? TIME_FLAG_SVG : ''}<span>${escapeHtml(child.text)}</span></button><span class="cn-time-flag">当前片段</span>`;
  }
  return renderMath(child.latex, child.type === 'display_math');
}

function renderChildren(children: CourseNoteChild[], isAnchorPara = false): string {
  return children.map((c, idx) => renderChild(c, isAnchorPara && idx === 0 && c.type === 'time')).join('');
}

export interface CourseNoteRenderOptions {
  /** 是否开启随视频播放自动滚动到当前章节（默认 true）。 */
  autoFollow?: boolean;
  /** 当前视频是否处于播放状态（控制激活章节的音浪动画）。 */
  isPlaying?: boolean;
  /** 处于两段删除确认态的章节索引（-1 表示无）。 */
  pendingDeleteIndex?: number;
  /** 正在内联编辑的章节索引（-1 表示无）。 */
  editingSectionIndex?: number;
  /** 渲染前保留已折叠的章节索引集合，避免编辑/截帧重绘把折叠章节全部弹开。 */
  collapsedIndices?: ReadonlySet<number>;
  /** 一键全章高清截帧进度（进行中时显示进度与停止入口）。 */
  hdCaptureProgress?: { done: number; total: number } | null;
  /** 是否正在后台自动提取雪碧图视频画面。 */
  hydratingFrames?: boolean;
}

const CJK_REGEX = /[\u4e00-\u9fff]/;

function isFormulaOnlyBoard(block: Extract<CourseNoteBlock, { type: 'board' }>): boolean {
  let hasMath = false;
  for (const line of block.lines) {
    for (const child of line) {
      if (child.type === 'inline_math' || child.type === 'display_math') {
        if (CJK_REGEX.test(child.latex)) return false;
        hasMath = true;
      } else if (child.type === 'text') {
        if (child.text.trim()) return false;
      } else {
        return false;
      }
    }
  }
  return hasMath;
}

function renderFrameBlock(
  block: Extract<CourseNoteBlock, { type: 'video_frame' }>,
  sectionIndex: number,
  blockIndex: number,
  options: CourseNoteRenderOptions,
  followedByAnchorPara = false
): string {
  const annotations = block.annotations
    .map((a, idx) => {
      const left = Math.max(0, Math.min(100, a.x));
      const top = Math.max(0, Math.min(100, a.y));
      const width = Math.max(0, Math.min(100, a.w));
      const height = Math.max(0, Math.min(100, a.h));
      const badgeNum = formatBoardBadgeNumber(a.id, idx);
      return `<button type="button" class="cn-annotation" data-cn-section="${sectionIndex}" data-cn-annotation="${escapeHtml(a.id)}" aria-label="查看板书 ${escapeHtml(a.id)}" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%"><span class="cn-annotation-badge">${escapeHtml(badgeNum)}</span></button>`;
    })
    .join('');
  // 渲染层再次做协议与域名白名单兜底，即使绕过解析层也不发起不受信任的外链图片请求
  const safeSrc = sanitizeCourseNoteImageSrc(block.src);
  const alt = escapeHtml(block.alt || '视频截图');
  const seconds =
    typeof block.timestampMs === 'number' && Number.isFinite(block.timestampMs)
      ? Math.max(0, Math.round(block.timestampMs / 1000))
      : null;
  const clock = seconds === null ? '' : formatCourseNoteClock(seconds);
  const isStoryboard = Boolean(safeSrc && block.frameQuality === 'storyboard');

  const image = safeSrc
    ? `<img class="cn-frame-img" src="${escapeHtml(safeSrc)}" alt="${alt}" data-cn-action="zoom-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" decoding="async" referrerpolicy="no-referrer" title="点击放大查看高清板书" />
       ${
         isStoryboard
           ? `<button type="button" class="cn-frame-hd-pill" data-cn-action="hd-capture-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" data-cn-seconds="${seconds ?? ''}" title="升级为 1280px 原画高清板书截图">预览 · 点此高清</button>`
           : ''
       }
       <div class="cn-frame-overlay-actions">
         <button type="button" class="cn-frame-mini-btn" data-cn-action="zoom-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" title="放大全屏查看该画面">放大</button>
         <button type="button" class="cn-frame-mini-btn" data-cn-action="edit-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" title="裁剪、旋转、画箭头、马赛克或文字标注">标注/裁剪</button>
         ${
           seconds !== null
             ? `<button type="button" class="cn-frame-mini-btn" data-cn-action="hd-capture-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" data-cn-seconds="${seconds}" title="跳至 ${clock} 重新截取 1280px 原画并恢复原播放进度">高清重截</button>`
             : `<button type="button" class="cn-frame-mini-btn" data-cn-action="capture-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" title="用当前播放器画面替换此截图">重截</button>`
         }
         <button type="button" class="cn-frame-mini-btn is-danger" data-cn-action="clear-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" title="移除此画面截图">移除</button>
       </div>`
    : `<div class="cn-frame-placeholder">
         <span class="cn-frame-placeholder-title">${options.hydratingFrames ? '正在后台提取 720P/1080P 高清板书画面…' : '视频板书画面占位'}</span>
         <div class="cn-frame-placeholder-actions">
           <button type="button" class="cn-tool-btn" data-cn-action="capture-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" title="截取当前播放画面填入此处">截取当前画面</button>
           ${
             seconds === null
               ? ''
               : `<button type="button" class="cn-tool-btn" data-cn-action="hd-capture-frame" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}" data-cn-seconds="${seconds}" title="截取 ${clock} 处 1280px 清晰原画并恢复原播放进度">高清截 ${clock}</button>`
           }
         </div>
       </div>`;

  // 若下方紧跟官方风格「⚑ MM:SS 知识点标题」锚点段，则隐藏冗余重复 caption；手动截图始终保留时间戳/备注说明
  const isManualCapture = /^手动截图|^用户截图/.test((block.alt || '').trim());
  const captionHtml =
    followedByAnchorPara && safeSrc && !isManualCapture
      ? ''
      : `<figcaption class="cn-frame-cap">${seconds === null ? '' : `<button type="button" class="cn-time-link is-anchor-time" data-seconds="${seconds}" title="跳转到 ${clock}">${TIME_FLAG_SVG}<span>${clock}</span></button>`}<span class="cn-frame-cap-text">${renderCourseNoteTitleHtml(stripLeadingSectionNumber(block.alt || '视频截图'))}</span></figcaption>`;

  return `<figure class="cn-frame${isStoryboard ? ' is-storyboard' : ''}" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}">
    <div class="cn-frame-box">${image}${annotations}</div>
    ${captionHtml}
  </figure>`;
}

function renderBoardBlock(
  block: Extract<CourseNoteBlock, { type: 'board' }>,
  sectionIndex: number,
  boardOrderIndex: number
): string {
  const formulaOnly = isFormulaOnlyBoard(block);
  const badgeNum = formatBoardBadgeNumber(block.id, boardOrderIndex);
  const lines = block.lines.map((line, i) => {
    const explicit = block.lineAligns?.[i] ?? null;
    const onlyDisplayMath = line.length > 0 && line.every((c) => c.type === 'display_math');
    const align = explicit || (onlyDisplayMath ? 'center' : 'left');
    const onlyText = line.length > 0 && line.every((c) => c.type === 'text');
    return `<div class="cn-board-line cn-align-${align}${onlyText ? ' is-text-only' : ''}">${renderChildren(line) || '&nbsp;'}</div>`;
  });
  return `<div class="cn-board${formulaOnly ? ' is-formula-only' : ''}" data-cn-section="${sectionIndex}" data-cn-board-id="${escapeHtml(block.id)}" tabindex="-1">
    <div class="cn-board-head"><span class="cn-board-badge">${escapeHtml(badgeNum)}</span><span class="cn-board-label">${renderCourseNoteTitleHtml(block.label)}</span></div>
    <div class="cn-board-lines">${lines.join('')}</div>
  </div>`;
}

function isAnchorParagraphBlock(block: CourseNoteBlock | undefined): boolean {
  return Boolean(block && block.type === 'paragraph' && block.children.length > 0 && block.children[0].type === 'time');
}

function renderBlock(
  block: CourseNoteBlock,
  sectionIndex: number,
  blockIndex: number,
  options: CourseNoteRenderOptions,
  nextBlock?: CourseNoteBlock
): string {
  if (block.type === 'video_frame') {
    return renderFrameBlock(block, sectionIndex, blockIndex, options, isAnchorParagraphBlock(nextBlock));
  }
  if (block.type === 'board') return renderBoardBlock(block, sectionIndex, blockIndex);
  const isAnchor = isAnchorParagraphBlock(block);
  return `<p class="cn-p${isAnchor ? ' is-anchor-line' : ''}">${renderChildren(block.children, isAnchor)}</p>`;
}

function renderSectionEditorBlocks(section: CourseNoteSection, sectionIndex: number): string {
  if (!section.blocks.length) {
    return '<div class="cn-editor-empty-hint">本章暂无内容，可在下方追加笔记或保存后点击「插入画面」。</div>';
  }
  const items = section.blocks
    .map((block, blockIndex) => {
      if (block.type === 'video_frame') {
        const timeTag =
          typeof block.timestampMs === 'number' && Number.isFinite(block.timestampMs)
            ? ` ${formatCourseNoteTime(Math.round(block.timestampMs / 1000))}`
            : '';
        const qualityTag = block.frameQuality === 'hd' ? '高清板书截图' : '视频板书截图';
        return `<div class="cn-editor-frame-keep" data-cn-frame-keep="${blockIndex}">
          <span class="cn-editor-frame-badge">图</span>
          <span>${qualityTag}${timeTag} · 原样保留（修改文字不影响图片）</span>
        </div>`;
      }
      if (block.type === 'board') {
        const bodyText = block.lines.map((line) => serializeCourseNoteChildren(line)).join('\n');
        const rows = Math.min(8, Math.max(2, block.lines.length));
        return `<div class="cn-editor-block-item is-board" data-cn-block-item="${blockIndex}" data-cn-block-type="board" data-cn-deleted="false">
          <div class="cn-editor-block-head">
            <span class="cn-editor-block-tag is-board">板书卡片</span>
            <input type="text" class="cn-editor-label-input" data-cn-board-label="${blockIndex}" value="${escapeHtml(block.label)}" maxlength="24" placeholder="板书标题" />
            <button type="button" class="cn-editor-block-del" data-cn-action="toggle-delete-block" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}">删除</button>
          </div>
          <textarea class="cn-editor-textarea" data-cn-block-index="${blockIndex}" data-cn-block-type="board" rows="${rows}" placeholder="每行对应板书一行，支持 $公式$ / $$块级公式$$ / **加粗**">${escapeHtml(bodyText)}</textarea>
        </div>`;
      }
      const pText = serializeCourseNoteChildren(block.children);
      const rows = Math.min(8, Math.max(2, Math.ceil(pText.length / 26)));
      return `<div class="cn-editor-block-item" data-cn-block-item="${blockIndex}" data-cn-block-type="paragraph" data-cn-deleted="false">
        <div class="cn-editor-block-head">
          <span class="cn-editor-block-tag">段落 ${blockIndex + 1}</span>
          <button type="button" class="cn-editor-block-del" data-cn-action="toggle-delete-block" data-cn-section="${sectionIndex}" data-cn-block="${blockIndex}">删除</button>
        </div>
        <textarea class="cn-editor-textarea" data-cn-block-index="${blockIndex}" data-cn-block-type="paragraph" rows="${rows}" placeholder="留空将删除本段，支持 **加粗**、$公式$、[01:25]">${escapeHtml(pText)}</textarea>
      </div>`;
    })
    .join('');

  return `<div class="cn-editor-blocks-wrap">
    <span class="cn-editor-section-label">本章现有内容（可直接修改或删除，支持 **加粗**、$公式$、$$块级公式$$、[01:25]）</span>
    <div class="cn-editor-blocks">${items}</div>
  </div>`;
}

function renderSectionEditor(section: CourseNoteSection, index: number): string {
  const timeVal = section.time ? `${section.time.start}-${section.time.end}` : '';
  return `<div class="cn-section-editor" data-cn-editor-section="${index}">
    <div class="cn-editor-row">
      <label class="cn-editor-field cn-editor-field-grow">
        <span>章节标题</span>
        <input type="text" class="cn-editor-input" data-cn-field="title" value="${escapeHtml(section.title)}" maxlength="120" placeholder="输入章节名称" />
      </label>
      <label class="cn-editor-field cn-editor-field-level">
        <span>层级</span>
        <select class="cn-editor-input" data-cn-field="level">
          <option value="1"${section.level <= 1 ? ' selected' : ''}>一级章</option>
          <option value="2"${section.level >= 2 ? ' selected' : ''}>二级子节</option>
        </select>
      </label>
    </div>
    <label class="cn-editor-field">
      <span>时间范围（可选，如 01:20-03:05，留空清除）</span>
      <input type="text" class="cn-editor-input" data-cn-field="time" value="${escapeHtml(timeVal)}" maxlength="32" placeholder="00:00-02:30" />
    </label>
    ${renderSectionEditorBlocks(section, index)}
    <label class="cn-editor-field">
      <span>追加一条手动笔记（可选，支持 **加粗**、$公式$、$$块级公式$$、[01:25]）</span>
      <textarea class="cn-editor-textarea" data-cn-field="append" rows="2" placeholder="输入补充要点、例题提醒或公式…"></textarea>
    </label>
    <div class="cn-editor-actions">
      <button type="button" class="cn-tool-btn" data-cn-action="cancel-edit-section" data-cn-section="${index}">取消</button>
      <button type="button" class="cn-tool-btn cn-tool-primary" data-cn-action="save-edit-section" data-cn-section="${index}">保存本章修改</button>
    </div>
  </div>`;
}

function renderSection(
  section: CourseNoteSection,
  index: number,
  totalSections: number,
  options: CourseNoteRenderOptions
): string {
  const isCollapsed = options.collapsedIndices?.has(index) ?? false;
  const isEditing = options.editingSectionIndex === index;
  const isPendingDelete = options.pendingDeleteIndex === index;
  const isSub = section.level >= 2;
  const isPlaying = options.isPlaying === true;
  const visibleTime = shouldDisplayCourseNoteSectionTime(section) ? section.time : undefined;
  const time = visibleTime
    ? `<button type="button" class="cn-section-time cn-time-link" data-seconds="${visibleTime.startSeconds}" title="跳转到 ${escapeHtml(visibleTime.start)}">${escapeHtml(visibleTime.start)} ~ ${escapeHtml(visibleTime.end)}</button>`
    : '';
  const bodyHtml = section.blocks.length
    ? section.blocks
        .map((block, bi) => renderBlock(block, index, bi, options, section.blocks[bi + 1]))
        .join('')
    : '<p class="cn-empty-hint">暂无笔记要点，可点击「编辑」补充内容或点击「插入画面」截取当前视频帧。</p>';
  const deleteDisabled = totalSections <= 1;

  const displayTitle = stripLeadingSectionNumber(section.title);

  return `<section class="cn-section${isSub ? ' is-sub' : ''}${isCollapsed && !isEditing ? ' is-collapsed' : ''}" data-cn-section="${index}" data-cn-level="${section.level}" data-cn-start="${visibleTime?.startSeconds ?? ''}" data-cn-end="${visibleTime?.endSeconds ?? ''}">
    <div class="cn-section-head">
      <span class="cn-section-wave${isPlaying ? ' is-playing' : ''}" aria-hidden="true"><span></span><span></span><span></span></span>
      <button type="button" class="cn-section-toggle" data-cn-action="toggle" aria-expanded="${String(!(isCollapsed && !isEditing))}" title="点击展开或收起本章">
        <span class="cn-section-no">${index + 1}.</span>
        <span class="cn-section-title">${renderCourseNoteTitleHtml(displayTitle)}</span>
      </button>
      <span class="cn-now">当前片段</span>
      ${time}
      <button type="button" class="cn-section-chevron" data-cn-action="toggle" aria-expanded="${String(!(isCollapsed && !isEditing))}" aria-label="展开或收起本章" title="展开或收起本章">▾</button>
    </div>
    <div class="cn-section-blocks">
      ${isEditing ? renderSectionEditor(section, index) : ''}
      ${bodyHtml}
      <div class="cn-section-actions">
        <button type="button" class="cn-sec-btn" data-cn-action="edit-section" data-cn-section="${index}" title="重命名、改时间范围或追加笔记">编辑</button>
        <button type="button" class="cn-sec-btn" data-cn-action="add-subsection" data-cn-section="${index}" title="在本章下方新建子章节">＋ 子章节</button>
        <button type="button" class="cn-sec-btn" data-cn-action="insert-frame" data-cn-section="${index}" title="截取当前播放画面插入本章">插入画面</button>
        <button type="button" class="cn-sec-btn${section.addedToReviewCards ? ' is-saved' : ''}" data-cn-action="review-card" data-cn-section="${index}" title="${section.addedToReviewCards ? '已加入跨视频知识库/复习卡' : '将本章要点加入跨视频知识库/复习卡'}">${section.addedToReviewCards ? '★ 已加复习卡' : '☆ 复习卡'}</button>
        ${
          deleteDisabled
            ? ''
            : `<button type="button" class="cn-sec-btn is-danger${isPendingDelete ? ' is-confirm' : ''}" data-cn-action="delete-section" data-cn-section="${index}" data-cn-pending="${String(isPendingDelete)}" title="${isPendingDelete ? '再次点击确认删除本章' : '删除本章（需二次点击确认）'}">${isPendingDelete ? '确认删除？' : '删除'}</button>`
        }
      </div>
    </div>
  </section>`;
}

export interface CourseNoteHdButtonMeta {
  visible: boolean;
  label: string;
  title: string;
  inProgress: boolean;
  allHd: boolean;
}

/** 计算课程总结顶栏「高清截帧」按钮的当前文案与状态（供整页渲染与局部单帧无闪刷新共用）。 */
export function getCourseNoteHdButtonMeta(
  note: CourseNote,
  hdCaptureProgress?: { done: number; total: number } | null
): CourseNoteHdButtonMeta {
  let totalFrameBlocks = 0;
  let hdFrameBlocks = 0;
  for (const sec of note.sections) {
    for (const blk of sec.blocks) {
      if (blk.type === 'video_frame') {
        totalFrameBlocks++;
        if (blk.src && blk.frameQuality === 'hd') hdFrameBlocks++;
      }
    }
  }
  const allHd = totalFrameBlocks > 0 && hdFrameBlocks === totalFrameBlocks;
  const inProgress = Boolean(hdCaptureProgress);
  return {
    visible: totalFrameBlocks > 0,
    inProgress,
    allHd,
    label: hdCaptureProgress
      ? `截帧 ${hdCaptureProgress.done}/${hdCaptureProgress.total} · 停`
      : allHd
        ? '✓ 全章高清'
        : '高清截帧',
    title: hdCaptureProgress
      ? '点击停止批量高清截帧并恢复播放进度'
      : allHd
        ? '全部章节已升级为原画高清板书截图，点击可重新截取'
        : '一键为各章截取清晰原画板书图（优先离屏无感截取，不打断播放）'
  };
}

/** 仅渲染单个 video_frame 块 HTML，供后台离屏逐帧就绪时原地精准更新 DOM（不闪屏、不关闭大纲与反馈表单）。 */
export function renderSingleCourseNoteFrameHtml(
  note: CourseNote,
  sectionIndex: number,
  blockIndex: number,
  options: CourseNoteRenderOptions = {}
): string | null {
  const sec = note.sections[sectionIndex];
  const blk = sec?.blocks[blockIndex];
  if (!blk || blk.type !== 'video_frame') return null;
  return renderFrameBlock(blk, sectionIndex, blockIndex, options, isAnchorParagraphBlock(sec.blocks[blockIndex + 1]));
}

/** 渲染课程总结大纲列表 HTML（供抽屉左上角外沿常驻「大纲」侧耳浮层复用）。 */
export function renderCourseNoteOutlineListHtml(note: CourseNote): string {
  const items = note.sections
    .map((s, i) => {
      const displayTitle = stripLeadingSectionNumber(s.title);
      const timeTag =
        shouldDisplayCourseNoteSectionTime(s) && s.time?.start
          ? `<span class="cn-outline-time">${escapeHtml(s.time.start)}</span>`
          : '';
      return `<li class="cn-outline-item${s.level >= 2 ? ' is-sub' : ''}"><button type="button" class="cn-outline-link" data-cn-action="outline" data-cn-index="${i}"><span class="cn-outline-no">${i + 1}.</span><span class="cn-outline-text">${renderCourseNoteTitleHtml(displayTitle)}</span>${timeTag}</button></li>`;
    })
    .join('');
  return `<div class="toc-popover-head"><span>课程章节大纲（共 ${note.sections.length} 节）</span><span>点击直达</span></div><ol class="cn-outline-list cn-outline-floating-list">${items}</ol>`;
}

/** 渲染 AI 生成的「课程总结」模板 HTML（不执行任何脚本；样式由 ensureKatexStyleInShadow 单次注入）。 */
export function renderCourseNoteHtml(
  note: CourseNote,
  options: CourseNoteRenderOptions = {}
): string {
  const saveLabel = note.isSaved
    ? note.savedAt
      ? `★ 已保存本地收藏 · ${escapeHtml(note.savedAt.slice(-5))}`
      : '★ 已保存本地收藏'
    : '☆ 收藏课程';

  return `<div class="course-note" data-course-note="v1">
    <div class="cn-head">
      <div class="cn-headline">
        <h3 class="cn-note-title">${renderCourseNoteTitleHtml(note.title)}</h3>
      </div>
      <button type="button" class="cn-save-btn${note.isSaved ? ' is-saved' : ''}" data-cn-action="toggle-save" aria-pressed="${String(Boolean(note.isSaved))}" title="${note.isSaved ? `本地收藏时间：${escapeHtml(note.savedAt || '已保存')}，点击取消` : '标记本课程为本地收藏并持久保存'}">${saveLabel}</button>
    </div>
    <div class="cn-sections">${note.sections.map((s, i) => renderSection(s, i, note.sections.length, options)).join('')}</div>
    <details class="cn-feedback">
      <summary class="cn-feedback-summary">问题反馈（本地复制）</summary>
      <form class="cn-feedback-form" data-cn-feedback-form>
        <label class="cn-feedback-label" for="cn-feedback-text">本地扩展不会向 B 站或服务器上传反馈；填写问题后点击下方按钮即可复制到剪贴板：</label>
        <textarea id="cn-feedback-text" class="cn-feedback-text" rows="3" placeholder="例如：第 2 节公式推导有误 / 时间戳偏差…"></textarea>
        <div class="cn-feedback-actions">
          <button type="button" class="cn-tool-btn" data-cn-action="feedback-cancel">取消</button>
          <button type="button" class="cn-tool-btn cn-tool-primary" data-cn-action="feedback-submit">复制反馈内容</button>
        </div>
        <p class="cn-feedback-status" hidden>反馈已复制到剪贴板（仅本地复制，未上传）</p>
      </form>
    </details>
    <p class="cn-footnote">内容由当前配置的 AI 模型按「课程总结」模板生成，仅供学习参考；点击章节标题栏可展开/收起，点击右侧时间范围或文中时间点可定位到对应视频进度。</p>
  </div>`;
}
