/**
 * 分享海报的纯文本整理与排版辅助。
 * 不依赖 DOM / Canvas，便于 Node 环境下的单元测试。
 */
import { scanMarkdownLines } from './markdown-fences';
import type { CourseNote, CourseNoteChild } from './course-note-model';

export interface PosterExtractInput {
  markdown: string;
  title: string;
  /** 结构化课程总结直通：存在时直接按章节/结论/板书提炼，彻底避开「板书1」与「画面参考：」噪音。 */
  courseNote?: CourseNote;
}

export interface PosterContent {
  title: string;
  summary: string;
  highlights: string[];
}

export interface PosterRenderInput extends PosterExtractInput {
  ownerName?: string;
  durationSec?: number;
  modelLabel?: string;
  sourceLabel?: string;
  url?: string;
  generatedAt?: Date;
}

const MAX_SUMMARY_CHARS = 240;
const MAX_HIGHLIGHT_CHARS = 180;
const MAX_HIGHLIGHTS = 4;
const MIN_HIGHLIGHTS = 3;

interface PosterBlock {
  text: string;
  section: string;
  majorSection: string;
  index: number;
}

interface HighlightCandidate extends PosterBlock {
  priority: number;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
}

const POSTER_LATEX_SYMBOL_MAP: Record<string, string> = {
  int: '∫',
  iint: '∬',
  iiint: '∭',
  oint: '∮',
  sum: '∑',
  prod: '∏',
  infty: '∞',
  pi: 'π',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  sigma: 'σ',
  varphi: 'φ',
  phi: 'φ',
  omega: 'ω',
  Delta: 'Δ',
  delta: 'δ',
  varepsilon: 'ε',
  epsilon: 'ε',
  xi: 'ξ',
  approx: '≈',
  neq: '≠',
  ne: '≠',
  leq: '≤',
  le: '≤',
  geq: '≥',
  ge: '≥',
  pm: '±',
  mp: '∓',
  times: '×',
  cdot: '·',
  to: '→',
  rightarrow: '→',
  Rightarrow: '⇒',
  Leftrightarrow: '⇔',
  in: '∈',
  notin: '∉',
  subset: '⊂',
  subseteq: '⊆',
  forall: '∀',
  exists: '∃',
  partial: '∂',
  nabla: '∇',
  prime: '′'
};

const POSTER_SUP_MAP: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹'
};

const POSTER_SUB_MAP: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉'
};

function readBalancedBraces(input: string, openIdx: number): { content: string; end: number } | null {
  if (input[openIdx] !== '{') return null;
  let depth = 0;
  for (let i = openIdx; i < input.length; i++) {
    if (input[i] === '{') depth++;
    else if (input[i] === '}') {
      depth--;
      if (depth === 0) {
        return { content: input.slice(openIdx + 1, i), end: i + 1 };
      }
    }
  }
  return null;
}

function replaceLatexFractions(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input.startsWith('\\frac', i) && !/[A-Za-z]/.test(input[i + 5] || '')) {
      let j = i + 5;
      while (j < input.length && input[j] === ' ') j++;
      const num = readBalancedBraces(input, j);
      if (num) {
        let k = num.end;
        while (k < input.length && input[k] === ' ') k++;
        const den = readBalancedBraces(input, k);
        if (den) {
          const n = replaceLatexFractions(num.content.trim());
          const d = replaceLatexFractions(den.content.trim());
          const nSimple = /^(?:\\[A-Za-z]+|[A-Za-z0-9π∞]+)$/.test(n);
          const dSimple = /^(?:\\[A-Za-z]+|[A-Za-z0-9π∞]+)$/.test(d);
          out += `${nSimple ? n : `(${n})`}/${dSimple ? d : `(${d})`}`;
          i = den.end;
          continue;
        }
      }
    }
    out += input[i];
    i++;
  }
  return out;
}

function replaceLatexSqrt(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input.startsWith('\\sqrt', i) && !/[A-Za-z]/.test(input[i + 5] || '')) {
      let j = i + 5;
      while (j < input.length && input[j] === ' ') j++;
      let deg = '';
      if (input[j] === '[') {
        const close = input.indexOf(']', j + 1);
        if (close > j) {
          deg = input.slice(j + 1, close).trim();
          j = close + 1;
          while (j < input.length && input[j] === ' ') j++;
        }
      }
      const body = readBalancedBraces(input, j);
      if (body) {
        const inner = replaceLatexSqrt(body.content.trim());
        const prefix = deg === '3' ? '∛' : '√';
        const simple = /^(?:\\[A-Za-z]+|[A-Za-z0-9π]+)$/.test(inner);
        out += `${prefix}${simple ? inner : `(${inner})`}`;
        i = body.end;
        continue;
      }
    }
    out += input[i];
    i++;
  }
  return out;
}

function unwrapLatexTextMacros(input: string): string {
  return input.replace(/\\(?:text|textrm|textbf|textit|mathrm|mathbf|mathit|operatorname|mbox)\s*\{([^{}]*)\}/g, '$1');
}

function convertMathInnerToPlain(raw: string): string {
  let s = raw.trim();
  if (!s) return '';
  s = unwrapLatexTextMacros(s);
  s = s.replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, '');
  s = s.replace(/\\(?:,|;|:|!|quad|qquad)\b/g, ' ');
  s = replaceLatexFractions(s);
  s = replaceLatexSqrt(s);
  // 导数上标与希腊/关系符号
  s = s.replace(/\^\{\\prime\}/g, '′').replace(/\^\\prime\b/g, '′');
  s = s.replace(/\\([A-Za-z]+)/g, (_m, cmd: string) => {
    if (cmd in POSTER_LATEX_SYMBOL_MAP) return POSTER_LATEX_SYMBOL_MAP[cmd];
    if (
      /^(?:arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|ln|log|lg|exp|lim|max|min|sup|inf)$/.test(cmd)
    ) {
      return cmd;
    }
    return cmd;
  });
  // 定积分 / 求和上下限：∫_a^{a+T} / ∫_0^π / ∫_{0}^{nπ} / ∫_-a^a / ∫_0^∞e^{-x} -> ∫[a→a+T] / ∫[0→π] / ∫[0→nπ] / ∫[-a→a] / ∫[0→∞] e^(-x)
  const boundAtom = '(?:\\{([^{}]+)\\}|([+\\-]?(?:\\d+|[A-Za-zπ∞])))';
  s = s.replace(
    new RegExp(`([∫∬∭∮∑∏])\\s*_${boundAtom}\\s*\\^${boundAtom}`, 'g'),
    (_m, op: string, l1: string, l2: string, u1: string, u2: string) => {
      const lower = (l1 ?? l2 ?? '').trim();
      const upper = (u1 ?? u2 ?? '').trim();
      return `${op}[${lower}→${upper}] `;
    }
  );
  s = s.replace(
    new RegExp(`([∫∬∭∮∑∏])\\s*\\^${boundAtom}\\s*_${boundAtom}`, 'g'),
    (_m, op: string, u1: string, u2: string, l1: string, l2: string) => {
      const lower = (l1 ?? l2 ?? '').trim();
      const upper = (u1 ?? u2 ?? '').trim();
      return `${op}[${lower}→${upper}] `;
    }
  );
  // 常见上下标转易读 Unicode，去掉裸花括号
  s = s.replace(/\^\{-1\}|\^-1\b/g, '⁻¹');
  s = s.replace(/\^\{([0-9]+)\}/g, (_m, digits: string) =>
    Array.from(digits)
      .map((d) => POSTER_SUP_MAP[d] ?? d)
      .join('')
  );
  s = s.replace(/\^([0-9])(?![0-9])/g, (_m, d: string) => POSTER_SUP_MAP[d] ?? `^${d}`);
  s = s.replace(/_\{([0-9]+)\}/g, (_m, digits: string) =>
    Array.from(digits)
      .map((d) => POSTER_SUB_MAP[d] ?? d)
      .join('')
  );
  s = s.replace(/_([0-9])(?![0-9])/g, (_m, d: string) => POSTER_SUB_MAP[d] ?? `_${d}`);
  // 其余带花括号的上/下标去掉裸花括号（例如 e^{-x} -> e^(-x)，x_{n+1} -> x_(n+1)）
  s = s.replace(/\^\{([^{}]+)\}/g, (_m, inner: string) => {
    const t = inner.trim();
    return /^[A-Za-z0-9π]+$/.test(t) ? `^${t}` : `^(${t})`;
  });
  s = s.replace(/_\{([^{}]+)\}/g, (_m, inner: string) => {
    const t = inner.trim();
    return /^[A-Za-z0-9π]+$/.test(t) ? `_${t}` : `_(${t})`;
  });
  s = s.replace(/([A-Za-z0-9)π])([∫∬∭∮∑∏])/g, '$1 $2');
  return s.replace(/\s{2,}/g, ' ').trim();
}

const POSTER_CJK_REGEX = /[\u4e00-\u9fff]/;
const POSTER_CJK_SPLIT_REGEX = /([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+)/;
const POSTER_BARE_MATH_TRIGGER_REGEX =
  /[∫∬∭∮∑∏]|\\(?:frac|sqrt|iint|iiint|oint|int|sum|prod|pi|infty|alpha|beta|gamma|theta|lambda|Delta|delta|approx|leq|le|geq|ge|neq|ne|to|cdot|times|pm|sin|cos|tan|ln|log)\b|[_^]\{[^}]+\}|(?<![A-Za-z0-9])[A-Za-z∫∑∏)\]}](?:_\d(?![A-Za-z])|\^[\d+\-])/ ;

/**
 * 把海报纯文本中的 LaTeX（`$...$` / `$$...$$` / `\(...\)`）与裸半 LaTeX 数学片段
 * （如 `∫_A^{A+T} f = ∫_0^T f`、`∫_0^{nπ} √(1+sin2x) dx`）整理为 Canvas 易读的 Unicode 数学排版，
 * 杜绝海报里直接露出 `\int`、`{A+T}`、`_0^π` 等原始代码；同时保护 Windows 路径与 URL 不受影响。
 */
export function formatPosterMathText(raw: string): string {
  if (!raw) return '';
  let text = raw;
  // 1) 块级 $$...$$ 与 \[...\]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, inner: string) => convertMathInnerToPlain(inner));
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) => convertMathInnerToPlain(inner));
  // 2) 行内 $...$ 与 \(...\)（跳过 $100 纯金额和不含 \text 的跨中文误配对；支持内部括号如 \( f(\sin x) \)）
  text = text.replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$/g, (full, inner: string) => {
    const trimmed = inner.trim();
    if (/^\d[\d,.]*$/.test(trimmed)) return full;
    if (POSTER_CJK_REGEX.test(trimmed) && !/\\text\b/.test(trimmed)) return full;
    return convertMathInnerToPlain(trimmed);
  });
  text = text.replace(/\\\(((?:[^\\\n]|\\[^)])+?)\\\)/g, (_m, inner: string) => convertMathInnerToPlain(inner));
  // 3) 局部处理裸露在普通文本里的半 LaTeX 数学片段，避免波及同句中的 Windows 路径（C:\Users\...）或 URL
  if (POSTER_BARE_MATH_TRIGGER_REGEX.test(text)) {
    text = text
      .split(POSTER_CJK_SPLIT_REGEX)
      .map((part) => {
        if (!part || POSTER_CJK_SPLIT_REGEX.test(part)) return part;
        const trimmed = part.trim();
        if (!trimmed || /https?:\/\/|[A-Za-z]:\\/.test(trimmed)) return part;
        if (!POSTER_BARE_MATH_TRIGGER_REGEX.test(trimmed)) return part;
        const lead = part.match(/^\s*/)?.[0] ?? '';
        const trail = part.match(/\s*$/)?.[0] ?? '';
        return `${lead}${convertMathInnerToPlain(trimmed)}${trail}`;
      })
      .join('');
  }
  return text.replace(/\s+/g, ' ').trim();
}

const BOARD_ONLY_LABEL_REGEX = /^板书\s*\d*(?:\s*[：:·\-—]\s*.{0,18})?$/;
const FRAME_REF_PREFIX_REGEX = /^画面参考\s*[：:]/;

function isPosterMetaNoise(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (FRAME_REF_PREFIX_REGEX.test(t)) return true;
  if (BOARD_ONLY_LABEL_REGEX.test(t)) return true;
  return false;
}

function stripLeadingCounter(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(/^\d{1,2}\s*[.、．]\s*(?=[^\d\s])/, '').trim();
  return stripped || trimmed;
}

/** 把行内 Markdown 清洗成适合排版展示的纯文本。 */
export function cleanInlineMarkdown(raw: string): string {
  let text = raw;
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`([^`]*)`/g, '$1');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/<https?:\/\/[^>]+>/gi, '');
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
  // 只移除成对的强调标记，避免误伤正文中的普通符号。
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
    text = text.replace(/~~([^~]+)~~/g, '$1');
  }
  text = text.replace(/^\s*>\s?/gm, '');
  text = text.replace(/^\s*\[[ xX]\]\s+/, '');
  text = formatPosterMathText(text);
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!>])/g, '$1');
  text = decodeEntities(text);
  text = text.replace(/\s+/g, ' ').trim();
  // 抽屉正文中每个要点末尾可能带有「☆ 收藏」按钮文本。
  text = text.replace(/\s*[☆★]\s*(?:收藏|已收藏)\s*$/g, '').trim();
  return text;
}

function looksLikeHeading(text: string): boolean {
  if (!text || text.length > 28) return false;
  if (/[。！？!?；;：:，,]/.test(text)) return false;
  return !/[.]{2,}/.test(text);
}

function trimChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join('').trimEnd()}…`;
}

function isNoiseBullet(text: string): boolean {
  if (!text || text.length < 2) return true;
  if (isPosterMetaNoise(text)) return true;
  if (/^[\s\-—–_*·•|:+，。！？、；：,.!?;:…（）()【】「」『』《》“”"'‘’]+$/.test(text)) return true;
  if (/^https?:\/\/\S+$/i.test(text)) return true;
  return false;
}

function hasUnescapedPipe(line: string): boolean {
  return /(^|[^\\])\|/.test(line);
}

/** GFM 分隔行：`| --- | --- |`、`--- | ---`、`:---:|:---:` 等都是合法形态。 */
function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?$/.test(trimmed);
}

const AUXILIARY_SECTION_PATTERN =
  /热评|评论|弹幕|网友|粉丝|热榜|置顶|勘误|课代表|广告|恰饭|商单|软广|硬广|推广|赞助|带货|福利|自测|测验|参考答案|随堂测|互动|抽奖|引流/;

/** 供海报抽取与导出截图锚定共用的辅助章节判定。 */
export function isAuxiliarySectionLabel(label: string): boolean {
  return AUXILIARY_SECTION_PATTERN.test(label);
}

/** 评论、广告、自测等选填章节可以出现在笔记里，但不应该占用海报版面。 */
function isAuxiliarySection(section: string, majorSection: string): boolean {
  return isAuxiliarySectionLabel(`${majorSection} ${section}`);
}

/** 先找作者明确写出的概要/结论 paragraph，避免把正文里的第一个小标题当成摘要。 */
function summarySectionScore(section: string, majorSection: string): number {
  const score = (label: string): number => {
    if (/核心摘要|核心概要|一句话结论|一句话总结|执行摘要|核心结论|整体主旨|TL;?DR/i.test(label)) return 100;
    if (/摘要|概要|主旨|结论|概览|速览/i.test(label)) return 80;
    if (/总结|核心|精华/i.test(label)) return 60;
    return 0;
  };
  return Math.max(score(section), score(majorSection));
}

/**
 * 海报不是全文目录：优先取模型专门提炼的「亮点/总结/行动建议」，
 * 其次才用正文要点补足。评论区和广告段落永远不进入这一层。
 */
function scoreHighlightPriority(label: string): number {
  // 只认明确在讲“结论/亮点”的标题。「开场与本期看点」这类目录式小节不能仅因含“看点”就压过文末的实操清单。
  const trimmed = label.trim();
  if (!trimmed) return 0;
  const isCuratedTakeaway =
    /亮点|精华|金句|核心要点|关键要点|要点速览|takeaways?/i.test(trimmed) ||
    /^(?:核心|关键|精彩|本期|全片)?看点(?:速览|提炼|汇总)?$/.test(trimmed);
  if (isCuratedTakeaway) return 100;
  if (/实操清单|行动建议|可执行|避坑指南|避坑总结|最终.*建议|选购.*建议|重点汇总|核心方法论|学习路径|复习建议/i.test(trimmed)) {
    return 85;
  }
  if (/易错点|避坑|提醒|总结|结论|建议|方法论/i.test(trimmed)) return 75;
  if (/课后复习清单|复习清单/i.test(trimmed)) return 65;
  if (/主要内容|逐节|时间轴讲义|知识点|详细解读|内容梳理/i.test(trimmed)) return 40;
  return 0;
}

function highlightPriority(majorSection: string, section: string): number {
  const majorScore = scoreHighlightPriority(majorSection);
  const sectionScore = scoreHighlightPriority(section);
  // 明确的「亮点/实操清单」等高优先级母章节对其下所有小节生效；普通「总结/结论」母章节
  // 只在子小节本身没有分类时才继承，避免把其后的「核心内容」误抬成高优先级亮点。
  if (majorScore >= 80) return Math.max(majorScore, sectionScore);
  if (sectionScore > 0) return Math.max(30, sectionScore);
  return Math.max(30, majorScore);
}

function dedupeKey(text: string): string {
  return text.replace(/[\s，。；：、,.!?！？;:“”"'‘’（）()\-—]/g, '').toLowerCase();
}

/**
 * 某个章节有超过 4 条候选时，均匀照顾小节，而不是只取开头或结尾。
 * 标准总结的「亮点与总结」通常只有 2-3 条，会原样保留。
 */
function pickBalanced(candidates: HighlightCandidate[]): HighlightCandidate[] {
  if (candidates.length <= MAX_HIGHLIGHTS) return candidates;
  const groups = new Map<string, HighlightCandidate[]>();
  for (const candidate of candidates) {
    const key = candidate.section || candidate.majorSection;
    const bucket = groups.get(key);
    if (bucket) bucket.push(candidate);
    else groups.set(key, [candidate]);
  }
  if (groups.size <= 1) return candidates.slice(0, MAX_HIGHLIGHTS);
  const buckets = [...groups.values()];
  const picked: HighlightCandidate[] = [];
  for (let depth = 0; picked.length < MAX_HIGHLIGHTS; depth++) {
    let added = false;
    for (const bucket of buckets) {
      if (!bucket[depth]) continue;
      picked.push(bucket[depth]);
      added = true;
      if (picked.length === MAX_HIGHLIGHTS) break;
    }
    if (!added) break;
  }
  return picked.sort((a, b) => a.index - b.index);
}

function selectHighlights(candidates: HighlightCandidate[], excludedKeys: Set<string>): string[] {
  const preferred = candidates
    .map((candidate) => ({ ...candidate, text: stripLeadingTimestamp(candidate.text.trim()) }))
    .filter((candidate) => !isNoiseBullet(candidate.text) && !excludedKeys.has(dedupeKey(candidate.text)));
  if (preferred.length === 0) return [];
  preferred.sort((a, b) => b.priority - a.priority || a.index - b.index);
  const topPriority = preferred[0].priority;
  const chosen = pickBalanced(preferred.filter((candidate) => candidate.priority === topPriority));

  // 高质量总结通常已有 2-3 条；若只有 1-2 条，再从下一档非评论正文补足版面的最低节奏。
  if (chosen.length < MIN_HIGHLIGHTS) {
    const seen = new Set(chosen.map((candidate) => dedupeKey(candidate.text)));
    for (const candidate of preferred) {
      if (candidate.priority === topPriority) continue;
      const key = dedupeKey(candidate.text);
      if (seen.has(key)) continue;
      seen.add(key);
      chosen.push(candidate);
      if (chosen.length >= MIN_HIGHLIGHTS) break;
    }
  }

  const unique: string[] = [];
  const seen = new Set(excludedKeys);
  for (const candidate of chosen.sort((a, b) => a.index - b.index)) {
    const key = dedupeKey(candidate.text);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimChars(candidate.text, MAX_HIGHLIGHT_CHARS));
  }
  return unique;
}

function trimAtNaturalBoundary(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const head = chars.slice(0, maxChars).join('');
  const sentenceStop = Math.max(
    head.lastIndexOf('。'),
    head.lastIndexOf('！'),
    head.lastIndexOf('？'),
    head.lastIndexOf('!'),
    head.lastIndexOf('?')
  );
  if (sentenceStop >= Math.floor(maxChars * 0.55)) return head.slice(0, sentenceStop + 1);
  const clauseStop = Math.max(head.lastIndexOf('；'), head.lastIndexOf(';'), head.lastIndexOf('，'), head.lastIndexOf(','));
  if (clauseStop >= Math.floor(maxChars * 0.65)) return `${head.slice(0, clauseStop).trimEnd()}…`;
  return `${head.trimEnd()}…`;
}

const LEADING_TIMESTAMP_REGEX =
  /^(?:\[\s*|【\s*|（\s*|\(\s*)?\d{1,3}[:：]\d{2}(?:[:：]\d{2})?(?:\s*[-~—–至]\s*\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)?\s*(?:\]|】|）|\))?(?:[：:·\-—–]\s*)?/;

/** 去掉要点开头的时间戳/时间范围，避免海报的精选亮点出现播放器标记。 */
function stripLeadingTimestamp(text: string): string {
  return text.replace(LEADING_TIMESTAMP_REGEX, '').trim();
}

function splitSentences(paragraphs: string[]): string[] {
  const sentences: string[] = [];
  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    if (!/[。！？!?；;]/.test(trimmed)) {
      // 编辑后的纯文本/短摘要常常没有终止标点：整行保留，不再按 8 字阈值丢弃。
      if (trimmed.length >= 2) sentences.push(trimmed);
      continue;
    }
    const parts = trimmed
      .split(/(?<=[。！？!?；;])\s*/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2);
    sentences.push(...parts);
  }
  return sentences;
}

function renderCourseNoteChildrenForPoster(children: CourseNoteChild[]): string {
  const parts: string[] = [];
  for (const child of children) {
    if (child.type === 'time') continue;
    if (child.type === 'text') {
      const cleaned = formatPosterMathText(child.text);
      if (cleaned) parts.push(cleaned);
    } else if (child.type === 'inline_math' || child.type === 'display_math') {
      const cleaned = convertMathInnerToPlain(child.latex);
      if (cleaned) parts.push(cleaned);
    }
  }
  return stripLeadingTimestamp(parts.join(' ').replace(/\s+([，。！？；：、,.!?;:）)】」])/g, '$1').trim());
}

function isShortAnchorStub(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 22 && /[：:]$/.test(t);
}

/**
 * 课程总结专属海报内容提炼：
 * - 优先以课程主题（note.title）作为海报标题，解决分 P 合集只显示系列总名的痛点；
 * - 彻底跳过 video_frame（「画面参考：…」）与纯「板书1」标签；
 * - 用主线模块概览 + 核心结论构建有信息密度的「核心摘要」；
 * - 跨章节均衡提炼 3-4 条真正知识点与公式结论作为「亮点速览」，所有公式转为易读纯文本。
 */
export function extractCourseNotePosterContent(note: CourseNote, fallbackTitle: string): PosterContent {
  const rawNoteTitle = formatPosterMathText(note.title || '').trim();
  const isGenericNoteTitle = !rawNoteTitle || /^(?:视频总结|课程总结|学习笔记)$/.test(rawNoteTitle);
  const title = !isGenericNoteTitle ? rawNoteTitle : fallbackTitle.trim() || '课程总结';

  const eligibleSections = note.sections.filter((sec) => !isAuxiliarySectionLabel(sec.title));
  const sectionsToUse = eligibleSections.length > 0 ? eligibleSections : note.sections;

  interface SectionDigest {
    cleanTitle: string;
    level: number;
    groupIndex: number;
    bestParagraph: string;
    takeaway: string;
  }

  const digests: SectionDigest[] = [];
  let currentGroupIndex = -1;
  for (const sec of sectionsToUse) {
    const cleanTitle = formatPosterMathText(stripLeadingCounter(sec.title));
    if (sec.level <= 1 || currentGroupIndex < 0) currentGroupIndex++;

    let bestParagraph = '';
    let firstSubstantive = '';
    let combinedAnchorBoard = '';
    let firstBoardSummary = '';

    for (let bi = 0; bi < sec.blocks.length; bi++) {
      const block = sec.blocks[bi];
      if (block.type === 'video_frame') continue;

      if (block.type === 'paragraph') {
        const text = renderCourseNoteChildrenForPoster(block.children);
        if (!text || isPosterMetaNoise(text)) continue;

        const nextBlock = sec.blocks[bi + 1];
        if (isShortAnchorStub(text) && nextBlock?.type === 'board' && !combinedAnchorBoard) {
          const boardLines = nextBlock.lines
            .map((line) => renderCourseNoteChildrenForPoster(line))
            .filter((l) => l && !isPosterMetaNoise(l));
          if (boardLines.length > 0) {
            combinedAnchorBoard = `${text.replace(/\s+$/, '')}${boardLines.slice(0, 2).join('；')}`.trim();
          }
          continue;
        }
        if (!isShortAnchorStub(text)) {
          if (!firstSubstantive) firstSubstantive = text;
          if (!bestParagraph && text.length >= 16) bestParagraph = text;
        }
      } else if (block.type === 'board') {
        if (!firstBoardSummary) {
          const boardLines = block.lines
            .map((line) => renderCourseNoteChildrenForPoster(line))
            .filter((l) => l && !isPosterMetaNoise(l));
          if (boardLines.length > 0) {
            firstBoardSummary = boardLines.slice(0, 2).join('；');
          }
        }
      }
    }

    const coreBody = bestParagraph || combinedAnchorBoard || firstSubstantive || firstBoardSummary;
    let takeaway = '';
    if (cleanTitle && coreBody) {
      const titleHead = dedupeKey(cleanTitle).slice(0, 8);
      const bodyAlreadyStartsWithTitle = titleHead.length >= 4 && dedupeKey(coreBody).startsWith(titleHead);
      takeaway = bodyAlreadyStartsWithTitle ? coreBody : `${cleanTitle}：${coreBody}`;
    } else {
      takeaway = coreBody || cleanTitle;
    }

    if (takeaway && !isPosterMetaNoise(takeaway)) {
      digests.push({
        cleanTitle,
        level: sec.level,
        groupIndex: currentGroupIndex,
        bestParagraph: bestParagraph || firstSubstantive || combinedAnchorBoard || firstBoardSummary,
        takeaway
      });
    }
  }

  // 1) 构建核心摘要
  const majorTitles = digests
    .filter((d) => d.level <= 1 && d.cleanTitle)
    .map((d) => d.cleanTitle);
  const overviewSection = digests.find(
    (d) =>
      /导览|概览|核心思想|核心摘要|基本思想|总览|主线/.test(d.cleanTitle) &&
      d.bestParagraph.length >= 18
  );

  let summary = '';
  if (overviewSection) {
    summary = overviewSection.bestParagraph;
  } else if (majorTitles.length >= 2) {
    const shown = majorTitles.slice(0, 4);
    summary = `本课围绕 ${majorTitles.length} 大核心模块展开：${shown.join('、')}${majorTitles.length > 4 ? '等' : ''}，系统梳理核心概念、定理推导与典型例题。`;
  } else {
    summary = digests[0]?.bestParagraph || digests[0]?.takeaway || '';
  }

  // 2) 跨大章均衡挑选 3-4 条精选亮点（同时排除与核心摘要完全重复的单章段落）
  const summaryKey = dedupeKey(summary);
  const excludedKeys = new Set([summaryKey]);
  const buckets = new Map<number, SectionDigest[]>();
  for (const d of digests) {
    const tk = dedupeKey(d.takeaway);
    const bpKey = dedupeKey(d.bestParagraph);
    if (excludedKeys.has(tk) || (summaryKey && bpKey && bpKey === summaryKey)) continue;
    const arr = buckets.get(d.groupIndex);
    if (arr) arr.push(d);
    else buckets.set(d.groupIndex, [d]);
  }
  const picked: SectionDigest[] = [];
  const bucketList = [...buckets.values()];
  for (let depth = 0; picked.length < MAX_HIGHLIGHTS; depth++) {
    let added = false;
    for (const bucket of bucketList) {
      if (!bucket[depth]) continue;
      picked.push(bucket[depth]);
      added = true;
      if (picked.length === MAX_HIGHLIGHTS) break;
    }
    if (!added) break;
  }

  const highlights: string[] = [];
  const seen = new Set(excludedKeys);
  for (const item of picked) {
    const key = dedupeKey(item.takeaway);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    highlights.push(trimChars(item.takeaway, MAX_HIGHLIGHT_CHARS));
  }

  return {
    title: trimChars(title, 70),
    summary: trimAtNaturalBoundary(
      summary || 'AI 已按课程结构梳理本节核心概念、推导与例题，详细板书与公式请回到总结面板查看。',
      MAX_SUMMARY_CHARS
    ),
    highlights
  };
}

/**
 * 从 AI 输出的 Markdown（或结构化课程总结）中提取海报所需的标题、摘要段落与要点列表。
 * 对缺失标题层级、普通段落、纯列表等常见模型输出都保持容错。
 */
export function extractPosterContent(input: PosterExtractInput): PosterContent {
  const safeTitle = typeof input?.title === 'string' ? input.title.trim() : '';
  if (input?.courseNote && Array.isArray(input.courseNote.sections) && input.courseNote.sections.length > 0) {
    return extractCourseNotePosterContent(input.courseNote, safeTitle);
  }
  const title = safeTitle || '视频总结';
  const markdown = typeof input?.markdown === 'string' ? input.markdown : '';
  const rawLines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const scanned = scanMarkdownLines(rawLines);
  const paragraphs: PosterBlock[] = [];
  const bullets: PosterBlock[] = [];
  let section = '';
  let majorSection = '';
  let majorKind: 'none' | 'markdown' | 'pseudo' = 'none';
  let majorLevel = Number.POSITIVE_INFINITY;
  let pendingH1Title = false;
  let hasContentHeadings = false;
  let blockIndex = 0;

  const applyMarkdownHeading = (heading: string, level: number) => {
    section = heading;
    if (majorKind === 'none') {
      majorSection = heading;
      majorLevel = level;
      majorKind = 'markdown';
      pendingH1Title = level === 1;
      if (level !== 1) hasContentHeadings = true;
      return;
    }
    if (pendingH1Title) {
      pendingH1Title = false;
      // 文档唯一的 H1 是海报标题，不应作为章节母标题；其下第一个 H2+ 才是正文母章节。
      if (level >= 2) {
        majorSection = heading;
        majorLevel = level;
        majorKind = 'markdown';
        hasContentHeadings = true;
        return;
      }
    }
    if (majorKind === 'pseudo') {
      majorSection = heading;
      majorLevel = level;
      majorKind = 'markdown';
      hasContentHeadings = true;
      return;
    }
    if (level <= majorLevel) {
      majorSection = heading;
      majorLevel = level;
      majorKind = 'markdown';
    }
    hasContentHeadings = true;
  };

  const applyPseudoHeading = (heading: string) => {
    section = heading;
    if (majorKind === 'none' || pendingH1Title || majorKind === 'pseudo') {
      pendingH1Title = false;
      majorSection = heading;
      majorLevel = Number.POSITIVE_INFINITY;
      majorKind = 'pseudo';
    }
    hasContentHeadings = true;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const trimmed = rawLine.trim();
    if (scanned[i].code || !trimmed) continue;

    const markdownHeading = trimmed.match(/^(#{1,6})\s+(.*?)\s*#*$/);
    if (markdownHeading) {
      const heading = cleanInlineMarkdown(markdownHeading[2]);
      if (heading) applyMarkdownHeading(heading, markdownHeading[1].length);
      continue;
    }
    const pseudoHeading = /^(?:\*\*|__)([^*_]{2,28})(?:\*\*|__)[：:]?\s*$/.exec(trimmed);
    if (pseudoHeading) {
      const heading = cleanInlineMarkdown(pseudoHeading[1]);
      if (heading) applyPseudoHeading(heading);
      continue;
    }
    if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) continue;
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) continue;

    // GFM 表格：表头行（至少一个未转义管道）+ 分隔行（可无外侧管道）；整块跳过。
    if (
      hasUnescapedPipe(trimmed) &&
      i + 1 < rawLines.length &&
      !scanned[i + 1].code &&
      isTableSeparatorRow(rawLines[i + 1])
    ) {
      let j = i + 2;
      while (j < rawLines.length && !scanned[j].code) {
        const row = rawLines[j].trim();
        if (!row || !hasUnescapedPipe(row)) break;
        j++;
      }
      i = j - 1;
      continue;
    }
    if (isTableSeparatorRow(trimmed)) continue;

    const listMatch = trimmed.match(/^(?:[-*+][ \t]+|\d+[.、)][ \t]*)/);
    const bodyRaw = listMatch ? trimmed.slice(listMatch[0].length) : trimmed;
    if (listMatch) {
      const text = stripLeadingTimestamp(cleanInlineMarkdown(bodyRaw));
      if (!text || isNoiseBullet(text)) continue;
      bullets.push({ text, section, majorSection, index: blockIndex++ });
    } else {
      const text = cleanInlineMarkdown(bodyRaw);
      if (!text) continue;
      paragraphs.push({ text, section, majorSection, index: blockIndex++ });
    }
  }

  const bodyParagraphs = paragraphs.filter(
    (item) =>
      !isPosterMetaNoise(item.text) &&
      !isAuxiliarySection(item.section, item.majorSection) &&
      (!looksLikeHeading(item.text) ||
        !hasContentHeadings ||
        summarySectionScore(item.section, item.majorSection) > 0)
  );
  const scoredParagraphs = bodyParagraphs
    .map((item) => ({ item, score: summarySectionScore(item.section, item.majorSection) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.index - b.item.index);
  const preferredParagraph = scoredParagraphs[0]?.item || bodyParagraphs[0];

  let summary = preferredParagraph?.text || '';
  const eligibleBullets = bullets.filter((item) => !isAuxiliarySection(item.section, item.majorSection));
  let highlightBullets = eligibleBullets;

  // 课堂笔记没有摘要段落，但「本课导览」会给出「一句话主线」；优先用它承担导语。
  if (!summary) {
    const line = eligibleBullets.find((item) =>
      /^(?:一句话主线|一句话结论|一句话总结|核心结论|一句话讲(?:了啥|清楚))\s*[：:]\s*\S/.test(item.text)
    );
    if (line) {
      summary = line.text.replace(/^[^：:]+[：:]\s*/, '').trim();
      highlightBullets = eligibleBullets.filter((item) => item !== line);
    }
  }

  if (!summary && highlightBullets.length > 0) {
    // 纯要点式总结没有摘要段落时，用首条要点承担导语作用。
    summary = highlightBullets[0].text;
    highlightBullets = highlightBullets.slice(1);
  }

  if (!summary && bodyParagraphs.length > 0) {
    summary = bodyParagraphs[0].text;
  }

  const excludedKeys = new Set([dedupeKey(summary)]);
  const candidates: HighlightCandidate[] = highlightBullets.map((item) => ({
    ...item,
    priority: highlightPriority(item.majorSection, item.section)
  }));
  let highlights = selectHighlights(candidates, excludedKeys);
  if (highlights.length === 0) {
    const remainder = bodyParagraphs.filter((item) => item.text !== summary).map((item) => item.text);
    const fallback = splitSentences(remainder).map((text, index) => ({
      text,
      section: '',
      majorSection: '',
      index,
      priority: 0
    }));
    highlights = selectHighlights(fallback, excludedKeys);
  }
  if (highlights.length === 0 && eligibleBullets.length > 0) {
    const fallback = eligibleBullets.map((item) => ({ ...item, priority: 0 }));
    highlights = selectHighlights(fallback, excludedKeys);
  }
  if (!summary && highlights.length > 0) {
    summary = highlights[0];
    highlights = highlights.slice(1);
  }

  return {
    title: trimChars(title, 70),
    summary: trimAtNaturalBoundary(
      summary || 'AI 已整理本视频的核心内容，详细笔记请回到总结面板查看。',
      MAX_SUMMARY_CHARS
    ),
    highlights
  };
}

export type MeasureText = (text: string) => number;

// 中文避头尾：这些收尾标点不能出现在新行行首，允许悬挂在当前行末尾。
const CLOSING_PUNCTUATION = /^[，。、；：？！）)】」』》〉”’…—,.!?;:]+$/;
// 这些开启标点不能孤零零留在行尾，换行时随下一行文字一起移动。
const OPENING_PUNCTUATION = /[（(【「『《〈“‘]$/;

function splitOversizedUnit(unit: string, maxWidth: number, measure: MeasureText): string[] {
  if (measure(unit) <= maxWidth) return [unit];
  return Array.from(unit);
}

/**
 * 按像素宽度折行；保留英文单词/数字整体，超长词再按字符拆分。
 * 超过 maxLines 时只保留前 maxLines 行，并在末行加省略号。
 */
export function wrapTextByWidth(
  text: string,
  maxWidth: number,
  measure: MeasureText,
  maxLines: number
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || maxLines <= 0 || maxWidth <= 0) return [];

  // CJK 字符逐字可断；连续的拉丁字母/数字（包括常见连接符）作为一个不可拆单元。
  const units = normalized.match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]|[A-Za-z0-9_@#%&+.,:;!?'"()\-/\\]+|[\s]+|./gsu) || [];
  const pieces: string[] = [];
  for (const unit of units) {
    pieces.push(...splitOversizedUnit(unit, maxWidth, measure));
  }

  const lines: string[] = [];
  let current: string[] = [];
  const textOf = () => current.join('');
  const trimCurrentTrailing = () => {
    while (current.length > 0 && /^\s+$/.test(current[current.length - 1])) current.pop();
  };
  const emitCurrent = () => {
    trimCurrentTrailing();
    const line = textOf();
    if (line) lines.push(line);
    current = [];
  };

  // queue 可在遇到“开启标点 + 超长词”时原地拆成单字，所有已产出的行都严格不超过 maxWidth。
  const queue = [...pieces];
  for (let idx = 0; idx < queue.length; idx++) {
    const piece = queue[idx];
    if (!current.length) {
      if (/^\s+$/.test(piece)) continue;
      if (measure(piece) > maxWidth) {
        const chars = Array.from(piece);
        if (chars.length > 1) {
          queue.splice(idx, 1, ...chars);
          idx--;
        }
        // 单个字符本身比 maxWidth 还宽属于不可排版输入，不产出越界行。
        continue;
      }
      current.push(piece);
      continue;
    }
    if (measure(textOf() + piece) <= maxWidth) {
      current.push(piece);
      continue;
    }
    if (/^\s+$/.test(piece)) {
      emitCurrent();
      continue;
    }

    if (CLOSING_PUNCTUATION.test(piece)) {
      // 收尾标点放不下：把当前行尾的正文单元（连同已有标点）一起移到下一行，绝不能越过 maxWidth 强挂。
      trimCurrentTrailing();
      const snapshot = current.slice();
      const carry: string[] = [];
      let hasBase = false;
      while (current.length > 0) {
        const last = current[current.length - 1];
        if (/^\s+$/.test(last)) break;
        const isPunctuationOnly = /^[\p{P}\p{S}]+$/u.test(last);
        current.pop();
        carry.unshift(last);
        if (!isPunctuationOnly) {
          hasBase = true;
          break;
        }
      }

      if (hasBase && measure(carry.join('') + piece) <= maxWidth) {
        trimCurrentTrailing();
        const left = textOf();
        if (left) lines.push(left);
        current = [...carry, piece];
        continue;
      }

      if (hasBase) {
        // 行尾是不可拆的长英文/数字单元时，从它的末尾拆出能容纳收尾标点的最短后缀带到下一行。
        const baseUnit = carry.shift()!;
        const tailPunctuation = carry.join('');
        const baseChars = Array.from(baseUnit);
        let moveCount = 0;
        for (let k = 1; k <= baseChars.length; k++) {
          const suffix = baseChars.slice(baseChars.length - k).join('');
          if (measure(suffix + tailPunctuation + piece) <= maxWidth) moveCount = k;
          else break;
        }
        if (moveCount > 0) {
          const remainBase = baseChars.slice(0, baseChars.length - moveCount).join('');
          if (remainBase) current.push(remainBase);
          trimCurrentTrailing();
          const left = textOf();
          if (left) lines.push(left);
          const moved = baseChars.slice(baseChars.length - moveCount).join('');
          current = tailPunctuation ? [moved, tailPunctuation, piece] : [moved, piece];
          continue;
        }
      }

      // 极端窄宽度下任何正文单元都无法与标点同处一行：当前行正常结束，标点单独进入下一行（仍不越界）。
      current = snapshot;
      emitCurrent();
      if (measure(piece) <= maxWidth) {
        current = [piece];
      } else {
        queue.splice(idx + 1, 0, ...Array.from(piece));
      }
      continue;
    }

    // 普通内容放不下：若行尾停着开启标点，把它带到下一行，避免“（”孤悬在上一行末尾。
    trimCurrentTrailing();
    const openingCarry: string[] = [];
    while (current.length > 0 && OPENING_PUNCTUATION.test(current[current.length - 1])) {
      openingCarry.unshift(current.pop()!);
    }
    const left = textOf();
    if (left.trim()) lines.push(left.trimEnd());
    const openingText = openingCarry.join('');
    if (measure(openingText + piece) <= maxWidth) {
      current = [...openingCarry, piece];
      continue;
    }
    const chars = Array.from(piece);
    if (chars.length > 1) {
      current = [...openingCarry];
      queue.splice(idx, 1, ...chars);
      idx--;
      continue;
    }
    // 单字符也无法与开启标点同排时，优先把开启标点留在已完整的上一行，保证每行宽度合法。
    if (openingCarry.length > 0) {
      const restored = left + openingText;
      if (measure(restored) <= maxWidth) {
        if (lines.length > 0 && lines[lines.length - 1] === left.trimEnd()) lines.pop();
        lines.push(restored.trimEnd());
        current = [piece];
        continue;
      }
      current = [...openingCarry, piece];
    } else {
      current = [piece];
    }
  }
  if (current.length > 0) {
    trimCurrentTrailing();
    const tail = textOf();
    if (tail) lines.push(tail);
  }
  if (lines.length <= maxLines) return lines;

  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1] || '';
  while (last && measure(`${last}…`) > maxWidth) {
    last = Array.from(last).slice(0, -1).join('').trimEnd();
  }
  const ellipsis = measure('…') <= maxWidth ? '…' : '';
  kept[maxLines - 1] = last ? `${last}${ellipsis}` : ellipsis;
  return kept;
}

/** 1080×1440 海报的版面常量，渲染器与测试共用。 */
export const POSTER_LAYOUT = {
  width: 1080,
  height: 1440,
  margin: 72,
  contentWidth: 936,
  maxHighlights: MAX_HIGHLIGHTS
} as const;
