/**
 * Markdown 代码区域扫描器：统一识别 CommonMark 0-3 空格缩进的 ``` / ~~~ 围栏
 * （闭合围栏至少与开启围栏等长、同字符）以及四空格/Tab 缩进代码块。
 * 所有行扫描都按行返回标记，供渲染、时间戳链接、导图、海报与导出共用一份规则。
 */

export interface FenceOpening {
  char: '`' | '~';
  length: number;
  info: string;
}

export interface ScannedMarkdownLine {
  /** 整行属于代码区域（围栏标记行或代码内容） */
  code: boolean;
  /** 围栏开启/内容/闭合；缩进代码为 null */
  fence: 'open' | 'content' | 'close' | null;
  /** 四空格或 Tab 缩进代码块（含其中的空行） */
  indentedCode: boolean;
  opening?: FenceOpening;
}

const FENCE_OPEN_REGEX = /^( {0,3})(`{3,}|~{3,})(.*)$/;

export function parseFenceOpening(line: string): FenceOpening | null {
  const m = FENCE_OPEN_REGEX.exec(line);
  if (!m) return null;
  const marker = m[2];
  const char = marker[0] as '`' | '~';
  const info = m[3].trim();
  // 反引号围栏的 info string 不能包含反引号（否则是行内代码）
  if (char === '`' && info.includes('`')) return null;
  return { char, length: marker.length, info };
}

function isFenceClosing(line: string, opening: FenceOpening): boolean {
  const trimmed = line.replace(/^ {0,3}/, '');
  if (trimmed === '' || trimmed[0] !== opening.char) return false;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === opening.char) count++;
  return count >= opening.length && /^[ \t]*$/.test(trimmed.slice(count));
}

export function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}|\t)/.test(line);
}

export function stripIndentedCodeIndent(line: string): string {
  if (line.startsWith('\t')) return line.slice(1);
  return line.startsWith('    ') ? line.slice(4) : line;
}

/**
 * 扫描已按换行切分好的数组。缩进代码块中的空行归入代码（直到遇到非空且不再缩进的行）。
 * 围栏内的所有行（含开头与闭合标记）code=true，内容行保持原始字符不做任何 trim。
 */
export function scanMarkdownLines(lines: string[]): ScannedMarkdownLine[] {
  let fence: FenceOpening | null = null;
  let inIndentedCode = false;
  const result: ScannedMarkdownLine[] = [];

  for (const line of lines) {
    if (fence) {
      if (isFenceClosing(line, fence)) {
        fence = null;
        result.push({ code: true, fence: 'close', indentedCode: false });
      } else {
        result.push({ code: true, fence: 'content', indentedCode: false });
      }
      continue;
    }

    const blank = line.trim() === '';
    if (inIndentedCode) {
      if (blank) {
        result.push({ code: true, fence: null, indentedCode: true });
        continue;
      }
      if (isIndentedCodeLine(line)) {
        result.push({ code: true, fence: null, indentedCode: true });
        continue;
      }
      inIndentedCode = false;
    }

    if (blank) {
      result.push({ code: false, fence: null, indentedCode: false });
      continue;
    }

    if (isIndentedCodeLine(line)) {
      inIndentedCode = true;
      result.push({ code: true, fence: null, indentedCode: true });
      continue;
    }

    const opening = parseFenceOpening(line);
    if (opening) {
      fence = opening;
      result.push({ code: true, fence: 'open', indentedCode: false, opening });
      continue;
    }

    result.push({ code: false, fence: null, indentedCode: false });
  }

  return result;
}

export function scanMarkdownFences(markdown: string): ScannedMarkdownLine[] {
  return scanMarkdownLines(markdown.replace(/\r\n?/g, '\n').split('\n'));
}
