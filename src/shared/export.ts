import { formatSeconds, parseTimestampToSeconds } from './time';
import { scanMarkdownLines } from './markdown-fences';
import { isAuxiliarySectionLabel } from './poster';
import type {
  ChapterMarker,
  ChatTurn,
  SavedHighlightItem,
  ScreenshotNote,
  SubtitleSegment,
  SummaryMode,
  VideoBriefMeta
} from './types';

export function buildBiliVideoUrl(
  meta: Pick<VideoBriefMeta, 'bvid' | 'epId' | 'page' | 'totalPages'>,
  seconds?: number
): string {
  const base = meta.epId
    ? `https://www.bilibili.com/bangumi/play/ep${meta.epId}`
    : `https://www.bilibili.com/video/${meta.bvid}/`;

  const params = new URLSearchParams();
  if (!meta.epId && meta.totalPages > 1 && meta.page > 1) {
    params.set('p', String(meta.page));
  }
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
    params.set('t', String(Math.floor(seconds)));
  }

  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

/**
 * 将 Markdown 中的时间戳（如 [01:25]、[01:25-02:10]、【01:25】）转换为
 * 带有 B 站 ?t=秒数 直跳链接的标准 Markdown 外链，适配 Obsidian / Notion / 飞书。
 */
export function convertTimestampsToBiliLinks(
  markdown: string,
  meta: Pick<VideoBriefMeta, 'bvid' | 'epId' | 'page' | 'totalPages'>
): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const scanned = scanMarkdownLines(lines);

  const singleTs = '\\d{1,3}[:：]\\d{2}(?:[:：]\\d{2})?';
  const bracketTsRegex = new RegExp(
    `(?:\\[|【)\\s*(${singleTs})(?:\\s*[-~—–至]\\s*(${singleTs}))?\\s*(?:\\]|】)(?!\\()`,
    'g'
  );

  return lines
    .map((line, lineIndex) => {
      if (scanned[lineIndex].code) return line;

      // 保护行内代码与既有链接
      const protectedParts: string[] = [];
      let safe = line.replace(/`[^`]+`|\[[^\]]+\]\([^)]+\)/g, (m) => {
        const idx = protectedParts.length;
        protectedParts.push(m);
        return `@@KEEP_${idx}@@`;
      });

      safe = safe.replace(bracketTsRegex, (match, startRaw: string, endRaw?: string) => {
        const startSec = parseTimestampToSeconds(startRaw);
        if (startSec === null) return match;
        const startLabel = formatSeconds(startSec);
        const url = buildBiliVideoUrl(meta, startSec);

        if (endRaw) {
          const endSec = parseTimestampToSeconds(endRaw);
          if (endSec !== null) {
            return `[${startLabel}-${formatSeconds(endSec)}](${url})`;
          }
        }
        return `[${startLabel}](${url})`;
      });

      return safe.replace(/@@KEEP_(\d+)@@/g, (_m, idx: string) => protectedParts[Number(idx)] ?? '');
    })
    .join('\n');
}

export interface ScreenshotPlacementPlan {
  /** key 为 Markdown 原始行索引（0-based），value 为应紧跟在该行后插入的截图列表（按时间升序） */
  inlineByLine: Map<number, ScreenshotNote[]>;
  /** 正文完全无时间戳时，兜底放在文档末尾的截图 */
  unmatched: ScreenshotNote[];
}

const LINE_TS_EXTRACT_REGEX =
  /(?:\[|【|\()?\s*(\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)(?:\s*[-~—–至]\s*\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)?\s*(?:\]|】|\))?/;

/**
 * 按每张截图的时间点，智能匹配正文中时间戳最契合（<= 截图时间且最接近）的条目位置；
 * 若命中标题行且紧接着有属于该节的说明段，则自动落在该说明段末尾，避免把标题与正文劈开。
 */
export function planScreenshotInsertions(
  markdown: string,
  screenshots: ScreenshotNote[]
): ScreenshotPlacementPlan {
  const inlineByLine = new Map<number, ScreenshotNote[]>();
  if (screenshots.length === 0) {
    return { inlineByLine, unmatched: [] };
  }

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const scanned = scanMarkdownLines(lines);
  interface Anchor {
    lineIndex: number;
    insertAfterLine: number;
    seconds: number;
    isListItem: boolean;
    /** 列表行首 3 > 标题 2 > 普通段行首 1 */
    priority: number;
  }

  const anchors: Anchor[] = [];
  const singleTs = '\\d{1,3}[:：]\\d{2}(?:[:：]\\d{2})?';
  // 普通行只接受行首时间戳：可带列表标记与一个短的加粗小标签，避免把正文里顺带提到的时刻当成锚点。
  const leadingTsRegex = new RegExp(
    `^(?:(?:[-*+]|\\d+[.)])\\s+)?(?:\\*\\*[^*]{1,40}\\*\\*\\s*[:：]?\\s*)?(?:\\[|【|\\(|（)?\\s*(${singleTs})(?:\\s*[-~—–至]\\s*${singleTs})?(?:\\s*(?:\\]|】|\\)|）))?`
  );
  let auxiliaryHeadingLevel: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (scanned[i].code || !trimmed || trimmed.startsWith('|')) continue;

    const headingMatch = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      if (auxiliaryHeadingLevel !== null && level <= auxiliaryHeadingLevel) {
        auxiliaryHeadingLevel = null;
      }
      if (isAuxiliarySectionLabel(headingMatch[2])) {
        auxiliaryHeadingLevel = level;
        continue;
      }
      if (auxiliaryHeadingLevel !== null) continue;
    } else if (auxiliaryHeadingLevel !== null) {
      continue;
    }

    // 跳过 URL 链接地址与日期前缀，避免误提端口号或时钟时间
    const cleaned = trimmed
      .replace(/https?:\/\/[^\s)]+/g, '')
      .replace(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?/g, '');
    const isHeading = Boolean(headingMatch);
    const m = isHeading
      ? LINE_TS_EXTRACT_REGEX.exec(cleaned)
      : leadingTsRegex.exec(cleaned);
    if (!m) continue;

    const sec = parseTimestampToSeconds(m[1]);
    if (sec === null) continue;

    const isListItem = /^([-*+]|\d+[.)])\s+/.test(trimmed);
    const priority = isHeading ? 2 : isListItem ? 3 : 1;
    let insertAfterLine = i;

    // 若命中标题行，往后探测紧跟的普通说明段（未遇到新标题、新时间戳或代码块之前），插在说明段之后更自然
    if (isHeading) {
      let k = i + 1;
      while (k < lines.length) {
        if (scanned[k].code) break;
        const nextTrim = lines[k].trim();
        if (!nextTrim) {
          if (insertAfterLine > i) break;
          k++;
          continue;
        }
        if (/^(#{1,6}\s+|```|~~~|[-*+]\s+|\d+[.)]\s+|\|)/.test(nextTrim)) break;
        if (LINE_TS_EXTRACT_REGEX.test(nextTrim)) break;
        insertAfterLine = k;
        k++;
      }
    }

    anchors.push({ lineIndex: i, insertAfterLine, seconds: sec, isListItem, priority });
  }

  if (anchors.length === 0) {
    return {
      inlineByLine,
      unmatched: [...screenshots].sort((a, b) => a.seconds - b.seconds)
    };
  }

  const sortedShots = [...screenshots].sort((a, b) => a.seconds - b.seconds);

  for (const shot of sortedShots) {
    // 先取 seconds <= shot.seconds + 3 的容差范围，再按结构优先级（列表行首 > 标题 > 普通行首）
    // 选最新时间；辅助章节与行内提及不进入候选，因此不会抢占真正的主内容锚点。
    let chosen: Anchor | null = null;
    const eligible = anchors.filter((anchor) => anchor.seconds <= shot.seconds + 3);
    if (eligible.length > 0) {
      const topPriority = Math.max(...eligible.map((anchor) => anchor.priority));
      for (const anchor of eligible) {
        if (anchor.priority !== topPriority) continue;
        if (!chosen || anchor.seconds >= chosen.seconds) {
          chosen = anchor;
        }
      }
    }

    // 若截图早于正文最早时间戳（如片头画面），归属到正文第一个带时间戳的条目
    if (!chosen) {
      chosen = anchors[0];
    }

    const bucket = inlineByLine.get(chosen.insertAfterLine) ?? [];
    bucket.push(shot);
    inlineByLine.set(chosen.insertAfterLine, bucket);
  }

  return { inlineByLine, unmatched: [] };
}

/**
 * 将截图按时间戳内联嵌入 Markdown 正文对应段落下方，并返回未能定位的兜底截图。
 */
export function embedScreenshotsInMarkdown(
  markdown: string,
  meta: Pick<VideoBriefMeta, 'bvid' | 'epId' | 'page' | 'totalPages'>,
  screenshots: ScreenshotNote[]
): { markdown: string; unmatched: ScreenshotNote[] } {
  if (screenshots.length === 0) {
    return { markdown, unmatched: [] };
  }

  const plan = planScreenshotInsertions(markdown, screenshots);
  if (plan.inlineByLine.size === 0) {
    return { markdown, unmatched: plan.unmatched };
  }

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const scanned = scanMarkdownLines(lines);
  const outputLines: Array<{ line: string; code: boolean }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    outputLines.push({ line, code: scanned[i].code });

    const shotsHere = plan.inlineByLine.get(i);
    if (!shotsHere || shotsHere.length === 0) continue;

    const isListLine = /^\s*([-*+]|\d+[.)])\s+/.test(line);
    const indent = isListLine ? '  ' : '';

    for (const shot of shotsHere) {
      const timeUrl = buildBiliVideoUrl(meta, shot.seconds);
      const captionSuffix = shot.caption?.trim() ? ` · ${shot.caption.trim()}` : '';
      outputLines.push({ line: '', code: false });
      outputLines.push({ line: `${indent}![截帧 ${shot.label}](${shot.dataUrl})`, code: false });
      outputLines.push({ line: `${indent}*截帧 [${shot.label}](${timeUrl})${captionSuffix}*`, code: false });
      outputLines.push({ line: '', code: false });
    }
  }

  // 只把代码区域之外的连续空行折叠为一个；围栏内部与缩进代码中的空行、缩进均逐字保留。
  const compacted: string[] = [];
  let previousOutsideBlank = false;
  for (const item of outputLines) {
    if (item.code) {
      compacted.push(item.line);
      previousOutsideBlank = false;
    } else if (item.line.trim() === '') {
      if (previousOutsideBlank) continue;
      previousOutsideBlank = true;
      compacted.push('');
    } else {
      previousOutsideBlank = false;
      compacted.push(item.line);
    }
  }

  return {
    markdown: compacted.join('\n'),
    unmatched: plan.unmatched
  };
}

export interface ExportMarkdownOptions {
  meta: VideoBriefMeta;
  mode: SummaryMode;
  markdown: string;
  screenshots?: ScreenshotNote[];
  chatHistory?: ChatTurn[];
  includeFrontmatter?: boolean;
}

function escapeYamlDoubleQuoted(value: string): string {
  return value.replace(
    /[\\"\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
    (ch) => {
      if (ch === '\\') return '\\\\';
      if (ch === '"') return '\\"';
      if (ch === '\n') return '\\n';
      if (ch === '\r') return '\\r';
      if (ch === '\t') return '\\t';
      if (ch === '\b') return '\\b';
      if (ch === '\f') return '\\f';
      return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  );
}

export function buildExportMarkdown(options: ExportMarkdownOptions): string {
  const { meta, mode, markdown, screenshots = [], chatHistory = [], includeFrontmatter = true } =
    options;
  const videoUrl = buildBiliVideoUrl(meta);
  // 先转换正文时间戳为 B 站直跳外链，再按时间戳把截图精准插入对应正文段落下方
  const linkedRaw = convertTimestampsToBiliLinks(markdown, meta);
  const embedded = embedScreenshotsInMarkdown(linkedRaw, meta, screenshots);

  const parts: string[] = [];

  if (includeFrontmatter) {
    parts.push(
      [
        '---',
        `title: "${escapeYamlDoubleQuoted(meta.title)}"`,
        `author: "${escapeYamlDoubleQuoted(meta.ownerName)}"`,
        `bvid: "${escapeYamlDoubleQuoted(meta.bvid)}"`,
        `url: "${escapeYamlDoubleQuoted(videoUrl)}"`,
        `duration: "${escapeYamlDoubleQuoted(formatSeconds(meta.duration))}"`,
        `mode: "${escapeYamlDoubleQuoted(mode)}"`,
        `created: "${escapeYamlDoubleQuoted(new Date().toISOString())}"`,
        'tags:',
        '  - bilibili',
        '  - ai-summary',
        '---',
        ''
      ].join('\n')
    );
  }

  parts.push(
    `# ${meta.title}\n\n> **UP 主**：${meta.ownerName} | **时长**：${formatSeconds(meta.duration)} | **原视频**：[点击观看](${videoUrl})\n`
  );
  // 只去掉正文首尾的纯换行，避免 trim() 吃掉缩进代码块/围栏内的行首缩进与行尾空格
  parts.push(embedded.markdown.replace(/^\n+|\n+$/g, ''));

  // 仅当正文完全没有任何时间戳（如无字幕降级模式）时，才将截图兜底放在末尾
  if (embedded.unmatched.length > 0) {
    const shotBlocks = embedded.unmatched.map((shot, idx) => {
      const timeUrl = buildBiliVideoUrl(meta, shot.seconds);
      const caption = shot.caption?.trim() ? ` - ${shot.caption.trim()}` : '';
      return `### 截图 ${idx + 1} [${shot.label}](${timeUrl})${caption}\n\n![${shot.label}](${shot.dataUrl})`;
    });
    parts.push(`\n## 视频关键帧截图\n\n${shotBlocks.join('\n\n')}`);
  }

  if (chatHistory.length > 0) {
    const qaBlocks: string[] = [];
    for (const turn of chatHistory) {
      if (turn.role === 'user') {
        qaBlocks.push(`**Q：${turn.content.trim()}**`);
      } else {
        qaBlocks.push(convertTimestampsToBiliLinks(turn.content.trim(), meta));
      }
    }
    parts.push(`\n## 延伸追问记录\n\n${qaBlocks.join('\n\n')}`);
  }

  return `${parts.join('\n\n').trim()}\n`;
}

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
  return cleaned || 'bili-ai-summary';
}

/**
 * 从 AI 总结 Markdown 中自动提取进度条章节打点与恰饭/广告区间。
 */
export function extractChapterMarkers(markdown: string, duration: number): ChapterMarker[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const scanned = scanMarkdownLines(lines);
  const markers: ChapterMarker[] = [];
  let inSponsorSection = false;

  const tsRegex =
    /(?:\[|【|\()?\s*(\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)(?:\s*[-~—–至]\s*(\d{1,3}[:：]\d{2}(?:[:：]\d{2})?))?\s*(?:\]|】|\))?/;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (scanned[i].code || !trimmed) continue;

    // 判断是否进入「广告 / 恰饭」小节
    const h2Match = /^##\s+(.+)$/.exec(trimmed);
    if (h2Match) {
      inSponsorSection = /广告|恰饭|推广|赞助|商单|软广|硬广|带货|sponsor/i.test(h2Match[1]);
      continue;
    }

    // 仅从三级标题或列表项中提取章节打点，保持进度条简洁精准
    const headingOrItem =
      /^###\s+(.+)$/.exec(trimmed) ??
      /^[-*+]\s+(.+)$/.exec(trimmed) ??
      /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (!headingOrItem) continue;

    const body = headingOrItem[1];
    const tsMatch = tsRegex.exec(body);
    if (!tsMatch) continue;

    const startSec = parseTimestampToSeconds(tsMatch[1]);
    if (startSec === null) continue;
    if (duration > 0 && startSec > duration) continue;

    const endSecRaw = tsMatch[2] ? parseTimestampToSeconds(tsMatch[2]) : null;
    const endSeconds =
      endSecRaw !== null && endSecRaw > startSec && (duration <= 0 || endSecRaw <= duration + 2)
        ? endSecRaw
        : undefined;

    // 清洗 Markdown 符号，提炼简短可读标签
    let label = body
      .replace(tsMatch[0], ' ')
      .replace(/\*\*|__|`/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^[\s:：\-–—]+/, '')
      .replace(/\s+/g, ' ')
      .trim();

    // 若包含冒号“标题：详细描述”，优先截取冒号前的精炼标题
    const colonIdx = label.search(/[：:]/);
    if (colonIdx > 1 && colonIdx <= 26) {
      label = label.slice(0, colonIdx).trim();
    } else if (label.length > 26) {
      label = `${label.slice(0, 26)}…`;
    }

    const isSponsor = inSponsorSection || /恰饭|广告|推广|商业合作|恰饭|赞助|商单|软广|硬广|带货/.test(label);
    if (!label) {
      label = isSponsor ? '恰饭/推广片段' : `章节 ${formatSeconds(startSec)}`;
    }

    markers.push({
      seconds: startSec,
      endSeconds,
      label,
      isSponsor
    });
  }

  // 按时间排序并对相同或间隔 < 2s 的非广告点去重
  markers.sort((a, b) => a.seconds - b.seconds);
  const deduped: ChapterMarker[] = [];
  for (const m of markers) {
    const prev = deduped[deduped.length - 1];
    if (prev && !m.isSponsor && !prev.isSponsor && Math.abs(m.seconds - prev.seconds) < 2) {
      continue;
    }
    deduped.push(m);
  }

  return deduped.slice(0, 28);
}

function formatSrtTimestamp(rawSeconds: number): string {
  const safe = Math.max(0, Number.isFinite(rawSeconds) ? rawSeconds : 0);
  const totalMs = Math.round(safe * 1000);
  const hrs = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * 将字幕列表导出为标准 .srt 格式（支持单语或双语字幕）。
 */
export function buildSrtSubtitleText(
  subtitles: SubtitleSegment[],
  options: { bilingual?: boolean } = {}
): string {
  const bilingual = options.bilingual !== false;
  const blocks: string[] = [];

  subtitles.forEach((seg, idx) => {
    const start = Math.max(0, Number(seg.from) || 0);
    const nextFrom = idx + 1 < subtitles.length ? Number(subtitles[idx + 1].from) || 0 : start + 3;
    const rawTo = Number(seg.to) || 0;
    const end =
      rawTo > start + 0.1
        ? rawTo
        : Math.max(start + 1.5, Math.min(start + 6, nextFrom > start ? nextFrom : start + 3));

    const lines = [seg.content.trim()];
    if (bilingual && seg.translated?.trim()) {
      lines.push(seg.translated.trim());
    }

    blocks.push(`${idx + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${lines.join('\n')}`);
  });

  return blocks.join('\n\n') + (blocks.length > 0 ? '\n' : '');
}

/**
 * 将字幕列表导出为纯文本讲稿（可选带时间戳和双语译文）。
 */
export function buildPlainSubtitleText(
  subtitles: SubtitleSegment[],
  options: { includeTimestamps?: boolean; bilingual?: boolean } = {}
): string {
  const includeTs = options.includeTimestamps !== false;
  const bilingual = options.bilingual !== false;

  return subtitles
    .map((seg) => {
      const prefix = includeTs ? `[${formatSeconds(seg.from)}] ` : '';
      const line = `${prefix}${seg.content.trim()}`;
      if (bilingual && seg.translated?.trim()) {
        return `${line}\n${seg.translated.trim()}`;
      }
      return line;
    })
    .join('\n');
}

function appendTimeQueryToUrl(rawUrl: string, seconds: number): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set('t', String(Math.floor(seconds)));
    return parsed.toString();
  } catch {
    return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}t=${Math.floor(seconds)}`;
  }
}

/**
 * 将跨视频收藏的要点与个人批注导出为 Markdown 知识库 / 错题本。
 */
export function buildBookmarksExportMarkdown(items: SavedHighlightItem[]): string {
  if (items.length === 0) return '# Bili AI 跨视频知识库\n\n暂无收藏要点。\n';

  const header = `# Bili AI 跨视频知识库 & 错题本\n\n> 共收录 **${items.length}** 条要点 · 导出时间：${new Date().toLocaleString('zh-CN')}\n`;
  const blocks = items.map((item, idx) => {
    const timePart =
      typeof item.seconds === 'number'
        ? ` · [跳转到 ${item.timeLabel || formatSeconds(item.seconds)}](${appendTimeQueryToUrl(item.url, item.seconds)})`
        : '';
    const notePart = item.note.trim() ? `\n- **我的批注**：${item.note.trim()}` : '';
    return `## ${idx + 1}. ${item.title}\n\n- **UP 主**：${item.ownerName}${timePart}\n- **原视频**：[点击观看](${item.url})\n- **要点内容**：${item.text}${notePart}`;
  });

  return `${header}\n---\n\n${blocks.join('\n\n---\n\n')}\n`;
}
