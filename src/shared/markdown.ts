import { formatSeconds, parseTimestampToSeconds } from './time';
import {
  scanMarkdownLines,
  stripIndentedCodeIndent,
  type FenceOpening
} from './markdown-fences';

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SINGLE_TS_SRC = '\\d{1,3}[:：]\\d{2}(?:[:：]\\d{2})?';
const PURE_CODE_TS_REGEX = new RegExp(
  `^\\s*[\\[【(（]?\\s*${SINGLE_TS_SRC}(?:\\s*(?:[-~—–至/,、]|\\s+)\\s*${SINGLE_TS_SRC})*\\s*[\\]】)）]?\\s*$`
);

function makeTimestampButton(startSec: number, label?: string): string {
  const startLabel = formatSeconds(startSec);
  const display = label ?? startLabel;
  return `<button type="button" class="bili-ai-ts" data-seconds="${startSec}" title="点击跳转至 ${startLabel}">${display}</button>`;
}

/**
 * 将纯文本片段中的时间戳替换为可点击跳转按钮。
 * 支持：
 * - [01:29]、[ 01:29 ]、【01:29】、(01:29)、（01:29）
 * - 范围：[01:29-02:20]、[01:29 ~ 02:20]、[01:29 至 02:20]
 * - 多时间点：[00:09, 01:02, 01:29]、[01:02、01:29]、[01:02 / 01:29]
 * - 裸时间戳：- 01:29 讲解内容、在 1:02:15 处（排除日期后的时钟时间与数字/URL内部）
 */
function replaceTimestampsInPlainText(escapedText: string): string {
  const placeholderButtons: string[] = [];
  const stashButton = (html: string): string => {
    const idx = placeholderButtons.length;
    placeholderButtons.push(html);
    return `@@TS_BTN_${idx}@@`;
  };

  // 1. 括号包裹的单个 / 范围 / 多时间点时间戳
  const bracketPattern = new RegExp(
    `(?:\\[|【|\\(|（)\\s*(${SINGLE_TS_SRC}(?:\\s*(?:[-~—–至]|[,，、/])\\s*${SINGLE_TS_SRC})*)\\s*(?:\\]|】|\\)|）)`,
    'g'
  );

  let text = escapedText.replace(bracketPattern, (match, inner: string) => {
    // 1a. 范围格式（如 01:29-02:20 或 01:29 至 02:20）
    const rangeMatch = new RegExp(
      `^(${SINGLE_TS_SRC})\\s*[-~—–至]\\s*(${SINGLE_TS_SRC})$`
    ).exec(inner.trim());
    if (rangeMatch) {
      const startSec = parseTimestampToSeconds(rangeMatch[1]);
      const endSec = parseTimestampToSeconds(rangeMatch[2]);
      if (startSec !== null && endSec !== null) {
        return stashButton(
          makeTimestampButton(startSec, `${formatSeconds(startSec)} - ${formatSeconds(endSec)}`)
        );
      }
      return match;
    }

    // 1b. 单个或逗号/顿号/斜杠分隔的多个时间点
    const parts = inner.split(/\s*[,，、/]\s*/);
    const parsed = parts.map((p) => parseTimestampToSeconds(p));
    if (parsed.some((sec) => sec === null)) {
      return match;
    }

    return parsed.map((sec) => stashButton(makeTimestampButton(sec!))).join(' ');
  });

  // 2. 裸范围时间戳（如 01:29-02:20）与裸单个时间戳（如 01:29、1:02:15）
  const barePattern = new RegExp(
    `(?<!\\d{4}-\\d{2}-\\d{2}\\s)(?<![\\w:/.-])(\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?)(?:\\s*[-~—–至]\\s*(\\d{1,2}[:：]\\d{2}(?:[:：]\\d{2})?))?(?![\\w:])`,
    'g'
  );

  text = text.replace(barePattern, (match, startRaw: string, endRaw?: string) => {
    const startSec = parseTimestampToSeconds(startRaw);
    if (startSec === null) return match;

    if (endRaw) {
      const endSec = parseTimestampToSeconds(endRaw);
      if (endSec !== null) {
        return stashButton(
          makeTimestampButton(startSec, `${formatSeconds(startSec)} - ${formatSeconds(endSec)}`)
        );
      }
    }

    return stashButton(makeTimestampButton(startSec));
  });

  return text.replace(/@@TS_BTN_(\d+)@@/g, (_m, idx: string) => placeholderButtons[Number(idx)] ?? '');
}

function replaceTimestampsOutsideTags(html: string): string {
  const segments = html.split(/(<[^>]+>)/g);
  for (let i = 0; i < segments.length; i += 2) {
    if (segments[i]) {
      segments[i] = replaceTimestampsInPlainText(segments[i]);
    }
  }
  return segments.join('');
}

function renderInline(raw: string): string {
  // 抽出行内代码段；若反引号中仅为纯时间戳（如 `[01:29]`），剥离反引号使其可点击跳转
  const codeSpans: string[] = [];
  const withPlaceholders = raw.replace(/`([^`]+)`/g, (_m, code: string) => {
    if (PURE_CODE_TS_REGEX.test(code)) {
      return code.trim();
    }
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `@@CODE_SPAN_${idx}@@`;
  });

  // 安全链接 [text](https://...) 先暂存，避免 URL 内部数字触发时间戳替换。
  // 捕获到的 URL 经过 HTML 转义；这里还原后交给 URL 解析器规范化，
  // 再重新做属性转义，确保引号、查询参数中的 & 等不会破坏 href 属性。
  // 扫描 URL 时按圆括号平衡寻找真正的闭合 )，以保留维基类 URL 中的成对括号。
  const source = escapeHtml(withPlaceholders);
  const linkSpans: string[] = [];
  let html = '';
  let cursor = 0;

  const appendLink = (text: string, url: string): boolean => {
    if (!text) return false;
    const decoded = url
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    let safeUrl: string;
    try {
      const parsed = new URL(decoded);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      safeUrl = escapeHtml(parsed.href);
    } catch {
      return false;
    }
    const idx = linkSpans.length;
    linkSpans.push(`<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${text}</a>`);
    html += `@@LINK_SPAN_${idx}@@`;
    return true;
  };

  while (cursor < source.length) {
    const open = source.indexOf('[', cursor);
    if (open === -1) {
      html += source.slice(cursor);
      break;
    }
    const mid = source.indexOf('](', open + 1);
    if (mid === -1) {
      html += source.slice(cursor);
      break;
    }
    const label = source.slice(open + 1, mid);
    const urlStart = mid + 2;
    if (!/^https?:\/\//i.test(source.slice(urlStart, urlStart + 8))) {
      html += source.slice(cursor, open + 1);
      cursor = open + 1;
      continue;
    }
    let end = urlStart;
    let depth = 0;
    while (end < source.length) {
      const ch = source[end];
      if (/\s/.test(ch)) break;
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth === 0) break;
        depth--;
      }
      end++;
    }
    const url = source.slice(urlStart, end);
    if (end >= source.length || source[end] !== ')' || depth !== 0 || !label) {
      html += source.slice(cursor, open + 1);
      cursor = open + 1;
      continue;
    }
    html += source.slice(cursor, open);
    if (appendLink(label, url)) {
      cursor = end + 1;
    } else {
      // 非法或不安全 URL 保持原文，只推进一个字符以继续寻找后续合法链接
      html += source.slice(open, open + 1);
      cursor = open + 1;
    }
  }

  // 粗体与斜体（双下划线加单词边界，避免误伤 __init__、__INITIAL_STATE__ 等代码标识符）
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // 删除线
  html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // 仅在 HTML 标签外的纯文本中替换时间戳胶囊按钮
  html = replaceTimestampsOutsideTags(html);

  // 还原安全链接与行内代码
  html = html.replace(/@@LINK_SPAN_(\d+)@@/g, (_m, idx: string) => linkSpans[Number(idx)] ?? '');
  html = html.replace(/@@CODE_SPAN_(\d+)@@/g, (_m, idx: string) => codeSpans[Number(idx)] ?? '');

  return html;
}

const TS_BTN_GLOBAL_REGEX =
  /<button type="button" class="bili-ai-ts" data-seconds="(\d+)"[^>]*>[^<]+<\/button>/g;

function extractSingleTimestampMeta(itemHtml: string): { seconds: string; buttonHtml: string } | null {
  const matches = [...itemHtml.matchAll(TS_BTN_GLOBAL_REGEX)];
  if (matches.length === 0) return null;

  const firstSeconds = matches[0][1];
  // 只有当该列表项内所有时间戳均指向同一秒时，才参与同时间戳归并
  if (matches.some((m) => m[1] !== firstSeconds)) {
    return null;
  }

  return {
    seconds: firstSeconds,
    buttonHtml: matches[0][0]
  };
}

function stripTimestampButton(itemHtml: string): string {
  return itemHtml
    .replace(TS_BTN_GLOBAL_REGEX, '')
    // 清理剥离时间戳后残留的空标签、空括号或多余空白
    .replace(/<(strong|em)>\s*<\/\1>/g, '')
    .replace(/\s*[(（【\[]\s*[)）】\]]\s*/g, ' ')
    .replace(/<\/strong>\s+([：:，,。；;])/g, '</strong>$1')
    .replace(/\s+([：:，,。；;])/g, '$1')
    .replace(/^\s*[-–—:：]\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 将列表中连续出现且指向完全相同时间戳的条目自动归并到同一个时间点分组下，
 * 避免如连续多条都是 00:25 的视觉重复。
 */
function renderMergedListItems(items: string[]): string {
  const rendered: string[] = [];
  let i = 0;

  while (i < items.length) {
    const meta = extractSingleTimestampMeta(items[i]);
    if (!meta) {
      rendered.push(`<li>${items[i]}</li>`);
      i++;
      continue;
    }

    let j = i + 1;
    while (j < items.length) {
      const nextMeta = extractSingleTimestampMeta(items[j]);
      if (!nextMeta || nextMeta.seconds !== meta.seconds) {
        break;
      }
      j++;
    }

    if (j - i === 1) {
      rendered.push(`<li>${items[i]}</li>`);
    } else {
      const entries = items
        .slice(i, j)
        .map((html) => `<div class="ts-group-entry">${stripTimestampButton(html)}</div>`)
        .join('');
      rendered.push(
        `<li class="ts-group-item"><div class="ts-group-head">${meta.buttonHtml}</div><div class="ts-group-body">${entries}</div></li>`
      );
    }

    i = j;
  }

  return rendered.join('');
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function isPotentialTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes('|') && splitTableRow(trimmed).length >= 2;
}

/**
 * 轻量安全的 Markdown 渲染器（专为流式 AI 输出、表格与可点击时间戳设计）。
 */
export function renderMarkdown(markdown: string, _maxDuration?: number): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const scanned = scanMarkdownLines(lines);
  const blocks: string[] = [];

  let codeFence: FenceOpening | null = null;
  let codeLang = '';
  let codeLines: string[] = [];
  let listType: 'ul' | 'ol' | null = null;
  let listItems: string[] = [];
  let quoteLines: string[] = [];
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const content = paragraphLines.map((l) => renderInline(l)).join('<br>');
    blocks.push(`<p>${content}</p>`);
    paragraphLines = [];
  };

  const flushList = () => {
    if (!listType || listItems.length === 0) return;
    blocks.push(`<${listType}>${renderMergedListItems(listItems)}</${listType}>`);
    listType = null;
    listItems = [];
  };

  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    const content = quoteLines.map((l) => renderInline(l)).join('<br>');
    blocks.push(`<blockquote>${content}</blockquote>`);
    quoteLines = [];
  };

  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  const emitCodeBlock = () => {
    const langAttr = codeLang ? ` data-lang="${escapeHtml(codeLang)}"` : '';
    blocks.push(`<pre${langAttr}><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
    codeFence = null;
    codeLang = '';
    codeLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const scan = scanned[i];

    // 四空格/Tab 缩进代码块：按原顺序收集，去掉统一的 4 空格或 1 个 Tab 缩进
    if (scan.indentedCode) {
      flushAll();
      const indented: string[] = [];
      while (i < lines.length && scanned[i].indentedCode) {
        const raw = lines[i];
        indented.push(raw.trim() === '' ? '' : stripIndentedCodeIndent(raw));
        i++;
      }
      while (indented.length > 0 && indented[indented.length - 1] === '') indented.pop();
      blocks.push(`<pre><code>${escapeHtml(indented.join('\n'))}</code></pre>`);
      i--; // 回退到代码块后的第一行供外层循环递增
      continue;
    }

    // ``` 与 ~~~ 围栏（支持四反引号/四波浪号及 0-3 空格缩进），内容一律原样收集
    if (scan.fence === 'open') {
      flushAll();
      codeFence = scan.opening!;
      codeLang = codeFence.info.split(/\s+/)[0] || '';
      codeLines = [];
      continue;
    }
    if (scan.fence === 'content') {
      codeLines.push(line);
      continue;
    }
    if (scan.fence === 'close') {
      emitCodeBlock();
      continue;
    }

    if (trimmed === '') {
      flushAll();
      continue;
    }

    // Markdown 表格（表头行 + 分隔行 + 数据行）
    if (
      i + 1 < lines.length &&
      isPotentialTableRow(trimmed) &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      flushAll();
      const headers = splitTableRow(trimmed);
      const bodyRows: string[][] = [];
      i += 2;
      while (
        i < lines.length &&
        !scanned[i].code &&
        lines[i].trim() !== '' &&
        isPotentialTableRow(lines[i])
      ) {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }
      i--; // 回退一行供外层循环递增

      const theadHtml = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbodyHtml =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${headers.map((_h, idx) => `<td>${renderInline(row[idx] ?? '')}</td>`).join('')}</tr>`
              )
              .join('')}</tbody>`
          : '';
      blocks.push(`<div class="md-table-wrap"><table>${theadHtml}${tbodyHtml}</table></div>`);
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushAll();
      blocks.push('<hr>');
      continue;
    }

    // 标题（支持 h1 ~ h6，5/6 级统一映射为 h4）
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushAll();
      const level = Math.min(4, headingMatch[1].length);
      blocks.push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
      continue;
    }

    // 引用块
    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      flushParagraph();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }

    // 无序列表
    const ulMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (ulMatch) {
      flushParagraph();
      flushQuote();
      if (listType && listType !== 'ul') {
        flushList();
      }
      listType = 'ul';
      listItems.push(renderInline(ulMatch[1]));
      continue;
    }

    // 有序列表
    const olMatch = /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (olMatch) {
      flushParagraph();
      flushQuote();
      if (listType && listType !== 'ol') {
        flushList();
      }
      listType = 'ol';
      listItems.push(renderInline(olMatch[1]));
      continue;
    }

    // 普通段落
    flushList();
    flushQuote();
    paragraphLines.push(trimmed);
  }

  // 流式输出时代码块可能尚未闭合，仍友好展示已输出代码
  if (codeFence) emitCodeBlock();

  flushAll();
  return blocks.join('\n');
}
